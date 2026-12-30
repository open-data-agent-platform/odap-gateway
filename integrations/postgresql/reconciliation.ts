import type { ControlAccess } from "../../lib/control-storage";
import { postgresInspectionBinding, type PostgresAgentProof } from "../../lib/postgresql-agent";
import { PostgresControlDenied } from "../../lib/postgresql-control";
import type { DisclosureDecision } from "./disclosure";

type Observation = {
  requestId: string; intentId: string; pendingReceipt: string; observationReceipt: string | null;
  failureReceipt: string | null; outcome: "succeeded" | "failed" | "observation-required";
  lastDecision: DisclosureDecision | null; reserved: 0 | 1;
};

// Status only, including after a host restart. A null intent means the claim
// acknowledgement never arrived. Only the unique committed claim for this
// signed request may supply it. No resolver, aggregate, result handle or resend.
export async function reconcileSemanticPostgresRead(access: ControlAccess, proof: PostgresAgentProof,
  requestId: string, intentId: string | null) {
  const scope = postgresInspectionBinding(access, proof);
  if (typeof requestId !== "string" || (intentId !== null && typeof intentId !== "string")) {
    throw new PostgresControlDenied();
  }
  const row = await access.db.prepare(`SELECT q.id AS requestId,c.intent_id AS intentId,
      p.id AS pendingReceipt,r.id AS observationReceipt,t.id AS failureReceipt,
      CASE WHEN f.intent_id IS NOT NULL THEN 'failed'
           ELSE coalesce(o.outcome,'observation-required') END AS outcome,
      (SELECT d.decision FROM pg_semantic_disclosures d
        WHERE d.tenant_id=q.tenant_id AND d.intent_id=c.intent_id ORDER BY d.id DESC LIMIT 1) AS lastDecision,
      EXISTS(SELECT 1 FROM pg_semantic_disclosures d
        WHERE d.tenant_id=q.tenant_id AND d.intent_id=c.intent_id AND d.decision='authorized') AS reserved
    FROM postgresql_agent_scopes q
    JOIN postgresql_read_claims c ON c.tenant_id=q.tenant_id AND c.request_id=q.id
      AND c.claimed_by=q.requester_id AND c.statement_digest=q.statement_digest
    JOIN pg_semantic_decisions a ON a.tenant_id=q.tenant_id AND a.request_id=q.id
      AND a.intent_id=c.intent_id AND a.reason='CLAIMED'
    JOIN evidence_receipts p ON p.tenant_id=q.tenant_id AND p.id='pg-pending-'||c.intent_id
      AND p.contract_id=q.contract_id AND p.release_id=q.release_id AND json_extract(p.payload,'$.outcome')='pending'
      AND json_extract(p.payload,'$.intentId')=c.intent_id
    LEFT JOIN postgresql_read_observations o ON o.tenant_id=q.tenant_id AND o.request_id=q.id AND o.intent_id=c.intent_id
    LEFT JOIN postgresql_terminal_failures f ON f.tenant_id=q.tenant_id AND f.request_id=q.id AND f.intent_id=c.intent_id
    LEFT JOIN evidence_receipts r ON r.tenant_id=q.tenant_id AND r.contract_id=q.contract_id AND r.release_id=q.release_id
      AND r.id='pg-observed-'||o.intent_id AND json_extract(r.payload,'$.intentId')=c.intent_id
      AND json_extract(r.payload,'$.outcome')=CASE WHEN o.outcome='succeeded' THEN 'succeeded' ELSE 'pending' END
    LEFT JOIN evidence_receipts t ON t.tenant_id=q.tenant_id AND t.contract_id=q.contract_id AND t.release_id=q.release_id
      AND t.id='pg-failed-'||f.intent_id AND json_extract(t.payload,'$.intentId')=c.intent_id
      AND json_extract(t.payload,'$.outcome')='failed'
    WHERE q.tenant_id=? AND q.delegation_id=? AND q.audience=? AND q.public_hex=? AND q.contract_id=?
      AND q.id=? AND (? IS NULL OR c.intent_id=?)
      AND (o.intent_id IS NULL OR r.id IS NOT NULL)
      AND (f.intent_id IS NULL OR (t.id IS NOT NULL AND o.outcome IS NOT 'succeeded'))`)
    .bind(access.tenantId, scope.delegation_id, scope.audience, scope.public_hex, scope.contract_id,
      requestId, intentId, intentId).first<Observation>();
  if (!row) throw new PostgresControlDenied();
  return {
    requestId: row.requestId, intentId: row.intentId, claim: "confirmed" as const, outcome: row.outcome,
    receiptIds: [row.pendingReceipt, row.observationReceipt, row.failureReceipt].filter(id => id !== null),
    lastDecision: row.lastDecision, delivery: row.reserved ? "unconfirmed" as const : "not-released" as const,
    monetaryCost: "unpriced" as const,
  };
}
