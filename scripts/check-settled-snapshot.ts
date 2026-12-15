import { closeSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { D1Database, D1PreparedStatement } from "../lib/d1";
import type { BudgetReport } from "../lib/budget-inspection";
import { readBudgetReconciliation } from "../lib/budget-reconciliation";
import { validReport } from "../lib/coverage-inspection";
import { readEvidenceCoverage } from "../lib/evidence-coverage";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import { exportAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence-export";
import { AuxiliaryCostHistory } from "./auxiliary-cost-history";
import { cancellationInputs, cancellationUsage, compareCancellations } from "./cancellation-snapshot";
import { budgetInventory, budgetRegressions } from "./budget-inventory";
import { attributionGaps, counterRegressions } from "./coverage-policy";
import { alignInventory, AuxiliaryInventoryBindings, parseBatchLists, readPinnedInventory, SqlInventoryBindings } from "./settled-inventory";

function invalid(): never { throw new Error("Invalid snapshot"); }

// A read-only SQLite connection can still need WAL sidecars. Inspect the
// standalone copy before opening SQLite, not just its reported journal mode.
function standalone(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) invalid();
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) invalid();
  }
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(20);
    if (readSync(fd, header) !== header.length || header.toString("latin1", 0, 16) !== "SQLite format 3\0" ||
        header[18] !== 1 || header[19] !== 1) invalid();
  } finally { closeSync(fd); }
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

// Only the exporters and the ledger readers supply SQL. Reuse their
// statements within this copy's read transaction.
function exportReader(db: DatabaseSync): D1Database {
  const statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const prepare = (sql: string, values: (string | null)[] = []): D1PreparedStatement => ({
    bind: (...args) => prepare(sql, args.map(value => typeof value === "string" || value === null ? value : invalid())),
    async first<T>(column?: string) {
      if (column !== undefined) invalid();
      const statement = statements.get(sql) ?? db.prepare(sql);
      statements.set(sql, statement);
      return (statement.get(...values) as T | undefined) ?? null;
    },
    run: invalid, all: invalid
  });
  return { prepare };
}

type BudgetPolicy = { id: string; requireSettled: boolean; rejectOverrun: boolean };
type Options = { paired: boolean; budget?: BudgetPolicy; coverage?: "compare" | "require-attribution"; cancellations?: boolean };

function parseOptions(paired: boolean, [option, id, ...flags]: string[]): Options | undefined {
  if (option === undefined) return { paired };
  if (option === "--coverage" && !flags.length && (id === undefined || id === "--require-attribution")) {
    return { paired, coverage: id ? "require-attribution" : "compare" };
  }
  if (paired && option === "--budget" && id && !id.startsWith("--") && /^[A-Za-z0-9_-]{1,128}$/.test(id) &&
      new Set(flags).size === flags.length && flags.every(flag => flag === "--require-settled" || flag === "--reject-overrun")) {
    return { paired, budget: { id, requireSettled: flags.includes("--require-settled"), rejectOverrun: flags.includes("--reject-overrun") } };
  }
}

function parseInputs(paired: boolean, history: boolean, args: string[]) {
  const lists = parseBatchLists(args, history);
  if (!lists) return;
  const { batches, earlierBatches, rest } = lists;
  const options = parseOptions(paired, rest);
  if (options) return { batches, earlierBatches, options };
}

