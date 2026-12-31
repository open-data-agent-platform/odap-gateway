import { canonicalControlJson, isControlTimestamp, sha256Text } from "../../lib/control-objects";
import type { ControlAccess } from "../../lib/control-storage";
import { PostgresControlDenied, proposePostgresRevision, readPostgresSource } from "../../lib/postgresql-control";
import { compareDbtField, type FieldReview } from "./field-impact";

// Only the trusted host supplies this catalog evidence, never a PR or an agent.
// dbt parse does not establish physical types or prove that count(column) = count(*).
export type PostgresFieldMapping = {
  tenantId: string; ownerId: string; sourceRevision: string; ruleRevision: string;
  reviewDigest: string; manifestDigest: string; definitionDigest: string;
  primaryKey: readonly string[];
  columns: Record<string, { type: string; nullable: boolean }>;
};

export function postgresFieldDefinition(review: FieldReview, tenantId: string, sourceRevision: string) {
  const { model: target, metric: metricId, database, schema, monthColumn, flagColumn } = review;
  return {
    profile: "odap.postgresql-metric.v1", tenantId, sourceRevision, target, metricId,
    table: { database, schema, name: target, tenantColumn: "tenant_id" },
    measure: { aggregate: "COUNT_ROWS" },
    filters: { month: { column: monthColumn, type: "DATE" }, flag: { column: flagColumn, type: "BOOL" } },
  };
}

async function checkedMapping(before: string, proposed: string, review: FieldReview, mapping: PostgresFieldMapping) {
  const { tenantId, sourceRevision, definitionDigest, reviewDigest, manifestDigest } = mapping;
  if (await sha256Text(canonicalControlJson(review)) !== reviewDigest) return null;
  const comparison = await compareDbtField(before, proposed, review);
  if (comparison.status === "unknown" || comparison.evidence.proposed !== manifestDigest ||
      comparison.evidence.to.ruleRevision !== mapping.ruleRevision) return null;
  const { monthColumn, countColumn, flagColumn } = review;
  const key = ["tenant_id", monthColumn, countColumn];
  const columns = {
    tenant_id: { type: "text", nullable: false },
    [monthColumn]: { type: "date", nullable: false },
    [countColumn]: { type: "text", nullable: false },
    [flagColumn]: { type: "boolean", nullable: false },
  };
  const definition = postgresFieldDefinition(review, tenantId, sourceRevision);
  if (canonicalControlJson(mapping.primaryKey) !== canonicalControlJson(key) ||
      canonicalControlJson(mapping.columns) !== canonicalControlJson(columns) ||
      await sha256Text(canonicalControlJson(definition)) !== definitionDigest) return null;
  const mappingDigest = await sha256Text(canonicalControlJson(mapping));
  const provenanceRef = ["dbt-postgres-v1", manifestDigest, reviewDigest, mappingDigest].join("/");
  return { definition, mappingDigest, provenanceRef, evidence: comparison.evidence };
}

// Creates only a candidate. The existing owner validation, approval and publication
// steps remain separate; neither this function nor the forecast moves a source head.
export async function proposeDbtPostgresCandidate(access: ControlAccess, revisionId: string,
  before: string, proposed: string, field: FieldReview, trusted: PostgresFieldMapping) {
  const mapping = structuredClone(trusted);
  if (access.tenantId !== mapping.tenantId) throw new PostgresControlDenied();
  const checked = await checkedMapping(before, proposed, structuredClone(field), mapping);
  if (!checked) throw new PostgresControlDenied();
  const { definition, mappingDigest, provenanceRef, evidence } = checked;
  const source = await readPostgresSource(access, mapping.sourceRevision);
  if (source.owner_id !== mapping.ownerId || source.target !== definition.target) throw new PostgresControlDenied();
  const candidate = await proposePostgresRevision(access, { revisionId, definition, provenanceRef });
  return { ...candidate, provenanceRef, mappingDigest, evidence };
}

