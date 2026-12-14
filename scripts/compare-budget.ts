import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { validBudgetReport, type BudgetReport } from "../lib/budget-inspection";
import { readEvidenceText } from "./evidence-input";
import { loadInventory, verifyInventory } from "./settled-inventory";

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

function bucket() {
  let settled = 0, pending = 0, actual = 0n, reserved = 0n;
  return {
    bill(amount: number) { settled++; actual += BigInt(amount); },
    hold(amount: number) { pending++; reserved += BigInt(amount); },
    summary(): BudgetReport["sql"] {
      return { recorded: settled + pending, settled, pending,
        recordedActualMicroUsd: actual.toString(), pendingReservedMicroUsd: reserved.toString() };
    }
  };
}

async function compareInventory([pin, list, ...files]: string[], rest: BudgetReport, mcp: BudgetReport) {
  const inventory = await loadInventory(list, files, true, pin);
  const buckets = { sql: bucket(), model: bucket(), tool: bucket() };
  // The auxiliary profile supplies the budget for the matched SQL intent.
  // Accumulate privately and emit nothing until the entire inventory verifies.
  const report = await verifyInventory(inventory, rest.tenantId, pair => {
    if (pair.budgetId !== rest.budgetId) throw new Error("Budget mismatch");
    buckets.sql.bill(pair.sqlActualMicroUsd);
    for (const c of pair.components) {
      if (c.settlement) buckets[c.kind].bill(c.settlement.actualMicroUsd);
      else buckets[c.kind].hold(c.upperBoundMicroUsd);
    }
  });
  const components = { sql: buckets.sql.summary(), model: buckets.model.summary(), tool: buckets.tool.summary() };
  function differences(capture: BudgetReport) {
    const fields = ["recorded", "settled", "pending", "recordedActualMicroUsd", "pendingReservedMicroUsd"] as const;
    return (["sql", "model", "tool"] as const).flatMap(kind =>
      fields.filter(key => components[kind][key] !== capture[kind][key]).map(key => kind + "." + key));
  }
  return { scope: report.scope, inventoryDigest: report.inventoryDigest, verified: report.verified, components,
    restDifferences: differences(rest), mcpDifferences: differences(mcp), archiveCompletenessVerified: false };
}

async function main(args: string[]) {
  const usage = "Usage: compare-budget <tenant> <budget> <rest-body.json> <mcp-text.json> [--require-settled] [--reject-overrun]" +
    " [--paired-inventory <expected.sha256> <pairs.jsonl> <sql.json> <aux.json> ...]";
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const [tenant, budget, left, right, ...options] = args;
  const index = options.indexOf("--paired-inventory");
  const flags = index < 0 ? options : options.slice(0, index);
  const inputs = index < 0 ? undefined : options.slice(index + 1);
  if (args.length < 4 || new Set(flags).size !== flags.length ||
      flags.some(flag => flag !== "--require-settled" && flag !== "--reject-overrun") ||
      (inputs && (inputs.length < 4 || inputs.length > 202 || inputs.length % 2 !== 0 ||
        inputs.some(path => !path.trim() || path.startsWith("--")))) ||
      ![tenant, budget].every(id => /^[A-Za-z0-9_-]{1,128}$/.test(id))) {
    console.error(usage); process.exitCode = 2; return;
  }
  const rest = await capture(left, tenant, budget);
  const mcp = await capture(right, tenant, budget);
  const inventory = inputs && await compareInventory(inputs, rest.report, mcp.report);
  const keys = Object.keys(rest.report) as (keyof BudgetReport)[];
  const differences = keys.filter(k => !isDeepStrictEqual(rest.report[k], mcp.report[k]));
  const unresolved = [rest.report, mcp.report].some(r => r.totals.pendingComponents > 0 ||
    r.sql.recorded + r.model.recorded + r.tool.recorded === 0);
  const requireSettled = flags.includes("--require-settled");
  const rejectOverrun = flags.includes("--reject-overrun");
  const requiresReview = differences.length > 0 || !rest.report.consistent || !mcp.report.consistent ||
    (inventory !== undefined && (inventory.restDifferences.length > 0 || inventory.mcpDifferences.length > 0)) ||
    (requireSettled && unresolved) ||
    (rejectOverrun && (rest.summary.hasRecordedOverrun || mcp.summary.hasRecordedOverrun));
  console.log(JSON.stringify({
    reportsMatch: differences.length === 0, differences, requiresReview, requireSettled, rejectOverrun,
    inventory,
    rest: rest.summary, mcp: mcp.summary, completeWorkflowCost: false, issuerAuthenticated: false,
    executionAuthorized: false, pilotAcceptance: false
  }));
  if (requiresReview) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  console.error("Unreadable or invalid budget input");
  process.exitCode = 2;
});