function checkScope(db: DatabaseSync, tenant: string, owner: string, { paired, budget, coverage, cancellations }: Options) {
  const objects = db.prepare("PRAGMA main.table_list").all().filter(row => row.schema === "main");
  const tables = new Set(objects.filter(row => row.type === "table").map(row => row.name));
  if (budget && !tables.has("control_budgets")) invalid();
  if (coverage && !tables.has("missing_release_denials")) invalid();
  if (cancellations) {
    const views = new Set(objects.filter(row => row.type === "view").map(row => row.name));
    if (!tables.has("control_tenants") || !db.prepare("SELECT 1 FROM control_tenants WHERE id=?").get(tenant)) invalid();
    if (!tables.has("bigquery_cancellation_requests") || !views.has("recoverable_delegated_jobs") ||
        !views.has("delegated_prepared_caps")) invalid();
  }
  for (const name of ["control_memberships", "execution_intents", "approval_contracts", "semantic_releases",
    "bigquery_job_bindings", "dispatch_claims", "evidence_receipts", "bigquery_terminal_observations",
    "bigquery_billing_evidence", "cost_settlements", "control_object_events", "delegated_admissions",
    "delegated_contract_issuances", ...(paired ? ["auxiliary_cost_reservations", "auxiliary_cost_settlements"] : [])]) {
    if (!tables.has(name)) invalid();
  }
  if (!db.prepare("SELECT 1 FROM control_memberships WHERE tenant_id=? AND principal_id=? AND active=1 AND role='owner'")
    .get(tenant, owner)) invalid();
}

type Inventory = Awaited<ReturnType<typeof readPinnedInventory>>;

