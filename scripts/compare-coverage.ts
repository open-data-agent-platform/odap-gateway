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

const keys = ["recordedAttempts", "admitted", "missingReleaseRefusals", ...buckets.map(([key]) => key)] as const;

async function compareTraffic(path: string, rest: Inventory, mcp: Inventory, byClient: boolean, opening?: [Inventory, Inventory]) {
  const text = await readEvidenceText(path, 1024 * 1024);
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length < 2 || lines.length > 10001) throw new Error("Invalid traffic size");
  const pins: unknown = JSON.parse(lines[0]);
  const captures = [...(opening ?? []), rest, mcp];
  if (!Array.isArray(pins) || pins.length !== captures.length || captures.some((item, i) => pins[i] !== item.inputDigest))
    throw new Error("Capture mismatch");
  if (opening && keys.some(key => opening[0].counts[key] !== opening[1].counts[key]))
    throw new Error("Baseline mismatch");
  const seen = new Set<string>();
  const counts = { admitted: 0, missingReleaseRefusals: 0, otherRefusals: 0, bypassAttempts: 0, unclassified: 0 };
  const cohorts = { clientA: { ...counts }, clientB: { ...counts }, unknown: { ...counts } };
  for (const line of lines.slice(1)) {
    const entry: unknown = JSON.parse(line);
    if (!Array.isArray(entry) || entry.length !== (byClient ? 3 : 2)) throw new Error("Invalid traffic entry");
    const [id, kind, client]: unknown[] = entry;
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || seen.has(id) ||
        typeof kind !== "string" || !Object.hasOwn(counts, kind)) throw new Error("Invalid traffic classification");
    seen.add(id);
    const category = kind as keyof typeof counts;
    counts[category]++;
    if (byClient) {
      if (client !== "clientA" && client !== "clientB" && client !== "unknown") throw new Error("Invalid client");
      cohorts[client][category]++;
    }
  }
  const clients = byClient ? { ...cohorts, independenceVerified: false,
    withoutAdmissions: (["clientA", "clientB"] as const).filter(key => cohorts[key].admitted === 0) } : undefined;
  // Only attempt counters accumulate. Existing admissions can change outcome buckets.
  const start = opening?.[0].counts;
  const delta = ({ counts: recorded }: Inventory) => {
    const admitted = recorded.admitted - (start?.admitted ?? 0);
    const refusals = recorded.missingReleaseRefusals - (start?.missingReleaseRefusals ?? 0);
    if (admitted < 0 || refusals < 0) throw new Error("Counter regression");
    return { admitted: counts.admitted - admitted, missingReleaseRefusals: counts.missingReleaseRefusals - refusals };
  };
  const restDelta = delta(rest), mcpDelta = delta(mcp);
  return {
    inputDigest: "sha256:" + createHash("sha256").update(text).digest("hex"),
    baseline: opening && { restDigest: opening[0].inputDigest, mcpDigest: opening[1].inputDigest,
      admitted: opening[0].counts.admitted, missingReleaseRefusals: opening[0].counts.missingReleaseRefusals },
    observed: seen.size, counts, restDelta, mcpDelta, clients,
    requiresReview: [restDelta, mcpDelta].some(d => d.admitted !== 0 || d.missingReleaseRefusals !== 0) ||
      counts.bypassAttempts > 0 || counts.unclassified > 0 ||
      (clients !== undefined && (clients.withoutAdmissions.length > 0 || Object.values(clients.unknown).some(n => n > 0))),
    classificationsVerified: false, completenessVerified: false
  };
}

async function main(args: string[]) {
  const usage = "Usage: compare-coverage <rest-body.json> <mcp-text.json> [[--baseline <start-rest> <start-mcp>] (--traffic|--client-traffic) <observations.jsonl>] [--require-attribution]";
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const strict = args.at(-1) === "--require-attribution";
  if (strict) args = args.slice(0, -1);
  const windowed = args.length === 7 && args[2] === "--baseline";
  const mode = args[windowed ? 5 : 2];
  const byClient = mode === "--client-traffic";
  if (args.length !== 2 && ((!windowed && args.length !== 4) || (!byClient && mode !== "--traffic"))) {
    console.error(usage); process.exitCode = 2; return;
  }
  const rest = await inventory(args[0]), mcp = await inventory(args[1]);
  const traffic = windowed ? await compareTraffic(args[6], rest, mcp, byClient, [await inventory(args[3]), await inventory(args[4])])
    : args.length === 4 ? await compareTraffic(args[3], rest, mcp, byClient) : undefined;
  const differences = keys.filter(key => rest.counts[key] !== mcp.counts[key]);
  const gaps = strict ? { rest: attributionGaps(rest), mcp: attributionGaps(mcp) } : undefined;
  console.log(JSON.stringify({
    scope: windowed ? "windowed-traffic" : traffic ? "recorded-counts-and-supplied-traffic" : "recorded-attempt-counts-only",
    countsMatch: differences.length === 0,
    differences, rest, mcp, attributionGaps: gaps, tenantVerified: false, captureTimeVerified: false,
    policyParityVerified: false, bypassAttempts: traffic?.counts.bypassAttempts ?? null, traffic, pilotAcceptance: false
  }));
  if (differences.length || traffic?.requiresReview || gaps?.rest.length || gaps?.mcp.length) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  console.error("Unreadable or invalid coverage input");
  process.exitCode = 2;
});
