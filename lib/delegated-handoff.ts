import { canonicalControlJson, isApprovalContract, isEvidenceReceipt, isSemanticRelease, sha256Text } from "./control-objects";
import type { ControlAccess } from "./control-storage";
import { compileDelegatedReadScope } from "./delegated-read-scope";
import { bindMetricRead, type MetricRead } from "./dispatch-authority";
import { submitPreparedRead } from "./read-submission";

type Terms = {
  contract_payload: string; release_payload: string; receipt_payload: string; definition_json: string;
  project_id: string; location: string; job_id: string; action_tag: string; receipt_id: string;
  reserved_units: number; micro_usd_per_tib: number; max_job_bytes: number; byte_cap: number;
};
const scope = "tenant_id=? AND intent_id=? AND operator_id=? AND audience=? AND principal_id=? AND agent_id=? AND action_digest=?";

type Subject = { audience: string; principalId: string; agentId: string };
type Attempt = Subject & { tenantId: string; intentId: string; operatorId: string; actionDigest: string };
const blockMessages = {
  "unavailable": "Delegated handoff unavailable",
  "review-mismatch": "Delegated handoff scope changed",
  "claim-unconfirmed": "Delegated handoff not confirmed",
};
type BlockReason = keyof typeof blockMessages;

// One local invocation only. A concurrent or earlier claim may still exist.
export class DelegatedHandoffBlockedError extends Error {
  readonly observation;

  constructor(reason: BlockReason, attemptDigest: string) {
    super(blockMessages[reason]);
    this.observation = Object.freeze({
      kind: "odap.gateway.local.delegated-handoff-block.v1",
      attemptId: crypto.randomUUID(), recordedAt: new Date().toISOString(), attemptDigest, reason,
      claim: reason === "claim-unconfirmed" ? "unknown" : "not-attempted",
      senderInvoked: false, providerExecution: "unknown",
    } as const);
  }
}

async function blocked(reason: BlockReason, attempt: Attempt, expected: unknown) {
  const review = expected === null ? null :
    typeof expected === "string" && /^sha256:[0-9a-f]{64}$/.test(expected) ? expected : "invalid";
  const digest = await sha256Text(canonicalControlJson({ ...attempt, review }));
  return new DelegatedHandoffBlockedError(reason, digest);
}

async function compileHandoff(access: ControlAccess, intentId: string, subject: Subject, action: MetricRead) {
  const { db, tenantId, principalId: operator } = access;
  const { audience, principalId, agentId } = subject;
  const { canonicalAction, actionDigest } = await bindMetricRead(action);
  const args = [tenantId,intentId,operator,audience,principalId,agentId,actionDigest];
  const row = await db.prepare(`SELECT contract_payload,release_payload,receipt_payload,definition_json,
    project_id,location,job_id,action_tag,receipt_id,reserved_units,micro_usd_per_tib,max_job_bytes,byte_cap
    FROM claimable_delegated_reads WHERE ${scope}`).bind(...args).first<Terms>();
  const attempt = { tenantId, intentId, operatorId: operator, audience, principalId, agentId, actionDigest };
  if (!row) return { attempt, prepared: null };

  const contract: unknown = JSON.parse(row.contract_payload), release: unknown = JSON.parse(row.release_payload);
  const receipt: unknown = JSON.parse(row.receipt_payload);
  if (!isApprovalContract(contract) || !isSemanticRelease(release) || !isEvidenceReceipt(receipt) ||
      contract.tenantId !== tenantId || release.tenantId !== tenantId || receipt.tenantId !== tenantId ||
      contract.id !== receipt.contractId || release.id !== receipt.semanticReleaseId || contract.semanticReleaseId !== release.id ||
      contract.actionDigest !== actionDigest || contract.agentId !== agentId || contract.principalId !== principalId ||
      receipt.id !== row.receipt_id || receipt.intentId !== intentId || receipt.outcome !== "pending") throw new Error("Invalid handoff evidence");
  const { body, digest, labels, jobReference, reviewScope } = await compileDelegatedReadScope({
    contract, release, intentId, operatorId: operator, audience, definitionJson: row.definition_json, canonicalAction,
    projectId: row.project_id, location: row.location, reservedMicroUsd: row.reserved_units,
    microUsdPerTiB: row.micro_usd_per_tib, maxJobBytes: row.max_job_bytes,
  });
  if (jobReference.jobId !== row.job_id || labels.odap_action !== row.action_tag || row.receipt_id !== "pending_"+row.job_id ||
      reviewScope.maximumBytesBilled !== row.byte_cap) throw new Error("Invalid prepared handoff binding");
  return { attempt, prepared: { db, args, row, body, digest, receipt, jobReference, reviewScope } };
}

// A point-in-time comparison only. Do not expose the job body or a callable sender.
export async function previewDelegatedRead(access: ControlAccess, intentId: string, subject: Subject, action: MetricRead) {
  const { prepared } = await compileHandoff(access, intentId, subject, action);
  if (!prepared) throw new Error("Delegated handoff unavailable");
  const { reviewScope } = prepared;
  return { scope: reviewScope, scopeDigest: await sha256Text(canonicalControlJson(reviewScope)),
    executionAuthorized: false as const };
}

// Internal only. No default sender, HTTP route, credential source, or retry.
export async function handoffDelegatedRead(access: ControlAccess, intentId: string, subject: Subject, action: MetricRead,
  sendOnce: (canonicalJob: string) => Promise<void>, review?: { expectedScopeDigest: string }) {
  if (typeof sendOnce !== "function") throw new Error("Explicit handoff sender required");
  const expected = review === undefined ? null : review?.expectedScopeDigest ?? "invalid";
  const { attempt, prepared } = await compileHandoff(access, intentId, subject, action);
  if (!prepared) throw await blocked("unavailable", attempt, expected);
  const { db, args, row, body, digest, receipt, jobReference, reviewScope } = prepared;
  if (review !== undefined && expected !== await sha256Text(canonicalControlJson(reviewScope)))
    throw await blocked("review-mismatch", attempt, expected);

  // Claim after compilation. Only confirmed insertion of this exact snapshot
  // permits even one sender call; an ambiguous database response never does.
  return submitPreparedRead(async () => async () => {
    try {
      await sendOnce(body);
      return { state: "handed-off" as const, jobReference, receiptId: receipt.id };
    } catch {
      return { state: "observation-required" as const, jobReference, receiptId: receipt.id };
    }
  }, async () => {
    try {
      const claim = await db.prepare(`INSERT INTO dispatch_claims
        (tenant_id,intent_id,claimed_by,maximum_bytes_billed,delegation_audience,compiled_body_digest)
        SELECT tenant_id,intent_id,operator_id,byte_cap,audience,? FROM claimable_delegated_reads WHERE ${scope}
        AND job_id=? AND action_tag=? AND receipt_id=? AND project_id=? AND location=? AND byte_cap=?
        AND contract_payload=? AND release_payload=? AND receipt_payload=? AND definition_json=?
        AND reserved_units=? AND micro_usd_per_tib=? AND max_job_bytes=?
        RETURNING compiled_body_digest AS digest`).bind(digest,...args,row.job_id,row.action_tag,row.receipt_id,row.project_id,
        row.location,row.byte_cap,row.contract_payload,row.release_payload,row.receipt_payload,row.definition_json,row.reserved_units,
        row.micro_usd_per_tib,row.max_job_bytes).first<{ digest: string }>();
      if (claim?.digest === digest) return true;
    } catch {
      // A lost write response can hide a committed claim. Do not infer a denial.
    }
    throw await blocked("claim-unconfirmed", attempt, expected);
  });
}
