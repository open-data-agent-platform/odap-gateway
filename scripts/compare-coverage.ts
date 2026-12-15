import { createHash } from "node:crypto";
import { buckets, validReport } from "../lib/coverage-inspection";
import { attributionGaps, counterRegressions } from "./coverage-policy";
import { readEvidenceText } from "./evidence-input";
import { batchUsage, type InventorySources, loadInventory, parseInventoryFiles, verifyInventory } from "./settled-inventory";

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

const keys = ["recordedAttempts", "admitted", "missingReleaseRefusals", ...buckets.map(([key]) => key)] as const;

function timingCollector() {
  const outcomes = { succeeded: 0, failed: 0, cancelled: 0, pending: 0, notAdmitted: 0 };
  const control: number[] = [], receipt: number[] = [];
  let total = 0, maxObservedConcurrency = 0;
  function record(values: number[], value: unknown) {
    if (value === null) return;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid duration");
    values.push(value);
  }
  function summary(values: number[], total: number) {
    values.sort((a, b) => a - b);
    return { samples: values.length, missing: total - values.length,
      p95: values.length ? values[Math.ceil(values.length * 0.95) - 1] : null };
  }
  return {
    add(kind: string, [outcome, controlMs, receiptMs, concurrent]: unknown[]) {
      if (typeof outcome !== "string" || !Object.hasOwn(outcomes, outcome) ||
          (kind !== "admitted") !== (outcome === "notAdmitted") ||
          typeof concurrent !== "number" || !Number.isSafeInteger(concurrent) || concurrent < 1)
        throw new Error("Invalid observation");
      total++;
      outcomes[outcome as keyof typeof outcomes]++;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, concurrent);
      record(control, controlMs);
      if (outcome === "pending" || outcome === "notAdmitted") {
        if (receiptMs !== null) throw new Error("Unexpected receipt");
      } else record(receipt, receiptMs);
    },
    report() {
      return {
        controlMs: { ...summary(control, total), atLeast300: control.filter(ms => ms >= 300).length },
        receiptMs: { ...summary(receipt, total - outcomes.pending - outcomes.notAdmitted),
          over5000: receipt.filter(ms => ms > 5000).length },
        outcomes, maxObservedConcurrency: total ? maxObservedConcurrency : null, measurementsVerified: false
      };
    }
  };
}

type Opening = [Inventory, Inventory];

async function readOpening(left: string, right: string, rest: Inventory, mcp: Inventory): Promise<Opening> {
  const a = await inventory(left), b = await inventory(right);
  if (keys.some(key => a.counts[key] !== b.counts[key])) throw new Error("Baseline mismatch");
  for (const { counts } of [rest, mcp]) {
    if (counterRegressions(a.counts, counts).length) throw new Error("Counter regression");
  }
  return [a, b];
}

const trafficModes = ["--traffic", "--client-traffic", "--timed-traffic", "--timed-client-traffic"];

