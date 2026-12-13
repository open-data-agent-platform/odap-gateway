import { createHash } from "node:crypto";
import { buckets, validReport } from "../lib/coverage-inspection";
import { readEvidenceText } from "./evidence-input";

async function inventory(path: string) {
  const text = await readEvidenceText(path, 16384);
  const body = JSON.parse(text);
  if (body?.ok !== true || Object.keys(body).length !== 2 || !validReport(body.coverage)) {
    throw new Error("Invalid coverage");
  }
  // Accept the compact Gateway wire format plus an optional file newline.
  if (text.replace(/\r?\n$/, "") !== JSON.stringify(body)) throw new Error("Ambiguous coverage");
  const counts = body.coverage;
  return {
    inputDigest: "sha256:" + createHash("sha256").update(text).digest("hex"),
    counts,
    pending: counts.pendingOutcome + counts.pendingBilling,
    attributedShareOfAdmissions: counts.admitted === 0 ? null :
      { numerator: counts.attributedSettlements, denominator: counts.admitted }
  };
}

type Inventory = Awaited<ReturnType<typeof inventory>>;

function attributionGaps({ counts }: Inventory) {
  if (!counts.admitted) return ["noAdmissions"];
  return buckets.map(([key]) => key).filter(key => key !== "attributedSettlements" && counts[key] > 0);
}

async function compareTraffic(path: string, rest: Inventory, mcp: Inventory) {
  const text = await readEvidenceText(path, 1024 * 1024);
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length < 2 || lines.length > 10001) throw new Error("Invalid traffic size");
  const pins: unknown = JSON.parse(lines[0]);
  if (!Array.isArray(pins) || pins.length !== 2 || pins[0] !== rest.inputDigest || pins[1] !== mcp.inputDigest)
    throw new Error("Capture mismatch");
  const seen = new Set<string>();
  const counts = { admitted: 0, missingReleaseRefusals: 0, otherRefusals: 0, bypassAttempts: 0, unclassified: 0 };
  for (const line of lines.slice(1)) {
    const entry: unknown = JSON.parse(line);
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error("Invalid traffic entry");
    const [id, kind] = entry;
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || seen.has(id) ||
        typeof kind !== "string" || !Object.hasOwn(counts, kind)) throw new Error("Invalid traffic classification");
    seen.add(id);
    counts[kind as keyof typeof counts]++;
  }
  // The other classes have no corresponding durable Gateway counter.
  const delta = ({ counts: recorded }: Inventory) => ({
    admitted: counts.admitted - recorded.admitted,
    missingReleaseRefusals: counts.missingReleaseRefusals - recorded.missingReleaseRefusals
  });
  const restDelta = delta(rest), mcpDelta = delta(mcp);
  return {
    inputDigest: "sha256:" + createHash("sha256").update(text).digest("hex"),
    observed: seen.size, counts, restDelta, mcpDelta,
    requiresReview: [restDelta, mcpDelta].some(d => d.admitted !== 0 || d.missingReleaseRefusals !== 0) ||
      counts.bypassAttempts > 0 || counts.unclassified > 0,
    classificationsVerified: false, completenessVerified: false
  };
}

async function main(args: string[]) {
  const usage = "Usage: compare-coverage <rest-body.json> <mcp-text.json> [--traffic <observations.jsonl>] [--require-attribution]";
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const strict = args.at(-1) === "--require-attribution";
  if (strict) args = args.slice(0, -1);
  if (args.length !== 2 && !(args.length === 4 && args[2] === "--traffic")) {
    console.error(usage); process.exitCode = 2; return;
  }
  const rest = await inventory(args[0]), mcp = await inventory(args[1]);
  const traffic = args.length === 4 ? await compareTraffic(args[3], rest, mcp) : undefined;
  const keys = ["recordedAttempts", "admitted", "missingReleaseRefusals", ...buckets.map(([key]) => key)] as const;
  const differences = keys.filter(key => rest.counts[key] !== mcp.counts[key]);
  const gaps = strict ? { rest: attributionGaps(rest), mcp: attributionGaps(mcp) } : undefined;
  console.log(JSON.stringify({
    scope: traffic ? "recorded-counts-and-supplied-traffic" : "recorded-attempt-counts-only", countsMatch: differences.length === 0,
    differences, rest, mcp, attributionGaps: gaps, tenantVerified: false, captureTimeVerified: false,
    policyParityVerified: false, bypassAttempts: traffic?.counts.bypassAttempts ?? null, traffic, pilotAcceptance: false
  }));
  if (differences.length || traffic?.requiresReview || gaps?.rest.length || gaps?.mcp.length) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  console.error("Unreadable or invalid coverage input");
  process.exitCode = 2;
});
