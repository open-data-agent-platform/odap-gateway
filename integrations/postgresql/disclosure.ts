import type { ControlAccess } from "../../lib/control-storage";
import { postgresAgentBinding, type PostgresAgentProof } from "../../lib/postgresql-agent";
import { PostgresControlDenied, type PostgresControlRead } from "../../lib/postgresql-control";
import { deploymentDrift, mismatch, type SemanticRequest } from "./semantic-control";

export type DisclosureChannel = "direct" | "cache" | "retry";
export type DisclosureDecision = "authorized" | "denied" | "unconfirmed";

// Owner-only opt-in before execution. The recipient is the authenticated
// requester, not an arbitrary destination supplied by the agent.
export async function approveRecipient(access: ControlAccess, requestId: string, principal: string,
  bindingDigest: string) {
  const row = await access.db.prepare(`INSERT INTO pg_semantic_recipients
    (tenant_id,request_id,principal_id,approved_by)
    SELECT tenant_id,id,requester_id,owner_id FROM pg_semantic_current
    WHERE tenant_id=? AND id=? AND owner_id=? AND requester_id=? AND binding_digest=?
    RETURNING approved_at`).bind(access.tenantId, requestId, access.principalId, principal, bindingDigest).first();
  if (!row) throw new PostgresControlDenied();
}

export async function revokeRecipient(access: ControlAccess, requestId: string) {
  const row = await access.db.prepare(`UPDATE pg_semantic_recipients
    SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE tenant_id=? AND request_id=? AND approved_by=? AND revoked_at IS NULL
      AND EXISTS(SELECT 1 FROM control_memberships m WHERE m.tenant_id=pg_semantic_recipients.tenant_id
        AND m.principal_id=pg_semantic_recipients.approved_by AND m.active=1 AND m.role='owner')
    RETURNING revoked_at`).bind(access.tenantId, requestId, access.principalId).first();
  if (!row) throw new PostgresControlDenied();
}

const eligible = `SELECT 1 FROM pg_semantic_disclosable q
  WHERE q.tenant_id=? AND q.id=? AND q.intent_id=? AND q.requester_id=?
    AND q.contract_id=? AND q.release_id=? AND q.statement_digest=? AND q.connection_digest=?
    AND q.delegation_id=? AND q.public_hex=? AND q.binding_digest=?
    AND json_extract(q.binding_json,'$.purpose')=? AND json_extract(q.binding_json,'$.recipient')=?
    AND json_extract(q.binding_json,'$.deploymentRef')=?`;

function disclosureScope(access: ControlAccess, proof: PostgresAgentProof, request: SemanticRequest,
  row: PostgresControlRead, intentId: string, deployment: string | null) {
  const agent = postgresAgentBinding(access, row, proof);
  const valid = !mismatch(row, request);
  if (!agent.delegationId) throw new PostgresControlDenied();
  return { valid, values: [access.tenantId, row.id, intentId, access.principalId,
    row.contract_id, row.release_id, row.statement_digest, row.connection_digest, agent.delegationId, agent.publicHex,
    valid ? request.bindingDigest : null, valid ? request.purpose : null, valid ? request.recipient : null, deployment] };
}

// Commit the attempt and the once-only reservation in one write. Unknown
// delivery never becomes permission to emit the same result a second time.
export async function reserveDisclosure(access: ControlAccess, proof: PostgresAgentProof, request: SemanticRequest,
  row: PostgresControlRead, intentId: string, channel: DisclosureChannel,
  deployment: string | null): Promise<DisclosureDecision> {
  const { valid, values } = disclosureScope(access, proof, request, row, intentId, deployment);
  if (!access.db.batch) throw new PostgresControlDenied();
  const decision = access.db.prepare(`INSERT INTO pg_semantic_disclosures(tenant_id,intent_id,channel,decision)
    SELECT ?,?,?,CASE
      WHEN NOT EXISTS(${eligible}) THEN 'denied'
      WHEN EXISTS(SELECT 1 FROM pg_semantic_disclosures WHERE tenant_id=? AND intent_id=?
        AND decision='authorized') THEN 'unconfirmed'
      ELSE 'authorized' END RETURNING decision`)
    .bind(access.tenantId, intentId, channel, ...values, access.tenantId, intentId);
  const batch = valid ? [deploymentDrift(access, row, request.bindingDigest, deployment), decision] : [decision];
  const results = await access.db.batch(batch);
  const status = results.at(-1)?.results?.[0]?.decision;
  if (results.length !== batch.length || results.some(r => !r.success) ||
      (status !== "authorized" && status !== "denied" && status !== "unconfirmed")) throw new PostgresControlDenied();
  return status;
}

// Only the winner of reserveDisclosure reaches this check. Closing the database
// connection and refreshing a caller session may both have yielded to revocation.
export async function confirmDisclosure(access: ControlAccess, proof: PostgresAgentProof, request: SemanticRequest,
  row: PostgresControlRead, intentId: string, channel: DisclosureChannel, deployment: string | null,
  sessionCurrent: boolean) {
  const { values } = disclosureScope(access, proof, request, row, intentId, deployment);
  const allowed = sessionCurrent !== true ? 0 : await access.db.prepare(`SELECT EXISTS(${eligible}
    AND EXISTS(SELECT 1 FROM pg_semantic_disclosures d WHERE d.tenant_id=q.tenant_id
      AND d.intent_id=q.intent_id AND d.channel=? AND d.decision='authorized')) AS allowed`)
    .bind(...values, channel).first<number>("allowed");
  if (allowed === 1) return true;
  if (allowed !== 0) throw new PostgresControlDenied();
  // Keep the original reservation. A denial is not permission to resend.
  const result = await access.db.prepare(`INSERT INTO pg_semantic_disclosures(tenant_id,intent_id,channel,decision)
    VALUES(?,?,?,'denied') RETURNING decision`).bind(access.tenantId, intentId, channel).first<string>("decision");
  if (result !== "denied") throw new PostgresControlDenied();
  return false;
}
