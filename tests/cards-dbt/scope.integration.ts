import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { beforeAll, expect, it } from "vitest";
import { compareDbtField } from "../../integrations/dbt/field-impact";
import { compareMonthlyCatalog } from "../../integrations/semantic-metadata/monthly-catalog";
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
