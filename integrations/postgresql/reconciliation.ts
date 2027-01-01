import { isControlTimestamp } from "../../lib/control-objects";
import type { ControlAccess } from "../../lib/control-storage";
import { postgresInspectionBinding, type PostgresAgentProof } from "../../lib/postgresql-agent";
import { PostgresControlDenied } from "../../lib/postgresql-control";
import type { DisclosureDecision } from "./disclosure";

type Observation = {
  requestId: string; intentId: string; pendingReceipt: string; observationReceipt: string | null;
  failureReceipt: string | null; outcome: "succeeded" | "failed" | "observation-required";
  cancellationReceipt: string | null; cancellationRequestedAt: string | null;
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
      k.requested_at AS cancellationRequestedAt,x.id AS cancellationReceipt,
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
    LEFT JOIN postgresql_cancellation_requests k ON k.tenant_id=q.tenant_id AND k.request_id=q.id
    LEFT JOIN evidence_receipts x ON x.tenant_id=q.tenant_id AND x.id='pg-cancel-'||c.intent_id
    WHERE q.tenant_id=? AND q.delegation_id=? AND q.audience=? AND q.public_hex=? AND q.contract_id=?
      AND q.id=? AND (? IS NULL OR c.intent_id=?)
      AND ((k.request_id IS NULL AND x.id IS NULL) OR (
        k.intent_id=c.intent_id AND x.contract_id=q.contract_id AND x.release_id=q.release_id
        AND x.created_by=k.requested_by AND x.created_at=k.requested_at
        AND json_extract(x.payload,'$.schemaVersion')='0.1' AND json_extract(x.payload,'$.id')=x.id
        AND json_extract(x.payload,'$.tenantId')=q.tenant_id AND json_extract(x.payload,'$.intentId')=c.intent_id
        AND json_extract(x.payload,'$.contractId')=q.contract_id AND json_extract(x.payload,'$.semanticReleaseId')=q.release_id
        AND json_extract(x.payload,'$.outcome')='pending' AND json_extract(x.payload,'$.recordedAt')=k.requested_at
        AND json_extract(x.payload,'$.reason')='postgresql_cancellation_requested'
        AND (SELECT count(*)=1 AND max(e.actor=x.created_by AND e.recorded_at=x.created_at)
          FROM control_object_events e WHERE e.tenant_id=x.tenant_id AND e.object_kind='receipt' AND e.object_id=x.id)))
      AND (o.intent_id IS NULL OR r.id IS NOT NULL)
      AND (f.intent_id IS NULL OR (t.id IS NOT NULL AND o.outcome IS NOT 'succeeded'))`)
    .bind(access.tenantId, scope.delegation_id, scope.audience, scope.public_hex, scope.contract_id,
      requestId, intentId, intentId).first<Observation>();
  if (!row || (row.cancellationReceipt !== null && (row.reserved || !isControlTimestamp(row.cancellationRequestedAt)))) {
    throw new PostgresControlDenied();
  }
  return {
    requestId: row.requestId, intentId: row.intentId, claim: "confirmed" as const, outcome: row.outcome,
    dispatch: row.outcome === "observation-required" ? "unknown" as const : "acknowledged" as const,
    // Even a later terminal failure does not establish that this request stopped the query.
    cancellationRequestedAt: row.cancellationRequestedAt, cancellationConfirmed: false as const,
    receiptIds: [row.pendingReceipt, row.observationReceipt, row.failureReceipt, row.cancellationReceipt].filter(id => id !== null),
    lastDecision: row.lastDecision, delivery: row.reserved ? "unconfirmed" as const : "not-released" as const,
    monetaryCost: "unpriced" as const,
  };
}
