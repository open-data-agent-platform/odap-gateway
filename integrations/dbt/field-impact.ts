import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { parseMetadataJson } from "../../lib/metadata-json";
import { DBT_MANIFEST_SCHEMA, SEMANTIC_METADATA_LIMIT } from "../../lib/semantic-metadata-import";

// A trusted reviewer supplies the column edge and code pins, never the incoming PR.
// dbt's parse graph alone describes resource edges, not column-level lineage.
export type FieldReview = {
  project: string; metric: string; model: string; entity: string;
  sourceName: string; sourceTable: string; inputColumn: string; flagColumn: string;
  monthColumn: string; countColumn: string; database: string; schema: string;
  originalManifestDigest: string;
  revisions: readonly { codeDigest: string; dbtChecksum: string; ruleRevision: string; evidenceRef: string }[];
};

type Gap = "INVALID_MANIFEST" | "BASELINE_MISMATCH" | "UNSUPPORTED_EXPORT" | "RESOURCE_UNVERIFIED"
  | "DEPENDENCY_UNVERIFIED" | "SCOPE_CHANGED" | "FIELD_REVIEW_REQUIRED";
class Missing extends Error {
  constructor(readonly reason: Gap) { super(reason); }
}
function requireFact(ok: unknown, reason: Gap): asserts ok {
  if (!ok) throw new Missing(reason);
}
type Dict = Record<string, unknown>;
function object(value: unknown): value is Dict {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}
function same(a: unknown, b: unknown) {
  return a !== undefined && b !== undefined && canonicalControlJson(a) === canonicalControlJson(b);
}
function resource(manifest: Dict, section: string, id: string, name: string, project: string, parent?: string) {
  const items = manifest[section];
  requireFact(object(items) && Object.hasOwn(items, id) && object(manifest.disabled) &&
    !Object.hasOwn(manifest.disabled, id), "RESOURCE_UNVERIFIED");
  const item = items[id];
  requireFact(object(item) && item.unique_id === id && item.name === name && item.package_name === project &&
    item.resource_type === id.split(".")[0] && object(item.config) && item.config.enabled === true &&
    Object.values(items).filter(v => object(v) && v.unique_id === id).length === 1, "RESOURCE_UNVERIFIED");
  const parents = parent ? [parent] : [];
  requireFact(object(manifest.parent_map) && object(manifest.child_map) && same(manifest.parent_map[id], parents),
    "DEPENDENCY_UNVERIFIED");
  for (const [other, children] of Object.entries(manifest.child_map)) {
    requireFact(Array.isArray(children) && (!children.includes(id) || other === parent), "DEPENDENCY_UNVERIFIED");
  }
  if (parent) {
    const children = manifest.child_map[parent];
    requireFact(Array.isArray(children) && children.filter(child => child === id).length === 1 &&
      object(item.depends_on) && same(item.depends_on.nodes, parents) && same(item.depends_on.macros, []),
    "DEPENDENCY_UNVERIFIED");
  } else requireFact(item.depends_on === undefined, "DEPENDENCY_UNVERIFIED");
  return item;
}

function scope(item: Dict, isModel = false) {
  // Ignore dbt parse timestamps and prose. Compare the model body separately.
  return Object.fromEntries(Object.entries(item).filter(([key]) =>
    !["created_at", "description", "label"].includes(key) && !(isModel && ["raw_code", "checksum"].includes(key))));
}

