import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { beforeAll, expect, it } from "vitest";
import { compareDbtField } from "../../integrations/dbt/field-impact";
import { compareMonthlyCatalog } from "../../integrations/semantic-metadata/monthly-catalog";
import { catalogReviewFindings, exportCatalogReview, replayCatalogReview } from "../../integrations/semantic-metadata/monthly-catalog-review";
import { compareMonthlyScopes, type MonthlyReview } from "../../integrations/semantic-metadata/monthly-scope";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { cardReviews, originalManifestDigest, pair, revisedManifestDigest } from "./fixture";

const { activity } = cardReviews(originalManifestDigest);
const pin = (review: MonthlyReview) => sha256Text(canonicalControlJson(review));
async function snapshot(version: 1 | 2) {
  expect(pair).toMatch(/^cards-dbt-[a-z0-9_-]+$/);
  const capture = await readFile(join(".tmp", pair, "v" + version, "target", "manifest.json"), "utf8");
  const dependency = JSON.parse(capture).nodes["model.odap_cards.card_month"].raw_code as string;
  const minimum = version === 1 ? 1 : 3;
  const rule = activity.revisions.find(r => r.ruleRevision === "minimum-" + minimum)!;
  const review: MonthlyReview = { profile: "monthly-activity-v1", tenantId: "T1", metric: activity.metric,
    source: "dbt", unit: "card", grain: "tenant-month-card", zone: "Asia/Shanghai",
    start: "2026-11-01", endExclusive: "2026-12-01", filter: "active", minimumSuccessfulTransactions: minimum,
    captureDigest: version === 1 ? originalManifestDigest : revisedManifestDigest, dependencyDigest: rule.codeDigest };
  return { capture, dependency, review };
}

let v1: Awaited<ReturnType<typeof snapshot>>, v2: typeof v1;
beforeAll(async () => {
  v1 = await snapshot(1);
  v2 = await snapshot(2);
  expect(await compareDbtField(v1.capture, v2.capture, activity)).toMatchObject({ status: "affected" });
});

it("detects the reviewed rule change across the original dbt captures", async () => {
  const pins = [await pin(v1.review), await pin(v2.review)] as const;
  expect(await compareMonthlyScopes(v1, v2, pins)).toEqual({ status: "different", authority: "none",
    evidence: { left: pins[0], right: pins[1] },
    differences: [{ key: "minimumSuccessfulTransactions", left: 1, right: 3 }] });
  for (const dependency of ["", v1.dependency]) {
    expect(await compareMonthlyScopes(v1, { ...v2, dependency }, pins)).toMatchObject({
      status: "unknown", right: "DEPENDENCY_UNVERIFIED", authority: "none" });
  }
  expect(await compareMonthlyScopes(v1, { ...v2, capture: v1.capture }, pins)).toMatchObject({
    status: "unknown", right: "CAPTURE_UNVERIFIED" });
});

it("compares only separately pinned scope facts, never values or provider syntax", async () => {
  // A synthetic second encoding, not a vendor export.
  const capture = '{"metric":"monthly_active_cards","value":4}', dependency = "successes > 0";
  const base: MonthlyReview = { ...v1.review, source: "synthetic", captureDigest: await sha256Text(capture),
    dependencyDigest: await sha256Text(dependency) };
  const left = await pin(v1.review);
  const compare = async (changes: Partial<MonthlyReview>, approved?: string) => {
    const review = { ...base, ...changes };
    return compareMonthlyScopes(v1, { review, capture, dependency }, [left, approved ?? await pin(review)]);
  };
  expect(await compare({})).toMatchObject({ status: "same-within-scope", authority: "none", differences: [] });
  expect(await compare({ unit: "account", grain: "tenant-month-account", zone: "UTC", start: "2026-11-02",
    endExclusive: "2026-11-30", filter: "active-not-closed" })).toMatchObject({
    status: "different", authority: "none", differences: ["unit", "grain", "zone", "start", "endExclusive", "filter"]
      .map(key => ({ key })) });
  expect(await compare({ zone: "UTC" }, await pin(base))).toMatchObject({ status: "unknown", right: "UNREVIEWED_MAPPING" });
  for (const change of [{ tenantId: "T2" }, { metric: "another" }, { start: "2026-11-31" },
    { endExclusive: base.start }, { minimumSuccessfulTransactions: 0 }, { unit: "account" },
    { ...base, value: 4 }] as const) {
    expect(await compare(change)).toMatchObject({ status: "unknown", authority: "none" });
  }
});

