import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION_META_KEY, CLIENT_INFO_META_KEY, CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/client";
import { startPostgresHttpHost } from "../integrations/postgresql/server";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { SESSION_COOKIE, signAuthPayload } from "../lib/auth";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";
import { seedPostgresControl, publishPostgresFixture, approvePostgresFixture, approvePostgresRevisionFixture,
  pgAccess, pgAction, pgRun } from "./fixtures/postgresql-control";
import { approvePostgresAgentFixture } from "./fixtures/postgresql-agent";
import { connectPostgresMcpFixture } from "./fixtures/postgresql-mcp";
import { postgresHttpRequest } from "./fixtures/postgresql-http";
import { postgresBarrier, postgresDefinition } from "./fixtures/postgresql";
import { revokePostgresDelegation } from "../lib/postgresql-agent";
import { claimPostgresRead, observePostgresRead, preparePostgresDispatch, proposePostgresRevision, requestPostgresRead,
  withdrawPostgresRevision } from "../lib/postgresql-control";
import { verifyPostgresEvidence } from "../lib/postgresql-evidence";
import { recordPostgresFailure } from "../lib/postgresql-terminal";
import { verifyPostgresDenialEvidence } from "../lib/postgresql-denial-evidence";

const origin = "https://gateway.test", secret = "synthetic-mcp-host-only";
let directory: string, store: ReturnType<typeof openPostgresSqliteControl>, cookie: string;
let host: Awaited<ReturnType<typeof startPostgresHttpHost>>;
const clients: Awaited<ReturnType<typeof connectPostgresMcpFixture>>[] = [];
const resolve = vi.fn(async () => { throw new Error("synthetic-private-provider-error"); });
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "odap-pg-mcp-")); const file = join(directory, "ledger.db");
  initializePostgresLocalFixture(file); store = openPostgresSqliteControl(file);
  await seedPostgresControl(store.db); await publishPostgresFixture(store.db); await approvePostgresFixture(store.db);
  cookie = SESSION_COOKIE + "=" + await signAuthPayload({ provider: "google", providerId: "reader",
    email: "synthetic@example.test", name: "Synthetic", expiresAt: Date.now() + 600000 }, secret);
  resolve.mockReset(); resolve.mockImplementation(async () => { throw new Error("synthetic-private-provider-error"); });
  host = await startPostgresHttpHost({ origin, port: 0, env: { DB: store.db, AUTH_COOKIE_SECRET: secret }, resolve });
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  expect(await host.close()).toEqual({ drained: true }); store.close();
  await rm(directory, { recursive: true, force: true });
});
async function client(agent = false, modern = false, tenant = "tenant-a", headers?: Record<string, string>) {
  const connected = await connectPostgresMcpFixture(host.address, origin,
    `/postgresql/${tenant}/${agent ? "agent-mcp-stream" : "mcp-stream"}`,
    headers ?? (agent ? {} : { Origin: origin, Cookie: cookie }), modern);
  clients.push(connected); return connected;
}
function text(result: { content?: unknown }) {
  return (result.content as { type: string; text: string }[])[0].text;
}
it.each([false, true])("verifies owner denial export through the official MCP client without query access (modern=%s)", async modern => {
  const reader = (await client(false, modern)).client;
  expect((await reader.callTool({ name: "postgresql_request", arguments: {
    requestId: "denied-request", releaseId: "missing", action: pgAction } })).isError).toBe(true);
  const list = { name: "postgresql_denial_history", arguments: {} };
  expect((await reader.callTool(list)).isError).toBe(true);
  const ownerCookie = SESSION_COOKIE + "=" + await signAuthPayload({ provider: "google", providerId: "owner",
    email: "synthetic@example.test", name: "Synthetic", expiresAt: Date.now() + 600000 }, secret);
  const owner = (await client(false, modern, "tenant-a", { Origin: origin, Cookie: ownerCookie })).client;
  const listing = await owner.callTool(list);
  expect(listing.isError).toBe(false);
  const page = JSON.parse(text(listing));
  expect(page).toEqual({ denials: [{ attemptId: expect.stringMatching(/^pg-missing-/), recordedAt: expect.any(String) }],
    nextBeforeAttemptId: null });
  const { attemptId } = page.denials[0];
  expect((await reader.callTool({ name: "postgresql_export_denial", arguments: { attemptId } })).isError).toBe(true);
  const result = await owner.callTool({ name: "postgresql_export_denial", arguments: { attemptId } });
  expect(result.isError).toBe(false); const bundle = JSON.parse(text(result));
  expect(await verifyPostgresDenialEvidence(bundle.json, { tenantId: "tenant-a", attemptId }, bundle.digest))
    .toMatchObject({ consistent: true, recordedDecision: "denied", issuerAuthenticated: false, executionVerified: false });
  const agent = (await client(true, modern)).client;
  expect((await agent.callTool(list)).isError).toBe(true);
  expect((await agent.callTool({ name: "postgresql_export_denial", arguments: { attemptId } })).isError).toBe(true);
  await pgRun(store.db, "UPDATE control_memberships SET role='reader' WHERE tenant_id='tenant-a' AND principal_id='google:owner'");
  expect((await owner.callTool({ name: list.name, arguments: { beforeAttemptId: attemptId } })).isError).toBe(true);
  expect((await owner.callTool({ name: "postgresql_export_denial", arguments: { attemptId } })).isError).toBe(true);
  expect(resolve).not.toHaveBeenCalled();
});
it.each([false, true])("records missing-release denial without disclosing existence through official MCP (modern=%s)", async modern => {
  await pgRun(store.db, "UPDATE postgresql_source_heads SET active=0 WHERE tenant_id='tenant-a'");
  const c = (await client(false, modern)).client;
  const call = (releaseId: string) => c.callTool({ name: "postgresql_request",
    arguments: { requestId: "new-request", releaseId, action: pgAction } });
  const missing = await call("missing"), retired = await call("release");
  expect(missing.isError).toBe(true); expect(retired.isError).toBe(true); expect(text(missing)).toBe(text(retired));
  expect(await store.db.prepare("SELECT count(*) AS n FROM missing_release_denials").first("n")).toBe(1);
  expect(await store.db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first("n")).toBe(0);
  expect(resolve).not.toHaveBeenCalled();
});
it.each([false, true])("exports a current-owner snapshot through the official MCP client (modern=%s)", async modern => {
  const access = pgAccess(store.db), { row } = await preparePostgresDispatch(access, "request");
  await claimPostgresRead(access, row, "intent");
  const reader = await client(false, modern);
  expect((await reader.client.callTool({ name: "postgresql_export_evidence", arguments: { requestId: "request" } })).isError).toBe(true);
  const ownerCookie = SESSION_COOKIE + "=" + await signAuthPayload({ provider: "google", providerId: "owner",
    email: "synthetic@example.test", name: "Synthetic", expiresAt: Date.now() + 600000 }, secret);
  const owner = await client(false, modern, "tenant-a", { Origin: origin, Cookie: ownerCookie });
  const result = await owner.client.callTool({ name: "postgresql_export_evidence", arguments: { requestId: "request" } });
  expect(result.isError).toBe(false); const bundle = JSON.parse(text(result));
  expect(await verifyPostgresEvidence(bundle.json, { tenantId: "tenant-a", requestId: "request", intentId: "intent" }, bundle.digest))
    .toMatchObject({ consistent: true, state: "observation-required", providerVerified: false });
  expect(resolve).not.toHaveBeenCalled();
});
async function reopenReads(modern: boolean, stage: "approved" | "claimed" | "terminal") {
  const file = join(directory, "recovery.db");
  initializePostgresLocalFixture(file);
  const original = openPostgresSqliteControl(file);
  const ids = Array.from({ length: 26 }, (_, i) => "q" + String(i).padStart(2, "0"));
  try {
    await seedPostgresControl(original.db, undefined, ids.length);
    await publishPostgresFixture(original.db);
    const access = pgAccess(original.db);
    for (const id of [...ids].reverse()) {
      await approvePostgresFixture(original.db, id);
      if (stage === "approved") continue;
      const { row } = await preparePostgresDispatch(access, id);
      const intent = "intent-" + id;
      expect(await claimPostgresRead(access, row, intent)).toBe(true);
      if (stage !== "terminal") continue;
      if (id === "q25") expect(await recordPostgresFailure(access, id, intent, row.statement_digest, "57014")).toBe(true);
      else expect(await observePostgresRead(access, id, intent, "succeeded")).toBe(true);
    }
  } finally { original.close(); }
  await host.close(); store.close();
  store = openPostgresSqliteControl(file);
  host = await startPostgresHttpHost({ origin, port: 0, env: { DB: store.db, AUTH_COOKIE_SECRET: secret }, resolve });
  const ownerCookie = SESSION_COOKIE + "=" + await signAuthPayload({ provider: "google", providerId: "owner",
    email: "synthetic@example.test", name: "Synthetic", expiresAt: Date.now() + 600000 }, secret);
  const owner = (await client(false, modern, "tenant-a", { Origin: origin, Cookie: ownerCookie })).client;
  return { owner, ids };
}
it.each([false, true])("finds and stops paged unclaimed grants after restart through official MCP (modern=%s)", async modern => {
  const { owner, ids } = await reopenReads(modern, "approved");
  const page = (args: Record<string, string>) => owner.callTool({ name: "postgresql_unclaimed_grants", arguments: args });
  const result = await page({});
  expect(result.isError).toBe(false);
  const first = JSON.parse(text(result));
  expect(first.grants.map((g: { requestId: string }) => g.requestId)).toEqual(ids.slice(0, 25));
  expect(first.nextAfterRequestId).toBe("q24");
  const { requestId, contractId, expiresAt } = first.grants[24];
  const inspect = async () => JSON.parse(text(await owner.callTool({ name: "postgresql_inspect", arguments: { requestId } })));
  expect(await inspect()).toMatchObject({ state: "not-submitted", contract_id: contractId, expires_at: expiresAt });
  const access = pgAccess(store.db), { row } = await preparePostgresDispatch(access, requestId);
  const stop = await owner.callTool({ name: "postgresql_stop", arguments: { requestId } });
  expect(JSON.parse(text(stop))).toMatchObject({ status: "future-claim-blocked", cancellationConfirmed: false });
  const repeat = () => owner.callTool({ name: "postgresql_stop", arguments: { requestId } });
  expect(text(await repeat())).toEqual(text(stop));
  expect(await claimPostgresRead(access, row, "late-attempt")).toBe(false);
  expect(await inspect()).toMatchObject({ state: "stopped-before-claim", contractState: "authorized",
    releaseRetired: false, used_attempts: 0, receiptIds: [] });
  const next = { afterRequestId: first.nextAfterRequestId };
  expect(JSON.parse(text(await page(next)))).toMatchObject({ grants: [{ requestId: "q25" }], nextAfterRequestId: null });
  const remaining = JSON.parse(text(await page({})));
  expect(remaining.grants.map((g: { requestId: string }) => g.requestId)).toEqual(ids.filter(id => id !== requestId));
  await pgRun(store.db, "UPDATE control_memberships SET role='reviewer' WHERE principal_id='google:owner'");
  expect((await page(next)).isError).toBe(true);
  expect((await repeat()).isError).toBe(true);
  expect(resolve).not.toHaveBeenCalled();
});
it.each([false, true])("recovers paged PostgreSQL claims and exports evidence after reopening the ledger (modern=%s)", async modern => {
  const { owner, ids } = await reopenReads(modern, "claimed");
  const queue = (args: Record<string, string>) => owner.callTool({ name: "postgresql_unresolved_claims", arguments: args });
  const first = JSON.parse(text(await queue({})));
  expect(first.claims.map((c: { requestId: string }) => c.requestId)).toEqual(ids.slice(0, 25));
  expect(first.nextAfterRequestId).toBe("q24");
  await observePostgresRead(pgAccess(store.db), "q24", "intent-q24", "succeeded");
  const next = { afterRequestId: first.nextAfterRequestId };
  const last = JSON.parse(text(await queue(next)));
  expect(last).toMatchObject({ claims: [{ requestId: "q25", intentId: "intent-q25" }], nextAfterRequestId: null });
  const { requestId, intentId } = last.claims[0];
  const result = await owner.callTool({ name: "postgresql_export_evidence", arguments: { requestId } });
  const bundle = JSON.parse(text(result));
  expect(await verifyPostgresEvidence(bundle.json, { tenantId: "tenant-a", requestId, intentId }, bundle.digest))
    .toMatchObject({ consistent: true, state: "observation-required", providerVerified: false });
  await pgRun(store.db, "UPDATE control_memberships SET role='reader' WHERE principal_id='google:owner'");
  expect((await queue(next)).isError).toBe(true);
  expect(resolve).not.toHaveBeenCalled();
});
it.each([false, true])("discovers paged terminal claims and verifies both outcomes through official MCP (modern=%s)", async modern => {
  const { owner, ids } = await reopenReads(modern, "terminal");
  const page = (args: Record<string, string>) => owner.callTool({ name: "postgresql_terminal_claims", arguments: args });
  const first = JSON.parse(text(await page({})));
  expect(first.claims.map((c: { requestId: string }) => c.requestId)).toEqual(ids.slice(0, 25));
  expect(first.nextAfterRequestId).toBe("q24");
  const next = { afterRequestId: first.nextAfterRequestId };
  const last = JSON.parse(text(await page(next)));
  expect(last).toMatchObject({ claims: [{ requestId: "q25", state: "failed" }], nextAfterRequestId: null });
  expect(first.claims[0].state).toBe("succeeded");
  for (const { requestId, intentId, state } of [first.claims[0], last.claims[0]]) {
    const result = await owner.callTool({ name: "postgresql_export_evidence", arguments: { requestId } });
    expect(result.isError).toBe(false);
    const bundle = JSON.parse(text(result));
    expect(await verifyPostgresEvidence(bundle.json, { tenantId: "tenant-a", requestId, intentId }, bundle.digest))
      .toMatchObject({ consistent: true, state, providerVerified: false });
  }
  await pgRun(store.db, "UPDATE control_memberships SET role='reader' WHERE principal_id='google:owner'");
  expect((await page(next)).isError).toBe(true);
  expect(resolve).not.toHaveBeenCalled();
});
it.each([false, true])("discovers and approves pending reads through the official owner client (modern=%s)", async modern => {
  const ownerCookie = SESSION_COOKIE + "=" + await signAuthPayload({ provider: "google", providerId: "owner",
    email: "synthetic@example.test", name: "Synthetic", expiresAt: Date.now() + 600000 }, secret);
  const owner = (await client(false, modern, "tenant-a", { Origin: origin, Cookie: ownerCookie })).client;
  const queue = (args: Record<string, string>) => owner.callTool({ name: "postgresql_approval_queue", arguments: args });
  const page = async (args: Record<string, string>) => {
    const result = await queue(args);
    expect(result.isError).toBe(false);
    return JSON.parse(text(result));
  };
  const ids = Array.from({ length: 26 }, (_, i) => "q" + String(i).padStart(2, "0"));
  for (const requestId of [...ids].reverse()) {
    await requestPostgresRead(pgAccess(store.db), { requestId, releaseId: "release", action: pgAction });
  }
  const first = await page({});
  expect(first.requests.map((r: { requestId: string }) => r.requestId)).toEqual(ids.slice(0, 25));
  expect(first.nextAfterRequestId).toBe("q24");
  const requestId = first.nextAfterRequestId;
  const review = JSON.parse(text(await owner.callTool({ name: "postgresql_inspect", arguments: { requestId } })));
  expect((await owner.callTool({ name: "postgresql_approve_read", arguments: { requestId,
    requesterId: review.requester_id, releaseId: review.release_id, sourceId: review.source_id,
    reviewedAction: JSON.parse(review.action_json) } })).isError).toBe(false);
  const next = { afterRequestId: requestId };
  expect(await page(next)).toMatchObject({ requests: [{ requestId: "q25" }], nextAfterRequestId: null });
  const remaining = await page({});
  expect(remaining.requests.map((r: { requestId: string }) => r.requestId)).toEqual(ids.filter(id => id !== requestId));
  expect(remaining.nextAfterRequestId).toBeNull();
  await pgRun(store.db, "UPDATE postgresql_source_heads SET active=0");
  expect(await page({})).toEqual({ requests: [], nextAfterRequestId: null });
  await pgRun(store.db, "UPDATE control_memberships SET role='reviewer' WHERE principal_id='google:owner'");
  expect((await queue(next)).isError).toBe(true);
  expect(resolve).not.toHaveBeenCalled();
});
it.each([false, true])("pages the PostgreSQL review queue after its cursor closes (modern=%s)", async modern => {
  const ownerCookie = SESSION_COOKIE + "=" + await signAuthPayload({ provider: "google", providerId: "owner",
    email: "synthetic@example.test", name: "Synthetic", expiresAt: Date.now() + 600000 }, secret);
  const owner = await client(false, modern, "tenant-a", { Origin: origin, Cookie: ownerCookie });
  const queue = (args: Record<string, string>) => owner.client.callTool({ name: "postgresql_review_queue", arguments: args });
  const page = async (args: Record<string, string>) => {
    const response = await queue(args);
    expect(response.isError).toBe(false);
    return JSON.parse(text(response));
  };
  const ids = await approvePostgresRevisionFixture(store.db, "r24", "decision");
  const revisionIds = Array.from({ length: 24 }, (_, i) => "r" + String(i).padStart(2, "0"));
  for (const revisionId of [...revisionIds].reverse()) {
    await proposePostgresRevision(pgAccess(store.db, "reviewer"), { revisionId, provenanceRef: "private",
      definition: postgresDefinition });
  }
  expect((await page({})).nextAfterRevisionId).toBeNull();
  await proposePostgresRevision(pgAccess(store.db, "reviewer"), { revisionId: "r25", provenanceRef: "private",
    definition: { ...postgresDefinition, metricId: "x".repeat(257) } });
  const first = await page({});
  expect(first.revisions.map((row: { revisionId: string }) => row.revisionId)).toEqual([...revisionIds, "r24"]);
  expect(first.nextAfterRevisionId).toBe("r24");
  await withdrawPostgresRevision(pgAccess(store.db, "owner"), { ...ids, reason: "private" });
  const next = { afterRevisionId: first.nextAfterRevisionId };
  expect(await page(next)).toMatchObject({ revisions: [{ revisionId: "r25", metricId: null }], nextAfterRevisionId: null });
  expect(await page({ afterRevisionId: "r25" })).toEqual({ revisions: [], nextAfterRevisionId: null });
  await pgRun(store.db, "UPDATE control_memberships SET role='reader' WHERE principal_id='google:owner'");
  expect((await queue(next)).isError).toBe(true);
  expect(resolve).not.toHaveBeenCalled();
});
it.each([false, true])("reads historical revision state through the official reviewer client (modern=%s)", async modern => {
  const reviewerCookie = SESSION_COOKIE + "=" + await signAuthPayload({ provider: "google", providerId: "reviewer",
    email: "synthetic@example.test", name: "Synthetic", expiresAt: Date.now() + 600000 }, secret);
  const reviewer = await client(false, modern, "tenant-a", { Origin: origin, Cookie: reviewerCookie });
  const operation = { name: "postgresql_inspect_revision", arguments: { revisionId: "revision" } };
  expect((await reviewer.client.listTools()).tools.some(tool => tool.name === operation.name)).toBe(true);
  await pgRun(store.db, "UPDATE postgresql_source_heads SET active=0");
  const result = await reviewer.client.callTool(operation);
  expect(result.isError).toBe(false);
  expect(JSON.parse(text(result))).toMatchObject({ state: "published", approvalId: "approval", releaseId: "release" });
  expect(text(result)).not.toMatch(/synthetic:|google:|canRequest|canWithdraw|definition_json/);
  await pgRun(store.db, "UPDATE control_memberships SET role='reader' WHERE principal_id='google:reviewer'");
  expect((await reviewer.client.callTool(operation)).isError).toBe(true);
  expect(resolve).not.toHaveBeenCalled();
});
it.each([false, true])("initializes the official session client and shares current control authority (modern=%s)", async modern => {
  const connection = await client(false, modern);
  expect(connection.methods).toContain(modern ? "server/discover" : "initialize");
  const tools = await connection.client.listTools();
  expect(tools.tools.some(t => t.name === "postgresql_cancel")).toBe(true);
  expect(tools.tools.some(t => t.name === "postgresql_agent_execute")).toBe(false);
  const result = await connection.client.callTool({ name: "postgresql_inspect", arguments: { requestId: "request" } });
  expect(result.isError).toBe(false); expect(JSON.parse(text(result))).toMatchObject({ used_attempts: 0, monetaryCost: "unpriced" });
  expect(resolve).not.toHaveBeenCalled();
});
it.each([false, true])("offers only static Agent discovery and requires a scoped proof per operation (modern=%s)", async modern => {
  const a = await approvePostgresAgentFixture(store.db), connection = await client(true, modern);
  const tools = await connection.client.listTools();
  expect(tools.tools.map(t => t.name)).toEqual(["postgresql_agent_execute", "postgresql_agent_inspect"]);
  const valid = await connection.client.callTool({ name: "postgresql_agent_inspect",
    arguments: { delegationId: a.delegationId, signature: a.inspectSignature } });
  expect(valid.isError).toBe(false);
  expect(JSON.parse(text(valid))).toMatchObject({ state: "not-submitted", unresolvedClaims: 0,
    contractState: "authorized", releaseRetired: false, expiresAt: a.challenges.expiresAt });
  const refused = await connection.client.callTool({ name: "postgresql_agent_execute", arguments: {} });
  expect(refused.isError).toBe(true); expect(resolve).not.toHaveBeenCalled();
});
it("revalidates human membership after initialization before listing or calling", async () => {
  const c = (await client()).client;
  await store.db.prepare("UPDATE control_memberships SET active=0 WHERE tenant_id='tenant-a' AND principal_id='google:reader'").run();
  await expect(c.listTools()).rejects.toThrow();
  await expect(c.callTool({ name: "postgresql_execute", arguments: { requestId: "request" } })).rejects.toThrow();
  expect(resolve).not.toHaveBeenCalled();
});
it("does not reuse an initialized identity on a different tenant or borrow a browser session for Agent calls", async () => {
  await client(); await expect(client(false, false, "tenant-c")).rejects.toThrow();
  const other = (await client(false, false, "tenant-b")).client;
  expect((await other.callTool({ name: "postgresql_inspect", arguments: { requestId: "request" } })).isError).toBe(true);
  await expect(client(true, false, "tenant-a", { Cookie: cookie })).rejects.toThrow();
  const a = await approvePostgresAgentFixture(store.db), c = (await client(true, false, "tenant-b")).client;
  expect((await c.callTool({ name: "postgresql_agent_inspect", arguments: { delegationId: a.delegationId, signature: a.inspectSignature } })).isError).toBe(true);
  expect(resolve).not.toHaveBeenCalled();
});
it.each<Record<string, string>>([{}, { Origin: "https://attacker.test" }, { Authorization: "Bearer synthetic" }])(
  "refuses unauthenticated or cross-origin session initialization %j", async headers => {
    await expect(client(false, false, "tenant-a", headers)).rejects.toThrow(); expect(resolve).not.toHaveBeenCalled();
  });
