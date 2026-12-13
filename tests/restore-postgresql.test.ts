import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { cancelPostgresRead, claimPostgresRead, observePostgresRead, preparePostgresDispatch, stopPostgresRead } from "../lib/postgresql-control";
import { recordPostgresFailure } from "../lib/postgresql-terminal";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";
import { approvePostgresFixture, pgAccess, publishPostgresFixture, seedPostgresControl } from "./fixtures/postgresql-control";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const exec = promisify(execFile);
const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
let dir: string;
const file = (name: string) => join(dir, name + ".sqlite");

async function compare(restored: string, reference: string, code: number, tenant = "tenant-a", controls = false) {
  const result = await exec(python, ["-B", "scripts/check-restore-postgresql.py", "--tenant", tenant,
    "--restored", file(restored), "--reference", file(reference), ...(controls ? ["--include-controls"] : [])]).then(r => ({ ...r, code: 0 }),
    (e: { code: number; stdout: string; stderr: string }) => e);
  expect(result.code, result.stderr).toBe(code);
  if (code === 2) {
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^No comparison: unusable PostgreSQL accounting snapshots or tenant\.\r?\n$/);
    return;
  }
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toMatch(/tenant-a|google:|sha256:|private-|\.sqlite/);
  return JSON.parse(result.stdout);
}

