import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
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

// Creates only a candidate. The existing owner validation, approval and publication
// steps remain separate; neither this function nor the forecast moves a source head.
export async function proposeDbtPostgresCandidate(access: ControlAccess, revisionId: string,
  before: string, proposed: string, field: FieldReview, trusted: PostgresFieldMapping) {
  const review = structuredClone(field), mapping = structuredClone(trusted);
  const { tenantId, sourceRevision, ownerId, definitionDigest, reviewDigest, manifestDigest } = mapping;
  if (access.tenantId !== tenantId || await sha256Text(canonicalControlJson(review)) !== reviewDigest)
    throw new PostgresControlDenied();
  const comparison = await compareDbtField(before, proposed, review);
  if (comparison.status === "unknown" || comparison.evidence.proposed !== manifestDigest ||
      comparison.evidence.to.ruleRevision !== mapping.ruleRevision) throw new PostgresControlDenied();
  const { model, monthColumn, countColumn, flagColumn } = review;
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
      await sha256Text(canonicalControlJson(definition)) !== definitionDigest) throw new PostgresControlDenied();
  const source = await readPostgresSource(access, sourceRevision);
  if (source.owner_id !== ownerId || source.target !== model) throw new PostgresControlDenied();
  const mappingDigest = await sha256Text(canonicalControlJson(mapping));
  const provenanceRef = ["dbt-postgres-v1", manifestDigest, reviewDigest, mappingDigest].join("/");
  const candidate = await proposePostgresRevision(access, { revisionId, definition, provenanceRef });
  return { ...candidate, provenanceRef, mappingDigest, evidence: comparison.evidence };
}