function connect(input: string, tenantId: string, principalId: string, options: Options) {
  const path = resolve(input);
  if (path.startsWith("\\\\") || path.startsWith("//") || lstatSync(path).isSymbolicLink()) invalid();
  const copy = realpathSync(path);
  const before = standalone(copy);
  const db = new DatabaseSync(copy, { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
    checkScope(db, tenantId, principalId, options);
  } catch (error) {
    db.close();
    throw error;
  }
  return { identity: before, access: { db: exportReader(db), tenantId, principalId },
    close() {
      db.close();
      if (standalone(copy) !== before) invalid();
    }
  };
}

function openSnapshot(input: string, inventory: Inventory, tenantId: string, principalId: string, options: Options) {
  const { paired, budget } = options;
  const { access, identity, close } = connect(input, tenantId, principalId, options);
  const bindings = new SqlInventoryBindings(), costs = new AuxiliaryInventoryBindings();
  const totals = budget && budgetInventory(budget.id);
  let budgetLedger: BudgetReport["ledger"] | undefined;
  const mismatchLines: number[] = [], sqlMismatchLines: number[] = [], auxiliaryMismatchLines: number[] = [];
  const { inventoryDigest, entries } = inventory;
  async function compareCoverage(closing: boolean) {
    if (!options.coverage) return;
    const counts = await readEvidenceCoverage(access);
    if (!validReport(counts)) invalid();
    if (mismatchLines.length) return;
    const settlementDelta = entries.length - counts.attributedSettlements;
    const gaps = attributionGaps(counts);
    const requireAttribution = closing && options.coverage === "require-attribution";
    return { counts, settlementDelta, attributionGaps: gaps, requireAttribution,
      requiresReview: settlementDelta !== 0 || (requireAttribution && gaps.length > 0) };
  }
  async function reconcile() {
    if (!budget || !totals) return;
    const ledger = await readBudgetReconciliation(access, budget.id);
    if (!ledger) invalid();
    if (mismatchLines.length) return;
    budgetLedger = ledger.ledger;
    const differences = totals.differences(ledger);
    const { requireSettled, rejectOverrun } = budget;
    const hasRecordedOverrun = ledger.ledger.overrunMicroUsd !== "0";
    const { pendingComponents } = ledger.totals;
    return { consistent: ledger.consistent, countersConsistent: ledger.countersConsistent,
      attributionConsistent: ledger.attributionConsistent, issues: ledger.issues, differences, pendingComponents, hasRecordedOverrun,
      requireSettled, rejectOverrun, requiresReview: !ledger.consistent || differences.length > 0 ||
        (requireSettled && pendingComponents > 0) || (rejectOverrun && hasRecordedOverrun) };
  }
  return {
    identity, close,
    get budgetLedger() { return budgetLedger; },
    async read(index: number) {
      const entry = entries[index];
      const result = await exportSettledEvidence(access, entry.intentId, entry.audience ?? undefined);
      const sql = result && bindings.add(result.json);
      const sqlMatch = result && result.digest === entry.digest && (sql?.delegation?.claimAudience ?? null) === entry.audience;
      if (!sqlMatch) sqlMismatchLines.push(index + 1);

      const exported = paired ? await exportAuxiliaryCostEvidence(access, entry.intentId) : null;
      const auxiliary = exported && costs.add(exported.json, sql?.intent);
      if (budget && auxiliary && auxiliary.intent.budgetId !== budget.id) invalid();
      const costMatch = !paired || (exported && exported.digest === entry.auxiliaryDigest);
      if (!costMatch) auxiliaryMismatchLines.push(index + 1);
      if (!sqlMatch || !costMatch) {
        mismatchLines.push(index + 1);
        return;
      }
      if (exported && auxiliary && sql) {
        totals?.add({ budgetId: auxiliary.intent.budgetId, sqlActualMicroUsd: sql.bill.actualMicroUsd,
          components: auxiliary.components });
        return { json: exported.json, auxiliary };
      }
    },
    async report(closing = true) {
      const ordered = (lines: number[]) => lines.sort((a, b) => a - b);
      const assessment = await reconcile();
      const coverage = await compareCoverage(closing);
      const requiresReview = mismatchLines.length > 0 || assessment?.requiresReview === true || coverage?.requiresReview === true;
      const lines = ordered(mismatchLines);
      const batches = inventory.batches?.map(({ firstLine, listed }) => ({
        firstLine, listed, mismatchLines: lines.filter(n => n >= firstLine && n < firstLine + listed).map(n => n - firstLine + 1)
      }));
      return { inventoryDigest, listed: entries.length, matched: entries.length - mismatchLines.length,
        mismatchLines: lines, batches, requiresReview, budget: assessment, coverage,
        ...(paired && { sqlMismatchLines: ordered(sqlMismatchLines), auxiliaryMismatchLines: ordered(auxiliaryMismatchLines),
          auxiliary: mismatchLines.length ? undefined : costs.counts() }) };
    }
  };
}

async function compare(current: ReturnType<typeof openSnapshot>, inventory: Inventory, tenant: string, owner: string,
  [input, pin, list]: string[], options: Options & { growth: boolean }, earlierBatches?: string[]) {
  const previous = await readPinnedInventory(list, pin, options.paired, earlierBatches);
  const matches = alignInventory(inventory.entries, previous.entries, options.paired && !options.growth);
  const retained = previous.entries.length;
  const expansion = { retained, added: { count: matches.length - retained } };
  const splitMismatches = (lines: number[]) => ({
    retainedMismatchLines: lines.filter(line => matches[line - 1]),
    addedMismatchLines: lines.filter(line => !matches[line - 1])
  });
  const earlier = openSnapshot(input, previous, tenant, owner, options);
  async function historyReport() {
    const prior = await earlier.report(false), latest = await current.report();
    const regressedCounters = prior.coverage && latest.coverage &&
      counterRegressions(prior.coverage.counts, latest.coverage.counts);
    const regressedBudgetCounters = earlier.budgetLedger && current.budgetLedger &&
      budgetRegressions(earlier.budgetLedger, current.budgetLedger);
    return { ...latest, earlier: prior, regressedCounters, regressedBudgetCounters,
      requiresReview: prior.requiresReview || latest.requiresReview ||
        Boolean(regressedCounters?.length || regressedBudgetCounters?.length) };
  }
  try {
    if (earlier.identity === current.identity) invalid();
    if (!options.paired) {
      // Each copy is checked in its own manifest order. Only the closing
      // list may grow; do not query the earlier copy for newly listed rows.
      for (const index of previous.entries.keys()) await earlier.read(index);
      for (const index of inventory.entries.keys()) await current.read(index);
      const report = await historyReport();
      return { ...report, ...(report.requiresReview ? splitMismatches(report.mismatchLines) : { continuity: expansion }) };
    }
    const history = new AuxiliaryCostHistory();
    let extendedIntents = 0;
    // Read one pair at a time. Additions must follow the entire earlier ledger,
    // not merely the last recorded event of their own intent.
    for (const [index, match] of matches.entries()) {
      if (!match) {
        const now = await current.read(index);
        if (now) history.addIntent(now.auxiliary);
        continue;
      }
      const old = await earlier.read(match.index);
      const now = await current.read(index);
      if (old && now) {
        history.compare(old.json, now.auxiliary);
        if (match.pin.auxiliaryDigest !== inventory.entries[index].auxiliaryDigest) extendedIntents++;
      }
    }
    const report = await historyReport();
    const changes = report.earlier.mismatchLines.length || report.mismatchLines.length ? undefined : history.report();
    const continuity = !report.requiresReview && changes ? {
      growth: options.growth ? expansion : undefined,
      history: changes.history, extendedIntents, lateSettlements: changes.lateSettlements.components,
      addedComponents: changes.addedComponents.recorded, addedSettled: changes.addedComponents.settled
    } : undefined;
    return { ...report, continuity, ...(options.growth && report.requiresReview && splitMismatches(report.mismatchLines)) };
  } finally { earlier.close(); }
}

async function main(args: string[]) {
  if (args[0] === "--cancellations") {
    const inputs = await cancellationInputs(args.slice(1));
    if (!inputs) { console.error("Usage: " + cancellationUsage); process.exitCode = 2; return; }
    const snapshot = connect(inputs.input, inputs.tenant, inputs.owner, { paired: false, coverage: "compare", cancellations: true });
    let report;
    try { report = await compareCancellations(snapshot.access, inputs); }
    finally { snapshot.close(); }
    console.log(JSON.stringify(report));
    if (report.requiresReview) process.exitCode = 1;
    return;
  }
  const growth = args[0] === "--paired-growth";
  const history = growth || args[0] === "--paired-history" || args[0] === "--sql-history";
  const paired = growth || args[0] === "--paired-history" || args[0] === "--paired-inventory";
  const inputs = paired || history ? args.slice(1) : args;
  const count = history ? 8 : 5;
  const fields = inputs.slice(0, count);
  const parsed = parseInputs(paired, history, inputs.slice(count));
  if (!parsed || fields.length !== count || fields.some(arg => !arg.trim() || arg.startsWith("--"))) {
    console.error("Usage: check-settled-snapshot [--paired-inventory] SNAPSHOT PIN INVENTORY TENANT OWNER\n" +
      "   or: check-settled-snapshot (--sql-history | --paired-history | --paired-growth) SNAPSHOT PIN INVENTORY OLD_SNAPSHOT OLD_PIN OLD_INVENTORY TENANT OWNER\n" +
      "Optional pinned indexes: append [--batches LIST ...] [--earlier-batches OLD_LIST ...] before policies.\n" +
      "Append --coverage [--require-attribution] or, in paired modes only, --budget ID [--require-settled] [--reject-overrun]\n" +
      "   or: " + cancellationUsage);
    process.exitCode = 2;
    return;
  }
  const [input, pin, list] = fields;
  const [tenant, owner] = fields.slice(-2);
  const { options, batches, earlierBatches } = parsed;
  const inventory = await readPinnedInventory(list, pin, paired, batches);
  const current = openSnapshot(input, inventory, tenant, owner, options);
  let report;
  try {
    if (history) report = await compare(current, inventory, tenant, owner, fields.slice(3, 6), { ...options, growth }, earlierBatches);
    else {
      for (const index of inventory.entries.keys()) await current.read(index);
      report = await current.report();
    }
  } finally { current.close(); }
  console.log(JSON.stringify({ scope: paired ? "listed-snapshot-settlements-and-recorded-components-only" : "listed-snapshot-settlements-only",
    ...report, ...(paired && { completeWorkflowCost: false }),
    issuerAuthenticated: false, archiveCompletenessVerified: false, executionAuthorized: false }));
  if (report.requiresReview) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  console.error("Unreadable or invalid snapshot input");
  process.exitCode = 2;
});
