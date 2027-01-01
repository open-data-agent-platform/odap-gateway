import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, expect, it, vi } from "vitest";
import * as control from "../../lib/postgresql-control";
import { compareDbtField } from "../../integrations/dbt/field-impact";
import { forecastPostgresImpact, summarizeImpact } from "../../integrations/dbt/postgres-impact";
import { proposeDbtPostgresCandidate } from "../../integrations/dbt/postgres-candidate";
import { recordUnavailable } from "../../integrations/postgresql/semantic-control";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { retireSemanticRelease } from "../../lib/semantic-candidate-storage";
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

it("freezes scoped prelabels and counts only later decisions for the original grants", () =>
  withStore(async ({ active, issued }) => {
    const a = await context(active, activity), b = await context(issued, issuance);
    expect((await a.track()).followUp).toBeNull();
    const grant = await active.grant("tracked"), control = await issued.grant("control");
    const unknown = await impactContext(active, activity, before, "{}");
    expect((await unknown.track()).followUp).toBeNull();
    const label = { tenantId: "T1", releaseId: active.releaseId, requestId: grant.requestId,
      contractId: grant.contractId, expected: "unchanged" as const };
    for (const invalid of [{ tenantId: "T2" }, { releaseId: issued.releaseId }, { requestId: control.requestId },
      { contractId: control.contractId }]) {
      await expect(a.track([{ ...label, ...invalid }])).rejects.toThrow(PostgresControlDenied);
    }
    await expect(a.track([label, label])).rejects.toThrow(PostgresControlDenied);
    const missed = await b.track([{ ...label, releaseId: issued.releaseId, requestId: control.requestId,
      contractId: control.contractId, expected: "affected" }]);
    expect(await missed.followUp?.(issued.owner)).toMatchObject({
      prediction: "unchanged", prelabels: { affected: 1, missedByForecast: 1, extraFlags: 0 } });
    expect(await (await b.track()).followUp?.(issued.owner)).toMatchObject({
      prelabels: { affected: 0, unchanged: 0, unlabeled: 1, missedByForecast: 0 } });

    const deny = (id: string) => recordUnavailable(active.reader, id);
    await deny(grant.requestId);
    const { forecast, followUp } = await a.track([label]);
    if (!followUp) throw new Error("Missing cohort");
    label.requestId = control.requestId;
    forecast.grants.length = 0;
    await deny((await active.grant("later")).requestId);
    expect(await followUp(active.owner)).toMatchObject({ grants: 1, unobserved: 1, otherDenials: 0 });
    await deny(grant.requestId);
    await deny(grant.requestId);
    const report = await followUp(active.owner);
    expect(report).toEqual({ phase: "follow-up", prediction: "affected", grants: 1, bound: 0,
      checked: 0, claimed: 0, reapprovalRequired: 0, paused: 0, otherDenials: 1, unobserved: 0,
      authorizationGranted: false, prelabels: { affected: 0, unchanged: 1, unlabeled: 0,
        missedByForecast: 0, extraFlags: 1, reapprovalOnUnchanged: 0, unresolvedUnchanged: 1 } });
    expect(JSON.stringify(report)).not.toMatch(/tracked|T1|active-|google:|sha256/);
    // Synthetic ledger event, not evidence of a real change or its cause.
    await pgRun(active.owner.db, `INSERT INTO pg_semantic_decisions(tenant_id,request_id,stage,reason)
      VALUES('T1',?,'preflight','REAPPROVAL_REQUIRED')`, [grant.requestId]);
    expect(await followUp(active.owner)).toMatchObject({ reapprovalRequired: 1, otherDenials: 1,
      prelabels: { extraFlags: 1, reapprovalOnUnchanged: 1, unresolvedUnchanged: 0 } });
    for (const caller of [active.reader, issued.owner, { ...active.owner, tenantId: "T2" }])
      await expect(followUp(caller)).rejects.toThrow(PostgresControlDenied);
    await pgRun(active.owner.db, "UPDATE control_memberships SET active=0 WHERE tenant_id='T1' AND principal_id=?",
      [active.owner.principalId]);
    await expect(followUp(active.owner)).rejects.toThrow(PostgresControlDenied);
  }, true));

