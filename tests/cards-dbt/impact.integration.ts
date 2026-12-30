import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { compareDbtField } from "../../integrations/dbt/field-impact";
import { forecastPostgresImpact, summarizeImpact } from "../../integrations/dbt/postgres-impact";
import { proposeDbtPostgresCandidate } from "../../integrations/dbt/postgres-candidate";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { approvePostgresRevision, claimPostgresRead, inspectPostgresRead, inspectPostgresRevision,
  listUnclaimedPostgresGrants, PostgresControlDenied, preparePostgresDispatch, previewPostgresRead,
  promotePostgresRevision, reviewPostgresRevision, stopPostgresRead, validatePostgresRevision } from "../../lib/postgresql-control";
import { cardMetric } from "../fixtures/monthly-cards";
import { pgAccess, pgRun } from "../fixtures/postgresql-control";
import { pgAgentOrigin } from "../fixtures/postgresql-agent";
import { cardReviews, impactContext, originalManifestDigest, pair, revisedMapping, withStore } from "./fixture";

let before: string, proposed: string;
beforeAll(async () => {
  expect(pair).toMatch(/^cards-dbt-[a-z0-9_-]+$/);
  const read = (version: string) => readFile(join(".tmp", pair, version, "target", "manifest.json"), "utf8");
  before = await read("v1");
  proposed = await read("v2");
  expect(await sha256Text(before)).toBe(originalManifestDigest);
});

const { activity, issuance } = cardReviews(originalManifestDigest);
const context = (line: Parameters<typeof impactContext>[0], review: typeof activity) =>
  impactContext(line, review, before, proposed);

it("traces only outstanding approvals, with distinct tasks and caches, without changing either line", () =>
  withStore(async ({ active, issued }) => {
    const pending = await active.grant("pending"), control = await issued.grant("control");
    const used = await (await active.grant("used")).verify();
    const { row } = await preparePostgresDispatch(used.access, used.requestId, used.proof);
    expect(await claimPostgresRead(used.access, row, "consumed", used.proof)).toBe(true);
    await active.grant("stopped");
    await stopPostgresRead(active.reader, "stopped");
    const a = await context(active, activity), b = await context(issued, issuance);
    const counts = () => active.owner.db.prepare(`SELECT
      (SELECT count(*) FROM postgresql_read_approvals) AS approvals,
      (SELECT count(*) FROM postgresql_read_claims) AS claims,
      (SELECT count(*) FROM postgresql_read_stops) AS stops`).first();
    const prior = await counts();
    expect(prior).toEqual({ approvals: 4, claims: 1, stops: 1 });
    expect(await listUnclaimedPostgresGrants(active.owner, pgAgentOrigin, {}, "active-release-v2"))
      .toEqual({ grants: [], nextAfterRequestId: null });
    const changed = await a.report(), stable = await b.report();
    expect(changed).toMatchObject({ phase: "prediction", deployment: "unverified", status: "affected",
      evidence: { from: { ruleRevision: "minimum-1" }, to: { ruleRevision: "minimum-3" },
        path: { inputColumn: "successful_txn_count", flagColumn: "is_active", metricId: "metric.odap_cards.monthly_active_cards" } },
      grants: [{ contractId: pending.contractId }], tasks: ["active-task"], caches: ["active-cache"] });
    expect(stable).toMatchObject({ status: "unchanged", grants: [{ contractId: control.contractId }],
      tasks: ["issued-task"], caches: ["issued-cache"] });
    expect(await counts()).toEqual(prior);
    for (const [line, grant] of [[active, pending], [issued, control]] as const) {
      expect(await inspectPostgresRead(line.owner, grant.requestId)).toMatchObject({
        intent_id: null, stopped_at: null, contractState: "authorized" });
    }
    const summary = [changed, stable].map(summarizeImpact);
    expect(JSON.stringify(summary)).not.toMatch(/pending|control|T1|active-|issued-|card_|sha256|google:|sql/i);
    console.info(JSON.stringify({ prior, after: await counts(), summary }));
  }));

it("does not truncate the owner queue at 25, and keeps cache dependencies without grants", () =>
  withStore(async ({ active }) => {
    const a = await context(active, activity);
    expect(await a.report()).toMatchObject({ grants: [], caches: ["active-cache"] });
    for (let i = 0; i < 26; i++) await active.grant("pending-" + (100 + i));
    const report = await a.report();
    if (report.status === "unknown") throw new Error(report.reason);
    expect(report.grants.map(g => g.requestId)).toEqual(Array.from({ length: 26 }, (_, i) => "pending-" + (100 + i)));
  }));

