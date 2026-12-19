import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reserveAuxiliaryCost, settleAuxiliaryCost } from "../lib/auxiliary-costs";
import { prepareIntentJob } from "../lib/bigquery-job-storage";
import { budgetReconciliationMaxRows, readBudgetReconciliation } from "../lib/budget-reconciliation";
import { settleIntentCost } from "../lib/cost-settlement";
import type { D1PreparedStatement } from "../lib/d1";
import { stopBeforeDispatch } from "../lib/pre-dispatch-stop";
import { readPendingSqlReservations, readReservationHandover } from "../lib/sql-reservation-handover";
import { bill, receipt, reservation } from "./fixtures/auxiliary-cost-cases";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";

describe("SQL reservation handover", { timeout: 20_000 }, () => {
  let dir: string, file: string;
  const owner = () => ({ db: jobTransactionalDatabase(() => file), principalId: "owner", tenantId: "t" });
  const run = (query: string) => jobSqlite(file, "run", query);
  const list = () => readPendingSqlReservations(owner(), "b");
  const all = () => readReservationHandover(owner(), "b");
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odap-holds-"));
    file = join(dir, "ledger.db");
  });
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  it("keeps a stopped hold attributable after requester withdrawal without including model costs", async () => {
    await jobSqlite(file, "setup");
    await reserveAuxiliaryCost(owner(), reservation);
    expect((await list())?.items[0].state).toBe("unclaimed");
    const stop = await stopBeforeDispatch(owner(), "i");
    if (stop.state !== "stopped") throw new Error("Missing stop");
    await run("UPDATE control_memberships SET active=0 WHERE principal_id='user'");
    const before = await readFile(file);
    expect(await list()).toEqual({
      tenantId: "t", budgetId: "b", scope: "pending-sql-reservations-only", executionAuthorized: false,
      pendingReservedMicroUsd: "20", items: [{ intentId: "i", reservationId: "s", reservedMicroUsd: 20,
        actualMicroUsd: null, state: "stopped", stoppedAt: stop.stoppedAt }],
    });
    expect((await readFile(file)).equals(before)).toBe(true);
    expect((await readBudgetReconciliation(owner(), "b"))?.ledger.reservedMicroUsd).toBe("50");
  });

  it("tracks independent holds after SQL settlement without disclosing operation details", async () => {
    await jobSqlite(file, "setup");
    await reserveAuxiliaryCost(owner(), reservation);
    // SQL and auxiliary reservation IDs are separate namespaces.
    await reserveAuxiliaryCost(owner(), { ...reservation, kind: "tool", id: "s", operationRef: "private:tool",
      upperBoundMicroUsd: 25 });
    const before = await readFile(file);
    const view = await all();
    expect(view).toEqual({
      tenantId: "t", budgetId: "b", scope: "pending-budget-reservations-only", sql: await list(),
      auxiliary: [
        { intentId: "i", reservationId: "model-1", kind: "model", reservedMicroUsd: 30, actualMicroUsd: null },
        { intentId: "i", reservationId: "s", kind: "tool", reservedMicroUsd: 25, actualMicroUsd: null },
      ],
      pendingReservedMicroUsd: "75", ledgerReservedMicroUsd: "75", differenceMicroUsd: "0",
      reservedMatches: true, completeWorkflowCost: false, executionAuthorized: false,
    });
    expect((await readFile(file)).equals(before)).toBe(true);
    await settleIntentCost(owner(), receipt, 10);
    expect(await all()).toMatchObject({ sql: { items: [] }, auxiliary: view?.auxiliary,
      pendingReservedMicroUsd: "55", ledgerReservedMicroUsd: "55", reservedMatches: true });
    await settleAuxiliaryCost(owner(), reservation.id, { ...bill, actualMicroUsd: 0 });
    expect(await all()).toMatchObject({ auxiliary: [{ kind: "tool" }], ledgerReservedMicroUsd: "25" });
  });

  it("reads counter and pending items once even if a bill arrives immediately afterwards", async () => {
    await jobSqlite(file, "setup");
    await reserveAuxiliaryCost(owner(), reservation);
    let reads = 0;
    const base = owner();
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement => ({
      bind: (...values) => wrap(statement.bind(...values)),
      run: async () => { throw new Error("Unexpected write"); },
      first: async () => { throw new Error("Unexpected second query"); },
      all: async <T>() => {
        reads++;
        const result = await statement.all<T>();
        await settleAuxiliaryCost(base, reservation.id, bill);
        return result;
      },
    });
    const snapshot = await readReservationHandover({ ...base, db: { prepare: sql => wrap(base.db.prepare(sql)) } }, "b");
    expect(reads).toBe(1);
    expect(snapshot).toMatchObject({ ledgerReservedMicroUsd: "50", reservedMatches: true,
      auxiliary: [{ reservationId: reservation.id }] });
    expect(await all()).toMatchObject({ ledgerReservedMicroUsd: "20", reservedMatches: true, auxiliary: [] });
  });

  it("reports signed differences without repairing the budget or inferring a final charge", async () => {
    await jobSqlite(file, "setup");
    await run("UPDATE control_budgets SET reserved_units=22");
    expect(await all()).toMatchObject({ reservedMatches: false, differenceMicroUsd: "-2", ledgerReservedMicroUsd: "22" });
    await run("UPDATE control_budgets SET reserved_units=18");
    expect(await all()).toMatchObject({ reservedMatches: false, differenceMicroUsd: "2", ledgerReservedMicroUsd: "18" });
    expect((await all())?.sql.items[0].actualMicroUsd).toBeNull();
  });

  it("does not mistake a pre-auxiliary database for a combined snapshot", async () => {
    await jobSqlite(file, "setup-v32");
    expect((await list())?.pendingReservedMicroUsd).toBe("20");
    await expect(all()).rejects.toThrow(/^SQL reservation handover unavailable$/);
  });

  it("distinguishes an empty budget, a pending zero hold and an explicit final zero", async () => {
    await jobSqlite(file, "setup");
    await run("INSERT INTO control_budgets(tenant_id,id,limit_units) VALUES('t','empty',100)");
    expect((await readPendingSqlReservations(owner(), "empty"))?.items).toEqual([]);
    await run("DROP TRIGGER intent_no_update");
    await run("UPDATE execution_intents SET reserved_units=0");
    await run("UPDATE control_budgets SET reserved_units=0");
    expect((await list())?.items).toMatchObject([{ reservedMicroUsd: 0, actualMicroUsd: null }]);
    expect(await all()).toMatchObject({ reservedMatches: true, sql: { items: [{ actualMicroUsd: null }] } });
    await settleIntentCost(owner(), receipt, 0);
    expect(await list()).toMatchObject({ items: [], pendingReservedMicroUsd: "0" });
    expect(await all()).toMatchObject({ reservedMatches: true, sql: { items: [] }, auxiliary: [] });
  });

  it("requires current ownership within the selected tenant even for equal budget IDs", async () => {
    await jobSqlite(file, "setup");
    await run("INSERT INTO control_tenants VALUES('peer','Other')");
    await run("INSERT INTO control_memberships VALUES('peer','owner','owner',1)");
    await run("INSERT INTO control_budgets(tenant_id,id,limit_units) VALUES('peer','b',100)");
    expect((await readPendingSqlReservations({ ...owner(), tenantId: "peer" }, "b"))?.items).toEqual([]);
    await reserveAuxiliaryCost(owner(), reservation);
    expect(await readReservationHandover({ ...owner(), tenantId: "peer" }, "b")).toMatchObject({
      sql: { items: [] }, auxiliary: [], reservedMatches: true, ledgerReservedMicroUsd: "0",
    });
    expect(await readReservationHandover({ ...owner(), principalId: "user" }, "b")).toBeNull();
    expect(await readReservationHandover(owner(), "missing")).toBeNull();
    expect(await readPendingSqlReservations({ ...owner(), principalId: "user" }, "b")).toBeNull();
    expect(await readPendingSqlReservations(owner(), "missing")).toBeNull();
    await run("UPDATE control_memberships SET active=0 WHERE tenant_id='t' AND principal_id='owner'");
    expect(await list()).toBeNull();
    expect(await all()).toBeNull();
  });

  it.each([false, true])("does not invent stop provenance or mask an older claim (%s)", async claimed => {
    await jobSqlite(file, "setup-v10");
    if (claimed) {
      await prepareIntentJob(owner(), "i", { BIGQUERY_PROJECT_ID: "demo-project", BIGQUERY_LOCATION: "US" });
      await run("INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t','i','owner',64)");
    }
    await run("INSERT INTO dispatch_stopped_intents VALUES('t','i','legacy')");
    await jobSqlite(file, "apply-pre-dispatch-stop");
    expect((await list())?.items).toMatchObject([{ state: claimed ? "claimed" : "legacy-stop", stoppedAt: null }]);
  });
});