// Trusted host only. Replay the reviewed inputs, not a PR status or a public count.
// One ledger snapshot relates the exact promotion to a later catalog observation.
export async function reconcileDbtPostgresDeployment(access: ControlAccess,
  approved: { releaseId: string; bindingDigest: string; deploymentRef: string }, before: string, proposed: string,
  field: FieldReview, trusted: PostgresFieldMapping) {
  const { db, tenantId, principalId } = access;
  const { releaseId, bindingDigest, deploymentRef } = approved;
  const mapping = structuredClone(trusted);
  if (tenantId !== mapping.tenantId || principalId !== mapping.ownerId) throw new PostgresControlDenied();
  const checked = await checkedMapping(before, proposed, structuredClone(field), mapping);
  const result = { phase: "reconciliation", authorizationGranted: false } as const;
  if (!checked) return { ...result, status: "MAPPING_UNVERIFIED" as const };
  const row = await db.prepare(`SELECT b.binding_digest,b.payload,b.observation_id,s.status,
      h.id AS latest,h.observed_at,h.deployment_ref,h.source_id,
      r.id AS available,v.provenance_ref,x.evidence_ref,
      EXISTS(SELECT 1 FROM pg_semantic_bindings n WHERE n.tenant_id=b.tenant_id
        AND n.target=b.target AND n.generation>b.generation) AS superseded
    FROM pg_semantic_bindings b
    JOIN control_memberships m ON m.tenant_id=b.tenant_id AND m.principal_id=b.owner_id AND m.role='owner' AND m.active=1
    JOIN pg_semantic_deployment_status s ON s.generation=b.generation
    JOIN pg_semantic_latest h ON h.tenant_id=b.tenant_id AND h.target=b.target
    JOIN semantic_release_promotions p ON p.tenant_id=b.tenant_id AND p.release_id=b.release_id AND p.promoted_by=b.owner_id
    JOIN semantic_candidate_revisions v ON v.tenant_id=p.tenant_id AND v.id=p.revision_id
      AND v.definition_digest=b.definition_digest AND v.owner_id=b.owner_id
    JOIN semantic_candidate_validations x ON x.tenant_id=v.tenant_id AND x.revision_id=v.id
      AND x.definition_digest=v.definition_digest AND x.validated_by=v.owner_id
    LEFT JOIN postgresql_available_releases r ON r.tenant_id=b.tenant_id AND r.release_id=b.release_id
    WHERE b.tenant_id=? AND b.owner_id=? AND b.release_id=? AND b.target=? AND b.definition_digest=?`)
    .bind(tenantId, principalId, releaseId, checked.definition.target, mapping.definitionDigest)
    .first<{ binding_digest: string; payload: string; observation_id: number; status: string;
      latest: number; observed_at: string; deployment_ref: string | null; source_id: string;
      available: string | null; provenance_ref: string; evidence_ref: string; superseded: number }>();
  if (!row) throw new PostgresControlDenied();
  const terms = JSON.parse(row.payload);
  if (row.binding_digest !== bindingDigest || await sha256Text(row.payload) !== bindingDigest ||
      row.provenance_ref !== checked.provenanceRef || row.evidence_ref !== checked.provenanceRef ||
      typeof deploymentRef !== "string" || !/^sha256:[0-9a-f]{64}$/.test(deploymentRef) || terms.deploymentRef !== deploymentRef ||
      terms.tenantId !== tenantId || terms.reviewer !== principalId || terms.releaseId !== releaseId ||
      terms.target !== checked.definition.target || terms.dependencyRevision !== mapping.sourceRevision ||
      terms.evidenceRef !== checked.mappingDigest || terms.rule !== mapping.ruleRevision ||
      terms.sourceRevision !== mapping.sourceRevision || terms.definitionDigest !== mapping.definitionDigest)
    return { ...result, status: "REVIEW_MISMATCH" as const };
  // A fresh sample after a rollback cannot clear an intervening retirement.
  if (row.superseded || row.status === "REAPPROVAL_REQUIRED")
    return { ...result, status: "REAPPROVAL_REQUIRED" as const };
  if (row.status !== "CURRENT" || row.available !== mapping.sourceRevision || row.source_id !== mapping.sourceRevision ||
      row.latest <= row.observation_id || !row.deployment_ref || row.deployment_ref !== terms.deploymentRef ||
      !isControlTimestamp(row.observed_at)) return { ...result, status: "DEPLOYMENT_UNVERIFIED" as const };
  return { ...result, status: "MATCHED" as const, observedAt: row.observed_at };
}
