import { canonicalControlJson, isApprovalContract, isControlTimestamp, isEvidenceReceipt, isSemanticRelease, sha256Text } from "./control-objects";
import type { ControlAccess } from "./control-storage";
import { compileDelegatedReadScope } from "./delegated-read-scope";
import { bindMetricRead, type MetricRead } from "./dispatch-authority";
import { hasReceiptCreationEvent } from "./receipt-event-sql";
import { terminalOutcomesConflict } from "./terminal-outcome-sql";

type Pending = {
  contract_payload: string; release_payload: string; receipt_payload: string; definition_json: string;
  contract_id: string; release_id: string; receipt_id: string; principal_id: string; reservation_id: string;
  claimed_by: string; claimed_at: string; compiled_body_digest: string; project_id: string; location: string;
  job_id: string; action_tag: string; cap: number; prepared_reserved_units: number; prepared_rate: number;
  prepared_byte_limit: number; outcome: "succeeded" | "failed" | "cancelled" | null;
  observed_at: string | null; billed_bytes: number | null;
};

// Inspect one local snapshot, using today's owner access but the original claimant,
// promoted definition and funding inputs. No provider call and no new permission.
export async function inspectPendingDelegatedRead(
  { db, tenantId, principalId }: ControlAccess, audience: string, intentId: string,
  action: MetricRead, expectedScopeDigest: string,
) {
  if (typeof expectedScopeDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(expectedScopeDigest))
    throw new Error("Reviewed scope digest required");
  const { canonicalAction, actionDigest } = await bindMetricRead(action);
  const row = await db.prepare(`SELECT j.*,h.claimed_by,h.claimed_at,i.principal_id,i.reservation_id,
      b.prepared_reserved_units,b.prepared_rate,b.prepared_byte_limit,
      c.payload AS contract_payload,r.payload AS release_payload,v.definition_json,
      o.outcome,o.observed_at,o.billed_bytes
    FROM recoverable_delegated_jobs j
    JOIN dispatch_claims h ON h.tenant_id=j.tenant_id AND h.intent_id=j.intent_id
    JOIN execution_intents i ON i.tenant_id=j.tenant_id AND i.id=j.intent_id
    JOIN bigquery_job_bindings b ON b.tenant_id=j.tenant_id AND b.intent_id=j.intent_id
      AND b.prepared_reserved_units=i.reserved_units
    JOIN approval_contracts c ON c.tenant_id=j.tenant_id AND c.id=j.contract_id
    JOIN semantic_releases r ON r.tenant_id=j.tenant_id AND r.id=j.release_id
    JOIN semantic_release_promotions m ON m.tenant_id=r.tenant_id AND m.release_id=r.id
    JOIN semantic_candidate_revisions v ON v.tenant_id=m.tenant_id AND v.id=m.revision_id
    JOIN evidence_receipts p ON p.tenant_id=j.tenant_id AND p.id=j.receipt_id
    LEFT JOIN bigquery_terminal_observations o ON o.tenant_id=j.tenant_id AND o.intent_id=j.intent_id
      AND o.delegation_audience=j.audience AND o.claim_body_digest=j.compiled_body_digest
    WHERE j.tenant_id=? AND j.intent_id=? AND j.audience=? AND j.operator_id=? AND j.action_digest=?
      AND ${hasReceiptCreationEvent("p")} AND NOT ${terminalOutcomesConflict("j")}
      AND NOT EXISTS (SELECT 1 FROM bigquery_billing_evidence WHERE tenant_id=j.tenant_id AND intent_id=j.intent_id)
      AND NOT EXISTS (SELECT 1 FROM cost_settlements WHERE tenant_id=j.tenant_id AND intent_id=j.intent_id)
      AND NOT EXISTS (SELECT 1 FROM evidence_receipts WHERE tenant_id=j.tenant_id AND id='final_'||j.job_id)
    ORDER BY o.has_bytes DESC LIMIT 1`).bind(tenantId,intentId,audience,principalId,actionDigest).first<Pending>();
  if (!row) return null;

  const contract: unknown = JSON.parse(row.contract_payload), release: unknown = JSON.parse(row.release_payload);
  const receipt: unknown = JSON.parse(row.receipt_payload);
  if (!isApprovalContract(contract) || !isSemanticRelease(release) || !isEvidenceReceipt(receipt) ||
      contract.state !== "authorized" || release.state !== "released" || receipt.outcome !== "pending" ||
      contract.tenantId !== tenantId || release.tenantId !== tenantId || receipt.tenantId !== tenantId ||
      contract.id !== row.contract_id || release.id !== row.release_id || contract.semanticReleaseId !== release.id ||
      contract.sourceRevision !== release.sourceRevision || contract.actionDigest !== actionDigest ||
      contract.principalId !== row.principal_id || contract.reservationId !== row.reservation_id ||
      receipt.contractId !== contract.id || receipt.semanticReleaseId !== release.id || receipt.intentId !== intentId ||
      receipt.id !== row.receipt_id || receipt.id !== "pending_" + row.job_id)
    throw new Error("Invalid pending evidence links");

  const { reviewScope, digest, jobReference, labels } = await compileDelegatedReadScope({
    contract, release, intentId, operatorId: row.claimed_by, audience, definitionJson: row.definition_json,
    canonicalAction, projectId: row.project_id, location: row.location, reservedMicroUsd: row.prepared_reserved_units,
    microUsdPerTiB: row.prepared_rate, maxJobBytes: row.prepared_byte_limit,
  });
  if (jobReference.jobId !== row.job_id || labels.odap_action !== row.action_tag ||
      digest !== row.compiled_body_digest || reviewScope.maximumBytesBilled !== row.cap ||
      await sha256Text(canonicalControlJson(reviewScope)) !== expectedScopeDigest)
    throw new Error("Pending claim does not match reviewed scope");

  const { claimed_at: claimedAt, observed_at: observedAt, outcome, billed_bytes: billedBytes } = row;
  if (!isControlTimestamp(claimedAt) || receipt.recordedAt > claimedAt || claimedAt >= contract.expiresAt)
    throw new Error("Invalid pending claim time");
  if (outcome === null) {
    if (observedAt !== null || billedBytes !== null) throw new Error("Incomplete pending observation");
  } else if (!["succeeded", "failed", "cancelled"].includes(outcome) || observedAt === null ||
      !isControlTimestamp(observedAt) || observedAt < claimedAt ||
      (billedBytes !== null && (!Number.isSafeInteger(billedBytes) || billedBytes < 0))) {
    throw new Error("Invalid pending observation");
  }

  return {
    scopeDigest: expectedScopeDigest, pendingReceiptId: receipt.id, claimedAt, observedAt,
    state: outcome === null ? "pending-terminal" : "pending-bill", outcome, billedBytes,
    reservedMicroUsd: reviewScope.reservedMicroUsd, maximumBytesBilled: reviewScope.maximumBytesBilled,
    actualMicroUsd: null, executionAuthorized: false, warehouseResultVerified: false,
  } as const;
}