it("keeps schema validation and provider errors behind the existing command boundary", async () => {
  const c = (await client()).client;
  expect((await c.callTool({ name: "postgresql_execute", arguments: { requestId: "request", sql: "synthetic-secret" } })).isError).toBe(true);
  expect(resolve).not.toHaveBeenCalled();
  const refused = await c.callTool({ name: "postgresql_execute", arguments: { requestId: "request" } });
  expect(refused.isError).toBe(true); expect(text(refused)).not.toContain("private-provider");
  expect(await store.db.prepare("SELECT COUNT(*) AS n FROM postgresql_read_claims").first("n")).toBe(0);
});
it("does not confuse protocol sessions with authentication or expose persistent transport sessions", async () => {
  const reply = await postgresHttpRequest(host.address, "/postgresql/tenant-a/mcp-stream", { jsonrpc: "2.0", id: 1, method: "ping" },
    { Host: "gateway.test", Origin: origin, Cookie: cookie, "Mcp-Session-Id": "synthetic" }).result;
  expect(reply.status).toBe(400); expect(reply.cache).toBe("no-store"); expect(resolve).not.toHaveBeenCalled();
});
it("waits for admitted MCP work after SDK client disconnect before reporting a drained host", async () => {
  const entered = postgresBarrier(), release = postgresBarrier();
  resolve.mockImplementation(async () => { entered.resolve(); await release.promise; throw new Error("synthetic"); });
  const c = await client(); const call = c.client.callTool({ name: "postgresql_execute", arguments: { requestId: "request" } }).catch(() => null);
  try {
    await entered.promise; await c.close(); expect(await host.close(0)).toEqual({ drained: false });
  } finally { release.resolve(); await call; }
  expect(await host.close()).toEqual({ drained: true });
  expect(await store.db.prepare("SELECT COUNT(*) AS n FROM postgresql_read_claims").first("n")).toBe(0);
});

