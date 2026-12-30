import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import type { ControlAccess } from "../../lib/control-storage";
import { parseMetadataJson } from "../../lib/metadata-json";
import { exportPostgresEvidence } from "../../lib/postgresql-evidence-export";
import type { DisclosureDecision } from "./disclosure";

const profile = "odap.gateway.local.postgresql-semantic-review.v1";
const required = ["request", "release", "contract", "intent", "definition", "action", "binding",
  "deployment", "evidence", "pendingReceipt"];
const optional = ["observationReceipt", "failureReceipt", "cancellationReceipt", "decisionRef", "reservationRef"];
const fields = [...required, ...optional, "profile", "claim", "dispatch", "outcome", "lastDecision", "delivery", "monetaryCost"];
const digest = (v: unknown) => typeof v === "string" && /^sha256:[a-f0-9]{64}$/.test(v);
const reject = (...gaps: string[]) => ({ consistent: false as const, gaps });

// The pin must come from a separate trusted channel. Never echo unknown input.
export async function verifySemanticReviewPacket(json: string, expectedDigest: string) {
  if (!digest(expectedDigest)) return reject("expectedDigest");
  let packet: unknown;
  try { packet = parseMetadataJson(json, 8192, 2); } catch { return reject("format"); }
  if (!packet || typeof packet !== "object" || Array.isArray(packet)) return reject("format");
  const p = packet as Record<string, unknown>;
  const missing = fields.filter(k => !Object.hasOwn(p, k));
  if (missing.length) return reject(...missing);
  if (Object.keys(p).length !== fields.length || p.profile !== profile) return reject("format");
  const invalid = [...required, ...optional.filter(k => p[k] !== null)].filter(k => !digest(p[k]));
  if (invalid.length) return reject(...invalid);
  const { claim, monetaryCost, dispatch, outcome, lastDecision, delivery } = p;
  if (claim !== "confirmed" || monetaryCost !== "unpriced" ||
      (outcome !== "observation-required" && outcome !== "failed" && outcome !== "succeeded") ||
      dispatch !== (outcome === "observation-required" ? "unknown" : "acknowledged") ||
      (lastDecision !== null && lastDecision !== "authorized" && lastDecision !== "denied" && lastDecision !== "unconfirmed") ||
      (delivery !== "unconfirmed" && delivery !== "not-released")) return reject("state");
  if (outcome === "succeeded" && !p.observationReceipt) return reject("observationReceipt");
  if ((outcome === "failed") !== !!p.failureReceipt) return reject("failureReceipt");
  if ((lastDecision !== null) !== !!p.decisionRef) return reject("decisionRef");
  if ((delivery === "unconfirmed") !== !!p.reservationRef) return reject("reservationRef");
  if ((delivery === "unconfirmed" && (outcome !== "succeeded" || lastDecision === null)) ||
      (delivery === "not-released" && lastDecision !== null && lastDecision !== "denied") ||
      (delivery === "unconfirmed" && (lastDecision === "authorized") !== (p.decisionRef === p.reservationRef)))
    return reject("delivery");
  if (canonicalControlJson(p) !== json) return reject("format");
  if (await sha256Text(json) !== expectedDigest) return reject("digest");
  return { consistent: true as const, issuerAuthenticated: false as const, providerVerified: false as const,
    authorizationGranted: false as const, claim, dispatch, outcome, lastDecision, delivery, monetaryCost };
}

type Snapshot = {
  payload: string; binding: string; deployment: string; lastDecision: DisclosureDecision | null;
  decisionEvent: string | null; reservationEvent: string | null;
};