it("does not truncate the owner queue at 25, and keeps cache dependencies without grants", () =>
  withStore(async ({ active }) => {
    const a = await context(active, activity);
    expect(await a.report()).toMatchObject({ grants: [], caches: ["active-cache"] });
    for (let i = 0; i < 26; i++) await active.grant("pending-" + (100 + i));
    const first = await listUnclaimedPostgresGrants(active.owner, pgAgentOrigin, {});
    expect(first.grants).toHaveLength(25);
    expect(first.nextAfterRequestId).toBe("pending-124");
    expect(await listUnclaimedPostgresGrants(active.owner, pgAgentOrigin, { afterRequestId: first.nextAfterRequestId }))
      .toMatchObject({ grants: [{ requestId: "pending-125" }], nextAfterRequestId: null });
    const report = await a.report();
    if (report.status === "unknown") throw new Error(report.reason);
    expect(report.grants.map(g => g.requestId)).toEqual(Array.from({ length: 26 }, (_, i) => "pending-" + (100 + i)));
  }));

// Interleave a real control change after compilation, without a timing-dependent sleep.
async function duringPreview<T>(change: () => Promise<void>, run: () => Promise<T>) {
  const preview = control.previewPostgresRead;
  const spy = vi.spyOn(control, "previewPostgresRead").mockImplementationOnce(async (...args) => {
    const result = await preview(...args);
    await change();
    return result;
  });
  try { return await run(); }
  finally { spy.mockRestore(); }
}

it("captures grants after mapping validation, not the page seen before a stop and replacement", () =>
  withStore(async ({ active }) => {
    const a = await context(active, activity);
    await active.grant("before");
    const report = await duringPreview(async () => {
      await stopPostgresRead(active.reader, "before");
      await active.grant("after");
    }, a.report);
    expect(report).toMatchObject({ status: "affected", grants: [{ requestId: "after" }] });
  }));

it("does not disclose a cohort to an owner disabled during analysis", () =>
  withStore(async ({ active }) => {
    const a = await context(active, activity);
    await active.grant("private");
    await expect(duringPreview(async () => {
      await pgRun(active.owner.db, "UPDATE control_memberships SET active=0 WHERE tenant_id='T1' AND principal_id=?",
        [active.owner.principalId]);
    }, a.report)).rejects.toThrow(PostgresControlDenied);
  }));

it("does not report an empty cohort if the reviewed release retires during analysis", () =>
  withStore(async ({ active }) => {
    const a = await context(active, activity);
    await expect(duringPreview(async () => {
      await retireSemanticRelease(active.owner, active.releaseId, "synthetic retirement");
    }, a.report)).rejects.toThrow(PostgresControlDenied);
    expect((await a.report()).reason).toBe("RELEASE_UNVERIFIED");
  }));

it("pins the host inventory and review before the first async check", () =>
  withStore(async ({ active }) => {
    const field = structuredClone(activity), a = await context(active, field);
    const pending = a.report();
    field.inputColumn = "different";
    a.inventory.tasks.push("extra-task");
    a.binding.inventoryPin.digest = "different";
    a.binding.reviewDigest = "different";
    expect(await pending).toMatchObject({ status: "affected", tasks: ["active-task"] });
  }));

it("does not count a substituted task, dropped cache or renamed inventory on the same release", () =>
  withStore(async ({ active }) => {
    await active.grant("private-grant");
    const { binding, inventory } = await context(active, activity);
    for (const change of [{ tasks: ["replacement"] }, { caches: [] }, { snapshotRef: "other" },
      { tasks: new Array<string>(1) }]) {
      const report = await forecastPostgresImpact(active.owner, binding, activity,
        { ...inventory, ...change }, before, proposed);
      expect(summarizeImpact(report)).toMatchObject({
        status: "unknown", reason: "INVENTORY_UNVERIFIED", owner: "application-owner", counts: null });
      expect(report).not.toHaveProperty("grants");
    }
  }));