// Synthetic catalog material, never a claim about a live vendor workspace.
const unity = `version: 1.1
source: demo.metrics.card_month
filter: is_active = true
dimensions:
  - name: tenant_id
    expr: tenant_id
  - name: report_month
    expr: report_month
measures:
  - name: monthly_active_cards
    expr: COUNT(*)
`;
const snow = {
  profile: "snowflake-monthly-projection-v1", account: "demo", view: "demo.metrics.activity",
  revision: "v1", relation: "demo.metrics.card_month", measure: "monthly_active_cards",
  aggregate: "COUNT_ROWS", filter: "active-not-closed",
};
async function catalog(source: "unity-catalog" | "snowflake", capture: string, overrides = {}) {
  const review: MonthlyReview = { ...v1.review, source, captureDigest: await sha256Text(capture),
    filter: source === "unity-catalog" ? "active" : "active-not-closed" };
  const dependency = canonicalControlJson({ profile: "monthly-input-v1", tenantId: "T1", provider: source,
    instance: "demo", view: "demo.metrics.activity", revision: "v1", relation: "demo.metrics.card_month",
    metric: "monthly_active_cards", captureDigest: review.captureDigest, grain: "tenant-month-card",
    uniqueRows: true, zone: "Asia/Shanghai", start: "2026-11-01", endExclusive: "2026-12-01",
    minimumSuccessfulTransactions: 1, ...overrides });
  review.dependencyDigest = await sha256Text(dependency);
  return { review, dependency, capture };
}
const approvedPath = (snapshot: typeof v1, field = activity) =>
  sha256Text(canonicalControlJson({ review: snapshot.review, field }));

