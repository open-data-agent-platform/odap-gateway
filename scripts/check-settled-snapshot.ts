import { closeSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { D1Database, D1PreparedStatement } from "../lib/d1";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import { readPinnedSqlInventory, SqlInventoryBindings } from "./settled-inventory";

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

// Only the exporter supplies SQL. Its single SELECT is reused for every
// listed intent in the same read transaction.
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

function checkScope(db: DatabaseSync, tenant: string, owner: string) {
  const tables = new Set(db.prepare("PRAGMA main.table_list").all()
    .filter(row => row.schema === "main" && row.type === "table").map(row => row.name));
  for (const name of ["control_memberships", "execution_intents", "approval_contracts", "semantic_releases",
    "bigquery_job_bindings", "dispatch_claims", "evidence_receipts", "bigquery_terminal_observations",
    "bigquery_billing_evidence", "cost_settlements", "control_object_events", "delegated_admissions",
    "delegated_contract_issuances"]) {
    if (!tables.has(name)) invalid();
  }
  if (!db.prepare("SELECT 1 FROM control_memberships WHERE tenant_id=? AND principal_id=? AND active=1 AND role='owner'")
    .get(tenant, owner)) invalid();
}

async function main(args: string[]) {
  if (args.length !== 5 || args.some(arg => !arg.trim() || arg.startsWith("--"))) {
    console.error("Usage: check-settled-snapshot SNAPSHOT PIN INVENTORY TENANT OWNER");
    process.exitCode = 2;
    return;
  }
  const [input, pin, list, tenantId, principalId] = args;
  const { inventoryDigest, entries } = await readPinnedSqlInventory(list, pin);
  const path = resolve(input);
  if (path.startsWith("\\\\") || path.startsWith("//") || lstatSync(path).isSymbolicLink()) invalid();
  const copy = realpathSync(path);
  const before = standalone(copy);
  const mismatchLines: number[] = [];
  const db = new DatabaseSync(copy, { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
    checkScope(db, tenantId, principalId);
    const access = { db: exportReader(db), tenantId, principalId };
    const bindings = new SqlInventoryBindings();
    for (const [index, entry] of entries.entries()) {
      const result = await exportSettledEvidence(access, entry.intentId, entry.audience ?? undefined);
      const sql = result && bindings.add(result.json);
      if (!result || result.digest !== entry.digest || (sql?.delegation?.claimAudience ?? null) !== entry.audience) {
        mismatchLines.push(index + 1);
      }
    }
  } finally { db.close(); }
  if (standalone(copy) !== before) invalid();
  const requiresReview = mismatchLines.length > 0;
  console.log(JSON.stringify({ scope: "listed-snapshot-settlements-only", inventoryDigest,
    listed: entries.length, matched: entries.length - mismatchLines.length, mismatchLines,
    requiresReview, issuerAuthenticated: false, archiveCompletenessVerified: false, executionAuthorized: false }));
  if (requiresReview) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  console.error("Unreadable or invalid snapshot input");
  process.exitCode = 2;
});