describe("offline PostgreSQL accounting restore", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "odap-pg-restore-"));
    const path = file("live");
    initializePostgresLocalFixture(path);
    const store = openPostgresSqliteControl(path);
    const snapshot = (name: string, unresolved: number) => {
      const db = new DatabaseSync(path);
      try {
        expect(db.prepare("SELECT unresolved_claims FROM postgresql_resource_usage WHERE tenant_id='tenant-a'")
          .get()?.unresolved_claims).toBe(unresolved);
        db.prepare("VACUUM INTO ?").run(file(name));
      } finally { db.close(); }
    };
    try {
      await seedPostgresControl(store.db);
      await publishPostgresFixture(store.db);
      const access = pgAccess(store.db);
      await approvePostgresFixture(store.db);
      snapshot("before", 0);
      const { row } = await preparePostgresDispatch(access, "request");
      expect(await claimPostgresRead(access, row, "private-intent")).toBe(true);
      snapshot("claimed", 1);
      await cancelPostgresRead(access, "request");
      snapshot("cancelled-request", 1);
      expect(await observePostgresRead(access, "request", "private-intent", "observation-required")).toBe(true);
      snapshot("uncertain", 1);
      expect(await recordPostgresFailure(access, "request", "private-intent", row.statement_digest, "57014")).toBe(true);
      snapshot("failed", 0);
      await approvePostgresFixture(store.db, "second");
      const next = await preparePostgresDispatch(access, "second");
      expect(await claimPostgresRead(access, next.row, "private-second")).toBe(true);
      expect(await observePostgresRead(access, "second", "private-second", "succeeded")).toBe(true);
      snapshot("done", 0);
      await stopPostgresRead(pgAccess(store.db, "owner"), "second");
      snapshot("late-stop", 0);
      await approvePostgresFixture(store.db, "third");
      await stopPostgresRead(access, "third");
      snapshot("early-stop", 0);
    } finally { store.close(); }
  }, 30000);
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });
  it("detects cancellation loss without reporting a refund or a completed read", async () => {
    expect(await compare("claimed", "cancelled-request", 0)).toMatchObject({
      scope: "postgresql-attempt-accounting-only", comparison: "equal" });
    expect(await compare("claimed", "cancelled-request", 1, "tenant-a", true)).toMatchObject({
      scope: "postgresql-attempt-accounting-and-controls", differences: { cancellations: { referenceOnly: 1 } },
      restored: { attempts: 1, unresolved: 1, cancellations: 0 }, reference: { attempts: 1, unresolved: 1, cancellations: 1 },
      retryAuthorized: false, servingAuthorized: false });
  });
  it("compares both owner stops after execution and requester stops before dispatch", async () => {
    expect(await compare("late-stop", "done", 1, "tenant-a", true)).toMatchObject({
      differences: { stops: { restoredOnly: 1 }, cancellations: { changed: 0 } } });
    expect(await compare("late-stop", "early-stop", 1, "tenant-a", true)).toMatchObject({
      differences: { stops: { referenceOnly: 1 } }, reference: { attempts: 2, stops: 2, cancellations: 1 } });
    expect(await compare("before", "early-stop", 0, "tenant-b", true)).toMatchObject({
      comparison: "equal", restored: { stops: 0, cancellations: 0 } });
  });
  it("does not silently downgrade an incomplete control snapshot", async () => {
    await copyFile(file("before"), file("incomplete"));
    const db = new DatabaseSync(file("incomplete"));
    try { db.exec("DROP TABLE postgresql_cancellation_requests"); } finally { db.close(); }
    await compare("incomplete", "before", 2, "tenant-a", true);
  });
  it("distinguishes two valid cancellation actors at equal counts", async () => {
    await copyFile(file("claimed"), file("branch"));
    const store = openPostgresSqliteControl(file("branch"));
    try {
      await cancelPostgresRead(pgAccess(store.db, "owner"), "request");
      const db = new DatabaseSync(file("branch"));
      try { db.prepare("VACUUM INTO ?").run(file("owner-cancel")); } finally { db.close(); }
    } finally { store.close(); }
    expect(await compare("owner-cancel", "cancelled-request", 1, "tenant-a", true)).toMatchObject({
      restored: { cancellations: 1 }, reference: { cancellations: 1 },
      differences: { cancellations: { changed: 1, restoredOnly: 0, referenceOnly: 0 } } });
  });
  it("finds lost attempts and distinguishes uncertainty from terminal history", async () => {
    expect(await compare("before", "claimed", 1)).toMatchObject({ differences: { claims: { referenceOnly: 1 } } });
    expect(await compare("claimed", "uncertain", 1)).toMatchObject({
      differences: { claims: { changed: 1 } }, restored: { unresolved: 1 }, reference: { unresolved: 1 } });
    expect(await compare("uncertain", "failed", 1)).toMatchObject({
      restored: { attempts: 1, unresolved: 1 }, reference: { attempts: 1, unresolved: 0 } });
  });
  it("preserves closed snapshots and isolates peer tenants", async () => {
    await copyFile(file("done"), file("copy"));
    expect(await compare("copy", "done", 0)).toMatchObject({ comparison: "equal", retryAuthorized: false,
      servingAuthorized: false, restored: { attempts: 2, unresolved: 0 } });
    expect((await readFile(file("copy"))).equals(await readFile(file("done")))).toBe(true);
    expect(await compare("before", "done", 0, "tenant-b")).toMatchObject({ restored: { attempts: 0 } });
  });
  it("compares limits even without attempts", async () => {
    initializePostgresLocalFixture(file("limits"));
    const store = openPostgresSqliteControl(file("limits"));
    try { await seedPostgresControl(store.db, undefined, 3, undefined, null); } finally { store.close(); }
    const db = new DatabaseSync(file("limits"));
    try { db.exec("PRAGMA journal_mode=DELETE"); } finally { db.close(); }
    expect(await compare("limits", "before", 1)).toMatchObject({
      differences: { budgets: { changed: 1 } }, restored: { missingLimits: 1 } });
  });
  it("rejects aliased files, unknown tenants, sidecars and WAL headers", async () => {
    await compare("done", "done", 2);
    await compare("before", "done", 2, "unknown");
    await copyFile(file("done"), file("sidecar"));
    await writeFile(file("sidecar") + "-wal", "");
    await compare("sidecar", "done", 2);
    await compare("live", "done", 2);
  });
});
