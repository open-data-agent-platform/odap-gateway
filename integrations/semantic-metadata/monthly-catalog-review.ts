import { exactFields } from "../../lib/control-command-request";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { parseMetadataJson } from "../../lib/metadata-json";
import { compareMonthlyCatalog } from "./monthly-catalog";
import { monthlyAxes } from "./monthly-scope";

export const inputLimit = 20 * 1024 * 1024;
export const packetLimit = 8192;
type Inputs = Parameters<typeof compareMonthlyCatalog>;
const digest = (value: unknown) => sha256Text(canonicalControlJson(value));
const validPin = (value: unknown) => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const object = (input: unknown): input is Record<string, unknown> =>
  input !== null && typeof input === "object" && !Array.isArray(input);
const limits = {
  authority: "none", issuerAuthenticated: false, deploymentVerified: false,
  warehouseJob: "unverified", delivery: "unverified", monetaryCost: "unknown",
} as const;
export const incomplete = (...gaps: string[]) => ({ consistent: false as const, gaps, ...limits });

// The packet is a redacted index. Authorized reviewers need the original
// private sidecar and independent registry pins, not just this index.
export async function exportCatalogReview(raw: string, pins: Inputs[2]) {
  try {
    if (pins.length !== 2 || !validPin(pins[0]) || !validPin(pins[1])) return incomplete("registry.pins");
    const input = parseMetadataJson(raw, inputLimit, 8);
    if (!object(input)) return incomplete("input");
    const gaps: string[] = [];
    for (const side of ["dbt", "catalog"]) {
      const snapshot = input[side];
      if (!object(snapshot)) { gaps.push("input." + side); continue; }
      const keys = side === "dbt" ? ["capture", "dependency", "review", "field"] : ["capture", "dependency", "review"];
      for (const key of keys) {
        if (!Object.hasOwn(snapshot, key) || snapshot[key] == null || snapshot[key] === "") gaps.push("input." + side + "." + key);
      }
    }
    if (gaps.length) return incomplete(...gaps);
    if (!exactFields(input, ["dbt", "catalog"])) return incomplete("input.fields");
    const dbt = input.dbt as Inputs[0], catalog = input.catalog as Inputs[1];
    const result = await compareMonthlyCatalog(dbt, catalog, [pins[0], pins[1]]);
    if (result.status === "unknown") {
      if ("gap" in result && result.gap) return incomplete(result.gap);
      if ("left" in result && result.left) gaps.push("input.dbt." + result.left);
      if ("right" in result && result.right) gaps.push("input.catalog." + result.right);
      return gaps.length ? incomplete(...gaps) : incomplete("input");
    }
    const packet = {
      profile: "monthly-catalog-review-v1",
      inputDigest: await sha256Text(raw),
      dbt: { format: "dbt-core-1.12.7-manifest-v12", pin: result.evidence.left,
        capture: dbt.review.captureDigest, dependency: dbt.review.dependencyDigest },
      catalog: { format: result.provider === "unity-catalog" ? "unity-view-1.1" : "snowflake-monthly-projection-v1",
        pin: result.evidence.right, capture: catalog.review.captureDigest, dependency: catalog.review.dependencyDigest },
      decision: { status: result.status, differences: result.differences.map(item => item.key) },
      ...limits,
    };
    return { packet, digest: await digest(packet) };
  } catch { return incomplete("input"); }
}

// Walk only the regenerated schema: never echo submitted keys or values.
function compareEvidence(expected: unknown, received: unknown, path: string, gaps: string[]) {
  if (object(expected) && object(received)) {
    for (const key of Object.keys(expected)) {
      const child = path + "." + key;
      if (!Object.hasOwn(received, key)) gaps.push(child + ":missing");
      else compareEvidence(expected[key], received[key], child, gaps);
    }
    if (Object.keys(received).some(key => !Object.hasOwn(expected, key))) gaps.push(path + ":unexpected-field");
  } else if (canonicalControlJson(expected) !== canonicalControlJson(received)) {
    gaps.push(path + ":mismatch");
  }
}

async function readReplay(raw: string, pins: Inputs[2], envelope: string, expectedDigest: string) {
  if (!validPin(expectedDigest)) return incomplete("registry.digest");
  const rebuilt = await exportCatalogReview(raw, pins);
  if (!("packet" in rebuilt)) return rebuilt;
  try {
    const submitted = parseMetadataJson(envelope, packetLimit, 6);
    return { rebuilt, submitted };
  } catch { return incomplete("handoff"); }
}

export async function replayCatalogReview(raw: string, pins: Inputs[2], envelope: string, expectedDigest: string) {
  const input = await readReplay(raw, pins, envelope, expectedDigest);
  if (!("rebuilt" in input)) return input;
  const { rebuilt, submitted } = input;
  try {
    const gaps: string[] = [];
    compareEvidence(rebuilt, submitted, "handoff", gaps);
    if (rebuilt.digest !== expectedDigest) gaps.push("registry.digest:mismatch");
    if (gaps.length) return incomplete(...gaps);
    return { consistent: true as const, digest: rebuilt.digest, decision: rebuilt.packet.decision,
      gaps: [], ...limits };
  } catch { return incomplete("handoff"); }
}

// Compare verdicts only when the independently registered packet describes
// the exact same evidence. Reconstruct labels rather than copying input text.
export async function catalogReviewFindings(raw: string, pins: Inputs[2], envelope: string, expectedDigest: string) {
  const input = await readReplay(raw, pins, envelope, expectedDigest);
  if (!("rebuilt" in input)) return input;
  const { rebuilt, submitted } = input;
  try {
    const decision = object(submitted) && object(submitted.packet) ? submitted.packet.decision : null;
    const keys = object(decision) && Array.isArray(decision.differences) ? decision.differences : [];
    const differences = monthlyAxes.filter(key => keys.includes(key));
    const recorded = { status: differences.length ? "different" : "same-within-scope", differences };
    const packet = { ...rebuilt.packet, decision: recorded };
    const gaps: string[] = [];
    compareEvidence({ packet, digest: expectedDigest }, submitted, "handoff", gaps);
    if (gaps.length) return incomplete(...gaps);
    if (await digest(packet) !== expectedDigest) return incomplete("registry.digest:mismatch");

    const recomputed = rebuilt.packet.decision;
    const shared = differences.filter(key => recomputed.differences.includes(key));
    const recordedOnly = differences.filter(key => !recomputed.differences.includes(key));
    const recomputedOnly = recomputed.differences.filter(key => !differences.includes(key));
    const consistent = !recordedOnly.length && !recomputedOnly.length;
    return {
      profile: "monthly-catalog-findings-v1", consistent, comparison: consistent ? "agree" : "disagree",
      recordedDigest: expectedDigest, recomputedDigest: rebuilt.digest, recorded, recomputed,
      shared, recordedOnly, recomputedOnly, gaps: [], reviewerAuthenticated: false, ...limits,
    };
  } catch { return incomplete("handoff"); }
}
