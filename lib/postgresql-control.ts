import { canonicalControlJson, isControlTimestamp, isSemanticRelease, sha256Text, type ApprovalContract } from "./control-objects";
import type { ControlAccess } from "./control-storage";
import type { D1Result } from "./d1";
import { compilePostgresMetric, type PostgresSource } from "./postgresql-metric-compiler";
import { exactFields, routeId } from "./control-command-request";
import { promoteSemanticRevision, retireSemanticRelease, withdrawSemanticApproval } from "./semantic-candidate-storage";
import { readSemanticReview } from "./semantic-review";
import { postgresAgentAudience, postgresAgentBinding, type PostgresAgentProof } from "./postgresql-agent";
import { exportPostgresEvidence } from "./postgresql-evidence-export";
import { exportPostgresDenialEvidence } from "./postgresql-denial-evidence-export";
import { postgresDenialAttempt } from "./postgresql-denial-evidence";
import { recordPostgresMissingRelease } from "./postgresql-preapproval-denial";

export class PostgresControlDenied extends Error {
  constructor() { super("PostgreSQL control operation unavailable"); }
}
export function postgresControlId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !routeId.test(value)) throw new PostgresControlDenied();
}
const label = (v: unknown, max = 1024): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max && v.trim() === v && !v.includes("\0");
function required<T>(v: T | null): T { if (!v) throw new PostgresControlDenied(); return v; }

export type PostgresControlRead = {
  tenant_id: string; target: string; expires_at: string;
  delegation_id: string | null; agent_id: string | null; key_id: string | null; audience: string | null; public_hex: string | null;
  id: string; source_id: string; release_id: string; requester_id: string; owner_id: string;
  connection_ref: string; connection_digest: string; source_json: string; role_name: string; budget_id: string;
  release_json: string; definition_json: string; definition_digest: string;
  action_json: string; action_digest: string; statement_digest: string; contract_id: string;
};

// Trusted catalog rows contain no passwords. The authenticated caller cannot register sources.
export async function readPostgresSource(access: ControlAccess, sourceId: string) {
  postgresControlId(sourceId);
  return required(await access.db.prepare(`SELECT s.* FROM postgresql_current_sources s
    JOIN control_memberships m ON m.tenant_id=s.tenant_id AND m.principal_id=? AND m.active=1
    WHERE s.tenant_id=? AND s.id=?`).bind(access.principalId, access.tenantId, sourceId)
    .first<{ id: string; target: string; owner_id: string; source_json: string }>());
}

export async function proposePostgresRevision(access: ControlAccess, input: {
  revisionId: string; provenanceRef: string; definition: unknown;
}) {
  postgresControlId(input.revisionId);
  if (!label(input.provenanceRef)) throw new PostgresControlDenied();
  const json = canonicalControlJson(input.definition);
  if (json.length > 32768) throw new PostgresControlDenied();
  const d = JSON.parse(json);
  const source = await readPostgresSource(access, d.sourceRevision);
  const digest = await sha256Text(json);
  const parameters = Object.fromEntries(Object.keys(d.filters ?? {}).map(name => [name, null]));
  await compilePostgresMetric({ schemaVersion: "0.1", id: input.revisionId, tenantId: access.tenantId,
    sourceRevision: source.id, owner: source.owner_id, state: "released", definitionDigest: digest }, json,
  canonicalControlJson({ profile: "odap.metric-read.v1", target: source.target, metricId: d.metricId, parameters }),
  JSON.parse(source.source_json));
  required(await access.db.prepare(`INSERT INTO semantic_candidate_revisions
    (tenant_id,id,definition_json,definition_digest,owner_id,provenance_ref,proposed_by)
    SELECT s.tenant_id,?,?,?,s.owner_id,?,m.principal_id FROM postgresql_current_sources s
    JOIN control_memberships m ON m.tenant_id=s.tenant_id AND m.principal_id=? AND m.active=1 AND m.role IN ('owner','reviewer')
    WHERE s.tenant_id=? AND s.id=? AND s.owner_id=? AND s.source_json=?
    RETURNING id`).bind(input.revisionId, json, digest, input.provenanceRef, access.principalId,
    access.tenantId, source.id, source.owner_id, source.source_json).first());
  return { revisionId: input.revisionId, definitionDigest: digest };
}

export async function reviewPostgresRevision(access: ControlAccess, revisionId: string) {
  postgresControlId(revisionId);
  const row = required(await access.db.prepare(`SELECT r.definition_json,r.definition_digest,r.owner_id,r.provenance_ref
    FROM semantic_candidate_revisions r JOIN postgresql_current_sources s
      ON s.tenant_id=r.tenant_id AND s.id=json_extract(r.definition_json,'$.sourceRevision') AND s.owner_id=r.owner_id
    JOIN control_memberships m ON m.tenant_id=r.tenant_id AND m.principal_id=? AND m.active=1 AND m.role IN ('owner','reviewer')
    WHERE r.tenant_id=? AND r.id=? AND json_extract(r.definition_json,'$.profile')='odap.postgresql-metric.v1'`)
    .bind(access.principalId, access.tenantId, revisionId)
    .first<{ definition_json: string; definition_digest: string; owner_id: string; provenance_ref: string }>());
  if (canonicalControlJson(JSON.parse(row.definition_json)) !== row.definition_json ||
      await sha256Text(row.definition_json) !== row.definition_digest) throw new PostgresControlDenied();
  return row;
}

export async function validatePostgresRevision(access: ControlAccess, input: {
  revisionId: string; reviewedDigest: string; evidenceRef: string;
}) {
  if (!label(input.evidenceRef)) throw new PostgresControlDenied();
  const r = await reviewPostgresRevision(access, input.revisionId);
  if (r.definition_digest !== input.reviewedDigest || r.owner_id !== access.principalId) throw new PostgresControlDenied();
  required(await access.db.prepare(`INSERT INTO semantic_candidate_validations
    (tenant_id,revision_id,definition_digest,validated_by,evidence_ref)
    SELECT s.tenant_id,?,?,s.owner_id,? FROM postgresql_current_sources s
    WHERE s.tenant_id=? AND s.id=? AND s.owner_id=? RETURNING revision_id`)
    .bind(input.revisionId, r.definition_digest, input.evidenceRef, access.tenantId,
      JSON.parse(r.definition_json).sourceRevision, access.principalId).first());
  return { revisionId: input.revisionId, validated: true };
}

