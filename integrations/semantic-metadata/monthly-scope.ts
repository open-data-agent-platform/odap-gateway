import { exactFields } from "../../lib/control-command-request";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";

// Owner-normalized local facts, not SQL equivalence. The profile fixes a count of
// unique tenant/period/entity rows and a half-open interval of local dates.
export type MonthlyReview = {
  profile: "monthly-activity-v1"; tenantId: string; metric: string; source: string;
  captureDigest: string; dependencyDigest: string;
  unit: "card" | "account"; grain: "tenant-month-card" | "tenant-month-account";
  zone: "Asia/Shanghai" | "UTC"; start: string; endExclusive: string;
  filter: "active" | "active-not-closed"; minimumSuccessfulTransactions: number;
};
type Snapshot = { review: MonthlyReview; capture: string; dependency: string };
export const monthlyAxes = Object.freeze([
  "unit", "grain", "zone", "start", "endExclusive", "filter", "minimumSuccessfulTransactions",
] as const);
const id = (value: string) => typeof value === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
const date = (value: string) => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

async function checked(input: Snapshot, pin: string) {
  try {
    const { review, capture, dependency } = structuredClone(input);
    if (!exactFields(review, ["profile", "tenantId", "metric", "source", "captureDigest", "dependencyDigest", ...monthlyAxes]) ||
        review.profile !== "monthly-activity-v1" || ![review.tenantId, review.metric, review.source].every(id) ||
        !["card", "account"].includes(review.unit) || review.grain !== "tenant-month-" + review.unit ||
        !["Asia/Shanghai", "UTC"].includes(review.zone) || !date(review.start) || !date(review.endExclusive) ||
        review.start >= review.endExclusive || !["active", "active-not-closed"].includes(review.filter) ||
        !Number.isSafeInteger(review.minimumSuccessfulTransactions) || review.minimumSuccessfulTransactions < 1) {
      return { gap: "INVALID_SCOPE" } as const;
    }
    if (await sha256Text(canonicalControlJson(review)) !== pin) return { gap: "UNREVIEWED_MAPPING" } as const;
    if (typeof capture !== "string" || !capture.trim() || await sha256Text(capture) !== review.captureDigest)
      return { gap: "CAPTURE_UNVERIFIED" } as const;
    if (typeof dependency !== "string" || !dependency.trim() || await sha256Text(dependency) !== review.dependencyDigest)
      return { gap: "DEPENDENCY_UNVERIFIED" } as const;
    return { review } as const;
  } catch { return { gap: "INVALID_SCOPE" } as const; }
}

// Pins must come from the trusted review registry, not the submitted captures.
// Source syntax and evidence IDs can differ; only the reviewed facts are compared.
export async function compareMonthlyScopes(left: Snapshot, right: Snapshot, approved: readonly [string, string]) {
  const [leftPin, rightPin] = approved;
  const a = await checked(left, leftPin);
  const b = await checked(right, rightPin);
  const authority = "none" as const;
  if (!a.review || !b.review) return { status: "unknown" as const, authority, left: a.gap, right: b.gap };
  const x = a.review, y = b.review;
  if (x.tenantId !== y.tenantId || x.metric !== y.metric)
    return { status: "unknown" as const, authority, gap: "SCOPE_MISMATCH" as const };
  const differences = monthlyAxes.filter(key => x[key] !== y[key]).map(key => ({ key, left: x[key], right: y[key] }));
  return { status: differences.length ? "different" as const : "same-within-scope" as const, authority,
    differences, evidence: { left: leftPin, right: rightPin } };
}