async function compareTraffic(path: string, rest: Inventory, mcp: Inventory, mode: string, opening?: Opening) {
  const combined = mode === "--timed-client-traffic";
  const byClient = combined || mode === "--client-traffic";
  const collector = combined || mode === "--timed-traffic" ? timingCollector() : undefined;
  const perClient = combined ? { clientA: timingCollector(), clientB: timingCollector(), unknown: timingCollector() } : undefined;
  const timingOffset = byClient ? 3 : 2;
  const fields = timingOffset + (collector ? 4 : 0);
  const text = await readEvidenceText(path, 1024 * 1024);
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length < 2 || lines.length > 10001) throw new Error("Invalid traffic size");
  const pins: unknown = JSON.parse(lines[0]);
  const captures = [...(opening ?? []), rest, mcp];
  if (!Array.isArray(pins) || pins.length !== captures.length || captures.some((item, i) => pins[i] !== item.inputDigest))
    throw new Error("Capture mismatch");
  const seen = new Set<string>();
  const counts = { admitted: 0, missingReleaseRefusals: 0, otherRefusals: 0, bypassAttempts: 0, unclassified: 0 };
  const cohorts = { clientA: { ...counts }, clientB: { ...counts }, unknown: { ...counts } };
  for (const line of lines.slice(1)) {
    const entry: unknown = JSON.parse(line);
    if (!Array.isArray(entry) || entry.length !== fields) throw new Error("Invalid traffic entry");
    if (collector && JSON.stringify(entry) !== line) throw new Error("Ambiguous timing");
    const [id, kind, client]: unknown[] = entry;
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || seen.has(id) ||
        typeof kind !== "string" || !Object.hasOwn(counts, kind)) throw new Error("Invalid traffic classification");
    seen.add(id);
    const category = kind as keyof typeof counts;
    counts[category]++;
    const measurements = collector && entry.slice(timingOffset);
    if (measurements) collector.add(kind, measurements);
    if (byClient) {
      if (client !== "clientA" && client !== "clientB" && client !== "unknown") throw new Error("Invalid client");
      cohorts[client][category]++;
      if (measurements && perClient) perClient[client].add(kind, measurements);
    }
  }
  const clients = byClient ? { ...cohorts, independenceVerified: false,
    timings: perClient && { clientA: perClient.clientA.report(), clientB: perClient.clientB.report(), unknown: perClient.unknown.report() },
    withoutAdmissions: (["clientA", "clientB"] as const).filter(key => cohorts[key].admitted === 0) } : undefined;
  const start = opening?.[0].counts;
  const delta = ({ counts: recorded }: Inventory) => {
    const admitted = recorded.admitted - (start?.admitted ?? 0);
    const refusals = recorded.missingReleaseRefusals - (start?.missingReleaseRefusals ?? 0);
    return { admitted: counts.admitted - admitted, missingReleaseRefusals: counts.missingReleaseRefusals - refusals };
  };
  const restDelta = delta(rest), mcpDelta = delta(mcp);
  const timings = collector?.report();
  return {
    inputDigest: "sha256:" + createHash("sha256").update(text).digest("hex"),
    baseline: opening && { restDigest: opening[0].inputDigest, mcpDigest: opening[1].inputDigest,
      admitted: opening[0].counts.admitted, missingReleaseRefusals: opening[0].counts.missingReleaseRefusals },
    observed: seen.size, counts, restDelta, mcpDelta, clients, timings,
    requiresReview: [restDelta, mcpDelta].some(d => d.admitted !== 0 || d.missingReleaseRefusals !== 0) ||
      counts.bypassAttempts > 0 || counts.unclassified > 0 ||
      (timings !== undefined && (timings.controlMs.missing > 0 || timings.receiptMs.missing > 0)) ||
      (clients !== undefined && (clients.withoutAdmissions.length > 0 || Object.values(clients.unknown).some(n => n > 0))),
    classificationsVerified: false, completenessVerified: false
  };
}

async function compareSettlements([pin, list, ...inputs]: string[], files: InventorySources, rest: Inventory, mcp: Inventory,
  { paired, growth }: { paired: boolean; growth: boolean }, traffic?: Awaited<ReturnType<typeof compareTraffic>>, opening?: Opening) {
  const earlier = opening && { pin: inputs[0], list: inputs[1], growth };
  const tenant = opening ? inputs[2] : inputs[0];
  const archive = await loadInventory(list, files, paired, pin, earlier);
  const prior = { recordedComponents: 0, settledComponents: 0, pendingComponents: 0, intentsWithPendingComponents: 0 };
  const report = await verifyInventory(archive, tenant, undefined, ({ components }) => {
    const pending = components.filter(c => !c.settlement).length;
    prior.recordedComponents += components.length;
    prior.settledComponents += components.length - pending;
    prior.pendingComponents += pending;
    if (pending) prior.intentsWithPendingComponents++;
  });
  const { inventoryDigest, outcomes, verified, batches, earlierBatches } = report;
  const changes = "auxiliary" in report ? report : undefined;
  const auxiliary = changes?.auxiliary;
  const history = changes?.lateSettlements && changes.addedComponents && {
    earlier: prior, history: changes.history, extendedIntents: changes.extendedIntents,
    lateSettlements: changes.lateSettlements.components, addedComponents: changes.addedComponents.recorded,
    addedSettled: changes.addedComponents.settled
  };
  if (opening && (paired ? !history : !report.continuity)) throw new Error("Missing inventory history");
  const expansion = report.continuity ?? changes?.growth;
  const retained = expansion?.retained ?? verified;
  // Coverage reports disclose counts only, never the verifier's monetary totals.
  const baseline = opening && {
    previousInventoryDigest: report.continuity?.previousInventoryDigest ?? changes?.previousInventoryDigest, retained,
    added: { count: expansion?.added.count ?? 0,
      outcomes: expansion?.added.outcomes ?? { succeeded: 0, failed: 0, cancelled: 0 } },
    auxiliary: history,
    opening: { restDigest: opening[0].inputDigest, mcpDigest: opening[1].inputDigest,
      attributedSettlements: opening[0].counts.attributedSettlements },
    openingDelta: retained - opening[0].counts.attributedSettlements
  };
  const restDelta = verified - rest.counts.attributedSettlements;
  const mcpDelta = verified - mcp.counts.attributedSettlements;

  // Only a cumulative, fully attributed cohort has a comparable outcome mix.
  // Older admissions can settle during a window without appearing in its traffic.
  const observed = traffic?.timings?.outcomes;
  const comparable = !traffic?.baseline && traffic?.counts.admitted === verified &&
    restDelta === 0 && mcpDelta === 0 && rest.counts.admitted === verified && mcp.counts.admitted === verified;
  const expected = { ...outcomes, pending: 0 };
  const timedOutcomeDifferences = observed && comparable
    ? (["succeeded", "failed", "cancelled", "pending"] as const).filter(key => observed[key] !== expected[key])
    : null;
  return {
    scope: "closing-attributed-settlements", inventoryDigest, verified, outcomes, restDelta, mcpDelta,
    auxiliary: auxiliary && { recordedComponents: auxiliary.recordedComponents, settledComponents: auxiliary.settledComponents,
      pendingComponents: auxiliary.pendingComponents, intentsWithPendingComponents: auxiliary.intentsWithPendingComponents },
    continuity: baseline, timedOutcomeDifferences, batches, earlierBatches,
    requiresReview: Boolean(restDelta || mcpDelta || baseline?.openingDelta || timedOutcomeDifferences?.length),
    archiveCompletenessVerified: false, issuerAuthenticated: false
  };
}