it("requires an active owner, trusted mapping and scoped inventories even for an apparently empty impact", () =>
  withStore(async ({ active, issued }) => {
    const { binding, inventory } = await context(active, activity);
    for (const viewer of [active.reader, issued.owner, { ...active.owner, tenantId: "T2" }]) {
      await expect(forecastPostgresImpact(viewer, { ...binding, ownerId: viewer.principalId },
        activity, inventory, before, proposed)).rejects.toThrow(PostgresControlDenied);
    }
    for (const invalid of [null, { ...inventory, tenantId: "T2" }, { ...inventory, releaseId: issued.releaseId },
      { ...inventory, definitionDigest: "wrong" }, { ...inventory, tasks: ["x", "x"] }]) {
      const report = await forecastPostgresImpact(active.owner, binding, activity, invalid, before, proposed);
      expect(summarizeImpact(report)).toMatchObject({ status: "unknown", owner: "application-owner", counts: null });
    }
    expect(await forecastPostgresImpact(active.owner, binding, { ...activity, inputColumn: "other" },
      inventory, before, proposed)).toMatchObject({ status: "unknown", reason: "MAPPING_UNVERIFIED" });
    expect(await forecastPostgresImpact(active.owner, { ...binding, sourceRevision: "other" }, activity,
      inventory, before, proposed)).toMatchObject({ status: "unknown", reason: "MAPPING_UNVERIFIED" });
    expect(await forecastPostgresImpact(active.owner, { ...binding, releaseId: "missing" }, activity,
      inventory, before, proposed)).toMatchObject({ status: "unknown", reason: "RELEASE_UNVERIFIED" });
    const missing = await forecastPostgresImpact(active.owner, binding, activity, inventory, before, "{}");
    expect(summarizeImpact(missing)).toEqual({ phase: "prediction", deployment: "unverified",
      status: "unknown", owner: "data-platform", reason: "UNSUPPORTED_EXPORT", counts: null });
  }));

const model = "model.odap_cards.card_month", metric = "metric.odap_cards.monthly_active_cards";
it("distinguishes harmless prose from dependency gaps, scope drift and unreviewed code", async () => {
  const copy = JSON.parse(proposed);
  copy.metrics[metric].description = "copy change";
  expect(await compareDbtField(proposed, JSON.stringify(copy), {
    ...activity, originalManifestDigest: await sha256Text(proposed),
  })).toMatchObject({ status: "unchanged" });
  for (const [reason, mutate] of [
    ["UNSUPPORTED_EXPORT", () => { copy.metadata.adapter_type = "bigquery"; }],
    ["RESOURCE_UNVERIFIED", () => { delete copy.sources["source.odap_cards.synthetic.card_totals"]; }],
    ["RESOURCE_UNVERIFIED", () => { copy.disabled[model] = []; }],
    ["RESOURCE_UNVERIFIED", () => { copy.nodes.duplicate = copy.nodes[model]; }],
    ["DEPENDENCY_UNVERIFIED", () => { copy.parent_map[model] = []; }],
    ["DEPENDENCY_UNVERIFIED", () => { copy.child_map["source.odap_cards.synthetic.card_issues"].push(model); }],
    ["DEPENDENCY_UNVERIFIED", () => { copy.nodes[model].depends_on.macros.push("unknown"); }],
    ["FIELD_REVIEW_REQUIRED", () => { copy.nodes[model].raw_code += " "; }],
    ["FIELD_REVIEW_REQUIRED", () => { copy.nodes[model].checksum.checksum = "0".repeat(64); }],
    ["SCOPE_CHANGED", () => { copy.metrics[metric].filter = null; }],
    ["SCOPE_CHANGED", () => { copy.nodes[model].config.alias = "different"; }],
  ] as const) {
    Object.assign(copy, JSON.parse(proposed));
    mutate();
    expect(await compareDbtField(before, JSON.stringify(copy), activity), reason).toMatchObject({
      status: "unknown", owner: "data-platform", reason });
  }
  expect(await compareDbtField(proposed, before, activity)).toMatchObject({ reason: "BASELINE_MISMATCH" });
  expect(await compareDbtField(before, '{"x":1,"x":2}', activity)).toMatchObject({ reason: "INVALID_MANIFEST" });
  expect(await compareDbtField(before, proposed, { ...activity, revisions: activity.revisions.slice(0, 1) }))
    .toMatchObject({ status: "unknown", reason: "FIELD_REVIEW_REQUIRED" });
});

