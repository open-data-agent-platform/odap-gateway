import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startPostgresHttpHost } from "../integrations/postgresql/server";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import type { D1Database } from "../lib/d1";
import { claimPostgresRead, PostgresControlDenied, preparePostgresDispatch } from "../lib/postgresql-control";
import { action, digest, publishPostgresRevenue } from "./fixtures/claim-parity";
import { recoveryCookie, recoveryEnv } from "./fixtures/delegated-recovery-request-cases";
import { pgAccess, pgRun } from "./fixtures/postgresql-control";
import { postgresHttpRequest } from "./fixtures/postgresql-http";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";
import { connectPostgresMcpFixture } from "./fixtures/postgresql-mcp";

const origin = "https://gateway.test";
const ids = { requestId: "read-1", releaseId: "release" };
const submitted = { profile: "odap.metric-read.v1", ...action };
// Independent review input, deliberately not copied from the server or the sender.
const canonical = '{"metricId":"revenue","parameters":{"year":2026},"profile":"odap.metric-read.v1","target":"orders"}';
const otherYear = '{"metricId":"revenue","parameters":{"year":2025},"profile":"odap.metric-read.v1","target":"orders"}';
const review = { ...ids, sourceId: "revision-1", requesterId: "google:reader", reviewedAction: JSON.parse(canonical) };
const changed = { ...submitted, parameters: { year: 2025 } };
const hash = (bytes: string) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

type Channel = "rest" | "mcp";
type Call = (via: Channel, command: "request" | "approve-read" | "stop" | "inspect",
  input: Record<string, unknown>, tenant?: "tenant-a" | "tenant-b") =>
  Promise<Record<string, unknown> | null>;

async function withHost<T>(db: D1Database, modern: boolean, run: (call: Call) => Promise<T>) {
  const provider = vi.fn(async () => { throw new Error("No database transport expected"); });
  const host = await startPostgresHttpHost({ origin, port: 0, env: recoveryEnv(db), resolve: provider });
  try {
    return await run(async (via, command, input, tenant = "tenant-a") => {
      const prefix = "/postgresql/" + tenant + "/";
      const subject = command === "request" || command === "inspect" ? "reader" : "owner";
      const headers = { Origin: origin, Cookie: await recoveryCookie(subject) };
      if (via === "rest") {
        const response = await postgresHttpRequest(host.address, prefix + command, input,
          { ...headers, Host: "gateway.test" }).result;
        const body = JSON.parse(response.data);
        if (response.status === 409) {
          expect(body).toEqual({ ok: false, code: "postgresql_operation_unavailable" });
          return null;
        }
        expect(response.status).toBe(200);
        expect(body.ok).toBe(true);
        return body.result;
      }
      const connection = await connectPostgresMcpFixture(host.address, origin, prefix + "mcp-stream", headers, modern);
      try {
        const result = await connection.client.callTool({
          name: "postgresql_" + command.replace("-", "_"), arguments: input,
        });
        const content = result.content as { type: string; text: string }[];
        expect(content).toHaveLength(1);
        expect(content[0].type).toBe("text");
        if (result.isError) {
          expect(content[0].text).toBe("PostgreSQL operation unavailable; inspect the request before retrying.");
          return null;
        }
        return JSON.parse(content[0].text);
      } finally { await connection.close(); }
    });
  } finally {
    expect(await host.close()).toEqual({ drained: true });
    expect(provider).not.toHaveBeenCalled();
  }
}

