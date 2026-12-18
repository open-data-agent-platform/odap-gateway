import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { revokeContract } from "../lib/contract-lifecycle";
import type { D1Database } from "../lib/d1";
import { handoffDelegatedRead } from "../lib/delegated-handoff";
import { prepareDelegatedJob } from "../lib/delegated-job-preparation";
import { claimPostgresRead, preparePostgresDispatch } from "../lib/postgresql-control";
import { retireSemanticRelease } from "../lib/semantic-candidate-storage";
import { installedDelegationFixture } from "./fixtures/delegation";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";
import { postgresBarrier, postgresDefinition } from "./fixtures/postgresql";
import { approvePostgresFixture, pgAccess, pgRun, publishPostgresFixture, seedPostgresControl } from "./fixtures/postgresql-control";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";
import revenue from "./fixtures/revenue-metric.json";

const action = { target: "orders", metricId: "revenue", parameters: { year: 2026 } };
const digest = "sha256:6bf52d94ef94d7ed93b16ba97cb4b195332fe45a46d60dec37f99b7c41997f3d";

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
  await seedPostgresControl(db);
  await publishPostgresFixture(db, { ...postgresDefinition, metricId: action.metricId,
    measure: { ...revenue.measure, type: "DECIMAL" }, filters: revenue.filters });
  const { contractId } = await approvePostgresFixture(db, "request", { profile: "odap.metric-read.v1", ...action });
  const { row } = await preparePostgresDispatch(pgAccess(db), "request");
  return {
    table: "postgresql_read_claims", tenant: "tenant-a", releaseId: "release", contractId, send: null, pendingAtPreparation: false,
    async revoke() { expect(await revokeContract(pgAccess(db, "owner"), contractId, "withdrawn")).toBe(true); },
    claim(client: D1Database, foreign: boolean, id: string) {
      return claimPostgresRead(pgAccess(client, "reader", foreign ? "tenant-b" : "tenant-a"), row, id);
    }
  };
}

// Pause after compilation but before the unmodified INSERT ... SELECT ... RETURNING.
function atInsert(db: D1Database, table: string, before: () => Promise<void>, clock?: { file: string; mode: string }): D1Database {
  return { prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.startsWith("INSERT INTO " + table)) return statement;
    return { ...statement, bind(...values) {
      const bound = statement.bind(...values);
      return { ...bound, async first<T>() {
        await before();
        if (clock) return jobSqlite(clock.file, clock.mode, sql, values) as Promise<T | null>;
        return bound.first<T>();
      } };
    } };
  } };
}

const checks = ["allowed", "foreign", "revoked", "retired", "inactive"] as const;
type Scenario = typeof checks[number] | "before" | "at" | "past" | "race";
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "odap-claim-parity-"));
  initializePostgresLocalFixture(join(dir, "schema.db"));
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

describe.each([["BigQuery", bigQuery], ["PostgreSQL", postgres]] as const)("%s final claim", (_name, setup) => {
  async function run(scenario: Scenario, driver: "node" | "python") {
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
      const clock = ["before", "at", "past"].includes(scenario) ? { file, mode: "first-" + scenario + "-contract-expiry" } : undefined;
      const python = jobTransactionalDatabase(() => file);
      const attempt = (client: D1Database, id: string) => f.claim(atInsert(client, f.table, before, clock), scenario === "foreign", id);
      const outcomes = scenario === "race" ? await Promise.all([attempt(python, "one"), attempt(db, "two")])
        : [await attempt(driver === "node" ? db : python, "one")];
      const expected = ["allowed", "before", "race"].includes(scenario) ? 1 : 0;
      const refusedBeforeInsert = scenario === "foreign" && f.table === "dispatch_claims";
      expect(arrivals).toBe(scenario === "race" ? 2 : refusedBeforeInsert ? 0 : 1);
      expect(outcomes.filter(Boolean)).toHaveLength(expected);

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
        if (f.send) expect(f.send).toHaveBeenCalledTimes(expected);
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
});
