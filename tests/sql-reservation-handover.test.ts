import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reserveAuxiliaryCost } from "../lib/auxiliary-costs";
import { prepareIntentJob } from "../lib/bigquery-job-storage";
import { budgetReconciliationMaxRows, readBudgetReconciliation } from "../lib/budget-reconciliation";
import { settleIntentCost } from "../lib/cost-settlement";
import type { D1PreparedStatement } from "../lib/d1";
import { stopBeforeDispatch } from "../lib/pre-dispatch-stop";
import { readPendingSqlReservations } from "../lib/sql-reservation-handover";
import { receipt, reservation } from "./fixtures/auxiliary-cost-cases";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";

describe("SQL reservation handover", { timeout: 20_000 }, () => {
  let dir: string, file: string;
  const owner = () => ({ db: jobTransactionalDatabase(() => file), principalId: "owner", tenantId: "t" });
  const run = (query: string) => jobSqlite(file, "run", query);
  const list = () => readPendingSqlReservations(owner(), "b");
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

  it("distinguishes an empty budget, a pending zero hold and an explicit final zero", async () => {
    await jobSqlite(file, "setup");
    await run("INSERT INTO control_budgets(tenant_id,id,limit_units) VALUES('t','empty',100)");
    expect((await readPendingSqlReservations(owner(), "empty"))?.items).toEqual([]);
    await run("DROP TRIGGER intent_no_update");
    await run("UPDATE execution_intents SET reserved_units=0");
    await run("UPDATE control_budgets SET reserved_units=0");
    expect((await list())?.items).toMatchObject([{ reservedMicroUsd: 0, actualMicroUsd: null }]);
    await settleIntentCost(owner(), receipt, 0);
    expect(await list()).toMatchObject({ items: [], pendingReservedMicroUsd: "0" });
  });

  it("requires current ownership within the selected tenant even for equal budget IDs", async () => {
    await jobSqlite(file, "setup");
    await run("INSERT INTO control_tenants VALUES('peer','Other')");
    await run("INSERT INTO control_memberships VALUES('peer','owner','owner',1)");
    await run("INSERT INTO control_budgets(tenant_id,id,limit_units) VALUES('peer','b',100)");
    expect((await readPendingSqlReservations({ ...owner(), tenantId: "peer" }, "b"))?.items).toEqual([]);
    expect(await readPendingSqlReservations({ ...owner(), principalId: "user" }, "b")).toBeNull();
    expect(await readPendingSqlReservations(owner(), "missing")).toBeNull();
    await run("UPDATE control_memberships SET active=0 WHERE tenant_id='t' AND principal_id='owner'");
    expect(await list()).toBeNull();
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
  const row = { intent: "i", reservation: "s", amount: 20, claimed: null, stopped: null, actor: null, at: null, reason: null };
  function snapshot(rows: unknown[], success = true) {
    const statement: D1PreparedStatement = {
      bind: () => statement, first: async () => { throw new Error("Unexpected first"); },
      run: async () => { throw new Error("Unexpected write"); },
      all: async <T>() => ({ success, results: rows as T[] }),
    };
    return readPendingSqlReservations({ db: { prepare: () => statement }, tenantId: "t", principalId: "owner" }, "b");
  }

  it("rejects partial, duplicate or contradictory rows", async () => {
    await expect(snapshot([], false)).rejects.toThrow("Invalid SQL reservation");
    for (const rows of [
      [row, { ...row, intent: "other" }], [row, { ...row, reservation: "other" }],
      [{ ...row, amount: -1 }], [{ ...row, stopped: "i", actor: "owner", reason: "owner_requested_stop" }],
      [{ ...row, claimed: "i", stopped: "i", actor: "owner", reason: "owner_requested_stop", at: "2026-01-01T00:00:00.000Z" }],
    ]) await expect(snapshot(rows)).rejects.toThrow("Invalid SQL reservation");
  });

  it("never returns a truncated inventory", async () => {
    const rows = Array.from({ length: budgetReconciliationMaxRows + 1 }, (_, i) =>
      ({ ...row, intent: "i" + i, reservation: "s" + i }));
    await expect(snapshot(rows)).rejects.toThrow("Invalid SQL reservation");
    expect((await snapshot(rows.slice(1)))?.items).toHaveLength(budgetReconciliationMaxRows);
  });
});
