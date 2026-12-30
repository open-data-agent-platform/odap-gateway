import { canonicalControlJson, isApprovalContract, isControlTimestamp, isSemanticRelease, sha256Text } from "../../lib/control-objects";
import { routeId } from "../../lib/control-command-request";
import type { ControlAccess } from "../../lib/control-storage";
import { compilePostgresMetric } from "../../lib/postgresql-metric-compiler";
import { decisionRef, refusalProfile as profile, verifySemanticRefusalPacket } from "./semantic-packet-verifier";

type Snapshot = {
  eventId: number; stage: string; reason: string; at: string; release: string; contract: string;
  source: string; definition: string; action: string; statement: string;
  generation: number | null; payload: string | null; binding: string | null; deployment: string | null;
};

function unavailable(): never { throw new Error("Semantic refusal evidence unavailable"); }

// Select the latest event BEFORE testing its disposition. Never fall back to an
// earlier denial after a later check, successful claim or losing duplicate.
export async function exportSemanticRefusalPacket(access: ControlAccess, requestId: string) {
  const { db, tenantId, principalId } = access;
  if (typeof requestId !== "string" || !routeId.test(requestId)) unavailable();
  const row = await db.prepare(`SELECT d.id AS eventId,d.stage,d.reason,d.at,r.payload AS release,c.payload AS contract,
      s.source_json AS source,v.definition_json AS definition,q.action_json AS action,q.statement_digest AS statement,
      p.generation,b.payload,b.binding_digest AS binding,o.deployment_ref AS deployment
    FROM postgresql_read_requests q
    JOIN postgresql_source_versions s ON s.tenant_id=q.tenant_id AND s.id=q.source_id
    JOIN control_memberships m ON m.tenant_id=s.tenant_id AND m.principal_id=s.owner_id AND m.role='owner' AND m.active=1
    JOIN semantic_releases r ON r.tenant_id=q.tenant_id AND r.id=q.release_id
      AND json_extract(r.payload,'$.owner')=s.owner_id AND json_extract(r.payload,'$.sourceRevision')=s.id
    JOIN semantic_release_promotions t ON t.tenant_id=r.tenant_id AND t.release_id=r.id
    JOIN semantic_candidate_revisions v ON v.tenant_id=t.tenant_id AND v.id=t.revision_id AND v.owner_id=s.owner_id
      AND v.definition_digest=json_extract(r.payload,'$.definitionDigest') AND json_extract(v.definition_json,'$.target')=s.target
    JOIN postgresql_read_approvals a ON a.tenant_id=q.tenant_id AND a.request_id=q.id AND a.approved_by=s.owner_id
    JOIN postgresql_agent_delegations g ON g.tenant_id=a.tenant_id AND g.request_id=q.id AND g.id=a.delegation_id
      AND g.requester_id=q.requester_id
    JOIN approval_contracts c ON c.tenant_id=q.tenant_id AND c.id=a.contract_id AND c.release_id=q.release_id
      AND c.created_by=s.owner_id AND json_extract(c.payload,'$.principalId')=q.requester_id
      AND json_extract(c.payload,'$.agentId')=g.agent_id AND json_extract(c.payload,'$.target')=s.target
      AND json_extract(c.payload,'$.actionDigest')=q.action_digest
    JOIN contract_lifecycle l ON l.tenant_id=c.tenant_id AND l.contract_id=c.id AND l.state<>'consumed'
    JOIN pg_semantic_decisions d ON d.id=(SELECT max(id) FROM pg_semantic_decisions
      WHERE tenant_id=q.tenant_id AND request_id=q.id)
    LEFT JOIN pg_semantic_pins p ON p.tenant_id=q.tenant_id AND p.request_id=q.id
    LEFT JOIN pg_semantic_bindings b ON b.tenant_id=q.tenant_id AND b.generation=p.generation
      AND b.target=s.target AND b.owner_id=s.owner_id AND b.release_id=r.id AND b.definition_digest=v.definition_digest
      AND json_extract(b.payload,'$.actionDigest')=q.action_digest AND json_extract(b.payload,'$.sourceRevision')=s.id
      AND json_extract(b.payload,'$.definitionDigest')=v.definition_digest AND json_extract(b.payload,'$.target')=s.target
      AND json_extract(b.payload,'$.releaseId')=r.id AND json_extract(b.payload,'$.tenantId')=q.tenant_id
      AND json_extract(b.payload,'$.reviewer')=s.owner_id
    LEFT JOIN pg_semantic_deployments o ON o.tenant_id=q.tenant_id AND o.id=b.observation_id
      AND o.source_id=s.id AND o.target=s.target AND o.deployment_ref=json_extract(b.payload,'$.deploymentRef')
    WHERE q.tenant_id=? AND q.id=? AND m.principal_id=? AND d.intent_id IS NULL AND d.at>=c.created_at
      AND NOT EXISTS(SELECT 1 FROM postgresql_read_claims WHERE tenant_id=q.tenant_id AND request_id=q.id)
      AND NOT EXISTS(SELECT 1 FROM execution_intents WHERE tenant_id=q.tenant_id AND contract_id=c.id)`)
    .bind(tenantId, requestId, principalId).first<Snapshot>();
  if (!row || !Number.isSafeInteger(row.eventId) || !isControlTimestamp(row.at) ||
      (row.generation === null) !== (row.reason === "BINDING_MISSING") ||
      (row.generation !== null && (!row.payload || await sha256Text(row.payload) !== row.binding))) unavailable();
  try {
    const release: unknown = JSON.parse(row.release), contract: unknown = JSON.parse(row.contract);
    if (!isSemanticRelease(release) || !isApprovalContract(contract) || contract.state !== "authorized" ||
        contract.authority.mode !== "human" || contract.authority.reference !== requestId ||
        contract.sourceRevision !== release.sourceRevision || contract.policyRevision !== release.sourceRevision ||
        contract.reservationId !== contract.id) unavailable();
    const compiled = await compilePostgresMetric(release, row.definition, row.action, JSON.parse(row.source));
    if (compiled.actionDigest !== contract.actionDigest || compiled.statementDigest !== row.statement) unavailable();
    const ref = (kind: string, data: unknown) => sha256Text(canonicalControlJson([profile, tenantId, requestId, kind, data]));
    const packet = {
      profile, request: await ref("request", requestId), release: await ref("release", release),
      contract: await ref("contract", contract), definition: release.definitionDigest, action: contract.actionDigest,
      statement: row.statement, binding: row.binding, reviewedDeployment: row.deployment,
      eventRef: await ref("event", [row.eventId, row.stage, row.reason, row.at]),
      stage: row.stage, reason: row.reason, claim: "absent-at-snapshot",
      dispatch: "unknown", outcome: "unknown", delivery: "unknown", monetaryCost: "unpriced",
    };
    const json = canonicalControlJson({ ...packet, decisionRef: await decisionRef(packet) });
    const pin = await sha256Text(json);
    if (!(await verifySemanticRefusalPacket(json, pin)).consistent) unavailable();
    return { json, digest: pin };
  } catch { unavailable(); }
}
