import { exactFields } from "../../lib/control-command-request";
import { canonicalControlJson, isControlTimestamp, sha256Text } from "../../lib/control-objects";
import type { ControlAccess } from "../../lib/control-storage";
import { parseMetadataJson } from "../../lib/metadata-json";
import { inspectNvidiaAttribute, NVIDIA_IMPORT_LIMIT } from "../../lib/nvidia-semantic-import";
import { PostgresControlDenied, postgresControlId, proposePostgresRevision, readPostgresSource } from "../../lib/postgresql-control";
import { isNvidiaPostgresControl } from "../postgresql/sqlite-control";

const digest = (s: unknown) => typeof s === "string" && /^sha256:[0-9a-f]{64}$/.test(s);
const label = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(s);

async function decode(sourceJson: string, mappingJson: string) {
  try {
    const m = parseMetadataJson(mappingJson, 48 * 1024, 8);
    if (!exactFields(m, ["upstreamCommit", "sourceInstance", "attributeId", "capturedAt", "tenantId",
      "revisionId", "ownerId", "definition"]) || !label(m.sourceInstance) || !label(m.ownerId) ||
      !label(m.tenantId) || !label(m.attributeId) || !isControlTimestamp(m.capturedAt)) throw new Error();
    postgresControlId(m.revisionId);
    const { attributeId, reviewStatus } = inspectNvidiaAttribute(parseMetadataJson(sourceJson, NVIDIA_IMPORT_LIMIT),
      m.upstreamCommit);
    if (attributeId !== m.attributeId || reviewStatus === "incompatible") throw new Error();
    const d = m.definition;
    if (!exactFields(d, ["profile", "tenantId", "sourceRevision", "target", "metricId", "table", "measure", "filters"]) ||
        d.profile !== "odap.postgresql-metric.v1" || d.tenantId !== m.tenantId || !label(d.metricId) ||
        !label(d.target) || !exactFields(d.measure, ["aggregate"]) || d.measure.aggregate !== "COUNT_ROWS" ||
        !exactFields(d.filters, ["month", "flag"]) ||
        !exactFields(d.filters.month, ["column", "type"]) || d.filters.month.type !== "DATE" ||
        !exactFields(d.filters.flag, ["column", "type"]) || d.filters.flag.type !== "BOOL") throw new Error();
    postgresControlId(d.sourceRevision);
    const sourceDigest = await sha256Text(sourceJson);
    const candidateDigest = await sha256Text(canonicalControlJson({ profile: "nvidia-postgres-v1", sourceDigest, mapping: m }));
    return { candidateDigest, definition: d, definitionDigest: await sha256Text(canonicalControlJson(d)),
      revisionId: m.revisionId, ownerId: m.ownerId, tenantId: m.tenantId, sourceRevision: d.sourceRevision };
  } catch { throw new PostgresControlDenied(); }
}

// A preview is not a trusted pin, an approval or a claim of SQL equivalence.
export async function previewNvidiaPostgresCandidate(sourceJson: string, mappingJson: string) {
  const { candidateDigest, definitionDigest, revisionId } = await decode(sourceJson, mappingJson);
  return { candidateDigest, definitionDigest, revisionId, sourceAuthenticated: false, authorizationGranted: false };
}

export async function proposeNvidiaPostgresCandidate(access: ControlAccess, sourceJson: string, mappingJson: string,
  expectedDigest: string) {
  const scope = { ...access };
  if (!isNvidiaPostgresControl(scope.db) || !digest(expectedDigest)) throw new PostgresControlDenied();
  const input = await decode(sourceJson, mappingJson);
  if (input.candidateDigest !== expectedDigest || scope.tenantId !== input.tenantId ||
      scope.principalId === input.ownerId) throw new PostgresControlDenied();
  const source = await readPostgresSource(scope, input.sourceRevision);
  if (source.owner_id !== input.ownerId || source.target !== input.definition.target) throw new PostgresControlDenied();
  // The existing compiler checks the physical relation and column identifiers.
  const candidate = await proposePostgresRevision(scope, { revisionId: input.revisionId, definition: input.definition,
    provenanceRef: "nvidia-postgres-v1/" + expectedDigest });
  return { ...candidate, candidateDigest: expectedDigest, decision: "pending" as const, authorizationGranted: false };
}