async function withRestart<T>(prepare: (db: D1Database) => Promise<T>,
  recover: (db: D1Database, saved: T) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "odap-request-"));
  const file = join(dir, "control.db");
  try {
    initializePostgresLocalFixture(file);
    const store = openPostgresSqliteControl(file);
    let saved: T;
    try {
      await publishPostgresRevenue(store.db);
      saved = await prepare(store.db);
    } finally { store.close(); }
    const reopened = openPostgresSqliteControl(file);
    try { await recover(reopened.db, saved); } finally { reopened.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function exercise(modern: boolean, run: (call: Call) => Promise<string | null>) {
  expect(hash(canonical)).toBe(digest);
  // Reopen after both transports close to check what survived a conflicting retry.
  await withRestart(db => withHost(db, modern, run), async (db, contract) => {
    const requests = await db.prepare(`SELECT tenant_id, id, requester_id, release_id, source_id,
      action_json, action_digest, statement_digest FROM postgresql_read_requests`).bind().all();
    const bytes = contract === null ? otherYear : canonical;
    expect(requests.results).toEqual([{ tenant_id: "tenant-a", id: ids.requestId, requester_id: "google:reader",
      release_id: ids.releaseId, source_id: review.sourceId, action_json: bytes, action_digest: hash(bytes),
      statement_digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) }]);
    const contracts = await db.prepare(`SELECT tenant_id, id, release_id, json_extract(payload,'$.actionDigest') AS digest
      FROM approval_contracts`).bind().all();
    const approvals = await db.prepare("SELECT tenant_id, request_id, contract_id, approved_by FROM postgresql_read_approvals").bind().all();
    expect(approvals.results).toEqual(contract === null ? [] : [{
      tenant_id: "tenant-a", request_id: ids.requestId, contract_id: contract, approved_by: "google:owner",
    }]);
    const prepared = preparePostgresDispatch(pgAccess(db), ids.requestId);
    if (contract === null) {
      await expect(prepared).rejects.toThrow(PostgresControlDenied);
      expect(contracts.results).toEqual([]);
    } else {
      const { compiled, row } = await prepared;
      expect(contracts.results).toEqual([{ tenant_id: "tenant-a", id: contract, release_id: ids.releaseId, digest }]);
      expect(row.contract_id).toBe(contract);
      expect(compiled.actionDigest).toBe(digest);
      expect(compiled.values).toEqual(["tenant-a", "2026"]);
      expect(compiled.statementDigest).toBe(requests.results?.[0].statement_digest);
    }
    expect(await db.prepare("SELECT COUNT(*) AS n FROM postgresql_read_claims").first("n")).toBe(0);
  });
}

type Interruption = "before-write" | "after-write" | "claim-during-gap";

async function loseStop(db: D1Database, modern: boolean, channel: Channel, fault: Interruption) {
  let attempts = 0;
  const interrupted: D1Database = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.startsWith("INSERT INTO postgresql_read_stops")) return statement;
    return { ...statement, bind(...args) {
      const bound = statement.bind(...args);
      return { ...bound, async first() {
        attempts++;
        if (fault === "after-write") await bound.first();
        throw new Error("Synthetic stop interruption");
      } };
    } };
  } };
  const prepared = await withHost(interrupted, modern, async call => {
    const reply = await call(channel, "request", { ...ids, action: submitted });
    expect(reply?.actionDigest).toBe(digest);
    const approval = await call(channel === "rest" ? "mcp" : "rest", "approve-read", review);
    const { row } = await preparePostgresDispatch(pgAccess(db), ids.requestId);
    expect(row.contract_id).toBe(approval?.contractId);
    expect(await call(channel, "stop", { requestId: ids.requestId })).toBeNull();
    return row;
  });
  expect(attempts).toBe(1);
  return prepared;
}

