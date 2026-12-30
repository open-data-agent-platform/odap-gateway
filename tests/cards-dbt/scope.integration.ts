import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { compareDbtField } from "../../integrations/dbt/field-impact";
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