it("recomputes each decision independently and reports missing references without echoing inputs", async () => {
  const dbt = { ...v1, field: activity };
  const uc = await catalog("unity-catalog", unity);
  const sf = await catalog("snowflake", JSON.stringify(snow));
  const pins = [await approvedPath(v1), await pin(sf.review)] as const;
  const raw = JSON.stringify({ dbt, catalog: sf });
  const handoff = await exportCatalogReview(raw, pins);
  if (!("packet" in handoff)) throw new Error("Expected a reviewed capture");
  const { packet, digest } = handoff;
  const text = JSON.stringify(handoff);
  expect(text).not.toMatch(/demo\.|card_month|monthly_active|is_active|SELECT|raw_code|active-not-closed/i);
  expect(packet).toMatchObject({ dbt: { capture: originalManifestDigest, dependency: v1.review.dependencyDigest },
    catalog: { capture: sf.review.captureDigest, dependency: sf.review.dependencyDigest },
    decision: { status: "different", differences: ["filter"] }, issuerAuthenticated: false,
    deploymentVerified: false, authority: "none", warehouseJob: "unverified", monetaryCost: "unknown", delivery: "unverified" });
  expect(await replayCatalogReview(raw, pins, text, digest)).toMatchObject({ consistent: true, digest,
    decision: packet.decision, authority: "none", gaps: [] });
  const replay = (src: string, json = text, expected = digest) => replayCatalogReview(src, pins, json, expected);
  expect(await replay(raw, text, originalManifestDigest)).toMatchObject({
    consistent: false, gaps: ["registry.digest:mismatch"] });
  expect(await replay(raw + "\n")).toMatchObject({
    consistent: false, gaps: expect.arrayContaining(["handoff.packet.inputDigest:mismatch"]) });
  expect(await replay(JSON.stringify({ dbt, catalog: uc }))).toMatchObject({
    consistent: false, gaps: ["UNREVIEWED_MAPPING"] });
  expect(await replay(JSON.stringify({ dbt: { ...dbt, dependency: v2.dependency }, catalog: sf }))).toMatchObject({
    consistent: false, gaps: ["input.dbt.DEPENDENCY_UNVERIFIED"] });
  const mixed = { dbt: { ...dbt, capture: v2.capture }, catalog: { ...sf, dependency: uc.dependency } };
  expect(await replay(JSON.stringify(mixed))).toMatchObject({
    consistent: false, gaps: ["input.dbt.CAPTURE_UNVERIFIED", "input.catalog.DEPENDENCY_UNVERIFIED"] });
  const incompleteInputs = { dbt: { ...dbt, field: undefined }, catalog: { ...sf, dependency: undefined } };
  expect(await replay(JSON.stringify(incompleteInputs))).toMatchObject({
    consistent: false, gaps: ["input.dbt.field", "input.catalog.dependency"] });
  const incomplete = { ...packet, dbt: { ...packet.dbt, capture: undefined },
    catalog: { ...packet.catalog, dependency: undefined } };
  expect(await replay(raw, JSON.stringify({ packet: incomplete, digest }))).toMatchObject({ consistent: false,
    gaps: ["handoff.packet.dbt.capture:missing", "handoff.packet.catalog.dependency:missing"] });

  // A matching hash of the submitted report must never stand in for a fresh comparison.
  for (const [change, gap] of [
    [{ decision: { status: "same-within-scope", differences: [] } }, "decision.status:mismatch"],
    [{ authority: "approved" }, "authority:mismatch"],
    [{ issuerAuthenticated: true }, "issuerAuthenticated:mismatch"],
    [{ warehouseJob: "succeeded" }, "warehouseJob:mismatch"],
    [{ monetaryCost: 0 }, "monetaryCost:mismatch"],
    [{ delivery: "received" }, "delivery:mismatch"],
  ] as const) {
    const replacement = { ...packet, ...change };
    const replacementDigest = await sha256Text(canonicalControlJson(replacement));
    const result = await replay(raw, JSON.stringify({ packet: replacement, digest: replacementDigest }), replacementDigest);
    expect(result).toMatchObject({ consistent: false, authority: "none",
      gaps: expect.arrayContaining(["handoff.packet." + gap]) });
    expect(result).not.toHaveProperty("decision");
  }
  const extra = await replay(raw, JSON.stringify({ ...handoff, "private-field": "private-value" }));
  expect(extra).toMatchObject({ consistent: false, gaps: ["handoff:unexpected-field"] });
  expect(JSON.stringify(extra)).not.toContain("private");
  expect(await replay(raw, text.replace("{", '{"digest":"duplicate",'))).toMatchObject({
    consistent: false, gaps: ["handoff"] });
});

