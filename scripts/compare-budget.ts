import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { validBudgetReport, type BudgetReport } from "../lib/budget-inspection";
import { readEvidenceText } from "./evidence-input";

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
    totals: report.totals, issues: report.issues, difference: report.difference
  } };
}

async function main(args: string[]) {
  const usage = "Usage: compare-budget <tenant> <budget> <rest-body.json> <mcp-text.json> [--require-settled]";
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const [tenant, budget, left, right, flag] = args;
  if (!(args.length === 4 || (args.length === 5 && flag === "--require-settled")) ||
      ![tenant, budget].every(id => /^[A-Za-z0-9_-]{1,128}$/.test(id))) {
    console.error(usage); process.exitCode = 2; return;
  }
  const rest = await capture(left, tenant, budget);
  const mcp = await capture(right, tenant, budget);
  const keys = Object.keys(rest.report) as (keyof BudgetReport)[];
  const differences = keys.filter(k => !isDeepStrictEqual(rest.report[k], mcp.report[k]));
  const unresolved = [rest.report, mcp.report].some(r => r.totals.pendingComponents > 0 ||
    r.sql.recorded + r.model.recorded + r.tool.recorded === 0);
  const requiresReview = differences.length > 0 || !rest.report.consistent || !mcp.report.consistent ||
    (flag === "--require-settled" && unresolved);
  console.log(JSON.stringify({
    reportsMatch: differences.length === 0, differences, requiresReview, requireSettled: !!flag,
    rest: rest.summary, mcp: mcp.summary, completeWorkflowCost: false, issuerAuthenticated: false,
    executionAuthorized: false, pilotAcceptance: false
  }));
  if (requiresReview) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  console.error("Unreadable or invalid budget input");
  process.exitCode = 2;
});
