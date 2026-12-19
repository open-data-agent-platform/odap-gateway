import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openPostgresSqliteControl, PostgresControlStoreError } from "../integrations/postgresql/sqlite-control";
import { revokeContract } from "../lib/contract-lifecycle";
import type { D1Database, D1Result, D1Value } from "../lib/d1";
import { DelegatedHandoffBlockedError, handoffDelegatedRead } from "../lib/delegated-handoff";
import { DelegatedClaimUnavailableError, observeDelegatedClaim, readDelegatedRecovery } from "../lib/delegated-job-recovery";
import { prepareDelegatedJob } from "../lib/delegated-job-preparation";
import { claimPostgresRead, inspectPostgresRead, observePostgresRead, PostgresControlDenied } from "../lib/postgresql-control";
import { exportPostgresEvidence } from "../lib/postgresql-evidence-export";
import { recordPostgresFailure } from "../lib/postgresql-terminal";
import { retireSemanticRelease } from "../lib/semantic-candidate-storage";
import { installedDelegationFixture } from "./fixtures/delegation";
import { heldWrite, InterruptedWriter, interruptions } from "./fixtures/held-claim";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";
import { postgresBarrier } from "./fixtures/postgresql";
import { pgAccess, pgRun } from "./fixtures/postgresql-control";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";
import { action, digest, preparePostgresRevenue } from "./fixtures/claim-parity";

type AuthorityChange = "retired" | "inactive";
const terminals = ["success", "failure", "interrupted"] as const;
type Terminal = typeof terminals[number];

async function membership(db: D1Database, tenant: string, principal: string, active: boolean) {
  const result = await pgRun(db, "UPDATE control_memberships SET active=? WHERE tenant_id=? AND principal_id=? AND active=?",
    [Number(active), tenant, principal, Number(!active)]);
  expect(result.meta?.changes).toBe(1);
}

async function restrictRead(db: D1Database, tenantId: string, releaseId: string, change: AuthorityChange) {
  if (change === "inactive") return membership(db, tenantId, "google:reader", false);
  const owner = { db, tenantId, principalId: "google:owner" };
  expect((await retireSemanticRelease(owner, releaseId, "retired")).status).toBe("retired");
}

