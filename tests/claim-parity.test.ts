import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openPostgresSqliteControl, PostgresControlStoreError } from "../integrations/postgresql/sqlite-control";
import { revokeContract } from "../lib/contract-lifecycle";
import type { D1Database, D1Value } from "../lib/d1";
import { handoffDelegatedRead } from "../lib/delegated-handoff";
import { prepareDelegatedJob } from "../lib/delegated-job-preparation";
import { claimPostgresRead, inspectPostgresRead } from "../lib/postgresql-control";
import { retireSemanticRelease } from "../lib/semantic-candidate-storage";
import { installedDelegationFixture } from "./fixtures/delegation";
import { heldClaim } from "./fixtures/held-claim";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";
import { postgresBarrier } from "./fixtures/postgresql";
import { pgAccess, pgRun } from "./fixtures/postgresql-control";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";
import { action, digest, preparePostgresRevenue } from "./fixtures/claim-parity";

async function bigQuery(db: D1Database) {
  const f = await installedDelegationFixture(db);
  // Keep the scan policy live beyond the approval boundary.
  const { contractId, delegationId, intentId } = await f.seedAdmittedDelegation(15);
  const operator = { db, tenantId: "t", principalId: "google:operator" };
  const subject = { principalId: "google:reader", agentId: "reporter", audience: f.env.ODAP_DELEGATION_AUDIENCE };
  expect((await prepareDelegatedJob(operator, subject.audience, intentId))?.replay).toBe(false);
  await f.sql("INSERT INTO control_tenants VALUES('peer','Peer')");
  await f.sql("INSERT INTO control_memberships VALUES('peer','google:operator','owner',1),('peer','google:reader','reader',1)");
  const send = vi.fn(async () => {});
  return {
    table: "dispatch_claims", tenant: "t", releaseId: "released", contractId, send, pendingAtPreparation: true,
    async revoke() { expect((await f.revoke(delegationId)).status).toBe(200); },
    async claim(client: D1Database, foreign: boolean, id: string) {
      const access = { ...operator, db: client, tenantId: foreign ? "peer" : "t" };
      try {
        const result = await handoffDelegatedRead(access, intentId, subject, action, send);
        expect(result.state).toBe("handed-off");
        return true;
      } catch (error) {
        const refusal = foreign || id === "retry" ? "Delegated handoff unavailable" : "Delegated handoff not confirmed";
        if (error instanceof Error && error.message === refusal) return false;
        throw error;
      }
    }
  };
}

async function postgres(db: D1Database) {
  const { contractId, row } = await preparePostgresRevenue(db);
  return {
    table: "postgresql_read_claims", tenant: "tenant-a", releaseId: "release", contractId, send: null, pendingAtPreparation: false,
    async revoke() { expect(await revokeContract(pgAccess(db, "owner"), contractId, "withdrawn")).toBe(true); },
    claim(client: D1Database, foreign: boolean, id: string) {
      return claimPostgresRead(pgAccess(client, "reader", foreign ? "tenant-b" : "tenant-a"), row, id);
    }
  };
}

// Pause after compilation but before the unmodified INSERT ... SELECT ... RETURNING.
type Insert = (sql: string, values: D1Value[], proceed: () => Promise<unknown>) => Promise<unknown>;
function atInsert(db: D1Database, table: string, insert: Insert): D1Database {
  return { prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.startsWith("INSERT INTO " + table)) return statement;
    return { ...statement, bind(...values) {
      const bound = statement.bind(...values);
      return { ...bound, async first<T>() {
        return insert(sql, values, () => bound.first()) as Promise<T | null>;
      } };
    } };
  } };
}

const checks = ["allowed", "foreign", "revoked", "retired", "inactive"] as const;
type Scenario = typeof checks[number] | "before" | "at" | "past" | "race";
const decisions = ["commit", "lost-ack", "rollback", "rollback-revoke"] as const;
type Decision = typeof decisions[number];
type Fixture = Awaited<ReturnType<typeof postgres | typeof bigQuery>>;

async function underLock(f: Fixture, file: string, db: D1Database, decision: Decision) {
  const rollback = decision === "rollback" || decision === "rollback-revoke";
  const python = jobTransactionalDatabase(() => file);
  let collisions = 0;
  const writer = atInsert(python, f.table, (sql, values) =>
    heldClaim(file, sql, values, decision === "rollback-revoke" ? "rollback" : decision, async () => {
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
      const observer = new DatabaseSync(file);
      try {
        expect(observer.prepare("SELECT count(*) n FROM " + f.table).get()?.n).toBe(0);
        expect(observer.prepare("SELECT count(*) n FROM evidence_receipts").get()?.n).toBe(f.pendingAtPreparation ? 1 : 0);
        // Check SQLite's actual BUSY diagnostic before testing the sanitized store error.
        expect(() => observer.exec("BEGIN IMMEDIATE")).toThrow(expect.objectContaining({ errcode: 5 }));
      } finally { observer.close(); }
      // Allow preflight reads through WAL; the Node store takes a writer lock
      // even for SELECT, so switch to it only for the competing final write.
      const contender = atInsert(python, f.table, async (query, params) => {
        collisions++;
        return db.prepare(query).bind(...params).first();
      });
      await expect(f.claim(contender, false, "contender")).rejects.toBeInstanceOf(PostgresControlStoreError);
      if (f.send) expect(f.send).not.toHaveBeenCalled();
    }));
  expect(await f.claim(writer, false, "writer")).toBe(decision === "commit");
  expect(collisions).toBe(1);
  if (f.send) expect(f.send).toHaveBeenCalledTimes(decision === "commit" ? 1 : 0);
  const fresh = openPostgresSqliteControl(file);
  try {
    const count = (table: string) => fresh.db.prepare("SELECT count(*) n FROM " + table).first("n");
    expect(await count(f.table)).toBe(rollback ? 0 : 1);
    expect(await count("evidence_receipts")).toBe(f.pendingAtPreparation || !rollback ? 1 : 0);
    if (decision === "rollback-revoke") await f.revoke();
    // Only a confirmed rollback with unchanged authority can result in a new claim.
    if (decision === "rollback") expect(await f.claim(fresh.db, false, "replacement")).toBe(true);
    if (decision === "rollback-revoke") expect(await f.claim(fresh.db, false, "retry")).toBe(false);
    const expected = decision === "rollback-revoke" ? 0 : 1;
    if (!f.pendingAtPreparation) {
      const state = await inspectPostgresRead(pgAccess(fresh.db), "request");
      expect(state.used_attempts).toBe(expected);
      if (expected) expect(state).toMatchObject({
        state: "observation-required", intent_id: rollback ? "replacement" : "writer",
      });
    }
  } finally { fresh.close(); }
}
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "odap-claim-parity-"));
  initializePostgresLocalFixture(join(dir, "schema.db"));
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