// Historical snapshot of a committed claim only. Never consult a provider, fetch
// a result or substitute today's binding for the generation pinned at approval.
export async function exportSemanticReviewPacket(access: ControlAccess, requestId: string) {
  const scope = { ...access };
  const evidence = await exportPostgresEvidence(scope, requestId);
  const raw = JSON.parse(evidence.json);
  // The verified source records are append-only. Recheck membership and the
  // receipt set in the same snapshot as the delivery log, or fail for a retry.
  const row = await scope.db.prepare(`SELECT b.payload,b.binding_digest AS binding,d.deployment_ref AS deployment,
      l.decision AS lastDecision,
      CASE WHEN l.id IS NOT NULL THEN json_array(l.id,l.channel,l.decision,l.at) END AS decisionEvent,
      CASE WHEN r.id IS NOT NULL THEN json_array(r.id,r.channel,r.decision,r.at) END AS reservationEvent
    FROM pg_semantic_decisions a
    JOIN pg_semantic_pins p ON p.tenant_id=a.tenant_id AND p.request_id=a.request_id
    JOIN pg_semantic_bindings b ON b.tenant_id=p.tenant_id AND b.generation=p.generation
    JOIN control_memberships m ON m.tenant_id=b.tenant_id AND m.principal_id=b.owner_id AND m.role='owner' AND m.active=1
    JOIN postgresql_read_approvals v ON v.tenant_id=p.tenant_id AND v.request_id=p.request_id AND v.approved_by=b.owner_id
    JOIN pg_semantic_deployments d ON d.tenant_id=b.tenant_id AND d.id=b.observation_id AND d.target=b.target
      AND d.source_id=json_extract(b.payload,'$.sourceRevision') AND d.deployment_ref=json_extract(b.payload,'$.deploymentRef')
    LEFT JOIN pg_semantic_disclosures l ON l.id=(SELECT max(id) FROM pg_semantic_disclosures
      WHERE tenant_id=a.tenant_id AND intent_id=a.intent_id)
    LEFT JOIN pg_semantic_disclosures r ON r.tenant_id=a.tenant_id AND r.intent_id=a.intent_id AND r.decision='authorized'
    WHERE a.tenant_id=? AND a.request_id=? AND a.intent_id=? AND a.stage='claim' AND a.reason='CLAIMED'
      AND m.principal_id=? AND v.contract_id=? AND b.release_id=? AND d.source_id=? AND b.target=?
      AND b.definition_digest=? AND b.definition_digest=json_extract(b.payload,'$.definitionDigest')
      AND json_extract(b.payload,'$.actionDigest')=? AND json_extract(b.payload,'$.releaseId')=b.release_id
      AND json_extract(b.payload,'$.tenantId')=b.tenant_id AND json_extract(b.payload,'$.reviewer')=b.owner_id
      AND (SELECT count(*) FROM evidence_receipts e WHERE e.tenant_id=a.tenant_id AND e.id IN
        ('pg-pending-'||a.intent_id,'pg-observed-'||a.intent_id,'pg-failed-'||a.intent_id,'pg-cancel-'||a.intent_id))=?`)
    .bind(scope.tenantId, requestId, raw.intentId, scope.principalId, raw.contract.id, raw.release.id,
      raw.source.id, raw.source.target, raw.release.definitionDigest, raw.contract.actionDigest, raw.receipts.length)
    .first<Snapshot>();
  if (!row || await sha256Text(row.payload) !== row.binding) throw new Error("Semantic evidence unavailable");
  const ref = (kind: string, value: unknown) => sha256Text(canonicalControlJson([profile, scope.tenantId, raw.intentId, kind, value]));
  const receipt = (kind: string) => {
    const record = raw.receipts.find((v: { id: string }) => v.id === "pg-" + kind + "-" + raw.intentId);
    return record ? ref("receipt", record) : null;
  };
  const outcome = raw.failure ? "failed" : raw.observation?.outcome ?? "observation-required";
  const json = canonicalControlJson({
    profile, request: await ref("request", requestId), release: await ref("release", raw.release.id),
    contract: await ref("contract", raw.contract.id), intent: await ref("intent", raw.intentId),
    definition: raw.release.definitionDigest, action: raw.contract.actionDigest, binding: row.binding,
    deployment: row.deployment, evidence: evidence.digest, pendingReceipt: await receipt("pending"),
    observationReceipt: await receipt("observed"), failureReceipt: await receipt("failed"),
    cancellationReceipt: await receipt("cancel"), claim: "confirmed", outcome, monetaryCost: "unpriced",
    dispatch: outcome === "observation-required" ? "unknown" : "acknowledged", lastDecision: row.lastDecision,
    decisionRef: row.decisionEvent && await ref("disclosure", row.decisionEvent),
    reservationRef: row.reservationEvent && await ref("disclosure", row.reservationEvent),
    delivery: row.reservationEvent ? "unconfirmed" : "not-released",
  });
  const pin = await sha256Text(json);
  if (!(await verifySemanticReviewPacket(json, pin)).consistent) throw new Error("Semantic evidence unavailable");
  return { json, digest: pin };
}