type Review = { revisionId: string; candidateDigest: string; definitionDigest: string; evidenceRef: string } & (
  { decision: "approved"; approvalId: string } |
  { decision: "rejected"; reason: "mapping-mismatch" | "missing-evidence" }
);

// Read the disposition after a lost acknowledgement without repeating a
// decision. This is historical, not a statement that the source is current.
export async function inspectNvidiaPostgresCandidate(access: ControlAccess, revisionId: string, candidateDigest: string) {
  postgresControlId(revisionId);
  if (!isNvidiaPostgresControl(access.db) || !digest(candidateDigest)) throw new PostgresControlDenied();
  const row = await access.db.prepare(`SELECT r.definition_digest AS definitionDigest,
      coalesce(d.decision,'pending') AS decision,d.reason,d.approval_id AS approvalId,d.decided_at AS decidedAt
    FROM semantic_candidate_revisions r JOIN control_memberships m ON m.tenant_id=r.tenant_id
      AND m.principal_id=? AND m.active=1 AND (m.principal_id=r.owner_id AND m.role='owner'
        OR m.principal_id=r.proposed_by AND m.role IN ('owner','reviewer'))
    LEFT JOIN pg_nvidia_reviews d ON d.tenant_id=r.tenant_id AND d.revision_id=r.id
    WHERE r.tenant_id=? AND r.id=? AND r.provenance_ref=?`)
    .bind(access.principalId, access.tenantId, revisionId, "nvidia-postgres-v1/" + candidateDigest)
    .first<{ definitionDigest: string; decision: string; reason: string | null; approvalId: string | null;
      decidedAt: string | null }>();
  if (!row) throw new PostgresControlDenied();
  return { ...row, revisionId, candidateDigest, authorizationGranted: false };
}

// The caller authenticates the owner. A positive decision must reference an
// existing validation; the store checks the current source in the same write.
export async function decideNvidiaPostgresCandidate(access: ControlAccess, input: Review) {
  const r = structuredClone(input);
  if (!isNvidiaPostgresControl(access.db) || !exactFields(r, ["revisionId", "candidateDigest", "definitionDigest",
    "evidenceRef", "decision", r?.decision === "approved" ? "approvalId" : "reason"]) ||
    !digest(r.candidateDigest) || !digest(r.definitionDigest) || !label(r.evidenceRef)) throw new PostgresControlDenied();
  postgresControlId(r.revisionId);
  if (r.decision === "approved") postgresControlId(r.approvalId);
  else if (r.decision !== "rejected" || (r.reason !== "mapping-mismatch" && r.reason !== "missing-evidence"))
    throw new PostgresControlDenied();
  const decision = await access.db.prepare(`INSERT INTO pg_nvidia_reviews
    (tenant_id,revision_id,candidate_digest,definition_digest,owner_id,evidence_ref,decision,reason,approval_id)
    VALUES(?,?,?,?,?,?,?,?,?) RETURNING decision,reason,approval_id AS approvalId,decided_at AS decidedAt`)
    .bind(access.tenantId, r.revisionId, r.candidateDigest, r.definitionDigest, access.principalId, r.evidenceRef,
      r.decision, r.decision === "rejected" ? r.reason : null, r.decision === "approved" ? r.approvalId : null)
    .first<{ decision: string; reason: string | null; approvalId: string | null; decidedAt: string }>();
  if (!decision) throw new PostgresControlDenied();
  return { ...decision, revisionId: r.revisionId, candidateDigest: r.candidateDigest,
    definitionDigest: r.definitionDigest, authorizationGranted: false };
}