async function recoverStop(modern: boolean, channel: Channel, fault: Interruption) {
  const target = { requestId: ids.requestId };
  const claimed = fault === "claim-during-gap";
  const committed = fault === "after-write";
  const other = channel === "rest" ? "mcp" : "rest";
  await withRestart(db => loseStop(db, modern, channel, fault), async (db, prepared) => {
    const reader = pgAccess(db);
    // The same prepared row must lose to a committed stop, but can still
    // win if the first write never reached the ledger. No provider is used.
    if (committed || claimed) expect(await claimPostgresRead(reader, prepared, "gap")).toBe(claimed);
    const marker = async () => (await db.prepare(
      "SELECT tenant_id,request_id,stopped_by,stopped_at FROM postgresql_read_stops").bind().all()).results;
    const before = await marker();
    expect(before).toHaveLength(committed ? 1 : 0);
    const final = await withHost(db, modern, async call => {
      // Both identities also have the same roles in tenant-b.
      expect(await call(other, "inspect", target, "tenant-b")).toBeNull();
      expect(await call(other, "stop", target, "tenant-b")).toBeNull();
      const status = await call(other, "inspect", target);
      const evidence = {
        action_digest: digest, contract_id: prepared.contract_id, contractState: claimed ? "consumed" : "authorized",
        intent_id: claimed ? "gap" : null, receiptIds: claimed ? ["pg-pending-gap"] : [],
        used_attempts: claimed ? 1 : 0, cancellation_requested_at: null,
      };
      expect(status).toMatchObject({ ...evidence, stopped_at: committed ? expect.any(String) : null,
        state: claimed ? "observation-required" : committed ? "stopped-before-claim" : "not-submitted" });
      expect(await marker()).toEqual(before);
      if (!status?.stopped_at) {
        expect(await call(other, "stop", target)).toEqual({
          ...target, status: "future-claim-blocked", cancellationConfirmed: false,
        });
      }
      expect(await claimPostgresRead(reader, prepared, "late")).toBe(false);
      const recovered = await call(channel, "inspect", target);
      expect(recovered).toMatchObject({
        ...evidence, stopped_at: expect.any(String), state: claimed ? "observation-required" : "stopped-before-claim",
      });
      expect(await call(other, "inspect", target)).toEqual(recovered);
      return recovered;
    });
    const after = await marker();
    expect(after).toEqual([{ tenant_id: "tenant-a", request_id: ids.requestId,
      stopped_by: "google:owner", stopped_at: final?.stopped_at }]);
    if (committed) expect(after).toEqual(before);
    const claims = await db.prepare("SELECT tenant_id, request_id, intent_id FROM postgresql_read_claims").bind().all();
    expect(claims.results).toEqual(claimed ? [{ tenant_id: "tenant-a", request_id: ids.requestId, intent_id: "gap" }] : []);
    const receipts = await db.prepare(`SELECT tenant_id, contract_id, json_extract(payload,'$.outcome') outcome,
      json_extract(payload,'$.intentId') intent_id FROM evidence_receipts`).bind().all();
    expect(receipts.results).toEqual(claimed ? [{ tenant_id: "tenant-a", contract_id: prepared.contract_id,
      outcome: "pending", intent_id: "gap" }] : []);
  });
}