async function bigQuery(db: D1Database) {
  const f = await installedDelegationFixture(db);
  // Keep the scan policy live beyond the approval boundary.
  const { contractId, delegationId, intentId } = await f.seedAdmittedDelegation(15);
  const operator = { db, tenantId: "t", principalId: "google:operator" };
  const subject = { principalId: "google:reader", agentId: "reporter", audience: f.env.ODAP_DELEGATION_AUDIENCE };
  const prepared = await prepareDelegatedJob(operator, subject.audience, intentId);
  expect(prepared?.replay).toBe(false);
  await f.sql("INSERT INTO control_tenants VALUES('peer','Peer')");
  await f.sql("INSERT INTO control_memberships VALUES('peer','google:operator','owner',1),('peer','google:reader','reader',1)");
  const send = vi.fn<(body: string) => Promise<void>>(async () => {});
  return {
    table: "dispatch_claims", tenant: "t", releaseId: "released", contractId, send, pendingAtPreparation: true,
    terminalTable: () => "bigquery_terminal_observations",
    async observe(client: D1Database, terminal: Terminal) {
      const job = JSON.parse(send.mock.calls[0][0]);
      const reason = terminal === "interrupted" ? "stopped" : "invalidQuery";
      return observeDelegatedClaim({ ...operator, db: client }, subject.audience, intentId, async ref => {
        expect(ref).toEqual(job.jobReference);
        return Response.json({ jobReference: ref, configuration: { ...job.configuration, jobType: "QUERY" },
          status: { state: "DONE", ...(terminal === "success" ? {} : { errorResult: { reason } }) },
          statistics: { query: { totalBytesBilled: "0" } } });
      });
    },
    async inspectTerminal(client: D1Database, terminal: Terminal, committed: boolean) {
      const result = await readDelegatedRecovery({ ...operator, db: client }, subject.audience, intentId);
      const { jobReference, receiptId } = prepared!.preparation;
      const state = { success: "succeeded", failure: "failed", interrupted: "cancelled" }[terminal];
      expect(result).toMatchObject({ jobReference, receiptId, observation: committed
        ? { state, billedBytes: 0, observedBy: operator.principalId } : null });
      expect(await client.prepare("SELECT count(*) n FROM cost_settlements").first("n")).toBe(0);
      const reserved = await client.prepare("SELECT reserved_units FROM control_budgets WHERE tenant_id='t' AND id='b'").first("reserved_units");
      expect(reserved).toBe(80); // seedAdmittedDelegation's policy
      return result;
    },
    async recover(client: D1Database, committed: boolean, change?: AuthorityChange) {
      const recovery = () => readDelegatedRecovery({ ...operator, db: client }, subject.audience, intentId);
      if (committed) {
        const { jobReference, receiptId } = prepared!.preparation;
        const pending = { jobReference, receiptId, observation: null };
        expect(await recovery()).toEqual(pending);
        if (change) {
          await membership(client, operator.tenantId, operator.principalId, false);
          await expect(recovery()).rejects.toBeInstanceOf(DelegatedClaimUnavailableError);
          await membership(client, operator.tenantId, operator.principalId, true);
          expect(await recovery()).toEqual(pending);
        }
      } else {
        await expect(recovery()).rejects.toBeInstanceOf(DelegatedClaimUnavailableError);
      }
      expect(await client.prepare("SELECT count(*) n FROM cost_settlements").first("n")).toBe(0);
    },
    async revoke() { expect((await f.revoke(delegationId)).status).toBe(200); },
    async claim(client: D1Database, foreign: boolean, id: string) {
      const access = { ...operator, db: client, tenantId: foreign ? "peer" : "t" };
      try {
        const result = await handoffDelegatedRead(access, intentId, subject, action, send);
        expect(result.state).toBe("handed-off");
        return true;
      } catch (error) {
        if (!(error instanceof DelegatedHandoffBlockedError)) throw error;
        const unavailable = foreign || id === "retry";
        expect(error.observation).toMatchObject({
          reason: unavailable ? "unavailable" : "claim-unconfirmed",
          claim: unavailable ? "not-attempted" : "unknown",
          senderInvoked: false, providerExecution: "unknown",
        });
        expect(error.cause).toBeUndefined();
        return false;
      }
    }
  };
}