async function readPath(text: string, review: FieldReview) {
  const data = parseMetadataJson(text, SEMANTIC_METADATA_LIMIT);
  const { project, metric, model, sourceName, sourceTable, flagColumn, monthColumn } = review;
  requireFact(object(data) && object(data.metadata) && data.metadata.dbt_schema_version === DBT_MANIFEST_SCHEMA &&
    data.metadata.dbt_version === "1.12.7" && data.metadata.adapter_type === "postgres" &&
    data.metadata.project_name === project, "UNSUPPORTED_EXPORT");
  const sourceId = `source.${project}.${sourceName}.${sourceTable}`, modelId = `model.${project}.${model}`;
  const semanticId = `semantic_model.${project}.${model}`, metricId = `metric.${project}.${metric}`;
  const input = resource(data, "sources", sourceId, sourceTable, project);
  const node = resource(data, "nodes", modelId, model, project, sourceId);
  const semantics = resource(data, "semantic_models", semanticId, model, project, modelId);
  const measure = resource(data, "metrics", metricId, metric, project, semanticId);
  requireFact(input.source_name === sourceName && input.identifier === sourceTable &&
    same(node.sources, [[sourceName, sourceTable]]) && node.language === "sql" &&
    object(node.config) && node.config.materialized === "table" && same(node.config["pre-hook"], []) &&
    same(node.config["post-hook"], []) && node.database === review.database && node.schema === review.schema &&
    node.alias === model && node.relation_name === `"${review.database}"."${review.schema}"."${model}"` &&
    object(node.columns) && object(node.columns[flagColumn]) &&
    object(node.columns[monthColumn]) && object(semantics.node_relation) &&
    semantics.node_relation.relation_name === node.relation_name && semantics.node_relation.alias === model &&
    semantics.node_relation.database === review.database && semantics.node_relation.schema_name === review.schema &&
    same(semantics.refs, [{ name: model, package: null, version: null }]), "DEPENDENCY_UNVERIFIED");
  const params = measure.type_params;
  requireFact(Array.isArray(semantics.entities) && semantics.entities.length === 1 &&
    semantics.entities[0]?.name === review.entity && semantics.entities[0]?.type === "primary" &&
    semantics.entities[0].expr === `(tenant_id, ${monthColumn}, ${review.countColumn})` &&
    new Set(["tenant_id", monthColumn, review.countColumn, flagColumn]).size === 4 &&
    Array.isArray(semantics.dimensions) && semantics.dimensions.length === 2 &&
    semantics.dimensions.some(d => d?.name === monthColumn && d.type === "time" && d.expr === null &&
      d.type_params?.time_granularity === "month") &&
    semantics.dimensions.some(d => d?.name === flagColumn && d.type === "categorical" && d.expr === null) &&
    measure.type === "simple" && object(params) && params.expr === review.countColumn &&
    object(params.metric_aggregation_params) && params.metric_aggregation_params.agg === "count" &&
    params.metric_aggregation_params.semantic_model === model &&
    params.metric_aggregation_params.agg_time_dimension === monthColumn &&
    same(measure.filter, { where_filters: [{ where_sql_template: `{{ Dimension('${review.entity}__${flagColumn}') }} = true` }] }),
  "SCOPE_CHANGED");
  requireFact(typeof node.raw_code === "string" && node.raw_code.trim(), "FIELD_REVIEW_REQUIRED");
  const codeDigest = await sha256Text(node.raw_code);
  const links = review.revisions.filter(entry => entry.codeDigest === codeDigest);
  requireFact(links.length === 1 && links[0].ruleRevision.trim() && links[0].evidenceRef.trim() &&
    object(node.checksum) && node.checksum.name === "sha256" && /^[a-f0-9]{64}$/.test(links[0].dbtChecksum) &&
    node.checksum.checksum === links[0].dbtChecksum, "FIELD_REVIEW_REQUIRED");
  return {
    path: { sourceId, inputColumn: review.inputColumn, modelId, flagColumn, semanticId, metricId },
    rule: links[0], scope: [scope(input), scope(node, true), scope(semantics), scope(measure)],
  };
}

export async function compareDbtField(before: string, proposed: string, review: FieldReview) {
  try {
    requireFact([review.project, review.metric, review.model, review.entity, review.sourceName, review.sourceTable,
      review.inputColumn, review.flagColumn, review.monthColumn, review.countColumn, review.database, review.schema].every(name =>
      typeof name === "string" && /^[A-Za-z_][A-Za-z_0-9]{0,62}$/.test(name)), "FIELD_REVIEW_REQUIRED");
    requireFact(before.length <= SEMANTIC_METADATA_LIMIT && proposed.length <= SEMANTIC_METADATA_LIMIT, "INVALID_MANIFEST");
    const baseline = await sha256Text(before);
    requireFact(baseline === review.originalManifestDigest, "BASELINE_MISMATCH");
    const old = await readPath(before, review), next = await readPath(proposed, review);
    requireFact(same(old.scope, next.scope), "SCOPE_CHANGED");
    const changed = old.rule.codeDigest !== next.rule.codeDigest;
    requireFact(!changed || old.rule.ruleRevision !== next.rule.ruleRevision, "FIELD_REVIEW_REQUIRED");
    return { status: changed ? "affected" as const : "unchanged" as const,
      reason: changed ? "UPSTREAM_RULE_CHANGED" as const : "SAME_REVIEWED_PATH" as const,
      evidence: { baseline, proposed: await sha256Text(proposed), path: old.path, from: old.rule, to: next.rule } };
  } catch (error) {
    return { status: "unknown" as const, reason: error instanceof Missing ? error.reason : "INVALID_MANIFEST",
      owner: "data-platform" as const };
  }
}