export async function approvePostgresRevision(access: ControlAccess, input: {
  approvalId: string; revisionId: string; reviewedDigest: string; evidenceRef: string;
}) {
  postgresControlId(input.approvalId);
  const r = await reviewPostgresRevision(access, input.revisionId);
  if (r.definition_digest !== input.reviewedDigest || r.owner_id !== access.principalId) throw new PostgresControlDenied();
  required(await access.db.prepare(`INSERT INTO semantic_candidate_approvals(tenant_id,id,revision_id,approved_by)
    SELECT v.tenant_id,?,v.revision_id,v.validated_by FROM semantic_candidate_validations v
    JOIN postgresql_current_sources s ON s.tenant_id=v.tenant_id AND s.id=? AND s.owner_id=v.validated_by
    WHERE v.tenant_id=? AND v.revision_id=? AND v.definition_digest=? AND v.evidence_ref=? AND v.validated_by=? RETURNING id`)
    .bind(input.approvalId, JSON.parse(r.definition_json).sourceRevision, access.tenantId, input.revisionId,
      input.reviewedDigest, input.evidenceRef, access.principalId).first());
  return { approvalId: input.approvalId };
}

// The immutable revision identifies the engine even when its source head has
// expired. The subsequent status read or withdrawal checks current authority.
async function postgresRevisionOwner(access: ControlAccess, revisionId: string) {
  postgresControlId(revisionId);
  const row = required(await access.db.prepare(`SELECT owner_id FROM semantic_candidate_revisions
    WHERE tenant_id=? AND id=? AND json_extract(definition_json,'$.profile')='odap.postgresql-metric.v1'`)
    .bind(access.tenantId, revisionId).first<{ owner_id: string }>());
  return row.owner_id;
}

export async function inspectPostgresRevision(access: ControlAccess, revisionId: string) {
  await postgresRevisionOwner(access, revisionId);
  const review = required(await readSemanticReview(access, revisionId));
  // Historical status is not a live eligibility check. Never forward action hints.
  return {
    tenantId: review.tenantId, revisionId: review.revisionId, metricId: review.metricId,
    definitionDigest: review.definitionDigest, sourceRevision: review.sourceRevision,
    state: review.state, approvalId: review.approvalId, releaseId: review.releaseId,
    validatedAt: review.validatedAt, approvedAt: review.approvedAt, withdrawnAt: review.withdrawnAt,
    publishedAt: review.publishedAt, retiredAt: review.retiredAt,
  };
}

const queuePageSize = 25;
function queueCursor(input: unknown, key: "afterRevisionId" | "afterRequestId" | "beforeAttemptId") {
  if (exactFields(input, [])) return "";
  if (!exactFields(input, [key])) throw new PostgresControlDenied();
  const after = input[key];
  postgresControlId(after);
  return after;
}
function queueRows<T>(result: D1Result<T>, id: keyof T) {
  // In one snapshot, an authorized empty page has a null row; a denied viewer has no row.
  if (!result.success || !result.results?.length) throw new PostgresControlDenied();
  return result.results[0][id] === null ? [] : result.results;
}

async function listPostgresReviewQueue(access: ControlAccess, input: unknown) {
  const after = queueCursor(input, "afterRevisionId");
  const result = await access.db.prepare(`WITH viewer AS (
    SELECT tenant_id,principal_id FROM control_memberships
    WHERE tenant_id=? AND principal_id=? AND active=1 AND role IN ('owner','reviewer')
  ), pending AS (
    SELECT r.id AS revisionId,json_extract(r.definition_json,'$.metricId') AS metricId,r.proposed_at AS proposedAt,
      a.id AS approvalId,(r.owner_id=m.principal_id) AS ownedByMe,(s.id IS NOT NULL) AS sourceCurrent,
      CASE WHEN a.id IS NOT NULL THEN 'approved' WHEN v.revision_id IS NOT NULL THEN 'validated'
        ELSE 'candidate' END AS state
    FROM viewer m JOIN semantic_candidate_revisions r ON r.tenant_id=m.tenant_id
    LEFT JOIN semantic_candidate_validations v ON v.tenant_id=r.tenant_id AND v.revision_id=r.id
    LEFT JOIN semantic_candidate_approvals a ON a.tenant_id=r.tenant_id AND a.revision_id=r.id
    LEFT JOIN semantic_approval_withdrawals w ON w.tenant_id=a.tenant_id AND w.approval_id=a.id
    LEFT JOIN semantic_release_promotions p ON p.tenant_id=a.tenant_id AND p.approval_id=a.id
    LEFT JOIN postgresql_current_sources s ON s.tenant_id=r.tenant_id AND s.owner_id=r.owner_id
      AND s.id=json_extract(r.definition_json,'$.sourceRevision')
    WHERE r.id>? AND json_extract(r.definition_json,'$.profile')='odap.postgresql-metric.v1'
      AND w.approval_id IS NULL AND p.approval_id IS NULL
    ORDER BY r.id LIMIT ?
  )
  SELECT pending.* FROM viewer LEFT JOIN pending ON 1 ORDER BY pending.revisionId`)
    .bind(access.tenantId, access.principalId, after, queuePageSize + 1)
    .all<{ revisionId: string | null; metricId: string; proposedAt: string; approvalId: string | null;
      ownedByMe: number; sourceCurrent: number; state: "candidate" | "validated" | "approved" }>();
  const rows = queueRows(result, "revisionId");
  const revisions = rows.slice(0, queuePageSize).map(row => {
    postgresControlId(row.revisionId);
    if (row.approvalId !== null) postgresControlId(row.approvalId);
    return { revisionId: row.revisionId, metricId: row.metricId.length <= 256 ? row.metricId : null,
      proposedAt: row.proposedAt, approvalId: row.approvalId, state: row.state,
      ownedByMe: row.ownedByMe === 1, sourceCurrent: row.sourceCurrent === 1 };
  });
  return { revisions, nextAfterRevisionId: rows.length > queuePageSize ? revisions[queuePageSize - 1].revisionId : null };
}

