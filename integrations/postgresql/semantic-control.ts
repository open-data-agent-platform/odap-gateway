import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { exactFields } from "../../lib/control-command-request";
import type { ControlAccess } from "../../lib/control-storage";
import { postgresAgentBinding, type PostgresAgentProof } from "../../lib/postgresql-agent";
import { PostgresControlDenied, previewPostgresRead, type PostgresControlRead } from "../../lib/postgresql-control";

// Internal host-only records. The release and signed agent challenge keep their original formats.
export type SemanticReview = {
  unit: string; grain: string; zone: string; rule: string; dependencyRevision: string;
  deploymentRef: string; evidenceRef: string; purpose: string; recipient: string;
};
export type SemanticRequest = {
  tenantId: string; principalId: string; agentId: string; contractId: string; releaseId: string;
  bindingDigest: string; purpose: string; recipient: string; action: unknown;
};
const fields = ["unit", "grain", "zone", "rule", "dependencyRevision", "deploymentRef", "evidenceRef", "purpose", "recipient"];

// A review is deliberately specific to one action window. A new approval must follow registration.
export async function registerSemanticReview(access: ControlAccess, releaseId: string, definitionDigest: string,
  action: unknown, review: SemanticReview) {
  if (!exactFields(review, fields) || !Object.values(review).every(v =>
    typeof v === "string" && /^[a-zA-Z0-9_.:/-]{1,160}$/.test(v))) throw new PostgresControlDenied();
  const terms = { ...review };
  const { row, compiled, actionJson } = await previewPostgresRead(access, releaseId, action);
  if (row.owner_id !== access.principalId || terms.dependencyRevision !== row.id || compiled.definitionDigest !== definitionDigest ||
      row.definition_digest !== definitionDigest) throw new PostgresControlDenied();
  const payload = canonicalControlJson({ ...terms, version: 1, tenantId: access.tenantId, releaseId,
    sourceRevision: row.id, target: row.target, reviewer: access.principalId, definitionDigest,
    budgetId: row.budget_id, actionDigest: compiled.actionDigest, parameters: JSON.parse(actionJson).parameters });
  const bindingDigest = await sha256Text(payload);
  const added = await access.db.prepare(`INSERT INTO pg_semantic_bindings
    (tenant_id,target,release_id,definition_digest,owner_id,binding_digest,payload,observation_id)
    SELECT r.tenant_id,r.target,r.release_id,r.definition_digest,r.owner_id,?,?,d.id
    FROM postgresql_available_releases r JOIN control_memberships m
      ON m.tenant_id=r.tenant_id AND m.principal_id=r.owner_id AND m.active=1 AND m.role='owner'
    JOIN pg_semantic_latest d ON d.tenant_id=r.tenant_id AND d.target=r.target AND d.source_id=r.id
      AND d.deployment_ref=? AND d.retired=0 AND d.fresh=1
    WHERE r.tenant_id=? AND r.release_id=? AND r.owner_id=? AND r.definition_digest=? AND r.id=?
    RETURNING generation`).bind(bindingDigest, payload, terms.deploymentRef, access.tenantId, releaseId, access.principalId,
      definitionDigest, row.id).first();
  if (!added) throw new PostgresControlDenied();
  return bindingDigest;
}

// Denial diagnostics only. The native claimable view excludes exhausted budgets,
// so count immutable attempts in the refusal write, never as a path to a claim.
const exhausted = `EXISTS(
  SELECT 1 FROM postgresql_agent_scopes s
  JOIN postgresql_current_requests r ON r.tenant_id=s.tenant_id AND r.id=s.id
  JOIN contract_lifecycle l ON l.tenant_id=s.tenant_id AND l.contract_id=s.contract_id AND l.state='authorized'
  JOIN pg_semantic_pins p ON p.tenant_id=s.tenant_id AND p.request_id=s.id
  JOIN pg_semantic_bindings b ON b.generation=p.generation AND b.tenant_id=r.tenant_id
    AND b.release_id=r.release_id AND b.owner_id=r.owner_id AND b.target=r.target
  JOIN pg_semantic_deployment_status d ON d.generation=b.generation AND d.status='CURRENT'
  JOIN postgresql_read_budgets a ON a.tenant_id=s.tenant_id AND a.id=s.budget_id
  WHERE s.tenant_id=? AND s.id=? AND s.requester_id=? AND s.delegation_id=? AND s.public_hex=?
    AND b.binding_digest=? AND json_extract(b.payload,'$.purpose')=? AND json_extract(b.payload,'$.recipient')=?
    AND NOT EXISTS(SELECT 1 FROM postgresql_read_stops t WHERE t.tenant_id=s.tenant_id AND t.request_id=s.id)
    AND NOT EXISTS(SELECT 1 FROM pg_semantic_bindings n
      WHERE n.tenant_id=b.tenant_id AND n.target=b.target AND n.generation>b.generation)
    AND (SELECT count(*) FROM postgresql_read_claims c
      WHERE c.tenant_id=a.tenant_id AND c.budget_id=a.id)>=a.limit_attempts)`;