async function inspectAfterChange(modern: boolean, sender: Channel, change: "source" | "revocation") {
  const reviewer = sender === "rest" ? "mcp" : "rest";
  const target = { requestId: ids.requestId };
  await withRestart(async db => {
    const prepared = await withHost(db, modern, async call => {
      expect(await call(sender, "request", { ...ids, action: submitted })).toMatchObject({ actionDigest: digest });
      const approval = await call(reviewer, "approve-read", review);
      const { row } = await preparePostgresDispatch(pgAccess(db), ids.requestId);
      expect(row.contract_id).toBe(approval?.contractId);
      expect(await call(sender, "inspect", target)).toMatchObject({
        sourceCurrent: true, expiryReached: false, contractState: "authorized",
      });
      return row;
    });
    if (change === "source") {
      // Only tenant-b keeps a current revision-1. Neither matching the target
      // alone nor matching the revision without its tenant is sufficient.
      await pgRun(db, "INSERT INTO postgresql_read_budgets VALUES('tenant-b','budget',2)");
      await pgRun(db, `INSERT INTO postgresql_source_versions
        SELECT 'tenant-b',id,target,owner_id,connection_ref,connection_digest,source_json,role_name,budget_id,valid_until
        FROM postgresql_source_versions WHERE tenant_id='tenant-a' AND id='revision-1'`);
      await pgRun(db, "INSERT INTO postgresql_source_heads VALUES('tenant-b','orders','revision-1',1)");
      await pgRun(db, `INSERT INTO postgresql_source_versions
        SELECT tenant_id,'replacement',target,owner_id,connection_ref,connection_digest,source_json,role_name,budget_id,valid_until
        FROM postgresql_source_versions WHERE tenant_id='tenant-a' AND id='revision-1'`);
      await pgRun(db, "UPDATE postgresql_source_heads SET source_id='replacement' WHERE tenant_id='tenant-a' AND target='orders'");
    } else {
      await pgRun(db, "UPDATE contract_lifecycle SET state='revoked' WHERE tenant_id='tenant-a' AND contract_id=?",
        [prepared.contract_id]);
    }
    return prepared;
  }, async (db, prepared) => {
    if (change === "source") {
      const current = await db.prepare("SELECT tenant_id,id FROM postgresql_current_sources ORDER BY tenant_id").bind().all();
      expect(current.results).toEqual([{ tenant_id: "tenant-a", id: "replacement" }, { tenant_id: "tenant-b", id: "revision-1" }]);
    }
    await withHost(db, modern, async call => {
      expect(await call(reviewer, "inspect", target, "tenant-b")).toBeNull();
      const status = await call(reviewer, "inspect", target);
      expect(status).toMatchObject({
        source_id: "revision-1", sourceCurrent: change !== "source", expiryReached: false,
        contract_id: prepared.contract_id, contractState: change === "source" ? "authorized" : "revoked",
        releaseRetired: false, state: "not-submitted", action_digest: digest, used_attempts: 0, receiptIds: [],
      });
      expect(JSON.stringify(status)).not.toContain("replacement");
      const reader = pgAccess(db);
      await expect(preparePostgresDispatch(reader, ids.requestId)).rejects.toThrow(PostgresControlDenied);
      expect(await claimPostgresRead(reader, prepared, "stale")).toBe(false);
      expect(await call(sender, "inspect", target)).toEqual(status);
    });
    expect(await db.prepare("SELECT count(*) AS n FROM evidence_receipts").first("n")).toBe(0);
  });
}

describe.each([false, true])("PostgreSQL request binding (modern MCP=%s)", modern => {
  for (const sender of ["rest", "mcp"] as const) {
    const reviewer = sender === "rest" ? "mcp" : "rest";
    for (const change of ["source", "revocation"] as const) {
      it(`${sender} approval inspected via ${reviewer} after ${change} change and restart`,
        () => inspectAfterChange(modern, sender, change));
    }

    for (const fault of ["before-write", "after-write", "claim-during-gap"] as const) {
      it(`${sender} stop interrupted (${fault}), recovered via ${reviewer} after restart`,
        () => recoverStop(modern, sender, fault));
    }

    it(`${sender} submission survives a conflicting retry and ${reviewer} review`, () => exercise(modern, async call => {
      expect(await call(sender, "request", { ...ids, action: submitted })).toEqual({
        requestId: ids.requestId, state: "awaiting-approval", actionDigest: digest,
      });
      expect(await call(reviewer, "request", { ...ids, action: changed })).toBeNull();
      expect(await call(reviewer, "approve-read", { ...review, requesterId: "google:other-reader" })).toBeNull();
      expect(await call(reviewer, "approve-read", { ...review, reviewedAction: changed })).toBeNull();
      const approval = await call(reviewer, "approve-read", review);
      if (typeof approval?.contractId !== "string") throw new Error("Missing approval contract");
      expect(await call(sender, "approve-read", review)).toBeNull();
      return approval.contractId;
    }));

    it(`${reviewer} cannot approve a different year submitted by ${sender}`, () => exercise(modern, async call => {
      const reply = await call(sender, "request", { ...ids, action: changed });
      expect(reply).toEqual({ requestId: ids.requestId, state: "awaiting-approval",
        actionDigest: hash(otherYear) });
      expect(await call(reviewer, "approve-read", review)).toBeNull();
      return null;
    }));
  }
});