it("retains both findings for the same registered inputs even when both say different", async () => {
  const sf = await catalog("snowflake", JSON.stringify(snow), { endExclusive: "2026-11-30" });
  sf.review.endExclusive = "2026-11-30";
  const raw = JSON.stringify({ dbt: { ...v1, field: activity }, catalog: sf });
  const pins = [await approvedPath(v1), await pin(sf.review)] as const;
  const actual = await exportCatalogReview(raw, pins);
  if (!("packet" in actual)) throw new Error("Expected a reviewed capture");
  const { packet } = actual;
  const recorded = { status: "different", differences: ["zone", "endExclusive"] };
  const prior = { ...packet, decision: recorded };
  const digest = await sha256Text(canonicalControlJson(prior));
  const envelope = JSON.stringify({ packet: prior, digest });
  const findings = await catalogReviewFindings(raw, pins, envelope, digest);
  expect(findings).toEqual({
    profile: "monthly-catalog-findings-v1", consistent: false, comparison: "disagree",
    recordedDigest: digest, recomputedDigest: actual.digest, recorded,
    recomputed: { status: "different", differences: ["endExclusive", "filter"] },
    shared: ["endExclusive"], recordedOnly: ["zone"], recomputedOnly: ["filter"], gaps: [],
    reviewerAuthenticated: false, issuerAuthenticated: false, authority: "none", deploymentVerified: false,
    warehouseJob: "unverified", monetaryCost: "unknown", delivery: "unverified",
  });
  expect(await replayCatalogReview(raw, pins, envelope, digest)).toMatchObject({
    consistent: false, gaps: expect.arrayContaining(["handoff.packet.decision.differences:mismatch"]),
  });
  const stale = JSON.stringify({ packet: prior, digest: actual.digest });
  expect(await catalogReviewFindings(raw, pins, stale, actual.digest)).toMatchObject({
    consistent: false, gaps: ["registry.digest:mismatch"],
  });
  expect(await catalogReviewFindings(raw, pins, envelope, actual.digest)).toMatchObject({
    consistent: false, gaps: ["handoff.digest:mismatch"],
  });
  expect(await catalogReviewFindings(raw + "\n", pins, envelope, digest)).toMatchObject({
    consistent: false, gaps: ["handoff.packet.inputDigest:mismatch"],
  });
});

it("does not classify malformed or unrelated packets as reviewer disagreements even when re-pinned", async () => {
  const uc = await catalog("unity-catalog", unity);
  const raw = JSON.stringify({ dbt: { ...v1, field: activity }, catalog: uc });
  const pins = [await approvedPath(v1), await pin(uc.review)] as const;
  const actual = await exportCatalogReview(raw, pins);
  if (!("packet" in actual)) throw new Error("Expected a reviewed capture");
  const { packet } = actual;
  for (const change of [
    { decision: { status: "different", differences: [] } },
    { decision: { status: "same-within-scope", differences: ["unit"] } },
    { decision: { status: "different", differences: ["filter", "filter"] } },
    { decision: { status: "different", differences: ["filter", "unit"] } },
    { decision: { status: "different", differences: ["filter", "private-axis"] } },
    { decision: { ...packet.decision, "private-field": "private-value" } },
    { decision: null }, { decision: { status: "unknown" } },
    { dbt: { ...packet.dbt, capture: revisedManifestDigest } },
    { catalog: { ...packet.catalog, dependency: revisedManifestDigest } },
    { issuerAuthenticated: true }, { authority: "approved" }, { delivery: "received" },
  ]) {
    const changed = { ...packet, ...change };
    const digest = await sha256Text(canonicalControlJson(changed));
    const result = await catalogReviewFindings(raw, pins, JSON.stringify({ packet: changed, digest }), digest);
    expect(result).toMatchObject({ consistent: false, authority: "none" });
    expect(result.gaps.length).toBeGreaterThan(0);
    expect(result).not.toHaveProperty("comparison");
    expect(result).not.toHaveProperty("recomputed");
    expect(JSON.stringify(result)).not.toMatch(/private|demo\.|approved|received|sha256:/);
  }
});

it("cannot substitute another reviewed deployment input even when both decisions say different", async () => {
  const sf = await catalog("snowflake", JSON.stringify(snow)), sfPin = await pin(sf.review);
  const first = JSON.stringify({ dbt: { ...v1, field: activity }, catalog: sf });
  const field = cardReviews(revisedManifestDigest).activity;
  const next = JSON.stringify({ dbt: { ...v2, field }, catalog: sf });
  const pins = [await approvedPath(v2, field), sfPin] as const;
  const original = await exportCatalogReview(first, [await approvedPath(v1), sfPin]);
  const revised = await exportCatalogReview(next, pins);
  if (!("packet" in original && "packet" in revised)) throw new Error("Missing reviewed inputs");
  expect(original.packet.decision).toEqual({ status: "different", differences: ["filter"] });
  expect(await replayCatalogReview(next, pins, JSON.stringify(revised), revised.digest)).toMatchObject({
    consistent: true, decision: { status: "different", differences: ["filter", "minimumSuccessfulTransactions"] },
  });
  expect(await replayCatalogReview(next, pins, JSON.stringify(original), original.digest)).toMatchObject({
    consistent: false, gaps: expect.arrayContaining(["handoff.packet.dbt.pin:mismatch",
      "handoff.packet.dbt.capture:mismatch", "handoff.packet.dbt.dependency:mismatch",
      "handoff.packet.decision.differences:mismatch", "registry.digest:mismatch"]),
  });
});