describe("SQL handover completeness", () => {
  const row = { kind: "sql", held: 20, intent: "i", reservation: "s", amount: 20,
    claimed: null, stopped: null, actor: null, at: null, reason: null };
  function snapshot(rows: object[], success = true, combined = false) {
    const statement: D1PreparedStatement = {
      bind: () => statement, first: async () => { throw new Error("Unexpected first"); },
      run: async () => { throw new Error("Unexpected write"); },
      all: async <T>() => ({ success, results: rows.map(r => ({ row_count: rows.length, ...r })) as T[] }),
    };
    const read = combined ? readReservationHandover : readPendingSqlReservations;
    return read({ db: { prepare: () => statement }, tenantId: "t", principalId: "owner" }, "b");
  }

  it("rejects partial, duplicate or contradictory rows", async () => {
    await expect(snapshot([], false)).rejects.toThrow("Invalid SQL reservation");
    for (const rows of [
      [row, { ...row, intent: "other" }], [row, { ...row, reservation: "other" }],
      [{ ...row, amount: -1 }], [{ ...row, stopped: "i", actor: "owner", reason: "owner_requested_stop" }],
      [{ ...row, claimed: "i", stopped: "i", actor: "owner", reason: "owner_requested_stop", at: "2026-01-01T00:00:00.000Z" }],
    ]) await expect(snapshot(rows)).rejects.toThrow("Invalid SQL reservation");
  });

  it("rejects incomplete or contradictory combined inventories", async () => {
    const model = { ...row, kind: "model" };
    for (const rows of [
      [{ ...row, row_count: 2 }], [{ ...row, held: -1 }], [{ ...row, held: Number.MAX_SAFE_INTEGER + 1 }],
      [row, { ...model, held: 40 }], [model, { ...model, kind: "tool" }], [{ ...model, amount: 0 }],
      [{ ...model, claimed: "i" }], [{ ...model, kind: "unknown" }],
    ]) await expect(snapshot(rows, true, true)).rejects.toThrow("Invalid SQL reservation");
  });

  it("never returns a truncated inventory", async () => {
    const rows = Array.from({ length: budgetReconciliationMaxRows + 1 }, (_, i) =>
      ({ ...row, intent: "i" + i, reservation: "s" + i }));
    await expect(snapshot(rows)).rejects.toThrow("Invalid SQL reservation");
    await expect(snapshot([...rows.slice(1), { ...row, kind: "tool" }], true, true)).rejects.toThrow("Invalid SQL reservation");
    expect(await snapshot(rows.slice(1))).toMatchObject({ items: { length: budgetReconciliationMaxRows } });
  });
});
