import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { validBudgetReport, type BudgetReport } from "../lib/budget-inspection";
import { budgetInventory, budgetRegressions } from "./budget-inventory";
import { readEvidenceText } from "./evidence-input";
import { batchUsage, loadInventory, parseInventoryFiles, verifyInventory } from "./settled-inventory";

async function capture(path: string, tenant: string, budget: string) {
  const text = await readEvidenceText(path, 16384);
  const body = JSON.parse(text);
  if (text.replace(/\r?\n$/, "") !== JSON.stringify(body) || body?.ok !== true ||
      Object.keys(body).length !== 2 || !validBudgetReport(body.reconciliation, tenant, budget)) {
    throw new Error("Invalid budget capture");
  }
  const report: BudgetReport = body.reconciliation;
  return { report, summary: {
    inputDigest: "sha256:" + createHash("sha256").update(text).digest("hex"),
    countersConsistent: report.countersConsistent, attributionConsistent: report.attributionConsistent,
    components: { sql: report.sql, model: report.model, tool: report.tool },
    ledger: report.ledger,
    hasRecordedOverrun: report.ledger.overrunMicroUsd !== "0",
    totals: report.totals, issues: report.issues, difference: report.difference
  } };
}

type Capture = Awaited<ReturnType<typeof capture>>;
type Boundary = { rest: Capture; mcp: Capture };
type Policy = { requireSettled: boolean; rejectOverrun: boolean };
type Evidence = Pick<Awaited<ReturnType<typeof verifyInventory>>, "scope" | "verified" | "inventoryDigest" | "batches">;

function compare({ rest, mcp }: Boundary, { requireSettled, rejectOverrun }: Policy,
  totals?: ReturnType<typeof budgetInventory>, evidence?: Evidence) {
  const inventory = totals && evidence && {
    scope: evidence.scope, inventoryDigest: evidence.inventoryDigest, batches: evidence.batches,
    verified: evidence.verified, components: totals.components(),
    restDifferences: totals.differences(rest.report), mcpDifferences: totals.differences(mcp.report),
    archiveCompletenessVerified: false
  };
  const keys = Object.keys(rest.report) as (keyof BudgetReport)[];
  const differences = keys.filter(k => !isDeepStrictEqual(rest.report[k], mcp.report[k]));
  const unresolved = [rest.report, mcp.report].some(r => r.totals.pendingComponents > 0 ||
    r.sql.recorded + r.model.recorded + r.tool.recorded === 0);
  const requiresReview = differences.length > 0 || !rest.report.consistent || !mcp.report.consistent ||
    (inventory !== undefined && (inventory.restDifferences.length > 0 || inventory.mcpDifferences.length > 0)) ||
    (requireSettled && unresolved) ||
    (rejectOverrun && (rest.summary.hasRecordedOverrun || mcp.summary.hasRecordedOverrun));
  return { reportsMatch: differences.length === 0, differences, requiresReview, inventory,
    rest: rest.summary, mcp: mcp.summary };
}

async function main(args: string[]) {
  const usage = "Usage: compare-budget <tenant> <budget> <rest-body.json> <mcp-text.json> [--require-settled] [--reject-overrun]\n" +
    "  optionally followed by: --paired-inventory PIN LIST SQL AUX ...\n" +
    "  or: --baseline OLD_REST OLD_MCP (--paired-history | --paired-growth) PIN LIST OLD_PIN OLD_LIST SQL AUX OLD_AUX ...\n" + batchUsage;
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const [tenant, budget, left, right, ...options] = args;
  const index = options.findIndex(flag => flag === "--paired-inventory" || flag === "--baseline");
  const flags = index < 0 ? options : options.slice(0, index);
  const history = options[index] === "--baseline";
  const growth = history && options[index + 3] === "--paired-growth";
  const inputs = index < 0 ? undefined : options.slice(index + (history ? 4 : 1));
  const fields = history ? 4 : 2;
  const files = inputs && parseInventoryFiles(inputs.slice(fields), { paired: true, history });
  const invalidPath = (path: string) => !path.trim() || path.startsWith("--");
  if (args.length < 4 || new Set(flags).size !== flags.length ||
      flags.some(flag => flag !== "--require-settled" && flag !== "--reject-overrun") ||
      (history && ((!growth && options[index + 3] !== "--paired-history") || options.slice(index + 1, index + 3).some(invalidPath))) ||
      (inputs && (!files || inputs.slice(0, fields).some(invalidPath))) ||
      ![tenant, budget].every(id => /^[A-Za-z0-9_-]{1,128}$/.test(id))) {
    console.error(usage); process.exitCode = 2; return;
  }

  const policy = { requireSettled: flags.includes("--require-settled"), rejectOverrun: flags.includes("--reject-overrun") };
  const read = (path: string) => capture(path, tenant, budget);
  const end = { rest: await read(left), mcp: await read(right) };
  const start = history ? { rest: await read(options[index + 1]), mcp: await read(options[index + 2]) } : undefined;
  const archive = inputs && files && await loadInventory(inputs[1], files, true, inputs[0],
    history ? { pin: inputs[2], list: inputs[3], growth } : undefined);
  const totals = archive && budgetInventory(budget);
  const prior = start && budgetInventory(budget);
  const report = archive && await verifyInventory(archive, tenant, totals?.add, prior?.add);
  const changes = report && "history" in report ? report : undefined;
  if (start && !changes?.history) throw new Error("Missing budget history");

  const closing = compare(end, policy, totals, report);
  const earlier = start && changes && compare(start, policy, prior, {
    scope: changes.scope, verified: changes.growth?.retained ?? changes.verified,
    inventoryDigest: changes.previousInventoryDigest, batches: changes.earlierBatches
  });
  const regressedBudgetCounters = start && {
    rest: budgetRegressions(start.rest.report.ledger, end.rest.report.ledger),
    mcp: budgetRegressions(start.mcp.report.ledger, end.mcp.report.ledger)
  };
  const requiresReview = closing.requiresReview || Boolean(earlier?.requiresReview ||
    regressedBudgetCounters?.rest.length || regressedBudgetCounters?.mcp.length);
  const continuity = !requiresReview && changes ? {
    history: changes.history, extendedIntents: changes.extendedIntents, growth: changes.growth,
    lateSettlements: changes.lateSettlements, addedComponents: changes.addedComponents
  } : undefined;
  console.log(JSON.stringify({
    ...closing, ...policy, requiresReview, closingRequiresReview: earlier && closing.requiresReview,
    earlier, regressedBudgetCounters, continuity, completeWorkflowCost: false, issuerAuthenticated: false,
    executionAuthorized: false, pilotAcceptance: false
  }));
  if (requiresReview) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  console.error("Unreadable or invalid budget input");
  process.exitCode = 2;
});