export async function withdrawPostgresRevision(access: ControlAccess, input: {
  approvalId: string; revisionId: string; reason: string;
}) {
  postgresControlId(input.approvalId);
  if (!label(input.reason) || await postgresRevisionOwner(access, input.revisionId) !== access.principalId) {
    throw new PostgresControlDenied();
  }
  return withdrawSemanticApproval(access, input);
}

export async function promotePostgresRevision(access: ControlAccess, input: {
  releaseId: string; approvalId: string; revisionId: string;
}) {
  for (const id of Object.values(input)) postgresControlId(id);
  await reviewPostgresRevision(access, input.revisionId);
  return promoteSemanticRevision(access, input);
}

export async function previewPostgresRead(access: ControlAccess, releaseId: string, action: unknown) {
  postgresControlId(releaseId);
  const row = required(await access.db.prepare(`SELECT r.* FROM postgresql_available_releases r
    JOIN control_memberships m ON m.tenant_id=r.tenant_id AND m.principal_id=? AND m.active=1
    WHERE r.tenant_id=? AND r.release_id=?`).bind(access.principalId, access.tenantId, releaseId)
    .first<Omit<PostgresControlRead, "action_json" | "action_digest" | "statement_digest" | "contract_id" | "requester_id" | "source_id">>());
  const release: unknown = JSON.parse(row.release_json);
  if (!isSemanticRelease(release)) throw new PostgresControlDenied();
  const actionJson = canonicalControlJson(action);
  const compiled = await compilePostgresMetric(release, row.definition_json, actionJson, JSON.parse(row.source_json));
  return { row, release, compiled, actionJson };
}

export async function requestPostgresRead(access: ControlAccess, input: { requestId: string; releaseId: string; action: unknown }) {
  postgresControlId(input.requestId);
  postgresControlId(input.releaseId);
  const release = await access.db.prepare("SELECT id FROM semantic_releases WHERE tenant_id=? AND id=?")
    .bind(access.tenantId, input.releaseId).first<{ id: string }>();
  if (!release) {
    // The existing trigger atomically rechecks absence and current membership.
    // All outcomes remain the same opaque refusal, including a failed audit write.
    try { await recordPostgresMissingRelease(access, input.releaseId, input.action); }
    catch { throw new PostgresControlDenied(); }
    throw new PostgresControlDenied();
  }
  const { row, compiled, actionJson } = await previewPostgresRead(access, input.releaseId, input.action);
  required(await access.db.prepare(`INSERT INTO postgresql_read_requests
    (tenant_id,id,requester_id,release_id,source_id,action_json,action_digest,statement_digest)
    SELECT r.tenant_id,?,m.principal_id,r.release_id,r.id,?,?,? FROM postgresql_available_releases r
    JOIN control_memberships m ON m.tenant_id=r.tenant_id AND m.principal_id=? AND m.active=1
    WHERE r.tenant_id=? AND r.release_id=? AND r.id=? AND r.definition_digest=? RETURNING id`)
    .bind(input.requestId, actionJson, compiled.actionDigest, compiled.statementDigest, access.principalId,
      access.tenantId, input.releaseId, row.id, compiled.definitionDigest).first());
  return { requestId: input.requestId, actionDigest: compiled.actionDigest, state: "awaiting-approval" as const };
}

export async function listPostgresApprovalQueue(access: ControlAccess, origin: string, input: unknown) {
  const after = queueCursor(input, "afterRequestId");
  // Join all delegations first. An unusable delegation must not look like a session request.
  const result = await access.db.prepare(`WITH viewer AS (
    SELECT tenant_id,principal_id FROM control_memberships
    WHERE tenant_id=? AND principal_id=? AND active=1 AND role='owner'
  ), pending AS (
    SELECT q.id AS requestId,q.release_id AS releaseId,q.source_id AS sourceId,q.requested_at AS requestedAt,
      CASE WHEN d.id IS NULL THEN 'session' ELSE 'agent' END AS mode,d.expires_at AS delegationExpiresAt
    FROM viewer m JOIN postgresql_current_requests q ON q.tenant_id=m.tenant_id AND q.owner_id=m.principal_id
    LEFT JOIN postgresql_agent_delegations d ON d.tenant_id=q.tenant_id AND d.request_id=q.id
    WHERE q.id>? AND q.requester_id<>m.principal_id
      AND NOT EXISTS(SELECT 1 FROM postgresql_read_approvals a WHERE a.tenant_id=q.tenant_id AND a.request_id=q.id)
      AND NOT EXISTS(SELECT 1 FROM postgresql_read_stops s WHERE s.tenant_id=q.tenant_id AND s.request_id=q.id)
      AND (d.id IS NULL OR (d.requester_id=q.requester_id AND d.audience=? AND d.revoked_at IS NULL
        AND julianday(d.expires_at)>julianday('now') AND EXISTS(
          SELECT 1 FROM agent_verification_keys k WHERE k.tenant_id=d.tenant_id AND k.agent_id=d.agent_id
            AND k.key_id=d.key_id AND k.active=1)))
    ORDER BY q.id LIMIT ?
  )
  SELECT pending.* FROM viewer LEFT JOIN pending ON 1 ORDER BY pending.requestId`)
    .bind(access.tenantId, access.principalId, after, origin, queuePageSize + 1)
    .all<{ requestId: string | null; releaseId: string; sourceId: string; requestedAt: string;
      mode: "session" | "agent"; delegationExpiresAt: string | null }>();
  const rows = queueRows(result, "requestId");
  const requests = rows.slice(0, queuePageSize).map(row => {
    postgresControlId(row.requestId);
    postgresControlId(row.releaseId);
    postgresControlId(row.sourceId);
    return { requestId: row.requestId, releaseId: row.releaseId, sourceId: row.sourceId,
      requestedAt: row.requestedAt, mode: row.mode, delegationExpiresAt: row.delegationExpiresAt };
  });
  return { requests, nextAfterRequestId: rows.length > queuePageSize ? requests[queuePageSize - 1].requestId : null };
}

