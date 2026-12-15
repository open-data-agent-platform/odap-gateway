import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { exportAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence-export";
import { reserveAuxiliaryCost, settleAuxiliaryCost } from "../lib/auxiliary-costs";
import { prepareIntentJob } from "../lib/bigquery-job-storage";
import { reconcileBigQueryBill } from "../lib/bigquery-billing";
import { sha256Text } from "../lib/control-objects";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import { bill, reservation } from "./fixtures/auxiliary-cost-cases";
import { delegationFixture } from "./fixtures/delegation";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";
import { settleEvidenceFixture } from "./fixtures/settled-evidence-request-cases";

type Row = [string, string, string | null];
type Pair = [...Row, string];
const rows: Row[] = [];
const empty: Pair[] = [], pending: Pair[] = [], late: Pair[] = [], final: Pair[] = [];
let dir: string, check: Awaited<ReturnType<typeof buildDetachedVerifier>>;
const file = (name: string) => join(dir, name);
const invalid = { code: 2, stdout: "", stderr: expect.stringContaining("Unreadable or invalid snapshot input") };

async function inventory(entries: Row[] | Pair[] = rows, prefix = "") {
  const text = entries.map(row => JSON.stringify(row)).join("\r\n") + "\r\n";
  const digest = await sha256Text(text);
  await writeFile(file(prefix + "inventory"), text);
  await writeFile(file(prefix + "pin"), digest + "\n");
  return digest;
}
const run = (snapshot = "after.db", owner = "owner", tenant = "t") => check(snapshot, "pin", "inventory", tenant, owner);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "odap-snapshot-"));
  check = await buildDetachedVerifier(dir, "check-settled-snapshot");
  const path = file("live.db");
  await jobSqlite(path, "setup");
  const owner = { db: jobTransactionalDatabase(() => path), tenantId: "t", principalId: "owner" };
  const sql = (query: string, ...args: string[]) => jobSqlite(path, "run", query, args);
  await sql("INSERT INTO control_memberships VALUES ('t','inactive','owner',0)");
  await sql(`INSERT INTO approval_contracts(tenant_id,id,release_id,payload,created_by)
    SELECT tenant_id,'c2',release_id,json_set(payload,'$.id','c2','$.reservationId','s2'),'owner'
    FROM approval_contracts WHERE id='c'`);
  await sql(`INSERT INTO execution_intents(tenant_id,id,contract_id,budget_id,reservation_id,principal_id,action_digest,reserved_units)
    SELECT tenant_id,'i2','c2',budget_id,'s2',principal_id,action_digest,reserved_units FROM execution_intents WHERE id='i'`);
  for (const id of ["i", "i2"]) {
    await prepareIntentJob(owner, id, { BIGQUERY_PROJECT_ID: "demo-project", BIGQUERY_LOCATION: "US" });
    await sql("INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t',?,'owner',1024)", id);
    await sql("INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,observed_by,has_bytes) VALUES('t',?,'failed','owner',0)", id);
    if (id === "i2") await sql("VACUUM INTO ?", file("before.db"));
    await reconcileBigQueryBill(owner, id, async key => ({ ...key, reference: "fixture:" + id,
      status: "final", unit: "micro-USD", amount: 4 }));
    const result = await exportSettledEvidence(owner, id);
    if (!result) throw new Error("Missing fixture");
    rows.push([id, result.digest, null]);
  }
  const capture = async (name: string, list: Pair[]) => {
    for (const row of rows) {
      const costs = await exportAuxiliaryCostEvidence(owner, row[0]);
      if (!costs) throw new Error("Missing fixture costs");
      list.push([...row, costs.digest]);
    }
    await sql("VACUUM INTO ?", file(name));
  };
  await capture("after.db", empty);
  await reserveAuxiliaryCost(owner, reservation);
  await capture("pending.db", pending);
  await settleAuxiliaryCost(owner, reservation.id, { ...bill, actualMicroUsd: 0 });
  await reserveAuxiliaryCost(owner, { ...reservation, intentId: "i2", id: "tool", kind: "tool", operationRef: "fixture:tool" });
  await capture("late.db", late);
  await settleAuxiliaryCost(owner, "tool", { ...bill, operationRef: "fixture:tool", reference: "fixture:tool-bill" });
  await capture("final.db", final);
}, 60000);

afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

const paired = (snapshot: string) => check("--paired-inventory", snapshot, "pin", "inventory", "t", "owner");
const history = (current = "late.db", earlier = "pending.db") =>
  check("--paired-history", current, "pin", "inventory", earlier, "old-pin", "old-inventory", "t", "owner");

it("recovers pinned empty and pending components without treating pending as a final bill", async () => {
  await inventory(empty);
  expect(JSON.parse((await paired("after.db")).stdout)).toMatchObject({ matched: 2, requiresReview: false,
    auxiliary: { recordedComponents: 0, pendingComponents: 0 }, completeWorkflowCost: false });
  await inventory(pending);
  expect(JSON.parse((await paired("pending.db")).stdout)).toMatchObject({ matched: 2, requiresReview: false,
    auxiliary: { recordedComponents: 1, settledComponents: 0, pendingComponents: 1 } });
});

it("distinguishes SQL and auxiliary mismatches and counts a broken pair only once", async () => {
  await inventory(late);
  const result = await paired("before.db").catch(error => error);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ matched: 0, mismatchLines: [1, 2],
    sqlMismatchLines: [2], auxiliaryMismatchLines: [1, 2], requiresReview: true });
  expect(JSON.parse(result.stdout)).not.toHaveProperty("auxiliary");
});

it("separates a late zero bill from a new hold across reordered backups without writing or disclosing amounts", async () => {
  const inventoryDigest = await inventory(late), oldDigest = await inventory([pending[1], pending[0]], "old-");
  const files = ["pending.db", "late.db"];
  const before = await Promise.all(files.map(name => readFile(file(name))));
  const names = await readdir(dir);
  const result = await history();
  expect(JSON.parse(result.stdout)).toMatchObject({ inventoryDigest, matched: 2, requiresReview: false,
    earlier: { inventoryDigest: oldDigest, matched: 2, mismatchLines: [] },
    auxiliary: { recordedComponents: 2, pendingComponents: 1, settledComponents: 1 },
    continuity: { history: "extended", extendedIntents: 2, lateSettlements: 1, addedComponents: 1, addedSettled: 0 } });
  expect(result.stdout).not.toMatch(/fixture|owner|intentId|\.db|MicroUsd|model-1|billingRef/);
  for (const [index, name] of files.entries()) expect((await readFile(file(name))).equals(before[index])).toBe(true);
  expect(await readdir(dir)).toEqual(names);
});

it("classifies a final tool charge relative to the earlier reservation without double counting", async () => {
  await inventory(final);
  await inventory(pending, "old-");
  const fromPending = JSON.parse((await history("final.db")).stdout);
  expect(fromPending).toMatchObject({ requiresReview: false, auxiliary: { settledComponents: 2, pendingComponents: 0 },
    continuity: { extendedIntents: 2, lateSettlements: 1, addedComponents: 1, addedSettled: 1 } });
  await inventory(late, "old-");
  const fromLate = JSON.parse((await history("final.db", "late.db")).stdout);
  expect(fromLate).toMatchObject({ requiresReview: false, auxiliary: fromPending.auxiliary,
    continuity: { extendedIntents: 1, lateSettlements: 1, addedComponents: 0, addedSettled: 0 } });
});

it("accepts identical history only from distinct snapshots", async () => {
  await inventory(pending);
  await inventory([pending[1], pending[0]], "old-");
  await expect(history("pending.db")).rejects.toMatchObject(invalid);
  await copyFile(file("pending.db"), file("equal.db"));
  expect(JSON.parse((await history("equal.db")).stdout)).toMatchObject({ requiresReview: false,
    continuity: { history: "unchanged", extendedIntents: 0, lateSettlements: 0, addedComponents: 0 } });
});