it("distinguishes an explicitly reviewed empty inventory from an unpinned or expired one", () =>
  withStore(async ({ active }) => {
    const { binding, inventory } = await context(active, activity);
    const empty = { ...inventory, tasks: [], caches: [] };
    const { inventoryPin, ...scope } = binding;
    const digest = await sha256Text(canonicalControlJson(empty));
    const now = Date.now();
    const valid = { ...inventoryPin, digest, observedAtMs: now };
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const report = (pin?: typeof valid) => forecastPostgresImpact(active.owner,
        { ...scope, inventoryPin: pin }, activity, empty, before, proposed);
      expect(summarizeImpact(await report(valid)).counts).toEqual({ unclaimed: 0, tasks: 0, caches: 0 });
      for (const pin of [undefined, { ...valid, observedAtMs: now + 1 },
        { ...valid, observedAtMs: now - 1, expiresAtMs: now }, { ...valid, expiresAtMs: Infinity }]) {
        expect(summarizeImpact(await report(pin))).toMatchObject({
          status: "unknown", reason: "INVENTORY_UNVERIFIED", counts: null });
      }
      const partial = { ...empty, partial: true };
      const partialPin = { ...valid, digest: await sha256Text(canonicalControlJson(partial)) };
      expect((await forecastPostgresImpact(active.owner, { ...scope, inventoryPin: partialPin },
        activity, partial, before, proposed)).reason).toBe("INVENTORY_UNVERIFIED");
    } finally { clock.mockRestore(); }
  }));

it("withholds the cohort and follow-up when the inventory expires during the grant read", () =>
  withStore(async ({ active }) => {
    await active.grant("private-grant");
    const a = await context(active, activity);
    const { observedAtMs, expiresAtMs } = a.binding.inventoryPin;
    const clock = vi.spyOn(Date, "now").mockReturnValue(observedAtMs);
    const read = control.snapshotPostgresGrants;
    const spy = vi.spyOn(control, "snapshotPostgresGrants").mockImplementationOnce(async (...args) => {
      const grants = await read(...args);
      clock.mockReturnValue(expiresAtMs);
      return grants;
    });
    try {
      const { forecast, followUp } = await a.track();
      expect(spy).toHaveBeenCalledOnce();
      expect(summarizeImpact(forecast)).toMatchObject({
        status: "unknown", reason: "INVENTORY_UNVERIFIED", counts: null });
      expect(forecast).not.toHaveProperty("grants");
      expect(followUp).toBeNull();
    } finally {
      spy.mockRestore();
      clock.mockRestore();
    }
  }, true));

it("reports unknown instead of sampling or counting a partial cohort beyond the tracking limit", () =>
  withStore(async ({ active }) => {
    const { db, principalId } = active.owner, a = await context(active, activity);
    await active.grant("seed");
    await pgRun(db, `INSERT INTO postgresql_read_requests
      (tenant_id,id,requester_id,release_id,source_id,action_json,action_digest,statement_digest)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<999)
      SELECT tenant_id,'batch-'||i,requester_id,release_id,source_id,action_json,action_digest,statement_digest
      FROM postgresql_read_requests CROSS JOIN n WHERE tenant_id='T1' AND id='seed'`, []);
    await pgRun(db, `INSERT INTO postgresql_read_approvals(tenant_id,request_id,contract_id,approved_by)
      SELECT tenant_id,id,'contract-'||id,? FROM postgresql_read_requests WHERE tenant_id='T1' AND id LIKE 'batch-%'`,
      [principalId]);
    expect(summarizeImpact(await a.report()).counts?.unclaimed).toBe(1000);
    await active.grant("overflow");
    const { forecast, followUp } = await a.track();
    expect(summarizeImpact(forecast)).toMatchObject({
      status: "unknown", reason: "GRANT_LIMIT_EXCEEDED", owner: "metric-owner", counts: null });
    expect(forecast).not.toHaveProperty("grants");
    expect(followUp).toBeNull();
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