it("rechecks signed Agent consent after standard protocol initialization", async () => {
  const a = await approvePostgresAgentFixture(store.db), c = (await client(true, true)).client;
  await revokePostgresDelegation(pgAccess(store.db), origin, a.delegationId);
  const result = await c.callTool({ name: "postgresql_agent_inspect", arguments: { delegationId: a.delegationId, signature: a.inspectSignature } });
  expect(result.isError).toBe(true); expect(resolve).not.toHaveBeenCalled();
});
it.each(["mcp-method", "mcp-name"])("rejects modern %s/body disagreement before dispatch", async header => {
  const input = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "postgresql_execute",
    arguments: { requestId: "request" }, _meta: { [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
      [CLIENT_INFO_META_KEY]: { name: "fixture", version: "0.1.0" }, [CLIENT_CAPABILITIES_META_KEY]: {} } } };
  const reply = await postgresHttpRequest(host.address, "/postgresql/tenant-a/mcp-stream", input,
    { Host: "gateway.test", Origin: origin, Cookie: cookie, Accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "postgresql_execute", [header]: "mismatched" }).result;
  expect(reply.status).toBe(400); expect(reply.cache).toBe("no-store"); expect(resolve).not.toHaveBeenCalled();
  expect(JSON.parse(reply.data).error.code).toBe(-32020);
  expect(JSON.parse(reply.data).error.message).toContain("mismatched");
});
it.each([[], "invalid-message", { jsonrpc: "2.0", id: 1, method: 42 }])("rejects invalid protocol messages without claiming %j", async input => {
  const reply = await postgresHttpRequest(host.address, "/postgresql/tenant-a/mcp-stream", input,
    { Host: "gateway.test", Origin: origin, Cookie: cookie, Accept: "application/json, text/event-stream" }).result;
  expect(reply.status).toBe(400); expect(resolve).not.toHaveBeenCalled();
});
it("does not treat protocol cancellation notifications as durable cancellation authority", async () => {
  const reply = await postgresHttpRequest(host.address, "/postgresql/tenant-a/mcp-stream",
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
    { Host: "gateway.test", Origin: origin, Cookie: cookie, Accept: "application/json, text/event-stream" }).result;
  expect(reply.status).toBe(202);
  expect(await store.db.prepare("SELECT COUNT(*) AS n FROM postgresql_cancellation_requests").first("n")).toBe(0);
  expect(resolve).not.toHaveBeenCalled();
});
it("shares execution admission with REST while retaining standard MCP inspection", async () => {
  await host.close();
  host = await startPostgresHttpHost({ origin, port: 0, env: { DB: store.db, AUTH_COOKIE_SECRET: secret }, resolve, maxConcurrentExecutions: 1 });
  const entered = postgresBarrier(), release = postgresBarrier(), c = (await client(false, true)).client;
  resolve.mockImplementation(async () => { entered.resolve(); await release.promise; throw new Error("synthetic"); });
  const pending = postgresHttpRequest(host.address, "/postgresql/tenant-a/execute", { requestId: "request" },
    { Host: "gateway.test", Origin: origin, Cookie: cookie }).result;
  try {
    await entered.promise;
    expect((await c.callTool({ name: "postgresql_execute", arguments: { requestId: "request" } })).isError).toBe(true);
    expect((await c.callTool({ name: "postgresql_inspect", arguments: { requestId: "request" } })).isError).toBe(false);
    expect(resolve).toHaveBeenCalledTimes(1);
  } finally { release.resolve(); await pending; }
});