it("reports earlier mismatches in earlier line order and suppresses continuity for either stale pin set", async () => {
  await inventory(late);
  await inventory([pending[1], pending[0]], "old-");
  const stale = await history("late.db", "after.db").catch(error => error);
  expect(stale.code).toBe(1);
  expect(JSON.parse(stale.stdout)).toMatchObject({ matched: 2, requiresReview: true, mismatchLines: [],
    earlier: { matched: 1, mismatchLines: [2], auxiliaryMismatchLines: [2], sqlMismatchLines: [] } });
  expect(JSON.parse(stale.stdout)).not.toHaveProperty("continuity");
  await inventory(pending);
  const current = await history().catch(error => error);
  expect(current.code).toBe(1);
  expect(JSON.parse(current.stdout)).toMatchObject({ matched: 0, earlier: { matched: 2 }, auxiliaryMismatchLines: [1, 2] });
  expect(JSON.parse(current.stdout)).not.toHaveProperty("continuity");
});

it("rejects reversed settlements even with two individually correct pins", async () => {
  await inventory(pending);
  await inventory(late, "old-");
  await expect(history("pending.db", "late.db")).rejects.toMatchObject(invalid);
});

it("requires both independent pins, the same SQL bindings and real auxiliary tables", async () => {
  await inventory(late);
  const wrongBindings: Pair[][] = [[pending[1]], [pending[0], [rows[1][0], rows[1][1], "other", pending[1][3]]],
    [[rows[0][0], rows[1][1], null, pending[0][3]], pending[1]]];
  for (const prior of wrongBindings) {
    await inventory(prior, "old-");
    await expect(history()).rejects.toMatchObject(invalid);
  }
  await inventory(pending, "old-");
  await writeFile(file("old-pin"), await sha256Text("bad"));
  await expect(history()).rejects.toMatchObject(invalid);
  const path = file("aux-view.db");
  await copyFile(file("late.db"), path);
  await jobSqlite(path, "run", "ALTER TABLE auxiliary_cost_settlements RENAME TO saved_costs");
  await jobSqlite(path, "run", "CREATE VIEW auxiliary_cost_settlements AS SELECT * FROM saved_costs");
  await expect(paired(path)).rejects.toMatchObject(invalid);
}, 15000);

it("reproduces both retained receipts from an isolated copy without changing files or printing contents", async () => {
  const inventoryDigest = await inventory([rows[1], rows[0]]);
  const before = await readFile(file("after.db")), names = await readdir(dir);
  expect(JSON.parse((await run()).stdout)).toEqual({ scope: "listed-snapshot-settlements-only", inventoryDigest,
    listed: 2, matched: 2, mismatchLines: [], requiresReview: false, issuerAuthenticated: false,
    archiveCompletenessVerified: false, executionAuthorized: false });
  expect((await readFile(file("after.db"))).equals(before)).toBe(true);
  expect(await readdir(dir)).toEqual(names);
}, 15000);

it("locates a pending settlement and a same-amount substitution by manifest line", async () => {
  await inventory([rows[1], rows[0]]);
  await expect(run("before.db")).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"mismatchLines":[1]') });
  await inventory([[rows[0][0], rows[1][1], null], [rows[1][0], rows[0][1], null]]);
  const result = await run().catch(error => error);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ matched: 0, requiresReview: true, mismatchLines: [1, 2] });
  expect(result.stdout).not.toMatch(/fixture|owner|intent|\.db|MicroUsd|i2/);
  await inventory([rows[0]]);
  expect(JSON.parse((await run()).stdout)).toMatchObject({ matched: 1, archiveCompletenessVerified: false });
});

it("rejects a view standing in for an export table", async () => {
  await inventory();
  const path = file("view.db");
  await copyFile(file("after.db"), path);
  await jobSqlite(path, "run", "ALTER TABLE control_memberships RENAME TO saved_memberships");
  await jobSqlite(path, "run", "CREATE VIEW control_memberships AS SELECT * FROM saved_memberships");
  await expect(run(path)).rejects.toMatchObject(invalid);
});

