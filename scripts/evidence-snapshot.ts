import { closeSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { D1Database, D1PreparedStatement } from "../lib/d1";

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

export function connectSnapshot(input: string, tenantId: string, principalId: string, check: (db: DatabaseSync) => void) {
  const path = resolve(input);
  if (path.startsWith("\\\\") || path.startsWith("//") || lstatSync(path).isSymbolicLink()) invalid();
  const copy = realpathSync(path);
  const before = standalone(copy);
  const db = new DatabaseSync(copy, { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
    check(db);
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
