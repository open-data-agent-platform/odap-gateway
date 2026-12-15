import { buckets, type CoverageReport } from "../lib/coverage-inspection";

export function attributionGaps(counts: CoverageReport) {
  if (!counts.admitted) return ["noAdmissions"];
  return buckets.map(([key]) => key).filter(key => key !== "attributedSettlements" && counts[key] > 0);
}

// Only attempt counters accumulate. Existing admissions can change outcome buckets.
export function counterRegressions(earlier: CoverageReport, current: CoverageReport) {
  return (["admitted", "missingReleaseRefusals"] as const).filter(key => current[key] < earlier[key]);
}