async function delegatedSnapshot() {
  const path = file(crypto.randomUUID() + ".db");
  const fixture = delegationFixture(() => path, (): CryptoKeyPair => enrolled);
  const enrolled: CryptoKeyPair = await fixture.keys();
  const job = await fixture.seedAmbiguousDelegation(async () => {});
  await jobSqlite(path, "apply-delegated-observations");
  await jobSqlite(path, "apply-delegated-billing");
  const owner = { db: fixture.db, tenantId: "t", principalId: "google:operator" }, audience = "test-gateway";
  await settleEvidenceFixture({ ...job, owner, audience, sql: fixture.sql, first: fixture.first, revoke: fixture.revoke });
  const result = await exportSettledEvidence(owner, job.intentId, audience);
  if (!result) throw new Error("Missing delegated fixture");
  return { path, owner: owner.principalId, row: [job.intentId, result.digest, audience] as Row };
}

it("requires the exact delegated audience even when the receipt digest matches", async () => {
  const { path, owner, row } = await delegatedSnapshot();
  await inventory([row]);
  expect(JSON.parse((await run(path, owner)).stdout)).toMatchObject({ matched: 1 });
  for (const wrong of [null, "other"]) {
    await inventory([[row[0], row[1], wrong]]);
    await expect(run(path, owner)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"mismatchLines":[1]') });
  }
}, 60000);

it("flags an ambiguous receipt event on a legacy 0026 copy without relying on newer constraints", async () => {
  const { path, owner, row } = await delegatedSnapshot();
  await inventory([row]);
  await jobSqlite(path, "run", `INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
    SELECT e.tenant_id,e.object_kind,e.object_id,e.actor,e.recorded_at FROM control_object_events e
    JOIN cost_settlements s ON s.tenant_id=e.tenant_id AND s.receipt_id=e.object_id
    WHERE e.object_kind='receipt' AND s.intent_id=?`, [row[0]]);
  const result = await run(path, owner).catch(error => error);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ matched: 0, listed: 1, mismatchLines: [1], requiresReview: true });
}, 60000);

it("rejects wrong tenant, reader and inactive owner without a partial report", async () => {
  await inventory();
  for (const [principal, tenant] of [["owner", "other"], ["user", "t"], ["inactive", "t"]]) {
    await expect(run("after.db", principal, tenant)).rejects.toMatchObject(invalid);
  }
});

it("refuses missing, duplicate, oversized and unpinned inputs", async () => {
  await inventory();
  await writeFile(file("inventory"), JSON.stringify(rows[0]));
  await expect(run()).rejects.toMatchObject(invalid);
  for (const entries of [[], [rows[0], rows[0]], Array.from({ length: 101 }, (_, i): Row => [String(i), rows[0][1], null])]) {
    await inventory(entries);
    await expect(run()).rejects.toMatchObject(invalid);
  }
  await expect(check("after.db", "inventory", "t", "owner")).rejects.toMatchObject({ code: 2, stdout: "" });
});

it.each(["-wal", "-shm", "-journal"])("rejects a detached copy with a %s sidecar before SQLite opens it", async suffix => {
  await inventory();
  const path = file("copy" + suffix + ".db");
  await copyFile(file("after.db"), path);
  await writeFile(path + suffix, "untouched");
  await expect(run(path)).rejects.toMatchObject(invalid);
  expect(await readFile(path + suffix, "utf8")).toBe("untouched");
});

it("refuses a clean WAL header, missing file, invalid header and old schema without creating files", async () => {
  await inventory();
  await copyFile(file("after.db"), file("wal.db"));
  await jobSqlite(file("wal.db"), "first", "PRAGMA journal_mode=WAL");
  await jobSqlite(file("old.db"), "setup-v6");
  const names = await readdir(dir);
  expect(names).not.toContain("wal.db-wal");
  for (const path of ["wal.db", "absent.db", "inventory", "old.db"]) {
    await expect(run(path)).rejects.toMatchObject(invalid);
  }
  expect(await readdir(dir)).toEqual(names);
}, 15000);
