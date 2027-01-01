import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FieldReview } from "../../integrations/dbt/field-impact";
import type { PostgresFieldMapping } from "../../integrations/dbt/postgres-candidate";
import { forecastPostgresImpact } from "../../integrations/dbt/postgres-impact";
import { trackPostgresImpact, type ImpactExpectation } from "../../integrations/dbt/postgres-follow-up";
import { openPostgresSqliteControl, openSemanticPostgresControl } from "../../integrations/postgresql/sqlite-control";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { cardMetric, cardWorkspace } from "../fixtures/monthly-cards";
import { pgAgentOrigin } from "../fixtures/postgresql-agent";
import { initializePostgresLocalFixture, initializeSemanticFixture } from "../fixtures/postgresql-local-store";

// The PR reporter supplies its own verified pair. The integration suites must
// select the output of a local parse, never an artifact from another checkout.
export const pair = process.env.CARDS_DBT_PAIR ?? "cards-dbt-unconfigured";
if (!/^cards-dbt-[a-z0-9_-]+$/.test(pair)) throw new Error("Invalid fixture directory");
const { CARDS_DBT_BASELINE: base, CARDS_DBT_REVISED: revised } = process.env;
if (process.env.CARDS_DBT_PAIR !== undefined &&
    (!/^[0-9a-f]{64}$/.test(base ?? "") || !/^[0-9a-f]{64}$/.test(revised ?? "") || base === revised)) {
  throw new Error("Set distinct V1 and V2 digests from parse_pair.py");
}
export const originalManifestDigest = "sha256:" + base;
export const revisedManifestDigest = "sha256:" + revised;

export async function revisedMapping(): Promise<PostgresFieldMapping> {
  const { activity } = cardReviews(originalManifestDigest);
  const { sourceId, definition } = cardMetric("active", 2);
  return {
    tenantId: "T1", ownerId: "google:active-owner", sourceRevision: sourceId, ruleRevision: "minimum-3",
    manifestDigest: revisedManifestDigest, reviewDigest: await sha256Text(canonicalControlJson(activity)),
    definitionDigest: await sha256Text(canonicalControlJson(definition)),
    primaryKey: ["tenant_id", "report_month", "card_id"],
    columns: {
      tenant_id: { type: "text", nullable: false }, report_month: { type: "date", nullable: false },
      card_id: { type: "text", nullable: false }, is_active: { type: "boolean", nullable: false },
    },
  };
}

export function cardReviews(originalManifestDigest: string) {
  // Synthetic, owner-side review, not derived from the proposed manifest.
  const common = { project: "odap_cards", database: "odap_pg_fixture", schema: "metrics", sourceName: "synthetic",
    countColumn: "card_id", monthColumn: "report_month", originalManifestDigest };
  const activity: FieldReview = { ...common, model: "card_month", entity: "activity", metric: "monthly_active_cards",
    sourceTable: "card_totals", inputColumn: "successful_txn_count", flagColumn: "is_active",
    revisions: [
      { ruleRevision: "minimum-1", evidenceRef: "v1/models/card_month.sql",
        codeDigest: "sha256:09a8e4d7ea78815bcc5cf1edde3b714ed2803926ad94b66092257fdb677a2cef",
        dbtChecksum: "f51dbe4705de722a986c882d45ab57e09f8f00fa03734386a2bf859bbfe07bc7" },
      { ruleRevision: "minimum-3", evidenceRef: "v2/models/card_month.sql",
        codeDigest: "sha256:543dafdca3c4e8ff288413080390408badb5b94533abdc92861e8c7b148b76d8",
        dbtChecksum: "6dc534d6dd0bc4d3d69dce71bf7d5f9cc999b0c5977d713ff7ba4bfb9ce14d59" },
    ] };
  const issuance: FieldReview = { ...common, model: "issuance_events", entity: "issuance", metric: "monthly_issued_cards",
    sourceTable: "card_issues", inputColumn: "is_success", flagColumn: "is_success",
    revisions: [{ ruleRevision: "issuance-v1", evidenceRef: "v1/models/issuance_events.sql",
      codeDigest: "sha256:3b8678eb83c607825b9e379b91160e33e5877dfe3e3682d345fb6914981aeb61",
      dbtChecksum: "704f9089cf2b5b7d557983f64ca97c6d9d6e199f050f66221940ff5e58a42f4c" }] };
  return { activity, issuance };
}

type Lines = Awaited<ReturnType<typeof cardWorkspace>>;
export async function impactContext(line: Lines["active"], review: FieldReview, before: string, proposed: string) {
  const definitionDigest = await sha256Text(canonicalControlJson(line.definition));
  const scope = { tenantId: "T1", releaseId: line.releaseId, definitionDigest };
  const inventory = { ...scope, snapshotRef: line.line + "-inventory", tasks: [line.line + "-task"],
    caches: [line.line + "-cache"] };
  const observedAtMs = Date.now();
  const binding = { ...scope, ownerId: line.owner.principalId, sourceRevision: line.sourceId, audience: pgAgentOrigin,
    reviewDigest: await sha256Text(canonicalControlJson(review)),
    inventoryPin: { digest: await sha256Text(canonicalControlJson(inventory)), observedAtMs,
      expiresAtMs: observedAtMs + 300_000 } };
  return { binding, inventory,
    report: () => forecastPostgresImpact(line.owner, binding, review, inventory, before, proposed),
    track: (labels?: ImpactExpectation[]) =>
      trackPostgresImpact(line.owner, binding, review, inventory, before, proposed, labels) };
}

export async function withStore(check: (lines: Lines) => Promise<void>, semantic = false) {
  const directory = await mkdtemp(resolve(".tmp", "cards-impact-"));
  try {
    const file = join(directory, "control.db");
    if (semantic) initializeSemanticFixture(file);
    else initializePostgresLocalFixture(file);
    const store = semantic ? openSemanticPostgresControl(file) : openPostgresSqliteControl(file);
    try { await check(await cardWorkspace(store.db, 40)); }
    finally { store.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}