it("replays a known match and a known difference with the standalone reviewer and original captures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "odap-catalog-"));
  try {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP };
    const run = (args: string[], code = 0) => {
      const child = spawnSync(process.execPath, args, { cwd: directory, env, encoding: "utf8", timeout: 20000 });
      expect(child.error).toBeUndefined();
      expect(child.signal).toBeNull();
      expect(child.status).toBe(code);
      expect(code ? child.stdout : child.stderr).toBe("");
      const output = code ? child.stderr : child.stdout;
      expect(output).not.toMatch(/demo\.|monthly_active|is_active|SELECT|card_month|active-not-closed/i);
      return JSON.parse(output);
    };
    const built = run([resolve("scripts/build-catalog-review.mjs")]);
    const tool = join(directory, "dist/catalog-review/review-monthly-catalog.cjs");
    expect(await sha256Text(await readFile(tool, "utf8"))).toEqual("sha256:" + built.sha256);
    const files = ["input.json", "dbt.pin", "catalog.pin"];
    const put = (file: string, text: string) => writeFile(join(directory, file), text);
    const dbt = { ...v1, field: activity };
    await put(files[1], await approvedPath(v1) + "\r\n");
    for (const [capture, status] of [[await catalog("unity-catalog", unity), "same-within-scope"],
      [await catalog("snowflake", JSON.stringify(snow)), "different"]] as const) {
      await put(files[0], JSON.stringify({ dbt, catalog: capture }));
      await put(files[2], await pin(capture.review));
      const handoff = run([tool, "--authorized", "export", ...files]);
      expect(handoff.packet.decision.status).toBe(status);
      await put("handoff.json", JSON.stringify(handoff));
      await put("handoff.pin", handoff.digest);
      const replay = [tool, "--authorized", "replay", ...files, "handoff.json", "handoff.pin"];
      expect(run(replay)).toMatchObject({ consistent: true, decision: { status }, digest: handoff.digest });
      const findings = [tool, "--authorized", "findings", ...files, "handoff.json", "handoff.pin"];
      expect(run(findings)).toMatchObject({
        consistent: true, comparison: "agree", recorded: { status }, recomputed: { status },
        recordedDigest: handoff.digest, recomputedDigest: handoff.digest, recordedOnly: [], recomputedOnly: [],
      });
      const changed = status === "different" ? { status: "same-within-scope", differences: [] }
        : { status: "different", differences: ["filter"] };
      const prior = { ...handoff.packet, decision: changed };
      const digest = await sha256Text(canonicalControlJson(prior));
      await put("handoff.json", JSON.stringify({ packet: prior, digest }));
      await put("handoff.pin", digest);
      expect(run(findings, 2)).toMatchObject({
        consistent: false, comparison: "disagree", recorded: changed, recomputed: handoff.packet.decision,
        recordedDigest: digest, recomputedDigest: handoff.digest, reviewerAuthenticated: false,
      });
      await put("handoff.pin", handoff.digest);
      delete handoff.packet.dbt.dependency;
      await put("handoff.json", JSON.stringify(handoff));
      expect(run(replay, 2)).toMatchObject({ consistent: false, gaps: ["handoff.packet.dbt.dependency:missing"] });
      const blocked = run(findings, 2);
      expect(blocked).toMatchObject({ consistent: false, gaps: ["handoff.packet.dbt.dependency:missing"] });
      expect(blocked).not.toHaveProperty("comparison");
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("compares a pinned dbt path to a modeled metric view and a narrower Snowflake projection", async () => {
  const left = { ...v1, field: activity }, approved = await approvedPath(v1);
  const uc = await catalog("unity-catalog", unity);
  const sf = await catalog("snowflake", JSON.stringify(snow));
  const ucPin = await pin(uc.review), sfPin = await pin(sf.review);
  const same = await compareMonthlyCatalog(left, uc, [approved, ucPin]);
  expect(same).toEqual({ status: "same-within-scope", differences: [], authority: "none",
    provider: "unity-catalog", sourceAuthenticated: false, deploymentVerified: false,
    evidence: { left: approved, right: ucPin } });
  expect(await compareMonthlyCatalog(left, sf, [approved, sfPin])).toEqual({
    status: "different", authority: "none", provider: "snowflake", sourceAuthenticated: false,
    deploymentVerified: false, evidence: { left: approved, right: sfPin },
    differences: [{ key: "filter", left: "active", right: "active-not-closed" }],
  });
  const shorter = await catalog("snowflake", JSON.stringify(snow), { endExclusive: "2026-11-30" });
  shorter.review.endExclusive = "2026-11-30";
  const shorterPin = await pin(shorter.review);
  expect(await compareMonthlyCatalog(left, shorter, [approved, shorterPin])).toMatchObject({
    status: "different", differences: [
      { key: "endExclusive", left: "2026-12-01", right: "2026-11-30" },
      { key: "filter", left: "active", right: "active-not-closed" },
    ],
  });
  expect(await compareMonthlyCatalog(left, { ...shorter, dependency: sf.dependency }, [approved, shorterPin]))
    .toMatchObject({ status: "unknown", right: "DEPENDENCY_UNVERIFIED" });
  const nextPath = cardReviews(revisedManifestDigest).activity;
  expect(await compareMonthlyCatalog({ ...v2, field: nextPath }, uc, [await approvedPath(v2, nextPath), ucPin]))
    .toMatchObject({ status: "different", differences: [{ key: "minimumSuccessfulTransactions", left: 3, right: 1 }] });
  for (const right of [uc, sf, shorter]) {
    const approvedCatalog = await pin(right.review);
    expect(await compareMonthlyCatalog(left, { ...right, dependency: "" }, [approved, approvedCatalog]))
      .toMatchObject({ status: "unknown", authority: "none", right: "DEPENDENCY_UNVERIFIED" });
    expect(await compareMonthlyCatalog({ ...left, dependency: v2.dependency }, right, [approved, approvedCatalog]))
      .toMatchObject({ status: "unknown", authority: "none", left: "DEPENDENCY_UNVERIFIED" });
  }
  expect(await compareMonthlyCatalog(left, sf, [approved, ucPin]))
    .toMatchObject({ status: "unknown", gap: "UNREVIEWED_MAPPING" });
});

it("does not turn a pinned but inconsistent path, grain or provider record into a comparison", async () => {
  const left = { ...v1, field: activity }, approved = await approvedPath(v1);
  const uc = await catalog("unity-catalog", unity);
  const changed = { ...activity, inputColumn: "different" };
  expect(await compareMonthlyCatalog({ ...left, field: changed }, uc, [approved, await pin(uc.review)]))
    .toMatchObject({ status: "unknown", gap: "UNREVIEWED_MAPPING" });
  for (const field of [changed, { ...activity, model: "issuance_events" }]) {
    expect(await compareMonthlyCatalog({ ...left, field }, uc, [await approvedPath(v1, field), await pin(uc.review)]))
      .toMatchObject({ status: "unknown", gap: "DBT_PATH_UNVERIFIED" });
  }
  for (const overrides of [{ uniqueRows: false }, { tenantId: "T2" }, { grain: "tenant-month-account" },
    { minimumSuccessfulTransactions: 3 }, { endExclusive: "2026-11-30" }, { captureDigest: revisedManifestDigest }]) {
    const right = await catalog("unity-catalog", unity, overrides);
    expect(await compareMonthlyCatalog(left, right, [approved, await pin(right.review)]))
      .toEqual({ status: "unknown", gap: "CATALOG_DEPENDENCY_UNVERIFIED", authority: "none" });
  }
  const snapshots = [
    ...[unity.replace("1.1", "1.10"), unity.replace("COUNT(*)", "SUM(amount)"), unity.replace("is_active", "is_closed"),
      unity.replace("demo.metrics", "other.metrics"), unity.replace("tenant_id", "other"), unity + "filter: hidden\n"]
      .map(text => catalog("unity-catalog", text)),
    ...[{ account: "other" }, { revision: "other" }, { filter: "active" }, { value: 4 }, { aggregate: "SUM" }]
      .map(props => catalog("snowflake", JSON.stringify({ ...snow, ...props }))),
    catalog("snowflake", JSON.stringify(snow).replace("{", '{"view":"hidden",')),
  ];
  for (const right of await Promise.all(snapshots)) {
    expect(await compareMonthlyCatalog(left, right, [approved, await pin(right.review)]))
      .toEqual({ status: "unknown", gap: "CATALOG_VIEW_UNVERIFIED", authority: "none" });
  }
});

it("ships an offline comparison command with distinct difference and missing-evidence exits", async () => {
  const directory = await mkdtemp(resolve(".tmp", "catalog-cli-"));
  try {
    const outfile = join(directory, "compare.cjs");
    await build({ entryPoints: ["integrations/semantic-metadata/monthly-catalog-cli.ts"],
      bundle: true, platform: "node", packages: "external", outfile });
    const dbt = { ...v1, field: activity }, leftPin = await approvedPath(v1);
    const uc = await catalog("unity-catalog", unity), sf = await catalog("snowflake", JSON.stringify(snow));
    const sfPin = await pin(sf.review), ucPin = await pin(uc.review);
    const run = (input: string | Buffer, expected: number, digest: string, authorized = true) => {
      const args = authorized ? ["--authorized", leftPin, digest] : [leftPin, digest];
      const child = spawnSync(process.execPath, [outfile, ...args], { input, encoding: "utf8", timeout: 12000 });
      expect(child.error).toBeUndefined();
      expect(child.signal).toBeNull();
      expect(child.status).toBe(expected);
      expect(child.stderr).toBe("");
      expect(child.stdout).not.toMatch(/demo\.|T1|card_month|monthly_active|is_active|SELECT|private|active-not-closed/i);
      return JSON.parse(child.stdout);
    };
    const input = JSON.stringify({ dbt, catalog: uc });
    expect(run(input, 0, ucPin)).toMatchObject({ status: "same-within-scope", authority: "none" });
    expect(run(JSON.stringify({ dbt, catalog: sf }), 1, sfPin)).toMatchObject({
      status: "different", differences: ["filter"], authority: "none" });
    expect(run(input, 2, sfPin)).toMatchObject({ gap: "UNREVIEWED_MAPPING" });
    // Do not pipe capture data to a command that's required to exit before reading it.
    expect(run("", 2, ucPin, false)).toEqual({
      status: "unknown", authority: "none", gap: "AUTHORIZATION_REQUIRED" });
    expect(run(JSON.stringify({ dbt, catalog: { ...uc, dependency: "" } }), 2, ucPin))
      .toMatchObject({ right: "DEPENDENCY_UNVERIFIED" });
    for (const bad of [Buffer.from([0xff]), input.replace("{", '{"dbt":"private",'), '{"private":1}']) {
      expect(run(bad, 2, ucPin)).toEqual({ status: "unknown", authority: "none", gap: "INVALID_INPUT" });
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