export async function listUnclaimedPostgresGrants(access: ControlAccess, origin: string, input: unknown, releaseId?: string) {
  const after = queueCursor(input, "afterRequestId");
  return readUnclaimedGrants(access, origin, after, releaseId);
}

type GrantRelease = { releaseId: string; sourceRevision: string; definitionDigest: string };
export const postgresImpactGrantLimit = 1000;

// Host-only: cut the cohort at one statement, including the viewer and the
// reviewed release. Never hand a truncated list to a forecast or follow-up.
export async function snapshotPostgresGrants(access: ControlAccess, origin: string, release: GrantRelease) {
  postgresControlId(release.releaseId);
  const page = await readUnclaimedGrants(access, origin, "", release.releaseId, release);
  return page.nextAfterRequestId ? null : page.grants;
}

async function readUnclaimedGrants(access: ControlAccess, origin: string, after: string,
  releaseId?: string, pin?: GrantRelease) {
  if (releaseId !== undefined) postgresControlId(releaseId);
  const limit = pin ? postgresImpactGrantLimit : queuePageSize;
  // An owner can stop an outstanding grant even when the requester or source
  // is temporarily inactive. Only forecasts require a currently available release.
  const result = await access.db.prepare(`WITH viewer AS (
    SELECT tenant_id,principal_id FROM control_memberships m
    WHERE tenant_id=? AND principal_id=? AND active=1 AND role='owner'
      AND (?=0 OR EXISTS(SELECT 1 FROM postgresql_available_releases r
        WHERE r.tenant_id=m.tenant_id AND r.owner_id=m.principal_id AND r.release_id=?
          AND r.id=? AND r.definition_digest=?))
  ), outstanding AS (
    SELECT a.request_id AS requestId,a.contract_id AS contractId,
      CASE WHEN a.delegation_id IS NULL THEN 'session' ELSE 'agent' END AS mode,
      CASE WHEN a.delegation_id IS NULL THEN a.expires_at ELSE min(a.expires_at,d.expires_at) END AS expiresAt
    FROM viewer m JOIN postgresql_read_approvals a ON a.tenant_id=m.tenant_id AND a.approved_by=m.principal_id
    JOIN postgresql_read_requests q ON q.tenant_id=a.tenant_id AND q.id=a.request_id
    JOIN postgresql_source_versions s ON s.tenant_id=q.tenant_id AND s.id=q.source_id AND s.owner_id=m.principal_id
    JOIN contract_lifecycle l ON l.tenant_id=a.tenant_id AND l.contract_id=a.contract_id AND l.state='authorized'
    LEFT JOIN postgresql_agent_delegations d ON d.tenant_id=q.tenant_id AND d.request_id=q.id
    WHERE a.request_id>? AND julianday(a.expires_at)>julianday('now')
      AND (? IS NULL OR q.release_id=?)
      AND NOT EXISTS(SELECT 1 FROM postgresql_read_claims c WHERE c.tenant_id=q.tenant_id AND c.request_id=q.id)
      AND NOT EXISTS(SELECT 1 FROM postgresql_read_stops b WHERE b.tenant_id=q.tenant_id AND b.request_id=q.id)
      AND NOT EXISTS(SELECT 1 FROM dispatch_retired_releases r WHERE r.tenant_id=q.tenant_id AND r.release_id=q.release_id)
      AND ((a.delegation_id IS NULL AND d.id IS NULL) OR (d.id=a.delegation_id AND d.requester_id=q.requester_id
        AND d.audience=? AND d.revoked_at IS NULL AND julianday(d.expires_at)>julianday('now')
        AND EXISTS(SELECT 1 FROM agent_verification_keys k WHERE k.tenant_id=d.tenant_id
          AND k.agent_id=d.agent_id AND k.key_id=d.key_id AND k.active=1)))
    ORDER BY a.request_id LIMIT ?
  )
  SELECT outstanding.* FROM viewer LEFT JOIN outstanding ON 1 ORDER BY outstanding.requestId`)
    .bind(access.tenantId, access.principalId, pin ? 1 : 0, releaseId ?? null,
      pin?.sourceRevision ?? null, pin?.definitionDigest ?? null, after, releaseId ?? null, releaseId ?? null, origin, limit + 1)
    .all<{ requestId: string | null; contractId: string; mode: "session" | "agent"; expiresAt: string }>();
  const rows = queueRows(result, "requestId");
  const grants = rows.slice(0, limit).map(({ requestId, contractId, mode, expiresAt }) => {
    postgresControlId(requestId);
    postgresControlId(contractId);
    if (!isControlTimestamp(expiresAt)) throw new PostgresControlDenied();
    return { requestId, contractId, mode, expiresAt };
  });
  return { grants, nextAfterRequestId: rows.length > limit ? grants[limit - 1].requestId : null };
}