async function postgres(db: D1Database) {
  const { contractId, row } = await preparePostgresRevenue(db);
  return {
    table: "postgresql_read_claims", tenant: "tenant-a", releaseId: "release", contractId, send: null, pendingAtPreparation: false,
    terminalTable: (terminal: Terminal) => terminal === "success" ? "postgresql_read_observations" : "postgresql_terminal_failures",
    observe(client: D1Database, terminal: Terminal) {
      return terminal === "success"
        ? observePostgresRead(pgAccess(client), "request", "writer", "succeeded")
        : recordPostgresFailure(pgAccess(client), "request", "writer", row.statement_digest, terminal === "failure" ? "42501" : "57014");
    },
    async inspectTerminal(client: D1Database, terminal: Terminal, committed: boolean) {
      const owner = pgAccess(client, "owner");
      const success = terminal === "success";
      const code = committed && !success ? (terminal === "failure" ? "42501" : "57014") : null;
      const final = success ? "pg-observed-writer" : "pg-failed-writer";
      expect(await inspectPostgresRead(owner, "request")).toMatchObject({
        state: committed ? (success ? "succeeded" : "failed") : "observation-required",
        used_attempts: 1, unresolved_claims: committed ? 0 : 1, monetaryCost: "unpriced",
        intent_id: "writer", terminal_sql_state: code, receiptIds: committed ? ["pg-pending-writer", final] : ["pg-pending-writer"],
      });
      const evidence = await exportPostgresEvidence(owner, "request");
      expect(JSON.parse(evidence.json)).toMatchObject({ intentId: "writer", cancellation: null,
        contract: { id: contractId, actionDigest: digest }, release: { id: "release" },
        observation: success && committed ? { outcome: "succeeded" } : null,
        failure: code ? { sqlState: code, statementDigest: row.statement_digest } : null });
      return evidence;
    },
    async recover(client: D1Database, committed: boolean, change?: AuthorityChange) {
      const owner = pgAccess(client, "owner");
      if (change === "inactive") {
        await expect(inspectPostgresRead(pgAccess(client), "request")).rejects.toBeInstanceOf(PostgresControlDenied);
      }
      expect(await inspectPostgresRead(change ? owner : pgAccess(client), "request")).toMatchObject({
        releaseRetired: change === "retired",
        state: committed ? "observation-required" : "not-submitted",
        intent_id: committed ? "writer" : null, receiptIds: committed ? ["pg-pending-writer"] : [],
        used_attempts: Number(committed), unresolved_claims: Number(committed), monetaryCost: "unpriced",
      });
      if (!change) return;
      const evidence = () => exportPostgresEvidence(owner, "request");
      if (!committed) {
        await expect(evidence()).rejects.toThrow("PostgreSQL evidence unavailable");
        return;
      }
      const saved = await evidence();
      expect(JSON.parse(saved.json)).toMatchObject({ intentId: "writer", observation: null, failure: null,
        contract: { id: contractId, actionDigest: digest }, release: { id: "release" } });
      await membership(client, owner.tenantId, owner.principalId, false);
      await expect(evidence()).rejects.toThrow("PostgreSQL evidence unavailable");
      await membership(client, owner.tenantId, owner.principalId, true);
      expect(await evidence()).toEqual(saved);
    },
    async revoke() { expect(await revokeContract(pgAccess(db, "owner"), contractId, "withdrawn")).toBe(true); },
    claim(client: D1Database, foreign: boolean, id: string) {
      return claimPostgresRead(pgAccess(client, "reader", foreign ? "tenant-b" : "tenant-a"), row, id);
    }
  };
}

// Keep the adapter's original SQL and bound values, including run() writes.
type Insert = (sql: string, values: D1Value[], proceed: () => Promise<unknown>) => Promise<unknown>;
function atInsert(db: D1Database, table: string, insert: Insert): D1Database {
  return { prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.startsWith("INSERT INTO " + table)) return statement;
    return { ...statement, bind(...values) {
      const bound = statement.bind(...values);
      return { ...bound, async first<T>() {
        return insert(sql, values, () => bound.first()) as Promise<T | null>;
      }, async run<T>() {
        return insert(sql, values, () => bound.run()) as Promise<D1Result<T>>;
      } };
    } };
  } };
}

const checks = ["allowed", "foreign", "revoked", "retired", "inactive"] as const;
type Scenario = typeof checks[number] | "before" | "at" | "past" | "race";
const decisions = ["commit", "lost-ack", "rollback", "rollback-revoke"] as const;
type Decision = typeof decisions[number];
type Fixture = Awaited<ReturnType<typeof postgres | typeof bigQuery>>;
type Interruption = typeof interruptions[number];

// Observe the actual driver fault at the write boundary. BigQuery reports an
// unconfirmed claim to its caller; PostgreSQL propagates the driver error.
async function failedClaimWrite(f: Fixture, db: D1Database, id: string, write: Insert) {
  let fault: unknown;
  const client = atInsert(db, f.table, async (...args) => {
    try { return await write(...args); }
    catch (error) { fault = error; throw error; }
  });
  const result = await f.claim(client, false, id).catch((error: unknown) => error);
  expect(fault).toBeInstanceOf(Error);
  expect(result).toBe(f.send ? false : fault);
  return fault;
}