type RequestScope = Pick<PostgresControlRead, "tenant_id" | "requester_id" | "agent_id" | "contract_id" |
  "release_id" | "action_json" | "delegation_id" | "public_hex">;

function budgetArgs(access: ControlAccess, id: string, scope: RequestScope | null, request?: SemanticRequest) {
  return [access.tenantId, id, access.principalId, scope?.delegation_id ?? null, scope?.public_hex ?? null,
    request?.bindingDigest ?? null, request?.purpose ?? null, request?.recipient ?? null];
}

// Only a trusted request reference selects the audit row; never record the caller's proposed identifiers.
export async function recordUnavailable(access: ControlAccess, requestId: string,
  attempt?: { proof: PostgresAgentProof; request: SemanticRequest }) {
  let scope: RequestScope | null = null;
  if (attempt) {
    const candidate = await access.db.prepare(`SELECT * FROM postgresql_agent_scopes
      WHERE tenant_id=? AND id=? AND requester_id=?`).bind(access.tenantId, requestId, access.principalId).first<RequestScope>();
    if (candidate && !mismatch(candidate, attempt.request)) {
      try {
        postgresAgentBinding(access, candidate, attempt.proof);
        scope = candidate;
      } catch { /* No budget diagnosis without the original execute proof. */ }
    }
  }
  await access.db.prepare(`INSERT INTO pg_semantic_decisions(tenant_id,request_id,stage,reason)
    SELECT q.tenant_id,q.id,'preflight',CASE
      WHEN EXISTS(SELECT 1 FROM postgresql_read_claims c WHERE c.tenant_id=q.tenant_id AND c.request_id=q.id)
        THEN 'ALREADY_CLAIMED'
      WHEN EXISTS(SELECT 1 FROM postgresql_agent_delegations d WHERE d.tenant_id=q.tenant_id AND d.request_id=q.id
        AND d.revoked_at IS NOT NULL) THEN 'DELEGATION_REVOKED'
      WHEN EXISTS(SELECT 1 FROM pg_semantic_pins p JOIN pg_semantic_deployment_status s ON s.generation=p.generation
        WHERE p.tenant_id=q.tenant_id AND p.request_id=q.id AND s.status='REAPPROVAL_REQUIRED') THEN 'REAPPROVAL_REQUIRED'
      WHEN ${exhausted} THEN 'ATTEMPT_BUDGET_EXHAUSTED'
      ELSE 'AUTHORITY_UNAVAILABLE' END
    FROM postgresql_read_requests q WHERE q.tenant_id=? AND q.id=? AND q.requester_id=?`)
    .bind(...budgetArgs(access, requestId, scope, scope ? attempt?.request : undefined),
      access.tenantId, requestId, access.principalId).run();
}

export function mismatch(row: RequestScope, request: SemanticRequest) {
  if (!exactFields(request, ["tenantId", "principalId", "agentId", "contractId", "releaseId", "bindingDigest",
    "purpose", "recipient", "action"])) return "INVALID_REQUEST";
  if (request.tenantId !== row.tenant_id) return "TENANT_CHANGED";
  if (request.principalId !== row.requester_id) return "PRINCIPAL_CHANGED";
  if (request.agentId !== row.agent_id) return "AGENT_CHANGED";
  if (request.contractId !== row.contract_id || request.releaseId !== row.release_id) return "GRANT_CHANGED";
  try { if (canonicalControlJson(request.action) !== row.action_json) return "PARAMETERS_CHANGED"; }
  catch { return "INVALID_REQUEST"; }
  if (![request.bindingDigest, request.purpose, request.recipient].every(v =>
    typeof v === "string" && v.length > 0 && v.length <= 160)) return "INVALID_REQUEST";
  return null;
}