async function listPostgresDenials(access: ControlAccess, input: unknown) {
  const before = queueCursor(input, "beforeAttemptId");
  if (before && !postgresDenialAttempt.test(before)) throw new PostgresControlDenied();
  // Keep the global event sequence inside SQLite. Resolve the opaque cursor in
  // the same tenant and engine as the page, even if the requester has left.
  // CROSS JOIN keeps the tenant event index first so LIMIT can stop the scan.
  const result = await access.db.prepare(`WITH entries AS NOT MATERIALIZED (
    SELECT e.tenant_id,e.sequence,e.object_id,d.attempt_id,d.recorded_at
    FROM control_object_events e CROSS JOIN missing_release_denials d
      ON d.tenant_id=e.tenant_id AND d.attempt_id=substr(e.object_id,length('denied_preapproval_')+1)
      AND d.receipt_id=e.object_id AND d.principal_id=e.actor AND d.recorded_at=e.recorded_at
    WHERE e.object_kind='receipt' AND e.object_id GLOB 'denied_preapproval_pg-missing-*'
      AND d.agent_id='postgresql-session'
      -- Split the UUID shape and alphabet checks to stay within D1's GLOB limit.
      AND d.attempt_id GLOB 'pg-missing-????????-????-4???-????-????????????'
      AND substr(d.attempt_id,31,1) IN ('8','9','a','b')
      AND length(replace(substr(d.attempt_id,12),'-',''))=32
      AND substr(d.attempt_id,12) NOT GLOB '*[^0-9a-f-]*'
      AND (SELECT count(*) FROM control_object_events x WHERE x.tenant_id=e.tenant_id
        AND x.object_kind='receipt' AND x.object_id=e.object_id)=1
  ), viewer AS MATERIALIZED (
    SELECT m.tenant_id,CASE WHEN ?='' THEN
      coalesce((SELECT max(sequence) FROM control_object_events WHERE tenant_id=m.tenant_id),0)
      ELSE (SELECT sequence-1 FROM entries b WHERE b.tenant_id=m.tenant_id AND b.object_id='denied_preapproval_'||?)
      END AS lastSeq
    FROM control_memberships m WHERE m.tenant_id=? AND m.principal_id=? AND m.active=1 AND m.role='owner'
  ), page AS (
    SELECT d.sequence,d.attempt_id,d.recorded_at FROM entries d
    WHERE d.tenant_id=(SELECT tenant_id FROM viewer) AND d.sequence<=(SELECT lastSeq FROM viewer)
    ORDER BY d.sequence DESC LIMIT ?
  )
  SELECT page.attempt_id AS attemptId,page.recorded_at AS recordedAt
    FROM viewer LEFT JOIN page ON 1 WHERE viewer.lastSeq IS NOT NULL ORDER BY page.sequence DESC`)
    .bind(before, before, access.tenantId, access.principalId, queuePageSize + 1)
    .all<{ attemptId: string | null; recordedAt: string }>();
  const rows = queueRows(result, "attemptId");
  const denials = rows.slice(0, queuePageSize).map(({ attemptId, recordedAt }) => {
    if (!attemptId || !postgresDenialAttempt.test(attemptId) || !isControlTimestamp(recordedAt)) throw new PostgresControlDenied();
    return { attemptId, recordedAt };
  });
  return { denials, nextBeforeAttemptId: rows.length > queuePageSize ? denials[queuePageSize - 1].attemptId : null };
}

async function listUnresolvedPostgresClaims(access: ControlAccess, input: unknown) {
  const after = queueCursor(input, "afterRequestId");
  // The cancellation view tracks nonterminal claims even after a cancellation request.
  // It binds the original source owner without requiring a live source or requester.
  const result = await access.db.prepare(`WITH viewer AS (
    SELECT tenant_id,principal_id FROM control_memberships
    WHERE tenant_id=? AND principal_id=? AND active=1 AND role='owner'
  ), pending AS (
    SELECT c.request_id AS requestId,c.intent_id AS intentId,c.claimed_at AS claimedAt,
      o.observed_at AS uncertaintyRecordedAt,k.requested_at AS cancellationRequestedAt
    FROM viewer m JOIN postgresql_cancellable_reads u ON u.tenant_id=m.tenant_id AND u.owner_id=m.principal_id
    JOIN postgresql_read_claims c ON c.tenant_id=u.tenant_id AND c.request_id=u.request_id AND c.intent_id=u.intent_id
    LEFT JOIN postgresql_read_observations o ON o.tenant_id=c.tenant_id AND o.request_id=c.request_id
      AND o.intent_id=c.intent_id AND o.outcome='observation-required'
    LEFT JOIN postgresql_cancellation_requests k ON k.tenant_id=c.tenant_id AND k.request_id=c.request_id AND k.intent_id=c.intent_id
    WHERE c.request_id>? ORDER BY c.request_id LIMIT ?
  )
  SELECT pending.* FROM viewer LEFT JOIN pending ON 1 ORDER BY pending.requestId`)
    .bind(access.tenantId, access.principalId, after, queuePageSize + 1)
    .all<{ requestId: string | null; intentId: string; claimedAt: string;
      uncertaintyRecordedAt: string | null; cancellationRequestedAt: string | null }>();
  const rows = queueRows(result, "requestId");
  const claims = rows.slice(0, queuePageSize).map(row => {
    postgresControlId(row.requestId);
    postgresControlId(row.intentId);
    return { requestId: row.requestId, intentId: row.intentId, claimedAt: row.claimedAt,
      uncertaintyRecordedAt: row.uncertaintyRecordedAt, cancellationRequestedAt: row.cancellationRequestedAt };
  });
  return { claims, nextAfterRequestId: rows.length > queuePageSize ? claims[queuePageSize - 1].requestId : null };
}

