import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE, signAuthPayload } from "../lib/auth";
import { createPostgresGateway } from "../integrations/postgresql/gateway";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";
import { approvePostgresFixture, approvePostgresRevisionFixture, pgAccess, pgAction, pgRun,
  publishPostgresFixture, seedPostgresControl } from "./fixtures/postgresql-control";
import { approveSemanticRevision, proposeSemanticRevision, recordSemanticValidation } from "../lib/semantic-candidate-storage";
import metric from "./fixtures/revenue-metric.json";
import { claimPostgresRead, observePostgresRead, postgresControlCommand, preparePostgresDispatch, proposePostgresRevision,
  validatePostgresRevision } from "../lib/postgresql-control";
import { recordPostgresFailure } from "../lib/postgresql-terminal";
import { approvePostgresAgentFixture, enrollPostgresAgent } from "./fixtures/postgresql-agent";
import { delegatePostgresRead, revokePostgresDelegation } from "../lib/postgresql-agent";
import { postgresBarrier, postgresDefinition } from "./fixtures/postgresql";

let dir: string;
const db = () => jobTransactionalDatabase(() => join(dir, "control.db"));
const resolver = vi.fn(async () => { throw new Error("No provider connection in transport tests"); });
const secret = "synthetic-postgresql-cookie-test";
async function cookie(principal: string) {
  return SESSION_COOKIE + "=" + await signAuthPayload({ provider: "google", providerId: principal,
    email: "synthetic@example.test", name: "Synthetic", role: "admin", expiresAt: Date.now() + 600000 }, secret);
}
async function call(command: string, input: unknown, principal = "reader", tenant = "tenant-a", mcp = false) {
  return createPostgresGateway({ origin: "https://gateway.test", env: { DB: db(), AUTH_COOKIE_SECRET: secret }, resolve: resolver })(
    new Request(`https://gateway.test/postgresql/${tenant}/${mcp ? "mcp" : command}`, { method: "POST",
      headers: { Origin: "https://gateway.test", "Content-Type": "application/json", Cookie: await cookie(principal) },
      body: JSON.stringify(mcp ? { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "postgresql_" + command.replaceAll("-", "_"), arguments: input } } : input) }));
}
describe("authenticated PostgreSQL REST/MCP host hook", { timeout: 30000 }, () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odap-pg-http-")); resolver.mockClear();
    await jobSqlite(join(dir, "control.db"), "setup");
    await seedPostgresControl(db()); await publishPostgresFixture(db());
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it.each([false, true])("locates unclaimed grants only for the PostgreSQL source owner (MCP=%s)", async mcp => {
    const database = db(), access = pgAccess(database);
    const page = async (principal = "owner", tenant = "tenant-a") => {
      const response = await call("unclaimed-grants", {}, principal, tenant, mcp);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.json();
      expect(mcp ? body.result.isError : body.ok).toBe(!mcp);
      return mcp ? JSON.parse(body.result.content[0].text) : body.result;
    };
    const empty = { grants: [], nextAfterRequestId: null };
    expect((await call("request", { requestId: "pending", releaseId: "release", action: pgAction })).ok).toBe(true);
    expect(await page()).toEqual(empty);
    const { contractId } = await approvePostgresFixture(database, "approved");
    const { row } = await preparePostgresDispatch(access, "approved");
    const counts = () => database.prepare(`SELECT (SELECT count(*) FROM control_object_events) AS events,
      (SELECT count(*) FROM postgresql_read_claims) AS claims,(SELECT count(*) FROM postgresql_read_stops) AS stops`).bind().first();
    const before = await counts();
    expect(await page()).toEqual({ grants: [{ requestId: "approved", contractId, expiresAt: row.expires_at, mode: "session" }],
      nextAfterRequestId: null });
    expect(await page("other-owner")).toEqual(empty);
    expect(await page("owner", "tenant-b")).toEqual(empty);
    expect(await counts()).toEqual(before);
    // A claim can win after listing. Stopping future claims does not undo it.
    expect(await claimPostgresRead(access, row, "won")).toBe(true);
    expect(await page()).toEqual(empty);
    const stop = await call("stop", { requestId: "approved" }, "owner", "tenant-a", mcp);
    const body = await stop.json();
    const expected = { requestId: "approved", status: "future-claim-blocked", cancellationConfirmed: false };
    expect(mcp ? JSON.parse(body.result.content[0].text) : body.result).toEqual(expected);
    const repeated = await (await call("stop", { requestId: "approved" }, "reader", "tenant-a", !mcp)).json();
    expect(mcp ? repeated.result : JSON.parse(repeated.result.content[0].text)).toEqual(expected);
    expect((await (await call("inspect", { requestId: "approved" }, "owner")).json()).result)
      .toMatchObject({ state: "observation-required", intent_id: "won", used_attempts: 1 });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("rejects caller scope, invalid grant cursors and non-owner access", async () => {
    for (const args of [{ afterRequestId: "" }, { afterRequestId: "a/b" }, { afterRequestId: null },
      { afterRequestId: "a", limit: 200 }, { ownerId: "google:owner" }, { tenantId: "tenant-b" },
      { audience: "https://other.test" }, { contractId: "private" }]) {
      expect((await call("unclaimed-grants", args, "owner")).ok).toBe(false);
    }
    for (const user of ["reader", "reviewer"]) expect((await call("unclaimed-grants", {}, user)).ok).toBe(false);
    const agent = await approvePostgresAgentFixture(db());
    const page = async () => (await (await call("unclaimed-grants", {}, "owner")).json()).result;
    expect(await page()).toEqual({ grants: [{ requestId: "agent-request", contractId: agent.contractId,
      expiresAt: agent.expiresAt, mode: "agent" }], nextAfterRequestId: null });
    await revokePostgresDelegation(pgAccess(db()), "https://gateway.test", agent.delegationId);
    expect(await page()).toEqual({ grants: [], nextAfterRequestId: null });
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([false, true])("finds unresolved PostgreSQL claims after retirement without replaying them (MCP=%s)", async mcp => {
    const database = db(), access = pgAccess(database);
    const queue = async (principal = "owner", tenant = "tenant-a") => {
      const response = await call("unresolved-claims", {}, principal, tenant, mcp);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.json();
      expect(mcp ? body.result.isError : body.ok).toBe(!mcp);
      return mcp ? JSON.parse(body.result.content[0].text) : body.result;
    };
    const empty = { claims: [], nextAfterRequestId: null };
    await approvePostgresFixture(database, "unknown");
    expect(await queue()).toEqual(empty);
    for (const requestId of ["unknown", "interrupted"]) {
      if (requestId === "interrupted") await approvePostgresFixture(database, requestId);
      const { row } = await preparePostgresDispatch(access, requestId);
      expect(await claimPostgresRead(access, row, "intent-" + requestId)).toBe(true);
    }
    expect(await observePostgresRead(access, "unknown", "intent-unknown", "observation-required")).toBe(true);
    expect((await call("cancel", { requestId: "unknown" })).ok).toBe(true);
    expect((await call("retire", { releaseId: "release", reason: "private" }, "owner")).ok).toBe(true);
    await pgRun(database, "UPDATE postgresql_source_heads SET active=0");
    await pgRun(database, "UPDATE control_memberships SET active=0 WHERE principal_id='google:reader'");
    const usage = () => database.prepare(`SELECT unresolved_claims,(SELECT count(*) FROM control_object_events) AS events
      FROM postgresql_resource_usage`).bind().first();
    const before = await usage();
    expect(before).toMatchObject({ unresolved_claims: 2 });
    expect(await queue()).toEqual({ claims: [
      { requestId: "interrupted", intentId: "intent-interrupted", claimedAt: expect.any(String),
        uncertaintyRecordedAt: null, cancellationRequestedAt: null },
      { requestId: "unknown", intentId: "intent-unknown", claimedAt: expect.any(String),
        uncertaintyRecordedAt: expect.any(String), cancellationRequestedAt: expect.any(String) },
    ], nextAfterRequestId: null });
    expect(await queue("other-owner")).toEqual(empty);
    expect(await queue("owner", "tenant-b")).toEqual(empty);
    expect(await usage()).toEqual(before);
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([false, true])("locates terminal PostgreSQL evidence only for the historical source owner (MCP=%s)", async mcp => {
    const database = db(), access = pgAccess(database);
    const page = async (args = {}, user = "owner", tenant = "tenant-a") => {
      const response = await call("terminal-claims", args, user, tenant, mcp);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.json();
      expect(mcp ? body.result.isError : body.ok).toBe(!mcp);
      return mcp ? JSON.parse(body.result.content[0].text) : body.result;
    };
    const empty = { claims: [], nextAfterRequestId: null };
    const claim = async (id: string) => {
      await approvePostgresFixture(database, id);
      const { row } = await preparePostgresDispatch(access, id);
      expect(await claimPostgresRead(access, row, "intent-" + id)).toBe(true);
      return row.statement_digest;
    };
    const digest = await claim("b");
    await claim("a");
    await observePostgresRead(access, "b", "intent-b", "observation-required");
    expect((await call("cancel", { requestId: "b" })).ok).toBe(true);
    expect(await page()).toEqual(empty);
    expect(await recordPostgresFailure(access, "b", "intent-b", digest, "42501")).toBe(true);
    expect(await observePostgresRead(access, "a", "intent-a", "succeeded")).toBe(true);
    expect((await call("retire", { releaseId: "release", reason: "private" }, "owner")).ok).toBe(true);
    await pgRun(database, "UPDATE postgresql_source_heads SET active=0");
    await pgRun(database, "UPDATE control_memberships SET active=0 WHERE principal_id='google:reader'");
    const counts = () => database.prepare(`SELECT unresolved_claims,(SELECT count(*) FROM control_object_events) AS events
      FROM postgresql_resource_usage`).bind().first();
    const before = await counts();
    const failed = { requestId: "b", intentId: "intent-b", state: "failed", recordedAt: expect.any(String) };
    expect(await page()).toEqual({ claims: [
      { requestId: "a", intentId: "intent-a", state: "succeeded", recordedAt: expect.any(String) }, failed,
    ], nextAfterRequestId: null });
    expect(await page({ afterRequestId: "a" })).toEqual({ claims: [failed], nextAfterRequestId: null });
    expect(await page({}, "other-owner")).toEqual(empty);
    expect(await page({}, "owner", "tenant-b")).toEqual(empty);
    expect(await counts()).toEqual(before);
    expect(resolver).not.toHaveBeenCalled();
  });

  it("refuses terminal claim scope overrides, invalid cursors and stale owner access", async () => {
    const database = db(), owner = pgAccess(database, "owner");
    const page = (args: unknown) => postgresControlCommand(owner, "terminal-claims", args);
    for (const args of [{ afterRequestId: "" }, { afterRequestId: "a/b" }, { state: "succeeded" },
      { tenantId: "tenant-b" }, { afterRequestId: "a", ownerId: "google:owner" }]) {
      await expect(page(args)).rejects.toThrow();
      expect((await call("terminal-claims", args, "owner")).ok).toBe(false);
    }
    for (const user of ["reader", "reviewer"]) expect((await call("terminal-claims", {}, user)).ok).toBe(false);
    await pgRun(database, "UPDATE control_memberships SET active=0 WHERE principal_id='google:owner'");
    await expect(page({ afterRequestId: "z" })).rejects.toThrow();
    expect(resolver).not.toHaveBeenCalled();
  });

  it("removes only confirmed terminal PostgreSQL claims and denies caller status or scope", async () => {
    const database = db(), access = pgAccess(database), owner = pgAccess(database, "owner");
    const pending = (input: unknown) => postgresControlCommand(owner, "unresolved-claims", input);
    for (const requestId of ["failed", "succeeded"]) {
      await approvePostgresFixture(database, requestId);
      const { row } = await preparePostgresDispatch(access, requestId);
      await claimPostgresRead(access, row, requestId);
      if (requestId === "failed") await recordPostgresFailure(access, requestId, requestId, row.statement_digest, "57014");
      else await observePostgresRead(access, requestId, requestId, "succeeded");
    }
    expect(await pending({})).toEqual({ claims: [], nextAfterRequestId: null });
    for (const args of [{ afterRequestId: "" }, { afterRequestId: "a/b" }, { ownerId: "google:owner" },
      { afterRequestId: "a", outcome: "succeeded" }, { tenantId: "tenant-b" }]) {
      await expect(pending(args)).rejects.toThrow();
      expect((await call("unresolved-claims", args, "owner")).ok).toBe(false);
    }
    for (const user of ["reader", "reviewer"]) expect((await call("unresolved-claims", {}, user)).ok).toBe(false);
    await pgRun(database, "UPDATE control_memberships SET active=0 WHERE principal_id='google:owner'");
    await expect(pending({ afterRequestId: "z" })).rejects.toThrow();
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([false, true])("limits the read approval queue to the designated PostgreSQL owner (MCP=%s)", async mcp => {
    const database = db();
    const queue = async (principal = "owner", tenant = "tenant-a") => {
      const response = await call("approval-queue", {}, principal, tenant, mcp);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.json();
      expect(mcp ? body.result.isError : body.ok).toBe(!mcp);
      return mcp ? JSON.parse(body.result.content[0].text) : body.result;
    };
    const empty = { requests: [], nextAfterRequestId: null };
    for (const [requestId, principal] of [["pending", "reader"], ["self", "owner"], ["stopped", "reader"],
      ["inactive", "other-reader"]]) {
      expect((await call("request", { requestId, releaseId: "release", action: pgAction }, principal)).ok).toBe(true);
    }
    await approvePostgresFixture(database, "approved");
    expect((await call("stop", { requestId: "stopped" })).ok).toBe(true);
    await pgRun(database, "UPDATE control_memberships SET active=0 WHERE principal_id='google:other-reader'");
    const events = () => database.prepare("SELECT COUNT(*) n FROM control_object_events").bind().first();
    const before = await events();
    expect(await queue()).toEqual({ requests: [{ requestId: "pending", releaseId: "release", sourceId: "revision-1",
      requestedAt: expect.any(String), mode: "session", delegationExpiresAt: null }], nextAfterRequestId: null });
    expect(await queue("other-owner")).toEqual(empty);
    expect(await queue("owner", "tenant-b")).toEqual(empty);
    expect(await events()).toEqual(before);
    expect((await call("retire", { releaseId: "release", reason: "retired" }, "owner")).ok).toBe(true);
    expect(await queue()).toEqual(empty);
    expect(resolver).not.toHaveBeenCalled();
  });

  it("keeps only live delegations for this host in the PostgreSQL approval queue", async () => {
    const database = db(), origin = "https://gateway.test";
    await enrollPostgresAgent(database);
    const delegate = async (requestId: string, audience = origin) => {
      expect((await call("request", { requestId, releaseId: "release", action: pgAction })).ok).toBe(true);
      return delegatePostgresRead(pgAccess(database), audience, { requestId, agentId: "agent-one", keyId: "key-one" });
    };
    const queue = async () => (await (await call("approval-queue", {}, "owner")).json()).result;
    const live = await delegate("pending");
    await delegate("different", "https://other.test");
    const revoked = await delegate("revoked");
    await revokePostgresDelegation(pgAccess(database), origin, revoked.delegationId);
    expect(await queue()).toEqual({ requests: [{ requestId: "pending", releaseId: "release", sourceId: "revision-1",
      requestedAt: expect.any(String), mode: "agent", delegationExpiresAt: live.expiresAt }], nextAfterRequestId: null });
    await pgRun(database, "UPDATE agent_verification_keys SET active=0");
    expect(await queue()).toEqual({ requests: [], nextAfterRequestId: null });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("rejects approval queue scope overrides and non-owner access", async () => {
    for (const args of [null, [], { limit: 50 }, { tenantId: "tenant-b" }, { ownerId: "google:owner" },
      { afterRequestId: null }, { afterRequestId: "" }, { afterRequestId: "../bad" }, { afterRevisionId: "valid" },
      { afterRequestId: "valid", audience: "https://other.test" }]) {
      expect((await call("approval-queue", args, "owner")).ok).toBe(false);
    }
    expect((await call("approval-queue", {}, "reader")).ok).toBe(false);
    expect((await call("approval-queue", {}, "reviewer")).ok).toBe(false);
    expect((await call("approval-queue", { afterRequestId: "z" }, "owner")).ok).toBe(true);
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([false, true])("lists pending PostgreSQL reviews without exposing closed or private decisions (MCP=%s)", async mcp => {
    const database = db(), owner = pgAccess(database, "owner"), reviewer = pgAccess(database, "reviewer");
    const queue = async (principal = "reviewer", tenant = "tenant-a") => {
      const response = await call("review-queue", {}, principal, tenant, mcp);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.json();
      expect(mcp ? body.result.isError : body.ok).toBe(!mcp);
      expect(JSON.stringify(body)).not.toMatch(/private-|google:|sha256:|provenance|evidenceRef|definition_json|canRequest/);
      return mcp ? JSON.parse(body.result.content[0].text) : body.result;
    };
    const empty = { revisions: [], nextAfterRevisionId: null };
    expect(await queue()).toEqual(empty);
    await proposeSemanticRevision(owner, { revisionId: "bq", ownerId: owner.principalId, provenanceRef: "private-bq",
      definitionJson: JSON.stringify({ ...metric, tenantId: owner.tenantId }) });
    const ids = await approvePostgresRevisionFixture(database, "c", "pending-approval");
    const validated = await proposePostgresRevision(reviewer, { revisionId: "b", provenanceRef: "private-b",
      definition: postgresDefinition });
    await validatePostgresRevision(owner, { revisionId: "b", reviewedDigest: validated.definitionDigest, evidenceRef: "private-check" });
    await proposePostgresRevision(reviewer, { revisionId: "a", provenanceRef: "private-a", definition: postgresDefinition });
    const base = { metricId: "total", proposedAt: expect.any(String), sourceCurrent: true, ownedByMe: false };
    const revisions = [
      { ...base, revisionId: "a", state: "candidate", approvalId: null },
      { ...base, revisionId: "b", state: "validated", approvalId: null },
      { ...base, revisionId: "c", state: "approved", approvalId: "pending-approval" },
    ];
    const events = () => database.prepare("SELECT COUNT(*) n FROM control_object_events").bind().first();
    const before = await events();
    expect(await queue()).toEqual({ revisions, nextAfterRevisionId: null });
    expect(await queue("owner", "tenant-b")).toEqual(empty);
    expect(await queue("other-owner")).toEqual({ revisions, nextAfterRevisionId: null });
    expect(await events()).toEqual(before);
    expect((await call("retire", { releaseId: "release", reason: "private-retirement" }, "owner")).ok).toBe(true);
    await pgRun(database, "UPDATE postgresql_source_heads SET active=0");
    expect(await queue("owner")).toEqual({ revisions: revisions.map(row => ({ ...row, ownedByMe: true, sourceCurrent: false })),
      nextAfterRevisionId: null });
    expect((await call("withdraw-revision", { ...ids, reason: "private-correction" }, "owner")).ok).toBe(true);
    expect(await queue()).toEqual({ revisions: revisions.slice(0, 2).map(row => ({ ...row, sourceCurrent: false })),
      nextAfterRevisionId: null });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("rejects invalid review queue fields and rechecks roles even with an empty page", async () => {
    const database = db(), owner = pgAccess(database, "owner");
    for (const args of [null, [], { afterRevisionId: "" }, { afterRevisionId: null }, { afterRevisionId: "a/b" },
      { afterRevisionId: "a".repeat(129) }, { afterRevisionId: 1 }, { limit: 100 }, { tenantId: "tenant-b" },
      { afterRevisionId: "valid", principalId: "google:owner" }]) {
      await expect(postgresControlCommand(owner, "review-queue", args)).rejects.toThrow();
      expect((await call("review-queue", args, "owner")).ok).toBe(false);
    }
    expect((await call("review-queue", {}, "reader")).ok).toBe(false);
    const page = { afterRevisionId: "zzz" };
    expect((await call("review-queue", page, "owner")).ok).toBe(true);
    await pgRun(database, "UPDATE control_memberships SET active=0 WHERE principal_id='google:owner'");
    await expect(postgresControlCommand(owner, "review-queue", page)).rejects.toThrow();
    expect((await call("review-queue", page, "owner")).ok).toBe(false);
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([false, true])("inspects the PostgreSQL review lifecycle without disclosing decision inputs (MCP=%s)", async mcp => {
    const revisionId = "next", approvalId = "reviewed", database = db();
    const status = async (principal = "reviewer", id = revisionId) => {
      const response = await call("inspect-revision", { revisionId: id }, principal, "tenant-a", mcp);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.json();
      expect(mcp ? body.result.isError : body.ok).toBe(!mcp);
      return mcp ? JSON.parse(body.result.content[0].text) : body.result;
    };
    const proposal = await call("propose", { revisionId, provenanceRef: "private-provenance", definition: postgresDefinition }, "reviewer");
    const { definitionDigest } = (await proposal.json()).result;
    const candidate = { tenantId: "tenant-a", revisionId, metricId: "total", definitionDigest, sourceRevision: "revision-1",
      state: "candidate", approvalId: null, releaseId: null, validatedAt: null, approvedAt: null,
      withdrawnAt: null, publishedAt: null, retiredAt: null };
    expect(await status()).toEqual(candidate);
    const basis = { revisionId, reviewedDigest: definitionDigest, evidenceRef: "private-evidence" };
    expect((await call("validate", basis, "owner")).ok).toBe(true);
    const validated = await status("owner");
    expect(validated).toEqual({ ...candidate, state: "validated", validatedAt: expect.any(String) });
    expect((await call("approve-revision", { ...basis, approvalId }, "owner")).ok).toBe(true);
    const approved = await status();
    expect(approved).toEqual({ ...validated, state: "approved", approvalId, approvedAt: expect.any(String) });
    await pgRun(database, "UPDATE postgresql_source_heads SET active=0");
    expect((await call("review", { revisionId }, "reviewer")).ok).toBe(false);
    expect(await status()).toEqual(approved);
    const decision = await call("withdraw-revision", { revisionId, approvalId, reason: "private-reason" }, "owner");
    const withdrawnAt = (await decision.json()).result.withdrawnAt;
    expect(await status()).toEqual({ ...approved, state: "withdrawn", withdrawnAt });
    const published = await status("reviewer", "revision");
    expect(published).toMatchObject({ state: "published", releaseId: "release", publishedAt: expect.any(String), withdrawnAt: null });
    const retired = await call("retire", { releaseId: "release", reason: "private-retirement" }, "owner");
    const events = () => database.prepare("SELECT COUNT(*) n FROM control_object_events").bind().first();
    const before = await events();
    expect(await status("owner", "revision")).toEqual({ ...published, state: "retired", retiredAt: (await retired.json()).result.retiredAt });
    expect(await events()).toEqual(before);
    expect(resolver).not.toHaveBeenCalled();
  });

  it("restricts revision status to current tenant reviewers and owners with exact inputs", async () => {
    const ids = { revisionId: "revision" };
    const denied = async (input: unknown, principal: string, tenant = "tenant-a") => {
      const response = await call("inspect-revision", input, principal, tenant);
      expect(response.ok).toBe(false);
      expect(await response.text()).not.toMatch(/release|approval|google:|sha256:|published/);
    };
    await denied(ids, "reader");
    await denied(ids, "owner", "tenant-b");
    await denied({ ...ids, tenantId: "tenant-a" }, "owner");
    await denied({ ...ids, principalId: "google:owner" }, "reviewer");
    await denied({ revisionId: ["revision"] }, "reviewer");
    await denied({ revisionId: "unknown" }, "reviewer");
    expect((await call("inspect-revision", ids, "reviewer")).ok).toBe(true);
    await pgRun(db(), "UPDATE control_memberships SET active=0 WHERE principal_id='google:reviewer'");
    await denied(ids, "reviewer");
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([false, true])("withdraws only the approved PostgreSQL revision and preserves the first decision (MCP=%s)", async mcp => {
    const database = db(), ids = await approvePostgresRevisionFixture(database, "next", "reviewed");
    const input = { ...ids, reason: "private-incorrect-source" };
    const withdraw = async (args: unknown, principal = "owner", tenant = "tenant-a") =>
      (await call("withdraw-revision", args, principal, tenant, mcp)).json();
    const refused = (body: { ok?: boolean; result?: { isError: boolean } }) => {
      expect(mcp ? body.result?.isError : body.ok).toBe(mcp);
      expect(JSON.stringify(body)).not.toMatch(/private-|withdrawnAt|releaseId/);
    };
    for (const principal of ["other-owner", "reader", "reviewer"]) refused(await withdraw(input, principal));
    refused(await withdraw(input, "owner", "tenant-b"));
    for (const extra of [{ approvalId: "approval" }, { revisionId: "revision" }, { principalId: "google:owner" },
      { reason: null }, { reason: " " }, { reason: "x\0y" }, { reason: "a".repeat(1025) }, { approvalId: 42 }]) {
      refused(await withdraw({ ...input, ...extra }));
    }
    await pgRun(database, "UPDATE postgresql_source_heads SET active=0");
    const first = await withdraw(input);
    const result = mcp ? JSON.parse(first.result.content[0].text) : first.result;
    expect(result).toEqual({ status: "withdrawn", withdrawnAt: expect.any(String) });
    await pgRun(database, "UPDATE postgresql_source_heads SET active=1");
    const repeated = await withdraw({ ...input, reason: "private-replacement" });
    expect(mcp ? JSON.parse(repeated.result.content[0].text) : repeated.result)
      .toEqual({ ...result, status: "already_withdrawn" });
    expect((await call("publish", { ...ids, releaseId: "blocked" }, "owner")).status).toBe(409);
    expect(await database.prepare("SELECT reason,withdrawn_by FROM semantic_approval_withdrawals").bind().first())
      .toEqual({ reason: input.reason, withdrawn_by: "google:owner" });
    expect(await database.prepare("SELECT count(*) n FROM control_object_events WHERE object_kind='semantic_approval_withdrawal'")
      .bind().first()).toEqual({ n: 1 });
    await pgRun(database, "UPDATE control_memberships SET role='reviewer' WHERE principal_id='google:owner'");
    refused(await withdraw(input));
    expect(resolver).not.toHaveBeenCalled();
  });

  it("commits one PostgreSQL decision when publication races withdrawal across transports", async () => {
    const database = db(), ids = await approvePostgresRevisionFixture(database, "next", "reviewed");
    const [publication, withdrawal] = await Promise.all([
      call("publish", { ...ids, releaseId: "competing" }, "owner"),
      call("withdraw-revision", { ...ids, reason: "correction" }, "owner", "tenant-a", true),
    ]);
    const reply = (await withdrawal.json()).result;
    expect(reply.isError).toBe(false);
    const published = publication.status === 200;
    expect([200, 409]).toContain(publication.status);
    expect(JSON.parse(reply.content[0].text)).toEqual(published
      ? { status: "already_promoted", releaseId: "competing" }
      : { status: "withdrawn", withdrawnAt: expect.any(String) });
    expect(await database.prepare(`SELECT
      (SELECT COUNT(*) FROM semantic_releases WHERE id='competing') AS releases,
      (SELECT COUNT(*) FROM semantic_approval_withdrawals WHERE approval_id='reviewed') AS withdrawals`)
      .bind().first()).toEqual(published ? { releases: 1, withdrawals: 0 } : { releases: 0, withdrawals: 1 });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("reports prior publication without retiring the release or accepting a BigQuery approval", async () => {
    const database = db(), owner = pgAccess(database, "owner");
    const published = await call("withdraw-revision", { revisionId: "revision", approvalId: "approval", reason: "late" }, "owner");
    expect(await published.json()).toEqual({ ok: true, result: { status: "already_promoted", releaseId: "release" } });
    const other = await proposeSemanticRevision(owner, { revisionId: "bq", ownerId: owner.principalId, provenanceRef: "fixture",
      definitionJson: JSON.stringify({ ...metric, tenantId: owner.tenantId, sourceRevision: "revision-1" }) });
    await recordSemanticValidation(owner, "bq", other.definitionDigest, "review");
    await approveSemanticRevision(owner, { revisionId: "bq", approvalId: "bq-ok", reviewedDigest: other.definitionDigest,
      evidenceRef: "review" });
    expect((await call("inspect-revision", { revisionId: "bq" }, "owner")).status).toBe(409);
    expect((await call("withdraw-revision", { revisionId: "bq", approvalId: "bq-ok", reason: "wrong engine" }, "owner")).status)
      .toBe(409);
    expect(await database.prepare("SELECT count(*) n FROM semantic_approval_withdrawals").bind().first()).toEqual({ n: 0 });
    await approvePostgresFixture(database);
    expect(resolver).not.toHaveBeenCalled();
  });

  it("refuses invalid denial history cursors and caller-supplied scope", async () => {
    for (const args of [null, [], { beforeAttemptId: null }, { beforeAttemptId: "" }, { beforeAttemptId: "request" },
      { tenantId: "tenant-b" }, { limit: 50 }, { beforeAttemptId: "x", principalId: "google:owner" }]) {
      await expect(postgresControlCommand(pgAccess(db(), "owner"), "denial-history", args)).rejects.toThrow();
      expect((await call("denial-history", args, "owner")).ok).toBe(false);
    }
    expect((await call("denial-history", {}, "owner")).ok).toBe(true);
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([false, true])("exports missing-release denial only to a current tenant owner (MCP=%s)", async mcp => {
    const request = await call("request", { requestId: "missing-request", releaseId: "missing", action: pgAction }, "reader", "tenant-a", mcp);
    expect(await request.text()).not.toContain("pg-missing-");
    const listing = await call("denial-history", {}, "owner", "tenant-a", mcp);
    expect(listing.status).toBe(200);
    expect(listing.headers.get("Cache-Control")).toBe("no-store");
    const history = await listing.json();
    const page = mcp ? JSON.parse(history.result.content[0].text) : history.result;
    expect(page).toEqual({ denials: [{ attemptId: expect.stringMatching(/^pg-missing-/), recordedAt: expect.any(String) }],
      nextBeforeAttemptId: null });
    const { attemptId } = page.denials[0];
    const response = await call("export-denial", { attemptId }, "owner", "tenant-a", mcp), body = await response.json();
    expect(response.status).toBe(200); expect(response.headers.get("Cache-Control")).toBe("no-store");
    const bundle = mcp ? JSON.parse(body.result.content[0].text) : body.result;
    expect(JSON.parse(bundle.json).receipt).toMatchObject({ outcome: "denied", contractId: null, semanticReleaseId: null });
    for (const [principal, tenant] of [["reader", "tenant-a"], ["reviewer", "tenant-a"], ["owner", "tenant-b"]]) {
      const denied = await (await call("denial-history", {}, principal, tenant, mcp)).json();
      expect(JSON.stringify(denied)).not.toContain(attemptId);
      if (tenant === "tenant-a") expect(mcp ? denied.result.isError : denied.ok).toBe(mcp);
      const refused = await (await call("export-denial", { attemptId }, principal, tenant, mcp)).json();
      expect(mcp ? refused.result.isError : refused.ok).toBe(mcp);
      expect(JSON.stringify(refused)).not.toContain(attemptId);
    }
    const extra = await (await call("export-denial", { attemptId, principalId: "google:owner" }, "owner", "tenant-a", mcp)).json();
    expect(mcp ? extra.result.isError : extra.ok).toBe(mcp);
    await pgRun(db(), "UPDATE control_memberships SET role='reader' WHERE tenant_id='tenant-a' AND principal_id='google:owner'");
    const revoked = await (await call("export-denial", { attemptId }, "owner", "tenant-a", mcp)).json();
    expect(mcp ? revoked.result.isError : revoked.ok).toBe(mcp); expect(resolver).not.toHaveBeenCalled();
  });

  it.each([false, true])("exports owner-bound evidence through the shared command without provider access (MCP=%s)", async mcp => {
    const database = db(); await approvePostgresFixture(database);
    const { row } = await preparePostgresDispatch(pgAccess(database), "request");
    expect(await claimPostgresRead(pgAccess(database), row, "intent")).toBe(true);
    const denied = await (await call("export-evidence", { requestId: "request" }, "reader", "tenant-a", mcp)).json();
    expect(mcp ? denied.result.isError : denied.ok).toBe(mcp ? true : false);
    const response = await call("export-evidence", { requestId: "request" }, "owner", "tenant-a", mcp), body = await response.json();
    expect(response.status).toBe(200);
    const bundle = mcp ? JSON.parse(body.result.content[0].text) : body.result;
    expect(JSON.parse(bundle.json).intentId).toBe("intent"); expect(bundle.digest).toMatch(/^sha256:/);
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([false, true])("shares host admission across session and Agent while keeping control commands available (MCP=%s)", async mcp => {
    const database = db(); await approvePostgresFixture(database);
    const agent = await approvePostgresAgentFixture(database);
    const entered = postgresBarrier(), release = postgresBarrier();
    const resolve = vi.fn(async () => { entered.resolve(); await release.promise; throw new Error("synthetic-preparation-failure"); });
    const handler = createPostgresGateway({ origin: "https://gateway.test", env: { DB: database, AUTH_COOKIE_SECRET: secret },
      resolve, maxConcurrentExecutions: 1 });
    const session = async (command: string) => handler(new Request(`https://gateway.test/postgresql/tenant-a/${mcp ? "mcp" : command}`, {
      method: "POST", headers: { Origin: "https://gateway.test", "Content-Type": "application/json", Cookie: await cookie("reader") },
      body: JSON.stringify(mcp ? { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "postgresql_" + command, arguments: { requestId: "request" } } } : { requestId: "request" }),
    }));
    const pending = session("execute");
    try {
      await entered.promise;
      const busy = await session("execute"), body = await busy.json();
      expect(mcp ? body.result.isError : busy.status).toBe(mcp ? true : 429);
      if (mcp) expect(body.result.content[0].text).toContain("no execution was admitted");
      const args = { delegationId: agent.delegationId, signature: agent.signature };
      const agentResponse = await handler(new Request(`https://gateway.test/postgresql/tenant-a/${mcp ? "agent-mcp" : "agent-execute"}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(mcp ? {
          jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "postgresql_agent_execute", arguments: args },
        } : args),
      }));
      expect(agentResponse.status).toBe(429);
      expect(await agentResponse.json()).toEqual({ ok: false, code: "postgresql_host_busy" });
      const inspection = await (await session("inspect")).json();
      expect(mcp ? inspection.result.isError : inspection.ok).toBe(!mcp);
      const stopped = await (await session("stop")).json();
      expect(mcp ? stopped.result.isError : stopped.ok).toBe(!mcp);
      expect(resolve).toHaveBeenCalledOnce();
      expect(await database.prepare("SELECT COUNT(*) AS n FROM postgresql_read_claims").bind().first()).toEqual({ n: 0 });
    } finally { release.resolve(); await pending; }
  });

  it.each([false, true])("binds request and approval to current session identities (MCP=%s)", async mcp => {
    const input = { requestId: "request", releaseId: "release", action: pgAction };
    expect((await call("request", input, "reader", "tenant-a", mcp)).status).toBe(200);
    const approval = { requestId: "request", releaseId: "release", sourceId: "revision-1", requesterId: "google:reader", reviewedAction: pgAction };
    const denied = await (await call("approve-read", approval, "other-owner", "tenant-a", mcp)).json();
    expect(mcp ? denied.result.isError : denied.ok).toBe(mcp);
    const approved = await (await call("approve-read", approval, "owner", "tenant-a", mcp)).json();
    expect(mcp ? approved.result.isError : approved.ok).toBe(!mcp);
    const inspect = await (await call("inspect", { requestId: "request" }, "reader", "tenant-a", mcp)).json();
    const result = mcp ? JSON.parse(inspect.result.content[0].text) : inspect.result;
    expect(result.requester_id).toBe("google:reader"); expect(result.contract_id).toBeTruthy();
    expect(result).toMatchObject({ state: "not-submitted", contractState: "authorized", releaseRetired: false });
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([false, true])("rejects caller-supplied authority and receipt outcomes (MCP=%s)", async mcp => {
    for (const [command, input] of [
      ["request", { requestId: "request", releaseId: "release", action: pgAction, principalId: "google:owner" }],
      ["execute", { requestId: "request", permissionGranted: true }],
      ["observe", { requestId: "request", outcome: "succeeded" }],
      ["register-source", { host: "business-db.example.test" }],
      ["cancel", { requestId: "request", pid: 123 }],
    ] as const) {
      const body = await (await call(command, input, "reader", "tenant-a", mcp)).json();
      expect(mcp ? body.result.isError : body.ok).toBe(mcp);
    }
    expect(resolver).not.toHaveBeenCalled();
  });

  it("refuses unauthenticated, cross-origin and inactive sessions before resolver access", async () => {
    const handler = createPostgresGateway({ origin: "https://gateway.test", env: { DB: db(), AUTH_COOKIE_SECRET: secret }, resolve: resolver });
    for (const [headers, status] of [
      [{ Origin: "https://gateway.test", "Content-Type": "application/json" }, 401],
      [{ Origin: "https://evil.test", "Content-Type": "application/json", Cookie: await cookie("reader") }, 403],
    ] as const) expect((await handler(new Request("https://gateway.test/postgresql/tenant-a/execute", {
      method: "POST", headers, body: JSON.stringify({ requestId: "request" }),
    }))).status).toBe(status);
    await pgRun(db(), "UPDATE control_memberships SET active=0 WHERE tenant_id='tenant-a' AND principal_id='google:reader'");
    expect((await call("execute", { requestId: "request" })).status).toBe(403);
    expect(resolver).not.toHaveBeenCalled();
  });

  it("does not leak provider errors or choose a provider before durable approval", async () => {
    expect((await call("execute", { requestId: "missing" })).status).toBe(409);
    expect(resolver).not.toHaveBeenCalled();
  });

  it("lists MCP tools with omitted params and exposes no caller-authority or observation tool", async () => {
    const handler = createPostgresGateway({ origin: "https://gateway.test", env: { DB: db(), AUTH_COOKIE_SECRET: secret }, resolve: resolver });
    const response = await handler(new Request("https://gateway.test/postgresql/tenant-a/mcp", { method: "POST",
      headers: { Origin: "https://gateway.test", "Content-Type": "application/json", Cookie: await cookie("reader") },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }) }));
    const body = await response.json();
    expect(body.result.tools).toHaveLength(26);
    expect(body.result.tools.find((t: { name: string }) => t.name === "postgresql_unclaimed_grants").inputSchema)
      .toEqual({ type: "object", properties: { afterRequestId: { type: "string" } }, required: [], additionalProperties: false });
    expect(body.result.tools.find((t: { name: string }) => t.name === "postgresql_terminal_claims").inputSchema)
      .toEqual({ type: "object", properties: { afterRequestId: { type: "string" } }, required: [], additionalProperties: false });
    expect(body.result.tools.find((t: { name: string }) => t.name === "postgresql_denial_history").inputSchema)
      .toEqual({ type: "object", properties: { beforeAttemptId: { type: "string" } }, required: [], additionalProperties: false });
    expect(body.result.tools.find((t: { name: string }) => t.name === "postgresql_unresolved_claims").inputSchema)
      .toEqual({ type: "object", properties: { afterRequestId: { type: "string" } }, required: [], additionalProperties: false });
    expect(body.result.tools.find((t: { name: string }) => t.name === "postgresql_approval_queue").inputSchema)
      .toEqual({ type: "object", properties: { afterRequestId: { type: "string" } }, required: [], additionalProperties: false });
    expect(body.result.tools.find((t: { name: string }) => t.name === "postgresql_review_queue").inputSchema)
      .toEqual({ type: "object", properties: { afterRevisionId: { type: "string" } }, required: [], additionalProperties: false });
    expect(body.result.tools.find((t: { name: string }) => t.name === "postgresql_inspect_revision").inputSchema)
      .toEqual({ type: "object", properties: { revisionId: { type: "string" } }, required: ["revisionId"], additionalProperties: false });
    expect(body.result.tools.find((t: { name: string }) => t.name === "postgresql_withdraw_revision").inputSchema)
      .toEqual({ type: "object", properties: { approvalId: { type: "string" }, revisionId: { type: "string" }, reason: { type: "string" } },
        required: ["approvalId", "revisionId", "reason"], additionalProperties: false });
    expect(body.result.tools.map((t: { name: string }) => t.name)).not.toContain("postgresql_observe");
    expect(body.result.tools.find((t: { name: string }) => t.name === "postgresql_execute").inputSchema)
      .toEqual({ type: "object", properties: { requestId: { type: "string" } }, required: ["requestId"], additionalProperties: false });
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([false, true])("exposes authorized cancellation intent without provider access (MCP=%s)", async mcp => {
    const database = db(); await approvePostgresFixture(database);
    const { row } = await preparePostgresDispatch(pgAccess(database), "request"); await claimPostgresRead(pgAccess(database), row, "one");
    const denied = await (await call("cancel", { requestId: "request" }, "other-owner", "tenant-a", mcp)).json();
    expect(mcp ? denied.result.isError : denied.ok).toBe(mcp);
    const body = await (await call("cancel", { requestId: "request" }, "reader", "tenant-a", mcp)).json();
    expect(mcp ? JSON.parse(body.result.content[0].text) : body.result).toMatchObject({ status: "cancellation-requested", cancellationConfirmed: false });
    expect(resolver).not.toHaveBeenCalled();
  });
});