// The same checks run before connection resolution and in the single write that fires the native claim.
// A refused claim has no intent, even when the host already allocated a candidate ID.
export async function decideSemanticRead(access: ControlAccess, row: PostgresControlRead, proof: PostgresAgentProof,
  request: SemanticRequest, intentId: string | null, deployment: string | null = null) {
  const agent = postgresAgentBinding(access, row, proof);
  if (!agent.delegationId) throw new PostgresControlDenied();
  const failure = mismatch(row, request);
  const accepted = intentId === null ? "CHECKED" : "CLAIMED";
  const decision = access.db.prepare(`WITH decision AS (
    SELECT CASE
      WHEN ? IS NOT NULL THEN ?
      WHEN EXISTS(SELECT 1 FROM postgresql_read_claims WHERE tenant_id=? AND request_id=?) THEN 'ALREADY_CLAIMED'
      WHEN NOT EXISTS(SELECT 1 FROM pg_semantic_pins WHERE tenant_id=? AND request_id=?) THEN 'BINDING_MISSING'
      WHEN EXISTS(SELECT 1 FROM pg_semantic_pins p JOIN pg_semantic_deployment_status s ON s.generation=p.generation
        WHERE p.tenant_id=? AND p.request_id=? AND s.status='REAPPROVAL_REQUIRED') THEN 'REAPPROVAL_REQUIRED'
      WHEN EXISTS(SELECT 1 FROM pg_semantic_pins p JOIN pg_semantic_deployment_status s ON s.generation=p.generation
        WHERE p.tenant_id=? AND p.request_id=? AND s.status='DEPLOYMENT_UNVERIFIED') THEN 'DEPLOYMENT_UNVERIFIED'
      WHEN EXISTS(SELECT 1 FROM pg_semantic_pins p JOIN pg_semantic_bindings b ON b.generation=p.generation
        JOIN pg_semantic_bindings n ON n.tenant_id=b.tenant_id AND n.target=b.target AND n.generation>b.generation
        WHERE p.tenant_id=? AND p.request_id=?) THEN 'BINDING_SUPERSEDED'
      WHEN NOT EXISTS(SELECT 1 FROM pg_semantic_current q
        WHERE q.tenant_id=? AND q.id=? AND q.requester_id=? AND q.contract_id=? AND q.release_id=?
          AND q.source_id=? AND q.connection_digest=? AND q.definition_digest=? AND q.action_json=?
          AND q.action_digest=? AND q.statement_digest=? AND q.delegation_id=? AND q.public_hex=?
          AND q.agent_id=? AND q.binding_digest=? AND json_extract(q.binding_json,'$.purpose')=?
          AND json_extract(q.binding_json,'$.recipient')=?
          AND (? IS NULL OR json_extract(q.binding_json,'$.deploymentRef')=?))
        THEN CASE WHEN ${exhausted} THEN 'ATTEMPT_BUDGET_EXHAUSTED' ELSE 'BINDING_OR_AUTHORITY_CHANGED' END
      ELSE ? END AS reason
  ) INSERT INTO pg_semantic_decisions(tenant_id,request_id,stage,reason,intent_id)
    SELECT ?,?,?,reason,CASE WHEN reason='CLAIMED' THEN ? END FROM decision RETURNING reason`)
    .bind(failure, failure, access.tenantId, row.id, access.tenantId, row.id, access.tenantId, row.id,
      access.tenantId, row.id, access.tenantId, row.id,
      access.tenantId, row.id, access.principalId, row.contract_id, row.release_id, row.source_id,
      row.connection_digest, row.definition_digest, row.action_json, row.action_digest, row.statement_digest,
      agent.delegationId, agent.publicHex, row.agent_id, failure ? null : request.bindingDigest,
      failure ? null : request.purpose, failure ? null : request.recipient, intentId, deployment,
      ...budgetArgs(access, row.id, row, failure ? undefined : request), accepted,
      access.tenantId, row.id, intentId === null ? "preflight" : "claim", intentId);
  if (intentId === null || failure) {
    const reason = await decision.first<string>("reason");
    if (!reason) throw new PostgresControlDenied();
    return reason;
  }
  const drift = deploymentDrift(access, row, request.bindingDigest, deployment);
  if (!access.db.batch) throw new PostgresControlDenied();
  const [change, result] = await access.db.batch([drift, decision]);
  if (!change.success || !result.success || !result.results?.[0]?.reason) throw new PostgresControlDenied();
  return result.results[0].reason;
}

export function deploymentDrift(access: ControlAccess, row: PostgresControlRead, bindingDigest: string, deployment: string | null) {
  // Persist a live mismatch in the same write transaction as the refusal.
  // An intervening pause or exhausted budget must not hide confirmed drift.
  // A matching claim cannot silently clear another worker's pause.
  return access.db.prepare(`INSERT INTO pg_semantic_deployments(tenant_id,target,source_id,deployment_ref)
    SELECT b.tenant_id,b.target,s.id,? FROM pg_semantic_pins p
    JOIN pg_semantic_bindings b ON b.generation=p.generation AND b.tenant_id=p.tenant_id
    JOIN postgresql_current_sources s ON s.tenant_id=b.tenant_id AND s.target=b.target
      AND s.id=json_extract(b.payload,'$.sourceRevision')
    WHERE p.tenant_id=? AND p.request_id=? AND b.binding_digest=? AND s.id=?
      AND json_extract(b.payload,'$.deploymentRef') IS NOT ?
      AND NOT EXISTS(SELECT 1 FROM pg_semantic_bindings n
        WHERE n.tenant_id=b.tenant_id AND n.target=b.target AND n.generation>b.generation)`)
    .bind(deployment, access.tenantId, row.id, bindingDigest, row.source_id, deployment);
}
