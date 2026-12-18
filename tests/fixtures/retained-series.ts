import { describe, expect, it } from "vitest";

// Both isolated readers start with row 0 matched and row 1 unresolved.
// The first supplement leaves row 1 open; the second supplies its evidence.
export function retainedSeriesChecks(
  extras: string[],
  pin: (supplements: string[]) => string,
  review: (supplements: string[], exit: number, flags: string[], current?: string | null) => object,
) {
  describe("retained delivery series", () => {
    const first = extras.slice(0, 1);
    const retain = (before: string[]) => ["--retain-series", String(before.length + 1), pin(before)];

    it("separates existing matches from late evidence on the original indexes", () => {
      const baseline = review(extras, 0, []);
      expect(baseline).not.toHaveProperty("seriesContinuity");
      expect(review(extras, 0, retain(first))).toEqual({ ...baseline, seriesContinuity: {
        retainedBatches: 2, appendedBatches: 1, previousStatus: "insufficient",
        retainedMatches: [0], newMatches: [1], unresolved: [], denied: [],
      } });
    });

    it("keeps an incomplete cohort open even after another delivery", () => {
      expect(review(first, 2, retain([]))).toMatchObject({ seriesContinuity: {
        retainedBatches: 1, appendedBatches: 1, previousStatus: "insufficient",
        retainedMatches: [0], newMatches: [], unresolved: [1], denied: [],
      } });
    });

    it("counts no new match on an unchanged complete series", () => {
      expect(review(extras, 0, retain(extras))).toMatchObject({ seriesContinuity: {
        retainedBatches: 3, appendedBatches: 0, previousStatus: "matched",
        retainedMatches: [0, 1], newMatches: [], unresolved: [], denied: [],
      } });
    });

    it.each(["rewrite", "drop middle", "truncate", "wrong length"])(
      "rejects a newly pinned %s without returning partial results", fault => {
        const supplied = fault === "rewrite" ? [extras[0] + "\n", extras[1]]
          : fault === "drop middle" ? extras.slice(1) : fault === "truncate" ? first : extras;
        const exit = fault === "truncate" ? 2 : 0;
        expect(review(supplied, exit, [])).toHaveProperty("results");
        const flags = fault === "truncate" ? retain(extras) : retain(first);
        if (fault === "wrong length") flags[1] = "1";
        const result = review(supplied, 1, flags);
        expect(result).toMatchObject({ reason: "retained_series" });
        expect(result).not.toHaveProperty("results");
        expect(result).not.toHaveProperty("seriesContinuity");
      });

    it("requires the current series pin even without supplements", () => {
      expect(review([], 3, retain([]), null)).toMatchObject({ reason: "series_pin_required" });
    });

    it("does not substitute a valid retained pin for the current pin", () => {
      const result = review(extras, 1, retain(first), pin(first));
      expect(result).toMatchObject({ reason: "series_pin" });
      expect(result).not.toHaveProperty("results");
      expect(result).not.toHaveProperty("seriesContinuity");
    });

    it("rejects ambiguous or malformed retention parameters", () => {
      for (const args of [["0", pin([])], ["01", pin([])], ["65", pin([])], ["1", "private-value"],
        ["1", pin([]), ...retain(first)]]) {
        expect(review(extras, 3, ["--retain-series", ...args])).not.toHaveProperty("results");
      }
    });
  });
}