async function main(args: string[]) {
  const trafficInput = "(" + trafficModes.join("|") + ") <observations.jsonl>";
  const usage = "Usage: compare-coverage <rest-body.json> <mcp-text.json> " +
    "[[--baseline <start-rest> <start-mcp>] " + trafficInput + "] " +
    "[--pinned-inventory <expected.sha256> <pins.jsonl> <tenant> <bundle.json> ...] [--require-attribution]\n" +
    "   or: compare-coverage <rest> <mcp> --baseline <start-rest> <start-mcp> " +
    "[" + trafficInput + "] " +
    "--sql-history <current.sha256> <current.jsonl> <previous.sha256> <previous.jsonl> <tenant> <bundle.json> ... [--require-attribution]\n" +
    "For paired exports, replace --pinned-inventory with --paired-inventory (SQL AUX per row) or --sql-history with " +
    "--paired-history or --paired-growth (SQL AUX OLD_AUX per row).\n" + batchUsage;
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const strict = args.at(-1) === "--require-attribution";
  if (strict) args = args.slice(0, -1);
  const histories = ["--sql-history", "--paired-history", "--paired-growth"];
  const modes = ["--pinned-inventory", "--paired-inventory", ...histories];
  const index = args.findIndex((v, i) => i >= 2 && modes.includes(v));
  const archiveMode = args[index];
  const history = histories.includes(archiveMode);
  const format = { paired: archiveMode?.startsWith("--paired-") ?? false, growth: archiveMode === "--paired-growth" };
  const inputs = index < 0 ? undefined : args.slice(index + 1);
  if (inputs) args = args.slice(0, index);
  const windowed = args[2] === "--baseline";
  const offset = windowed ? 5 : 2;
  const mode = args[offset];
  const validTraffic = (args.length === offset && (!windowed || history)) ||
    (args.length === offset + 2 && trafficModes.includes(mode));
  const tenantIndex = history ? 4 : 2;
  const files = inputs && parseInventoryFiles(inputs.slice(tenantIndex + 1), { ...format, history });
  const validArchive = !inputs || (files && /^[A-Za-z0-9_-]{1,128}$/.test(inputs[tenantIndex]) &&
    inputs.slice(0, tenantIndex + 1).every(value => value.trim() && !value.startsWith("--")));
  if (!validTraffic || !validArchive || (history && !windowed)) {
    console.error(usage); process.exitCode = 2; return;
  }
  const rest = await inventory(args[0]), mcp = await inventory(args[1]);
  const opening = windowed ? await readOpening(args[3], args[4], rest, mcp) : undefined;
  const traffic = mode ? await compareTraffic(args[offset + 1], rest, mcp, mode, opening) : undefined;
  const settlements = inputs && files && await compareSettlements(inputs, files, rest, mcp, format, traffic, history ? opening : undefined);
  const differences = keys.filter(key => rest.counts[key] !== mcp.counts[key]);
  const gaps = strict ? { rest: attributionGaps(rest.counts), mcp: attributionGaps(mcp.counts) } : undefined;
  const requiresReview = Boolean(differences.length || traffic?.requiresReview || settlements?.requiresReview ||
    gaps?.rest.length || gaps?.mcp.length);
  console.log(JSON.stringify({
    scope: windowed ? (traffic ? "windowed-traffic" : "windowed-settlements") : traffic ? "recorded-counts-and-supplied-traffic" :
      settlements ? "recorded-counts-and-settlements" : "recorded-attempt-counts-only",
    countsMatch: differences.length === 0, inventory: settlements, requiresReview: settlements && requiresReview,
    differences, rest, mcp, attributionGaps: gaps, tenantVerified: false, captureTimeVerified: false,
    policyParityVerified: false, bypassAttempts: traffic?.counts.bypassAttempts ?? null, traffic, pilotAcceptance: false
  }));
  if (requiresReview) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  console.error("Unreadable or invalid coverage input");
  process.exitCode = 2;
});