it("rejects a different grain even if it appears in both trusted and proposed artifacts", async () => {
  for (const change of ["key", "month"]) {
    const copy = JSON.parse(before);
    const semantic = copy.semantic_models["semantic_model.odap_cards.card_month"];
    if (change === "key") semantic.entities[0].expr = "card_id";
    else semantic.dimensions.find((d: { type: string }) => d.type === "time").type_params.time_granularity = "day";
    const raw = JSON.stringify(copy);
    expect(await compareDbtField(raw, raw, { ...activity, originalManifestDigest: await sha256Text(raw) }))
      .toMatchObject({ status: "unknown", reason: "SCOPE_CHANGED" });
  }
});

it("submits a separate PostgreSQL candidate only for the reviewed source; never releases or grants on import", () =>
  withStore(async ({ active, issued }) => {
    const { owner } = active, { db } = owner, reviewer = pgAccess(db, "reviewer", "T1");
    const mapping = await revisedMapping(), revisionId = "active-revision-v2";
    const { sourceId, releaseId, action, definition } = cardMetric("active", 2);
    const submit = (evidence = mapping, caller = reviewer) =>
      proposeDbtPostgresCandidate(caller, revisionId, before, proposed, activity, evidence);
    await expect(submit()).rejects.toThrow(PostgresControlDenied);
    // Catalog fixture only. A head update in SQLite is not an observed deployment.
    await pgRun(db, `INSERT INTO postgresql_source_versions
      SELECT tenant_id,?,target,owner_id,connection_ref,connection_digest,source_json,role_name,budget_id,valid_until
      FROM postgresql_source_versions WHERE tenant_id='T1' AND id=?`, [sourceId, active.sourceId]);
    await pgRun(db, "UPDATE postgresql_source_heads SET source_id=? WHERE tenant_id='T1' AND source_id=?",
      [sourceId, active.sourceId]);
    for (const invalid of [
      { tenantId: "T2" }, { ownerId: issued.owner.principalId }, { sourceRevision: issued.sourceId },
      { manifestDigest: originalManifestDigest }, { ruleRevision: "minimum-1" }, { reviewDigest: "missing" },
      { definitionDigest: await sha256Text(canonicalControlJson(active.definition)) },
      { primaryKey: ["card_id"] },
      { columns: { ...mapping.columns, card_id: { type: "text", nullable: true } } },
      { columns: { ...mapping.columns, is_active: { type: "text", nullable: false } } },
      { columns: { ...mapping.columns, report_month: { type: "timestamp", nullable: false } } },
    ]) await expect(submit({ ...mapping, ...invalid })).rejects.toThrow(PostgresControlDenied);
    await expect(submit(mapping, active.reader)).rejects.toThrow(PostgresControlDenied);
    await expect(proposeDbtPostgresCandidate(reviewer, revisionId, before, proposed,
      { ...activity, inputColumn: "other" }, mapping)).rejects.toThrow(PostgresControlDenied);
    expect(await db.prepare("SELECT count(*) AS n FROM semantic_candidate_revisions").first()).toEqual({ n: 2 });
    const result = await submit();
    expect(result.mappingDigest).toBe(await sha256Text(canonicalControlJson(mapping)));
    expect(await reviewPostgresRevision(owner, revisionId)).toMatchObject({
      definition_json: canonicalControlJson(definition), definition_digest: mapping.definitionDigest,
      provenance_ref: ["dbt-postgres-v1", mapping.manifestDigest, mapping.reviewDigest, result.mappingDigest].join("/"),
    });
    const approvalId = "active-approval-v2", promotion = { releaseId, revisionId, approvalId };
    const review = { revisionId, reviewedDigest: result.definitionDigest, evidenceRef: result.provenanceRef };
    expect(await inspectPostgresRevision(owner, revisionId)).toMatchObject({ state: "candidate", approvalId: null, releaseId: null });
    await expect(promotePostgresRevision(owner, promotion)).rejects.toThrow();
    await expect(approvePostgresRevision(owner, { ...review, approvalId })).rejects.toThrow();
    await expect(validatePostgresRevision(reviewer, review)).rejects.toThrow();
    await validatePostgresRevision(owner, review);
    await approvePostgresRevision(owner, { ...review, approvalId });
    await promotePostgresRevision(owner, promotion);
    expect((await previewPostgresRead(owner, releaseId, action)).compiled.definitionDigest).toBe(mapping.definitionDigest);
    expect(await db.prepare("SELECT count(*) AS n FROM postgresql_read_approvals").first()).toEqual({ n: 0 });
  }));