async function listTerminalPostgresClaims(access: ControlAccess, input: unknown) {
  const after = queueCursor(input, "afterRequestId");
  // Match the historical source owner and the terminal receipt in one snapshot.
  // An uncertain observation may precede a failure, but success and failure conflict.
  const result = await access.db.prepare(`WITH viewer AS (
    SELECT tenant_id,principal_id FROM control_memberships
    WHERE tenant_id=? AND principal_id=? AND active=1 AND role='owner'
  ), terminal AS (
    SELECT c.tenant_id,c.claimed_by,c.request_id AS requestId,c.intent_id AS intentId,
      CASE WHEN f.intent_id IS NULL THEN 'succeeded' ELSE 'failed' END AS state,
      coalesce(f.recorded_at,o.observed_at) AS recordedAt,
      CASE WHEN f.intent_id IS NULL THEN 'pg-observed-' ELSE 'pg-failed-' END || c.intent_id AS receiptId
    FROM viewer m JOIN postgresql_read_claims c ON c.tenant_id=m.tenant_id
    JOIN postgresql_read_requests q ON q.tenant_id=c.tenant_id AND q.id=c.request_id
      AND q.requester_id=c.claimed_by AND q.statement_digest=c.statement_digest
    JOIN postgresql_source_versions s ON s.tenant_id=q.tenant_id AND s.id=q.source_id AND s.owner_id=m.principal_id
    LEFT JOIN postgresql_read_observations o ON o.tenant_id=c.tenant_id AND o.request_id=c.request_id
    LEFT JOIN postgresql_terminal_failures f ON f.tenant_id=c.tenant_id AND f.request_id=c.request_id
    WHERE c.request_id>? AND (o.intent_id IS NULL OR o.intent_id=c.intent_id)
      AND ((o.outcome='succeeded' AND f.intent_id IS NULL)
        OR (f.intent_id=c.intent_id AND f.statement_digest=c.statement_digest
          AND (o.intent_id IS NULL OR o.outcome='observation-required')))
  ), page AS (
    SELECT t.requestId,t.intentId,t.state,t.recordedAt FROM terminal t
    JOIN evidence_receipts e ON e.tenant_id=t.tenant_id AND e.id=t.receiptId
      AND e.created_by=t.claimed_by AND e.created_at=t.recordedAt
      AND json_extract(e.payload,'$.intentId')=t.intentId AND json_extract(e.payload,'$.outcome')=t.state
      AND json_extract(e.payload,'$.recordedAt')=t.recordedAt
      AND (SELECT CASE WHEN count(*)=1 THEN max(x.actor=e.created_by AND x.recorded_at=e.created_at) ELSE 0 END
        FROM control_object_events x WHERE x.tenant_id=e.tenant_id AND x.object_kind='receipt' AND x.object_id=e.id)=1
    ORDER BY t.requestId LIMIT ?
  )
  SELECT page.* FROM viewer LEFT JOIN page ON 1 ORDER BY page.requestId`)
    .bind(access.tenantId, access.principalId, after, queuePageSize + 1)
    .all<{ requestId: string | null; intentId: string; state: "succeeded" | "failed"; recordedAt: string }>();
  const rows = queueRows(result, "requestId");
  const claims = rows.slice(0, queuePageSize).map(({ requestId, intentId, state, recordedAt }) => {
    postgresControlId(requestId);
    postgresControlId(intentId);
    if (!isControlTimestamp(recordedAt)) throw new PostgresControlDenied();
    return { requestId, intentId, state, recordedAt };
  });
  return { claims, nextAfterRequestId: rows.length > queuePageSize ? claims[queuePageSize - 1].requestId : null };
}

// This read remains available for recovery after expiry, stop, retirement or source drift.
export async function inspectPostgresRead(access: ControlAccess, requestId: string) {
  postgresControlId(requestId);
  const expiry = "CASE WHEN d.id IS NULL THEN a.expires_at ELSE min(a.expires_at,d.expires_at) END";
  const row = required(await access.db.prepare(`SELECT q.id,q.requester_id,q.release_id,q.source_id,q.action_json,q.action_digest,
    a.contract_id,${expiry} AS expires_at,julianday(${expiry})<=julianday('now') AS expiryReached,
    EXISTS(SELECT 1 FROM postgresql_current_sources src WHERE src.tenant_id=q.tenant_id AND src.id=q.source_id) AS sourceCurrent,
    l.state AS contractState,r.release_id IS NOT NULL AS releaseRetired,
    c.intent_id,c.claimed_at,o.outcome,s.stopped_at,
    t.sql_state AS terminal_sql_state,u.limit_in_flight,u.unresolved_claims,k.requested_at AS cancellation_requested_at,
    d.id AS delegation_id,d.agent_id,d.key_id,d.audience,d.expires_at AS delegation_expires_at,d.revoked_at AS delegation_revoked_at,
    b.limit_attempts,(SELECT count(*) FROM postgresql_read_claims used WHERE used.tenant_id=q.tenant_id AND used.budget_id=v.budget_id) AS used_attempts
    FROM postgresql_read_requests q JOIN postgresql_source_versions v ON v.tenant_id=q.tenant_id AND v.id=q.source_id
    JOIN postgresql_read_budgets b ON b.tenant_id=v.tenant_id AND b.id=v.budget_id
    JOIN postgresql_resource_usage u ON u.tenant_id=v.tenant_id AND u.budget_id=v.budget_id
    JOIN control_memberships m ON m.tenant_id=q.tenant_id AND m.principal_id=? AND m.active=1
      AND (m.principal_id=q.requester_id OR (m.principal_id=v.owner_id AND m.role='owner'))
    LEFT JOIN postgresql_read_approvals a ON a.tenant_id=q.tenant_id AND a.request_id=q.id
    LEFT JOIN contract_lifecycle l ON l.tenant_id=a.tenant_id AND l.contract_id=a.contract_id
    LEFT JOIN dispatch_retired_releases r ON r.tenant_id=q.tenant_id AND r.release_id=q.release_id
    LEFT JOIN postgresql_read_claims c ON c.tenant_id=q.tenant_id AND c.request_id=q.id
    LEFT JOIN postgresql_read_observations o ON o.tenant_id=q.tenant_id AND o.request_id=q.id
    LEFT JOIN postgresql_read_stops s ON s.tenant_id=q.tenant_id AND s.request_id=q.id
    LEFT JOIN postgresql_terminal_failures t ON t.tenant_id=q.tenant_id AND t.request_id=q.id
    LEFT JOIN postgresql_cancellation_requests k ON k.tenant_id=q.tenant_id AND k.request_id=q.id
    LEFT JOIN postgresql_agent_delegations d ON d.tenant_id=q.tenant_id AND d.request_id=q.id
    WHERE q.tenant_id=? AND q.id=?`).bind(access.principalId, access.tenantId, requestId)
    .first<{ id: string; requester_id: string; release_id: string; source_id: string; action_json: string; action_digest: string;
      contract_id: string | null; expires_at: string | null; intent_id: string | null; claimed_at: string | null;
      contractState: ApprovalContract["state"] | null; releaseRetired: 0 | 1;
      sourceCurrent: 0 | 1; expiryReached: 0 | 1 | null;
      delegation_id: string | null; agent_id: string | null; key_id: string | null; audience: string | null;
      delegation_expires_at: string | null; delegation_revoked_at: string | null;
      terminal_sql_state: string | null; limit_in_flight: number | null; unresolved_claims: number; cancellation_requested_at: string | null;
      outcome: string | null; stopped_at: string | null; limit_attempts: number; used_attempts: number }>());
  return { ...row, releaseRetired: row.releaseRetired === 1,
    sourceCurrent: row.sourceCurrent === 1, expiryReached: row.expiryReached === null ? null : row.expiryReached === 1,
    budgetUnit: "read-attempt" as const, resourceUnit: "unresolved-read-claim" as const, monetaryCost: "unpriced" as const,
    receiptIds: row.intent_id ? ["pg-pending-" + row.intent_id, ...(row.outcome ? ["pg-observed-" + row.intent_id] : []),
      ...(row.terminal_sql_state ? ["pg-failed-" + row.intent_id] : []),
      ...(row.cancellation_requested_at ? ["pg-cancel-" + row.intent_id] : [])] : [],
    state: row.terminal_sql_state ? "failed" : row.outcome ?? (row.intent_id ? "observation-required" : row.stopped_at ? "stopped-before-claim" : "not-submitted") };
}