describe.each([["BigQuery", bigQuery], ["PostgreSQL", postgres]] as const)("%s final claim", (_name, setup) => {
  async function run(scenario: Scenario | Decision, driver: "node" | "python") {
    const file = join(dir, crypto.randomUUID() + ".db");
    await copyFile(join(dir, "schema.db"), file);
    const store = openPostgresSqliteControl(file);
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
    try {
      const { db } = store;
      const f = await setup(db);
      const { tenant, contractId, releaseId } = f;
      const contract = await db.prepare("SELECT json_extract(payload,'$.actionDigest') digest FROM approval_contracts WHERE tenant_id=? AND id=?")
        .bind(tenant, contractId).first();
      expect(contract).toEqual({ digest });
      const barrier = postgresBarrier();
      let arrivals = 0;
      const before = async () => {
        arrivals++;
        if (scenario === "race") {
          if (arrivals === 2) barrier.resolve();
          await barrier.promise;
        } else if (scenario === "revoked") await f.revoke();
        else if (scenario === "retired") {
          const owner = { db, tenantId: tenant, principalId: "google:owner" };
          expect((await retireSemanticRelease(owner, releaseId, "retired")).status).toBe("retired");
        } else if (scenario === "inactive") {
          const result = await pgRun(db, "UPDATE control_memberships SET active=0 WHERE tenant_id=? AND principal_id='google:reader'", [tenant]);
          expect(result.meta?.changes).toBe(1);
        }
      };
      const clock = ["before", "at", "past"].includes(scenario) ? "first-" + scenario + "-contract-expiry" : undefined;
      const python = jobTransactionalDatabase(() => file);
      const attempt = (client: D1Database, id: string) => f.claim(atInsert(client, f.table, async (sql, values, proceed) => {
        await before();
        if (clock) return jobSqlite(file, clock, sql, values);
        return proceed();
      }), scenario === "foreign", id);
      const decision = decisions.find(d => d === scenario);
      const expected = ["allowed", "before", "race", "commit", "lost-ack", "rollback"].includes(scenario) ? 1 : 0;
      if (decision) {
        await underLock(f, file, db, decision);
      } else {
        const outcomes = scenario === "race" ? await Promise.all([attempt(python, "one"), attempt(db, "two")])
          : [await attempt(driver === "node" ? db : python, "one")];
        const refusedBeforeInsert = scenario === "foreign" && f.table === "dispatch_claims";
        expect(arrivals).toBe(scenario === "race" ? 2 : refusedBeforeInsert ? 0 : 1);
        expect(outcomes.filter(Boolean)).toHaveLength(expected);
      }

      const reopened = openPostgresSqliteControl(file);
      try {
        if (expected) expect(await f.claim(reopened.db, false, "retry")).toBe(false);
        const claims = await reopened.db.prepare("SELECT tenant_id, intent_id FROM " + f.table).bind().all();
        expect(claims.results).toHaveLength(expected);
        const receipts = await reopened.db.prepare(`SELECT tenant_id, contract_id, release_id, json_extract(payload,'$.outcome') outcome,
          json_extract(payload,'$.intentId') intent_id FROM evidence_receipts`).bind().all();
        expect(receipts.results).toHaveLength(f.pendingAtPreparation ? 1 : expected);
        for (const receipt of receipts.results ?? []) {
          expect(receipt).toMatchObject({ tenant_id: tenant, contract_id: contractId, release_id: releaseId, outcome: "pending" });
          if (expected) expect(claims.results).toEqual([{ tenant_id: tenant, intent_id: receipt.intent_id }]);
        }
        if (f.send) expect(f.send).toHaveBeenCalledTimes(scenario === "lost-ack" ? 0 : expected);
        // A peer with the same role must not consume the original tenant's authorization.
        if (scenario === "foreign") expect(await f.claim(reopened.db, false, "original")).toBe(true);
        expect(network).not.toHaveBeenCalled();
      } finally { reopened.close(); }
    } finally { network.mockRestore(); store.close(); }
  }

  for (const driver of ["node", "python"] as const) {
    it.each(checks)(driver + ": %s", scenario => run(scenario, driver), 30000);
  }
  it.each(["before", "at", "past"] as const)("python: %s approval expiry", edge => run(edge, "python"), 30000);
  it("admits exactly one of two prepared clients", () => run("race", "node"), 30000);
  it.each(decisions)("held write: %s", decision => run(decision, "python"), 30000);
});