async function interruptedWrite(f: Fixture, file: string, phase: Interruption, change?: AuthorityChange) {
  // The writer is the only process with a connection. Reopen the actual WAL,
  // not a copy made by a surviving host after a graceful checkpoint.
  const failure = await failedClaimWrite(f, jobTransactionalDatabase(() => file), "writer", (sql, values) =>
    heldWrite(file, sql, values, phase, async () => {}));
  if (!(failure instanceof InterruptedWriter)) throw new Error("Writer did not reach the requested exit", { cause: failure });
  const committed = phase !== "exit-before-commit";
  if (committed) expect((await stat(file + "-wal")).size).toBeGreaterThan(32);
  const fresh = openPostgresSqliteControl(file);
  try {
    expect(await fresh.db.prepare("SELECT count(*) n FROM " + f.table).first("n")).toBe(Number(committed));
    expect((await fresh.db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    if (phase === "exit-after-reply") {
      // Inspect the discarded output only after recovery, never as an acknowledgement.
      const saved = f.send
        ? await fresh.db.prepare("SELECT compiled_body_digest AS digest FROM dispatch_claims").first()
        : await fresh.db.prepare("SELECT intent_id FROM postgresql_read_claims").first();
      expect(saved).toEqual(f.send ? { digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) } : { intent_id: "writer" });
      expect(JSON.parse(failure.output ?? "")).toEqual(saved);
    } else {
      expect(failure.output).toBeUndefined();
    }
    // Apply the change before the first recovery API call, not before the interrupted write.
    const receipts = async () => (await fresh.db.prepare("SELECT payload FROM evidence_receipts ORDER BY id").all()).results;
    const before = await receipts();
    if (change) await restrictRead(fresh.db, f.tenant, f.releaseId, change);
    await f.recover(fresh.db, committed, change);
    expect(await receipts()).toEqual(before);
    if (f.send) expect(f.send).not.toHaveBeenCalled();
  } finally { fresh.close(); }
}

async function underLock(f: Fixture, file: string, db: D1Database, decision: Decision) {
  const rollback = decision === "rollback" || decision === "rollback-revoke";
  const python = jobTransactionalDatabase(() => file);
  let collisions = 0;
  let writerFinished = false;
  const writer = atInsert(python, f.table, (sql, values) =>
    heldWrite(file, sql, values, decision === "rollback-revoke" ? "rollback" : decision, async () => {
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
      const fault = await failedClaimWrite(f, python, "contender", async (query, params) => {
        collisions++;
        return db.prepare(query).bind(...params).first();
      });
      expect(fault).toBeInstanceOf(PostgresControlStoreError);
      if (f.send) expect(f.send).not.toHaveBeenCalled();
    }).then(reply => {
      writerFinished = true;
      return reply;
    }));
  expect(await f.claim(writer, false, "writer")).toBe(decision === "commit");
  expect(writerFinished).toBe(true);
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
  async function run(scenario: Scenario | Decision | Interruption, driver: "node" | "python", change?: AuthorityChange) {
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
        else if (scenario === "retired" || scenario === "inactive") await restrictRead(db, tenant, releaseId, scenario);
      };
      const clock = ["before", "at", "past"].includes(scenario) ? "first-" + scenario + "-contract-expiry" : undefined;
      const python = jobTransactionalDatabase(() => file);
      const attempt = (client: D1Database, id: string) => f.claim(atInsert(client, f.table, async (sql, values, proceed) => {
        await before();
        if (clock) return jobSqlite(file, clock, sql, values);
        return proceed();
      }), scenario === "foreign", id);
      const decision = decisions.find(d => d === scenario);
      const interruption = interruptions.find(phase => phase === scenario);
      const expected = interruption ? Number(interruption !== "exit-before-commit")
        : Number(["allowed", "before", "race", "commit", "lost-ack", "rollback"].includes(scenario));
      if (interruption) {
        store.close();
        await interruptedWrite(f, file, interruption, change);
      } else if (decision) {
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
        if (expected || change) expect(await f.claim(reopened.db, false, "retry")).toBe(false);
        const claims = await reopened.db.prepare("SELECT tenant_id, intent_id FROM " + f.table).bind().all();
        expect(claims.results).toHaveLength(expected);
        const receipts = await reopened.db.prepare(`SELECT tenant_id, contract_id, release_id, json_extract(payload,'$.outcome') outcome,
          json_extract(payload,'$.intentId') intent_id FROM evidence_receipts`).bind().all();
        expect(receipts.results).toHaveLength(f.pendingAtPreparation ? 1 : expected);
        for (const receipt of receipts.results ?? []) {
          expect(receipt).toMatchObject({ tenant_id: tenant, contract_id: contractId, release_id: releaseId, outcome: "pending" });
          if (expected) expect(claims.results).toEqual([{ tenant_id: tenant, intent_id: receipt.intent_id }]);
        }
        if (f.send) expect(f.send).toHaveBeenCalledTimes(interruption || scenario === "lost-ack" ? 0 : expected);
        // A peer with the same role must not consume the original tenant's authorization.
        if (scenario === "foreign") expect(await f.claim(reopened.db, false, "original")).toBe(true);
        expect(network).not.toHaveBeenCalled();
      } finally { reopened.close(); }
    } finally { network.mockRestore(); store.close(); }
  }

  // The claim is already durable here. Only the transaction that records
  // synthetic provider evidence is interrupted, never the test runner.
  for (const outcome of terminals) {
    it.each(interruptions)("terminal write: " + outcome + " at %s", async phase => {
      const file = join(dir, crypto.randomUUID() + ".db");
      await copyFile(join(dir, "schema.db"), file);
      const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
      const store = openPostgresSqliteControl(file);
      try {
        const f = await setup(store.db);
        expect(await f.claim(store.db, false, "writer")).toBe(true);
        const before = await f.inspectTerminal(store.db, outcome, false);
        const pending = await store.db.prepare("SELECT id,payload FROM evidence_receipts").first();
        expect(pending).toBeTruthy();
        store.close();

        const table = f.terminalTable(outcome);
        const writer = atInsert(jobTransactionalDatabase(() => file), table, (sql, values) =>
          heldWrite(file, sql, values, phase, async () => {}));
        const error = await f.observe(writer, outcome).catch((cause: unknown) => cause);
        if (!(error instanceof InterruptedWriter)) throw new Error("Missing terminal writer exit", { cause: error });
        const committed = phase !== "exit-before-commit";
        if (committed) expect((await stat(file + "-wal")).size).toBeGreaterThan(32);

        const fresh = openPostgresSqliteControl(file);
        try {
          const { db } = fresh;
          const count = (name: string) => db.prepare("SELECT count(*) n FROM " + name).first("n");
          expect(await count(table)).toBe(Number(committed));
          expect(await count(f.table)).toBe(1);
          expect(await count("evidence_receipts")).toBe(!f.send && committed ? 2 : 1);
          expect(await db.prepare("SELECT id,payload FROM evidence_receipts WHERE id=?").bind(pending!.id).first()).toEqual(pending);
          expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
          // Check the original grant before retirement so that retirement
          // cannot mask a second claim allowed by a lost acknowledgement.
          expect(await f.claim(db, false, "retry")).toBe(false);
          const saved = await f.inspectTerminal(db, outcome, committed);
          if (!committed) expect(saved).toEqual(before);
          if (phase === "exit-after-reply") {
            expect(JSON.parse(error.output ?? "")).toEqual(f.send ? { success: true, meta: { changes: 1 } } : { intent_id: "writer" });
          } else expect(error.output).toBeUndefined();
          await restrictRead(db, f.tenant, f.releaseId, "retired");
          expect(await f.inspectTerminal(db, outcome, committed)).toEqual(saved);
          expect(await count(f.table)).toBe(1);
          if (f.send) expect(f.send).toHaveBeenCalledTimes(1);
          expect(network).not.toHaveBeenCalled();
        } finally { fresh.close(); }
      } finally { network.mockRestore(); store.close(); }
    }, 30000);
  }

  for (const driver of ["node", "python"] as const) {
    it.each(checks)(driver + ": %s", scenario => run(scenario, driver), 30000);
  }
  it.each(["before", "at", "past"] as const)("python: %s approval expiry", edge => run(edge, "python"), 30000);
  it("admits exactly one of two prepared clients", () => run("race", "node"), 30000);
  it.each(decisions)("held write: %s", decision => run(decision, "python"), 30000);
  it.each(interruptions)("writer interruption: %s", phase => run(phase, "python"), 30000);
  for (const phase of ["exit-before-commit", "exit-after-commit"] as const) {
    it.each(["retired", "inactive"] as const)("authority after exit: " + phase + " then %s",
      change => run(phase, "python", change), 30000);
  }
});