type PostgresApprovalInput = {
  requestId: string; releaseId: string; sourceId: string; requesterId: string; reviewedAction: unknown;
};
export async function approvePostgresRead(access: ControlAccess, input: PostgresApprovalInput) {
  return approveRead(access, input);
}
export async function approvePostgresAgentRead(access: ControlAccess, audience: string,
  input: PostgresApprovalInput & { delegationId: string; agentId: string; keyId: string }) {
  for (const value of [input.delegationId, input.agentId, input.keyId]) postgresControlId(value);
  return approveRead(access, input, { ...input, audience: postgresAgentAudience(audience) });
}
async function approveRead(access: ControlAccess, input: PostgresApprovalInput,
  agent?: { delegationId: string; agentId: string; keyId: string; audience: string }) {
  for (const id of [input.requestId, input.releaseId, input.sourceId]) postgresControlId(id);
  const actionJson = canonicalControlJson(input.reviewedAction);
  const digest = await sha256Text(actionJson), contractId = crypto.randomUUID();
  required(await access.db.prepare(`INSERT INTO postgresql_read_approvals(tenant_id,request_id,contract_id,approved_by,delegation_id)
    SELECT q.tenant_id,q.id,?,q.owner_id,? FROM postgresql_current_requests q
    WHERE q.tenant_id=? AND q.id=? AND q.release_id=? AND q.source_id=? AND q.requester_id=?
      AND q.action_json=? AND q.action_digest=? AND q.owner_id=? AND q.owner_id<>q.requester_id
      AND NOT EXISTS(SELECT 1 FROM postgresql_read_stops s WHERE s.tenant_id=q.tenant_id AND s.request_id=q.id)
      AND ${agent ? `EXISTS(SELECT 1 FROM postgresql_agent_delegations d WHERE d.tenant_id=q.tenant_id AND d.request_id=q.id
        AND d.id=? AND d.agent_id=? AND d.key_id=? AND d.audience=?)` :
    "NOT EXISTS(SELECT 1 FROM postgresql_agent_delegations d WHERE d.tenant_id=q.tenant_id AND d.request_id=q.id)"}
    RETURNING contract_id`).bind(contractId, agent?.delegationId ?? null, access.tenantId, input.requestId, input.releaseId, input.sourceId,
    input.requesterId, actionJson, digest, access.principalId,
    ...(agent ? [agent.delegationId, agent.agentId, agent.keyId, agent.audience] : [])).first());
  return { contractId };
}

export async function stopPostgresRead(access: ControlAccess, requestId: string) {
  postgresControlId(requestId);
  const inserted = await access.db.prepare(`INSERT INTO postgresql_read_stops(tenant_id,request_id,stopped_by)
    SELECT q.tenant_id,q.id,m.principal_id FROM postgresql_read_requests q
    JOIN postgresql_source_versions s ON s.tenant_id=q.tenant_id AND s.id=q.source_id
    JOIN control_memberships m ON m.tenant_id=q.tenant_id AND m.active=1 AND m.principal_id=?
      AND (m.principal_id=q.requester_id OR (m.principal_id=s.owner_id AND m.role='owner'))
    WHERE q.tenant_id=? AND q.id=? AND NOT EXISTS(
      SELECT 1 FROM postgresql_read_stops b WHERE b.tenant_id=q.tenant_id AND b.request_id=q.id)
    RETURNING request_id`).bind(access.principalId, access.tenantId, requestId).first();
  // A no-op can mean either an earlier stop or lost authority. Confirm both
  // current access and the durable marker before acknowledging a repeat.
  if (!inserted && !(await inspectPostgresRead(access, requestId)).stopped_at) throw new PostgresControlDenied();
  return { requestId, status: "future-claim-blocked" as const, cancellationConfirmed: false };
}

export async function preparePostgresDispatch(access: ControlAccess, requestId: string, proof?: PostgresAgentProof) {
  postgresControlId(requestId);
  const row = required(await access.db.prepare(`SELECT * FROM postgresql_claimable_reads
    WHERE tenant_id=? AND id=? AND requester_id=?`).bind(access.tenantId, requestId, access.principalId).first<PostgresControlRead>());
  postgresAgentBinding(access, row, proof);
  const release: unknown = JSON.parse(row.release_json);
  if (!isSemanticRelease(release) || release.tenantId !== access.tenantId || release.id !== row.release_id ||
      release.owner !== row.owner_id || release.sourceRevision !== row.source_id) throw new PostgresControlDenied();
  const source: PostgresSource = JSON.parse(row.source_json);
  const compiled = await compilePostgresMetric(release, row.definition_json, row.action_json, source);
  if (compiled.actionDigest !== row.action_digest || compiled.definitionDigest !== row.definition_digest ||
      compiled.statementDigest !== row.statement_digest) throw new PostgresControlDenied();
  return { row, compiled, read: { release, source, definitionJson: row.definition_json, canonicalAction: row.action_json } };
}

