import { exactFields } from "../../lib/control-command-request";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { parseMetadataJson } from "../../lib/metadata-json";
import { compareDbtField, type FieldReview } from "../dbt/field-impact";
import { qualified, selectMeasure } from "../unity-catalog/metric-view.mjs";
import { compareMonthlyScopes, type MonthlyReview } from "./monthly-scope";

type Snapshot = { review: MonthlyReview; capture: string; dependency: string };
type DbtSnapshot = Snapshot & { field: FieldReview };
const ref = (s: unknown) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(s);
const hash = (x: unknown) => sha256Text(canonicalControlJson(x));
const unknown = (gap: string) => ({ status: "unknown" as const, authority: "none" as const, gap });

// A reviewed path is necessary in addition to a pinned file. A manifest
// without the selected metric -> flag -> model -> source path is insufficient.
async function checkDbt({ review, field, capture }: DbtSnapshot) {
  if (review.source !== "dbt" || review.metric !== field.metric || review.captureDigest !== field.originalManifestDigest ||
      review.unit !== "card" || review.filter !== "active" || field.countColumn !== "card_id" ||
      field.flagColumn !== "is_active" || field.monthColumn !== "report_month" ||
      field.inputColumn !== "successful_txn_count") return false;
  const path = await compareDbtField(capture, capture, field);
  return path.status === "unchanged" && path.evidence.from.codeDigest === review.dependencyDigest &&
    path.evidence.from.ruleRevision === "minimum-" + review.minimumSuccessfulTransactions;
}

// A local, reviewer-supplied attestation of input grain and report context.
// A platform label or a view definition alone cannot establish these facts.
function dependencyRecord({ review: r, dependency }: Snapshot) {
  const d = parseMetadataJson(dependency, 8192, 2);
  if (!exactFields(d, ["profile", "tenantId", "provider", "instance", "view", "revision", "metric", "relation",
    "captureDigest", "grain", "uniqueRows", "zone", "start", "endExclusive", "minimumSuccessfulTransactions"]) ||
    d.profile !== "monthly-input-v1" || d.tenantId !== r.tenantId || d.provider !== r.source ||
    !ref(d.instance) || !qualified(d.view) || !ref(d.revision) || d.metric !== r.metric || !qualified(d.relation) ||
    d.captureDigest !== r.captureDigest || d.grain !== r.grain || d.uniqueRows !== true ||
    d.zone !== r.zone || d.start !== r.start || d.endExclusive !== r.endExclusive ||
    d.minimumSuccessfulTransactions !== r.minimumSuccessfulTransactions) return null;
  return d;
}

function checkCatalog(input: Snapshot) {
  const { review, capture } = input;
  let record;
  try { record = dependencyRecord(input); } catch { return "CATALOG_DEPENDENCY_UNVERIFIED"; }
  if (!record) return "CATALOG_DEPENDENCY_UNVERIFIED";
  try {
    if (review.source === "unity-catalog") {
      const view = selectMeasure(capture, review.metric);
      const dimensions = view.dimensions ?? view.fields;
      const filter = review.filter === "active" ? "is_active = true" : "is_active = true AND is_closed = false";
      if (view.source === record.relation && view.filter === filter && view.measures.length === 1 &&
          view.measures[0].expr === "COUNT(*)" && dimensions?.length === 2 &&
          ["tenant_id", "report_month"].every(key => dimensions.some(d => d.name === key && d.expr === key)))
        return null;
    } else if (review.source === "snowflake") {
      // Operator-normalized projection, not native DDL or a query-history event.
      const v = parseMetadataJson(capture, 65536, 2);
      if (exactFields(v, ["profile", "account", "view", "revision", "relation", "measure", "aggregate", "filter"]) &&
          v.profile === "snowflake-monthly-projection-v1" && v.account === record.instance &&
          v.view === record.view && v.revision === record.revision && v.relation === record.relation &&
          v.measure === review.metric && v.aggregate === "COUNT_ROWS" && v.filter === review.filter) return null;
    }
  } catch { /* Never return parser diagnostics or capture contents. */ }
  return "CATALOG_VIEW_UNVERIFIED";
}

// The caller supplies independent registry pins, not hashes suggested by a capture.
export async function compareMonthlyCatalog(dbt: DbtSnapshot, catalog: Snapshot, pins: readonly [string, string]) {
  try {
    const [left, right] = structuredClone([dbt, catalog] as const);
    const [dbtPin, catalogPin] = pins;
    if (!exactFields(left, ["review", "field", "capture", "dependency"]) ||
        !exactFields(right, ["review", "capture", "dependency"]) ||
        typeof right.capture !== "string" || new TextEncoder().encode(right.capture).length > 65536 ||
        typeof right.dependency !== "string" || right.dependency.length > 8192 ||
        typeof left.capture !== "string" || left.capture.length > 8 * 1024 * 1024 ||
        typeof left.dependency !== "string" || left.dependency.length > 8 * 1024 * 1024)
      return unknown("INVALID_INPUT");
    if (await hash({ review: left.review, field: left.field }) !== dbtPin ||
        await hash(right.review) !== catalogPin) return unknown("UNREVIEWED_MAPPING");
    const comparison = await compareMonthlyScopes(left, right, [await hash(left.review), catalogPin]);
    if (comparison.status === "unknown") return comparison;
    if (!await checkDbt(left)) return unknown("DBT_PATH_UNVERIFIED");
    const gap = checkCatalog(right);
    if (gap) return unknown(gap);
    return { ...comparison, evidence: { left: dbtPin, right: catalogPin }, provider: right.review.source,
      sourceAuthenticated: false as const, deploymentVerified: false as const };
  } catch { return unknown("INVALID_INPUT"); }
}