// Authority is rechecked in the insert. Repeated requests never rewrite intent or evidence.
export async function cancelPostgresRead(access: ControlAccess, requestId: string) {
  postgresControlId(requestId);
  await access.db.prepare(`INSERT INTO postgresql_cancellation_requests(tenant_id,request_id,intent_id,requested_by)
    SELECT c.tenant_id,c.request_id,c.intent_id,m.principal_id FROM postgresql_cancellable_reads c
    JOIN control_memberships m ON m.tenant_id=c.tenant_id AND m.active=1 AND m.principal_id=?
      AND (m.principal_id=c.requester_id OR (m.principal_id=c.owner_id AND m.role='owner'))
    WHERE c.tenant_id=? AND c.request_id=? AND NOT EXISTS(
      SELECT 1 FROM postgresql_cancellation_requests k WHERE k.tenant_id=c.tenant_id AND k.request_id=c.request_id)`)
    .bind(access.principalId, access.tenantId, requestId).run();
  // Also gates idempotent replies after terminal completion or membership changes.
  const inspected = await inspectPostgresRead(access, requestId);
  if (!inspected.cancellation_requested_at || !inspected.intent_id) throw new PostgresControlDenied();
  return { requestId, status: "cancellation-requested" as const, cancellationConfirmed: false,
    receiptId: "pg-cancel-" + inspected.intent_id };
}

// Executor-only polling for its own immutable claim; no backend identity leaves the Node process.
export async function postgresCancellationRequested(access: ControlAccess, requestId: string, intentId: string) {
  return !!await access.db.prepare(`SELECT k.intent_id FROM postgresql_cancellation_requests k
    JOIN postgresql_read_claims c ON c.tenant_id=k.tenant_id AND c.request_id=k.request_id AND c.intent_id=k.intent_id
    WHERE k.tenant_id=? AND k.request_id=? AND k.intent_id=? AND c.claimed_by=?`)
    .bind(access.tenantId, requestId, intentId, access.principalId).first();
}

// The claim rechecks the entire authority view in its atomic write, after PG preflight.
export async function claimPostgresRead(access: ControlAccess, row: PostgresControlRead, intentId: string, proof?: PostgresAgentProof) {
  postgresControlId(intentId);
  const agent = postgresAgentBinding(access, row, proof);
  const result = await access.db.prepare(`INSERT INTO postgresql_read_claims
    (tenant_id,request_id,intent_id,claimed_by,budget_id,statement_digest)
    SELECT q.tenant_id,q.id,?,q.requester_id,q.budget_id,q.statement_digest FROM postgresql_claimable_reads q
    WHERE q.tenant_id=? AND q.id=? AND q.requester_id=? AND q.source_id=? AND q.release_id=?
      AND q.connection_digest=? AND q.action_json=? AND q.action_digest=? AND q.definition_digest=?
      AND q.statement_digest=? AND q.contract_id=? AND q.delegation_id IS ? AND q.public_hex IS ? RETURNING intent_id`)
    .bind(intentId, access.tenantId, row.id, access.principalId, row.source_id, row.release_id,
      row.connection_digest, row.action_json, row.action_digest, row.definition_digest,
      row.statement_digest, row.contract_id, agent.delegationId, agent.publicHex).first<{ intent_id: string }>();
  return result?.intent_id === intentId;
}

// Internal observation API, not exposed as an HTTP/MCP operation or caller assertion.
export async function observePostgresRead(access: ControlAccess, requestId: string, intentId: string,
  outcome: "succeeded" | "observation-required") {
  const row = await access.db.prepare(`INSERT INTO postgresql_read_observations(tenant_id,request_id,intent_id,outcome)
    SELECT tenant_id,request_id,intent_id,? FROM postgresql_read_claims
    WHERE tenant_id=? AND request_id=? AND intent_id=? AND claimed_by=? RETURNING intent_id`)
    .bind(outcome, access.tenantId, requestId, intentId, access.principalId).first<{ intent_id: string }>();
  return row?.intent_id === intentId;
}

// Shared strict command dispatcher for both transports. Neither accepts an execution result.
export async function postgresControlCommand(access: ControlAccess, command: string, input: unknown) {
  const fields = (keys: string[]) => { if (!exactFields(input, keys)) throw new PostgresControlDenied(); return input; };
  switch (command) {
    case "propose": { const d = fields(["revisionId", "provenanceRef", "definition"]); return proposePostgresRevision(access, d as Parameters<typeof proposePostgresRevision>[1]); }
    case "review": return reviewPostgresRevision(access, fields(["revisionId"]).revisionId as string);
    case "inspect-revision": return inspectPostgresRevision(access, fields(["revisionId"]).revisionId as string);
    case "review-queue": return listPostgresReviewQueue(access, input);
    case "validate": { const d = fields(["revisionId", "reviewedDigest", "evidenceRef"]); return validatePostgresRevision(access, d as Parameters<typeof validatePostgresRevision>[1]); }
    case "approve-revision": { const d = fields(["approvalId", "revisionId", "reviewedDigest", "evidenceRef"]); return approvePostgresRevision(access, d as Parameters<typeof approvePostgresRevision>[1]); }
    case "withdraw-revision": {
      const d = fields(["approvalId", "revisionId", "reason"]);
      return withdrawPostgresRevision(access, d as Parameters<typeof withdrawPostgresRevision>[1]);
    }
    case "publish": { const d = fields(["releaseId", "approvalId", "revisionId"]); return promotePostgresRevision(access, d as Parameters<typeof promotePostgresRevision>[1]); }
    case "retire": { const d = fields(["releaseId", "reason"]); return retireSemanticRelease(access, d.releaseId as string, d.reason as string); }
    case "request": { const d = fields(["requestId", "releaseId", "action"]); return requestPostgresRead(access, d as Parameters<typeof requestPostgresRead>[1]); }
    case "approve-read": { const d = fields(["requestId", "releaseId", "sourceId", "requesterId", "reviewedAction"]); return approvePostgresRead(access, d as Parameters<typeof approvePostgresRead>[1]); }
    case "inspect": return inspectPostgresRead(access, fields(["requestId"]).requestId as string);
    case "unresolved-claims": return listUnresolvedPostgresClaims(access, input);
    case "terminal-claims": return listTerminalPostgresClaims(access, input);
    case "denial-history": return listPostgresDenials(access, input);
    case "export-evidence": return exportPostgresEvidence(access, fields(["requestId"]).requestId as string);
    case "export-denial": return exportPostgresDenialEvidence(access, fields(["attemptId"]).attemptId as string);
    case "stop": return stopPostgresRead(access, fields(["requestId"]).requestId as string);
    case "cancel": return cancelPostgresRead(access, fields(["requestId"]).requestId as string);
    default: throw new PostgresControlDenied();
  }
}
