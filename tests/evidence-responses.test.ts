import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { exportCancellationEvidence } from "../lib/cancellation-evidence-export";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import type { D1Database } from "../lib/d1";
import { requestDelegatedCancellation } from "../lib/delegated-cancellation";
import { cancelPostgresRead, claimPostgresRead, observePostgresRead, requestPostgresRead } from "../lib/postgresql-control";
import { exportPostgresDenialEvidence } from "../lib/postgresql-denial-evidence-export";
import { exportPostgresEvidence } from "../lib/postgresql-evidence-export";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import { action, digest, preparePostgresRevenue } from "./fixtures/claim-parity";
import { captureResponses, interruptResponse, recaptureResponse } from "./fixtures/receipt-clients";
import { installedDelegationFixture } from "./fixtures/delegation";
import { pgAccess, pgRun } from "./fixtures/postgresql-control";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";
import { settleEvidenceFixture } from "./fixtures/settled-evidence-request-cases";

const exec = promisify(execFile);
const tool = "odap-evidence.cjs";
let dir: string, recipient: string;
type Capture = { command: string; rest: string; mcp: string; scope: string[]; id: string | number; json: string; digest: string };
let cancellation: Capture, settled: Capture, pending: Capture, requested: Capture, terminal: Capture, denied: Capture;

// The writer is still open. Use SQLite backup so committed WAL rows are included.
async function checkpoint(name: string) {
  const { DatabaseSync, backup } = process.getBuiltinModule("node:sqlite");
  const source = new DatabaseSync(join(dir, "control.db"), { readOnly: true });
  try { await backup(source, join(dir, name + ".db")); }
  finally { source.close(); }
}

async function bigQuery(db: D1Database) {
  const f = await installedDelegationFixture(db);
  const job = await f.seedAmbiguousDelegation(async () => {});
  const owner = { tenantId: "t", principalId: "google:operator", db };
  const audience = "test-gateway";
  const { intentId } = job;
  async function capture(kind: "cancellation" | "settled", id: number): Promise<Capture> {
    const bundle = kind === "cancellation" ? await exportCancellationEvidence(owner, audience, intentId)
      : await exportSettledEvidence(owner, intentId, audience);
    if (!bundle) throw new Error("Missing " + kind + " export");
    const pair = await captureResponses(dir, db, { kind, tenant: "t", resource: intentId, id });
    expect(pair.status).toBe(200);
    return { command: "verify-" + kind + "-evidence", scope: ["t", intentId, audience], ...pair, ...bundle };
  }
  expect(await requestDelegatedCancellation(owner, audience, intentId)).toMatchObject({ state: "requested" });
  const request = await capture("cancellation", 46);
  await checkpoint("before-settlement");
  await settleEvidenceFixture({ ...f, ...job, owner, audience }, "stopped", 12);
  return { request, final: await capture("settled", 47) };
}

async function postgres(db: D1Database, attemptId?: string): Promise<Capture> {
  const pair = await captureResponses(dir, db, { kind: attemptId ? "denial" : "read",
    tenant: "tenant-a", resource: attemptId ?? "request", id: "47" });
  expect(pair.status).toBe(200);
  if (attemptId) {
    const bundle = await exportPostgresDenialEvidence(pgAccess(db, "owner"), attemptId);
    return { command: "verify-postgresql-denial", scope: ["tenant-a", attemptId], ...pair, ...bundle };
  }
  const bundle = await exportPostgresEvidence(pgAccess(db, "owner"), "request");
  return { command: "verify-postgresql-evidence", scope: ["tenant-a", "request", "intent"], ...pair, ...bundle };
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "odap-responses-"));
  recipient = join(dir, "offline");
  await mkdir(recipient);
  await exec(process.execPath, [resolve("scripts/build-evidence-verifier.mjs")], { cwd: dir });
  await copyFile(join(dir, "dist/evidence-verifier", tool), join(recipient, tool));
  const file = join(dir, "control.db");
  initializePostgresLocalFixture(file);
  const store = openPostgresSqliteControl(file);
  try {
    const db = store.db;
    ({ request: cancellation, final: settled } = await bigQuery(db));
    expect(JSON.parse(cancellation.json).actionDigest).toBe(digest);
    const { row } = await preparePostgresRevenue(db);
    await pgRun(db, "INSERT INTO control_memberships VALUES('tenant-b','google:operator','owner',1)");
    await expect(requestPostgresRead(pgAccess(db), { requestId: "refused", releaseId: "absent",
      action: { profile: "odap.metric-read.v1", ...action } })).rejects.toThrow();
    const attempt = await db.prepare("SELECT attempt_id FROM missing_release_denials WHERE tenant_id='tenant-a'").first<string>("attempt_id");
    if (!attempt) throw new Error("Expected missing-release denial");
    denied = await postgres(db, attempt);
    expect(JSON.parse(denied.json).denial.actionDigest).toBe(digest);
    expect(await claimPostgresRead(pgAccess(db), row, "intent")).toBe(true);
    pending = await postgres(db);
    expect(await cancelPostgresRead(pgAccess(db), "request")).toMatchObject({ cancellationConfirmed: false });
    requested = await postgres(db);
    await checkpoint("before-observation");
    expect(await observePostgresRead(pgAccess(db), "request", "intent", "succeeded")).toBe(true);
    terminal = await postgres(db);
    for (const capture of [settled, pending, requested, terminal]) expect(JSON.parse(capture.json).contract.actionDigest).toBe(digest);
  } finally { store.close(); }
}, 30000);
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

const kinds = ["settled", "cancellation", "read", "denial"] as const;
type Kind = typeof kinds[number];

function expectDenied(kind: Kind, id: Capture["id"], status: number, rest: string, mcp: string) {
  const delegated = kind === "settled" || kind === "cancellation";
  const error = { ok: false, code: delegated ? "tenant_access_denied" : "postgresql_operation_unavailable" };
  expect(status).toBe(delegated ? 403 : 409);
  expect(JSON.parse(rest)).toEqual(error);
  expect(JSON.parse(mcp)).toEqual({ jsonrpc: "2.0", id, result: {
    isError: true, content: [{ type: "text", text: delegated ? JSON.stringify(error)
      : "PostgreSQL operation unavailable; inspect the request before retrying." }]
  } });
}

it.each(kinds)(
  "both clients with the same owner role in another tenant receive no %s export", async kind => {
    const store = openPostgresSqliteControl(join(dir, "control.db"));
    try {
      const source = { settled, cancellation, read: terminal, denial: denied }[kind];
      const pair = await captureResponses(dir, store.db, {
        kind, resource: source.scope[1], tenant: "tenant-b", id: source.id
      });
      expectDenied(kind, source.id, pair.status, pair.rest, pair.mcp);
    } finally { store.close(); }
  }, 25000);

async function save(value: string) {
  const id = crypto.randomUUID();
  await writeFile(join(recipient, id), value);
  return id;
}

async function check(c: Capture, linked?: Capture) {
  const args = [tool, c.command, "--compare-responses", await save(c.rest), await save(c.mcp),
    JSON.stringify(c.id), ...c.scope, await save(c.digest + "\n")];
  if (linked && c.command === "verify-cancellation-evidence") {
    args.push("--settled-responses", await save(linked.rest), await save(linked.mcp), JSON.stringify(linked.id), await save(linked.digest));
  } else if (linked) args.push("--previous", await save(linked.json), await save(linked.digest));
  return invoke(args);
}

async function history(rest: Capture, mcp: Capture, order: "rest-then-mcp" | "mcp-then-rest") {
  return invoke([tool, "verify-postgresql-evidence", "--response-history", order,
    await save(rest.rest), await save(rest.digest), await save(mcp.mcp), await save(mcp.digest),
    JSON.stringify(mcp.id), ...rest.scope]);
}

function runVerifier(args: string[]) {
  return exec(process.execPath, [
    "--permission", "--allow-fs-read=" + recipient, "--no-global-search-paths", ...args
  ], { cwd: recipient, env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot }, timeout: 10000 });
}

async function invoke(args: string[]) {
  const { stdout, stderr } = await runVerifier(args);
  expect(stderr).toBe("");
  return JSON.parse(stdout);
}

const refusal = { code: 1, signal: null, stdout: "", stderr: "Unreadable or invalid evidence input\n" };
const matched = { consistent: true, matchingExportBytes: true, transportAuthenticated: false, issuerAuthenticated: false };

async function copiedStore(name: string) {
  const file = join(dir, name + ".db");
  await copyFile(join(dir, "control.db"), file);
  return openPostgresSqliteControl(file);
}

describe.each(kinds)("%s access changes between client reads", kind => {
  it.each(["inactive", "reader"])("rechecks %s membership and preserves the pinned history", async state => {
    const source = { settled, cancellation, read: terminal, denial: denied }[kind];
    const [tenant, resource] = source.scope;
    const target = { kind, tenant, resource, id: source.id };
    const principal = kind === "settled" || kind === "cancellation" ? "google:operator" : "google:owner";
    const store = await copiedStore(kind + "-" + state);
    async function membership(active: number, role: string) {
      const result = await pgRun(store.db,
        "UPDATE control_memberships SET active=?, role=? WHERE tenant_id=? AND principal_id=?",
        [active, role, tenant, principal]);
      expect(result.meta?.changes).toBe(1);
    }
    try {
      const withdrawn = await captureResponses(dir, store.db, target, {
        betweenClients: () => state === "inactive" ? membership(0, "owner") : membership(1, "reader")
      });
      expect(withdrawn.status).toBe(200);
      expect(withdrawn.rest).toBe(source.rest);
      await expect(check({ ...source, ...withdrawn })).rejects.toMatchObject(refusal);
      // Offline consistency of a previously retained pair does not grant another read.
      expect(await check(source)).toMatchObject({ ...matched, digest: source.digest });

      const restored = await captureResponses(dir, store.db, target, { betweenClients: () => membership(1, "owner") });
      if (state === "inactive" && (kind === "read" || kind === "denial")) {
        const error = { ok: false, code: "tenant_access_denied" };
        expect(restored.status).toBe(403);
        expect(JSON.parse(restored.rest)).toEqual(error);
        expect(JSON.parse(withdrawn.mcp)).toEqual(error);
      } else {
        expectDenied(kind, source.id, restored.status, restored.rest, withdrawn.mcp);
      }
      expect(restored.mcp).toBe(source.mcp);
      await expect(check({ ...source, ...restored })).rejects.toMatchObject(refusal);

      const fresh = await captureResponses(dir, store.db, target);
      expect(fresh.status).toBe(200);
      expect(await check({ ...source, ...fresh })).toMatchObject({ ...matched, digest: source.digest });
    } finally { store.close(); }
  }, 30000);
});

describe.each(kinds)("%s historical attribution", kind => {
  it.each(["original", "alternate"])("checks the %s exporter after requester departure", async exporter => {
    const source = { settled, cancellation, read: terminal, denial: denied }[kind];
    const [tenant, resource] = source.scope;
    const target = { kind, tenant, resource, id: source.id };
    const alternateOwner = exporter === "alternate";
    const delegated = kind === "settled" || kind === "cancellation";
    const store = await copiedStore(kind + "-" + exporter);
    const { db } = store;
    async function deactivate(principal: string) {
      const result = await pgRun(db,
        "UPDATE control_memberships SET active=0 WHERE tenant_id=? AND principal_id=? AND active=1",
        [tenant, principal]);
      expect(result.meta?.changes).toBe(1);
    }
    try {
      await deactivate("google:reader");
      if (alternateOwner && delegated) {
        await pgRun(db, "INSERT INTO control_memberships VALUES('t','google:other-owner','owner',1)");
      }
      if (alternateOwner) {
        expect(await db.prepare("SELECT role, active FROM control_memberships WHERE tenant_id=? AND principal_id=?")
          .bind(tenant, "google:other-owner").first()).toEqual({ role: "owner", active: 1 });
      }
      // The alternate reads on both sides of the original exporter's departure.
      // In particular, a second tenant owner never inherits a source binding.
      const pair = await captureResponses(dir, db, target, {
        alternateOwner,
        betweenClients: alternateOwner ? () => deactivate(delegated ? "google:operator" : "google:owner") : undefined
      });
      if (alternateOwner && kind === "read") {
        expectDenied(kind, source.id, pair.status, pair.rest, pair.mcp);
        await expect(check({ ...source, ...pair })).rejects.toMatchObject(refusal);
        return;
      }
      expect(pair.status).toBe(200);
      expect(pair.rest).toBe(source.rest);
      expect(pair.mcp).toBe(source.mcp);
      expect(await check({ ...source, ...pair })).toMatchObject({ ...matched, digest: source.digest });
      expect(JSON.parse(source.json)).toMatchObject({
        settled: { intent: { principalId: "google:reader" }, job: { claimedBy: "google:operator" } },
        cancellation: { claim: { claimedBy: "google:operator" }, request: { requestedBy: "google:operator" } },
        read: { claim: { principalId: "google:reader" }, cancellation: { requestedBy: "google:reader" } },
        denial: { denial: { principalId: "google:reader" }, creationEvent: { actor: "google:reader" } }
      }[kind]);
    } finally { store.close(); }
  }, 30000);
});

type Client = "rest" | "mcp";

async function interrupted(c: Capture, lost: Client) {
  // Both transports completed. Only a prefix made it into the recipient's archive.
  const prefix = c[lost].slice(0, Math.floor(c[lost].length / 2));
  const rest = await save(lost === "rest" ? prefix : c.rest);
  const mcp = await save(lost === "mcp" ? prefix : c.mcp);
  const partial = { ...c, rest: await readFile(join(recipient, rest), "utf8"),
    mcp: await readFile(join(recipient, mcp), "utf8") };
  await expect(check(partial)).rejects.toMatchObject(refusal);
  return partial;
}

async function reread(c: Capture, kind: Exclude<Kind, "denial">, client: Client, final: boolean) {
  const file = final ? "control" : kind === "read" ? "before-observation" : "before-settlement";
  const store = openPostgresSqliteControl(join(dir, file + ".db"));
  const { db } = store;
  const [tenant, resource] = c.scope;
  const counts = () => db.prepare(kind === "read"
    ? `SELECT (SELECT count(*) FROM postgresql_read_claims) claims,
        (SELECT count(*) FROM postgresql_cancellation_requests) requests,
        (SELECT count(*) FROM postgresql_read_observations) outcomes,
        (SELECT count(*) FROM evidence_receipts) receipts`
    : `SELECT (SELECT count(*) FROM dispatch_claims) claims,
        (SELECT count(*) FROM bigquery_cancellation_requests) requests,
        (SELECT count(*) FROM cost_settlements) outcomes,
        (SELECT count(*) FROM evidence_receipts) receipts, spent_units spent
        FROM control_budgets WHERE tenant_id='t' AND id='b'`).first();
  try {
    const before = await counts();
    expect(before).toMatchObject({ claims: 1, requests: 1, outcomes: Number(final) });
    if (kind !== "read") expect(before).toMatchObject({ spent: final ? 12 : 0 });
    const body = await recaptureResponse(dir, db, { kind, tenant, resource, id: c.id }, client);
    expect(await counts()).toEqual(before);
    return { ...c, [client]: body };
  } finally { store.close(); }
}

describe.each(["rest", "mcp"] as const)("%s archive interruption", lost => {
  it.each(["request", "settlement"])("recovers only the missing BigQuery %s response", async stage => {
    const final = stage === "settlement";
    const source = final ? settled : cancellation;
    const partial = await interrupted(source, lost);
    if (final) await expect(check(cancellation, partial)).rejects.toMatchObject(refusal);
    const recovered = await reread(partial, final ? "settled" : "cancellation", lost, final);
    expect(recovered[lost]).toBe(source[lost]);
    if (final) {
      expect(await check(cancellation, recovered)).toEqual({ ...matched, matchingSettlementBytes: true,
        scope: "recorded-request-and-settlement-only", requestDigest: cancellation.digest,
        settlementDigest: settled.digest, recordedOutcome: "cancelled", actualMicroUsd: 12, cancellationConfirmed: false });
    } else {
      expect(await check(recovered)).toEqual({ ...matched, scope: "recorded-request-only",
        cancellationConfirmed: false, digest: cancellation.digest });
    }
  }, 25000);

  it.each(["request", "outcome"])("recovers only the missing PostgreSQL %s response", async stage => {
    const final = stage === "outcome";
    const source = final ? terminal : requested;
    const recovered = await reread(await interrupted(source, lost), "read", lost, final);
    expect(recovered[lost]).toBe(source[lost]);
    expect(await check(recovered, final ? requested : pending)).toMatchObject({
      ...matched, history: "extended", digest: source.digest, state: final ? "succeeded" : "observation-required",
      cancellationConfirmed: false, monetaryCost: "unpriced"
    });
  }, 25000);

  it("keeps a later PostgreSQL outcome separate from the retained pending response", async () => {
    const partial = await interrupted(requested, lost);
    const mixed = await reread(partial, "read", lost, true);
    expect(mixed[lost]).toBe(terminal[lost]);
    await expect(check(mixed)).rejects.toMatchObject(refusal);
    const later = { ...terminal, rest: mixed.rest, mcp: mixed.mcp };
    await expect(check(later)).rejects.toMatchObject(refusal);
    const ordered = lost === "rest" ? await history(later, partial, "mcp-then-rest")
      : await history(partial, later, "rest-then-mcp");
    expect(ordered).toMatchObject({ history: "extended", matchingExportBytes: false,
      previousDigest: requested.digest, digest: terminal.digest, previousState: "observation-required",
      state: "succeeded", cancellationConfirmed: false, monetaryCost: "unpriced" });
    const fresh = await reread(later, "read", lost === "rest" ? "mcp" : "rest", true);
    expect(await check(fresh, requested)).toMatchObject({ ...matched, history: "extended",
      previousDigest: requested.digest, digest: terminal.digest, state: "succeeded" });
  }, 25000);
});

describe.each(["rest", "mcp"] as const)("%s transfer interruption", client => {
  it.each([
    ["settled", "body"], ["settled", "ending"], ["read", "body"], ["read", "ending"]
  ] as const)("discards an incomplete %s %s and accepts a fresh export", async (kind, at) => {
    const source = kind === "settled" ? settled : terminal;
    const [tenant, resource] = source.scope;
    const store = openPostgresSqliteControl(join(dir, "control.db"));
    try {
      const transport = await interruptResponse(dir, store.db, { kind, tenant, resource, id: source.id }, client, at);
      expect(transport).toBe(client === "rest" ? "http" : kind === "settled" ? "stdio" : at === "ending" ? "sse" : "http");
    } finally { store.close(); }
    const recovered = await reread({ ...source, [client]: "" }, kind, client, true);
    expect(recovered[client]).toBe(source[client]);
    expect(await check(recovered)).toMatchObject({ ...matched, digest: source.digest });
  }, 25000);
});

async function replaceExport(c: Capture, value: unknown): Promise<Capture> {
  const json = canonicalControlJson(value), pin = await sha256Text(json);
  const rest = JSON.parse(c.rest), rpc = JSON.parse(c.mcp);
  const content = JSON.parse(rpc.result.content[0].text);
  Object.assign(rest.evidence ?? rest.result, { json, digest: pin });
  Object.assign(content.evidence ?? content, { json, digest: pin });
  rpc.result.content[0].text = JSON.stringify(content);
  return { ...c, rest: JSON.stringify(rest), mcp: JSON.stringify(rpc), json, digest: pin };
}

describe.each(["BigQuery", "PostgreSQL"])("%s paired response verifier", platform => {
  const capture = () => platform === "BigQuery" ? settled : terminal;
  it("checks both local handler outputs against a separately retained digest", async () => {
    const c = capture();
    expect(await check(c)).toMatchObject({ ...matched, digest: c.digest, ...(c === settled
      ? { outcome: "cancelled", actualMicroUsd: 12 } : { state: "succeeded", monetaryCost: "unpriced" }) });
  });
  it("requires the exact typed JSON-RPC ID", async () => {
    const c = capture();
    await expect(check({ ...c, id: typeof c.id === "number" ? String(c.id) : Number(c.id) })).rejects.toMatchObject(refusal);
  });
  it("does not accept a tool error or an extra text block", async () => {
    const c = capture(), rpc = JSON.parse(c.mcp);
    rpc.result.isError = true;
    await expect(check({ ...c, mcp: JSON.stringify(rpc) })).rejects.toMatchObject(refusal);
    rpc.result.isError = false;
    rpc.result.content.push({ type: "text", text: "private-test-marker" });
    await expect(check({ ...c, mcp: JSON.stringify(rpc) })).rejects.toMatchObject(refusal);
  });
  it("rejects duplicate response keys and an unsuccessful REST envelope", async () => {
    const c = capture();
    await expect(check({ ...c, rest: '{"ok":false,' + c.rest.slice(1) })).rejects.toMatchObject(refusal);
    await expect(check({ ...c, rest: JSON.stringify({ ...JSON.parse(c.rest), ok: false }) })).rejects.toMatchObject(refusal);
  });
  it("rejects a different retained pin", async () => {
    await expect(check({ ...capture(), digest: "sha256:" + "0".repeat(64) })).rejects.toMatchObject({
      ...refusal, stderr: "Evidence checksum mismatch\n"
    });
  });
  it("requires both the bytes and the advertised digest to match", async () => {
    const c = capture(), rpc = JSON.parse(c.mcp);
    for (const change of [{ digest: "sha256:" + "f".repeat(64) }, { json: c.json + " " }]) {
      const content = JSON.parse(JSON.parse(c.mcp).result.content[0].text);
      Object.assign(content.evidence ?? content, change);
      rpc.result.content[0].text = JSON.stringify(content);
      await expect(check({ ...c, mcp: JSON.stringify(rpc) })).rejects.toMatchObject(refusal);
    }
  });
  it("validates the receipt links even when both responses and their pin agree", async () => {
    const c = capture(), value = JSON.parse(c.json);
    value.contract.semanticReleaseId = "wrong-release";
    await expect(check(await replaceExport(c, value))).rejects.toMatchObject(refusal);
  });
});

it("checks the delegated audience and does not accept a claimed execution permission", async () => {
  const rest = JSON.parse(settled.rest);
  rest.evidence.executionAuthorized = true;
  await expect(check({ ...settled, rest: JSON.stringify(rest) })).rejects.toMatchObject(refusal);
  await expect(check({ ...settled, scope: [...settled.scope.slice(0, 2), "peer"] })).rejects.toMatchObject(refusal);
});

it("rejects different snapshots, but accepts a matched extension and rejects rollback", async () => {
  expect(await check(pending)).toMatchObject({ ...matched, state: "observation-required" });
  expect(await check(requested, pending)).toMatchObject({ ...matched, state: "observation-required",
    history: "extended", previousDigest: pending.digest, digest: requested.digest, cancellationConfirmed: false });
  await expect(check({ ...pending, mcp: terminal.mcp })).rejects.toMatchObject(refusal);
  expect(await check(terminal, pending)).toMatchObject({ ...matched, history: "extended", previousDigest: pending.digest });
  await expect(check(pending, terminal)).rejects.toMatchObject({ ...refusal, stderr: "Evidence history mismatch\n" });
});

it("checks the expected PostgreSQL request ID, not just the transport correlation ID", async () => {
  await expect(check({ ...terminal, scope: ["tenant-a", "other", "intent"] })).rejects.toMatchObject({
    ...refusal, stderr: "Evidence scope mismatch\n"
  });
});

describe("ordered PostgreSQL captures", () => {
  const extended = { consistent: true, history: "extended", matchingExportBytes: false,
    scope: "ordered-response-history-only", transportAuthenticated: false, captureOrderVerified: false,
    authorizationGranted: false, issuerAuthenticated: false, providerVerified: false,
    cancellationConfirmed: false, monetaryCost: "unpriced" };
  const mismatch = { ...refusal, stderr: "Evidence history mismatch\n" };
  const checksum = { ...refusal, stderr: "Evidence checksum mismatch\n" };

  it("follows REST to MCP to REST even when a request adds a receipt without changing state", async () => {
    expect(await history(pending, requested, "rest-then-mcp")).toMatchObject({ ...extended,
      suppliedOrder: "rest-then-mcp", previousDigest: pending.digest, digest: requested.digest,
      previousState: "observation-required", state: "observation-required" });
    expect(await history(terminal, requested, "mcp-then-rest")).toMatchObject({ ...extended,
      suppliedOrder: "mcp-then-rest", previousDigest: requested.digest, digest: terminal.digest,
      previousState: "observation-required", state: "succeeded" });
    await expect(check({ ...pending, mcp: requested.mcp })).rejects.toMatchObject(refusal);
  });

  it("never guesses the opposite order on a rollback", async () => {
    await expect(history(pending, requested, "mcp-then-rest")).rejects.toMatchObject(mismatch);
    await expect(history(terminal, requested, "rest-then-mcp")).rejects.toMatchObject(mismatch);
  });

  it("explains the supplied order without treating changed bytes as a failed history", async () => {
    const args = [tool, terminal.command, "--explain", "--response-history", "mcp-then-rest",
      await save(terminal.rest), await save(terminal.digest), await save(requested.mcp), await save(requested.digest),
      JSON.stringify(requested.id), ...terminal.scope];
    const result = await runVerifier(args);
    expect(JSON.parse(result.stdout)).toMatchObject(extended);
    expect(result.stderr).toContain("observation-required -> succeeded");
    expect(result.stderr).toContain("History: extended");
    expect(result.stderr).toContain("export bytes differ");
    expect(result.stderr).toContain("mcp-then-rest (supplied, not verified)");
    args[4] = "rest-then-mcp";
    await expect(runVerifier(args)).rejects.toMatchObject(mismatch);
  });

  it("distinguishes byte equality from an unchanged receipt set", async () => {
    expect(await history(terminal, terminal, "mcp-then-rest")).toMatchObject({
      history: "unchanged", matchingExportBytes: true, previousDigest: terminal.digest, digest: terminal.digest });
    const value = JSON.parse(terminal.json);
    value.receipts.reverse();
    const reordered = await replaceExport(terminal, value);
    expect(await history(terminal, reordered, "rest-then-mcp")).toMatchObject({
      history: "unchanged", matchingExportBytes: false, previousDigest: terminal.digest, digest: reordered.digest });
    await expect(check({ ...terminal, mcp: reordered.mcp })).rejects.toMatchObject(refusal);
  });

  it("checks each pin against the wrapper and recomputes each inner checksum", async () => {
    await expect(history({ ...pending, digest: terminal.digest }, terminal, "rest-then-mcp")).rejects.toMatchObject(checksum);
    await expect(history(pending, { ...terminal, digest: pending.digest }, "rest-then-mcp")).rejects.toMatchObject(checksum);
    const rest = JSON.parse(pending.rest), rpc = JSON.parse(terminal.mcp);
    rest.result.json = requested.json;
    await expect(history({ ...pending, rest: JSON.stringify(rest) }, terminal, "rest-then-mcp")).rejects.toMatchObject(checksum);
    rpc.result.content[0].text = JSON.stringify({ json: requested.json, digest: terminal.digest });
    await expect(history(pending, { ...terminal, mcp: JSON.stringify(rpc) }, "rest-then-mcp")).rejects.toMatchObject(checksum);
  });

  it("requires the typed RPC ID and the same verified scope on each side", async () => {
    await expect(history(pending, { ...terminal, id: Number(terminal.id) }, "rest-then-mcp")).rejects.toMatchObject(refusal);
    const scopeError = { ...refusal, stderr: "Evidence scope mismatch\n" };
    await expect(history({ ...pending, scope: ["tenant-b", "request", "intent"] }, terminal, "rest-then-mcp"))
      .rejects.toMatchObject(scopeError);
    const value = JSON.parse(terminal.json);
    value.requestId = "another";
    await expect(history(pending, await replaceExport(terminal, value), "rest-then-mcp")).rejects.toMatchObject(scopeError);
  });

  it("rejects independently consistent but divergent source records in either order", async () => {
    const value = JSON.parse(terminal.json);
    value.source.connectionDigest = "sha256:" + "e".repeat(64);
    const other = await replaceExport(terminal, value);
    expect(await check(other)).toMatchObject(matched);
    await expect(history(terminal, other, "rest-then-mcp")).rejects.toMatchObject(mismatch);
    await expect(history(terminal, other, "mcp-then-rest")).rejects.toMatchObject(mismatch);
  });
});

describe("pinned PostgreSQL response series", () => {
  const mismatch = { ...refusal, stderr: "Evidence history mismatch\n" };
  const checksum = { ...refusal, stderr: "Evidence checksum mismatch\n" };
  async function series(items: Capture[], first: "rest" | "mcp" = "rest") {
    const rows = items.map(({ digest, id }, index) => (index % 2 === 0) === (first === "rest")
      ? { transport: "rest" as const, digest } : { transport: "mcp" as const, id, digest });
    const manifest = JSON.stringify(rows) + "\n";
    const files = await Promise.all(rows.map((row, i) => save(items[i][row.transport])));
    const pin = await sha256Text(manifest);
    const args = [tool, terminal.command, "--response-series", await save(manifest), await save(pin), ...terminal.scope, ...files];
    return { rows, manifest, pin, args };
  }

  it("checks both extensions even when cancellation leaves the state pending", async () => {
    const { args, pin } = await series([pending, requested, terminal]);
    const report = await invoke(args);
    expect(report).toMatchObject({ ...matched, matchingExportBytes: false, seriesDigest: pin,
      history: "extended", extensions: 2, scope: "ordered-response-series-only", digest: terminal.digest,
      state: "succeeded", monetaryCost: "unpriced", cancellationConfirmed: false, authorizationGranted: false,
      captureOrderVerified: false, archiveCompletenessVerified: false, providerVerified: false });
    expect(report.captures).toEqual([
      { transport: "rest", digest: pending.digest, state: "observation-required", change: "initial" },
      { transport: "mcp", digest: requested.digest, state: "observation-required", change: "extended" },
      { transport: "rest", digest: terminal.digest, state: "succeeded", change: "extended" },
    ]);
  });

  it("explains an unchanged series without printing identifiers or paths", async () => {
    const { args } = await series([pending, pending, pending], "mcp");
    args.splice(2, 0, "--explain");
    const { stdout, stderr } = await runVerifier(args);
    expect(JSON.parse(stdout)).toMatchObject({ ...matched, history: "unchanged", extensions: 0 });
    expect(stderr).toContain("Captures: 3; extensions: 0");
    expect(stderr).toContain("Do not retry");
    expect(stderr).toContain("archive completeness not verified");
    expect(stderr).not.toMatch(/tenant-a|sha256:|pg-pending|[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it("does not confuse receipt reordering in the middle with identical bytes", async () => {
    const value = JSON.parse(terminal.json);
    value.receipts.reverse();
    const other = await replaceExport(terminal, value);
    const { args } = await series([terminal, other, terminal]);
    expect(await invoke(args)).toMatchObject({ history: "unchanged", extensions: 0, matchingExportBytes: false });
  });

  it("rejects a temporary rollback even when the endpoints extend cleanly", async () => {
    const { args } = await series([pending, requested, pending, terminal]);
    args.splice(2, 0, "--explain");
    await expect(runVerifier(args)).rejects.toMatchObject(mismatch);
  });

  it("rejects a separately valid middle fork and a final regression", async () => {
    const value = JSON.parse(requested.json);
    value.source.connectionDigest = "sha256:" + "e".repeat(64);
    const fork = await replaceExport(requested, value);
    expect(await check(fork)).toMatchObject(matched);
    await expect(invoke((await series([pending, fork, terminal])).args)).rejects.toMatchObject(mismatch);
    await expect(invoke((await series([pending, terminal, requested])).args)).rejects.toMatchObject(mismatch);
  });

  it("checks the separately retained list digest including the line ending", async () => {
    const { args, manifest } = await series([pending, requested, terminal]);
    args[3] = await save(manifest.trimEnd());
    await expect(invoke(args)).rejects.toMatchObject(checksum);
    args[4] = await save("bad pin");
    await expect(invoke(args)).rejects.toMatchObject({ ...refusal, stderr: "Invalid pin\n" });
  });

  it("requires each listed file in order with the exact typed RPC id", async () => {
    const { args } = await series([pending, requested, terminal, terminal]);
    await expect(invoke(args.slice(0, -1))).rejects.toMatchObject(refusal);
    [args[8], args[10]] = [args[10], args[8]];
    await expect(invoke(args)).rejects.toMatchObject(checksum);
    const wrong = await series([pending, { ...requested, id: Number(requested.id) }, terminal]);
    await expect(invoke(wrong.args)).rejects.toMatchObject(refusal);
  });

  it("recomputes the inner digest and scope of every capture", async () => {
    const rpc = JSON.parse(requested.mcp);
    rpc.result.content[0].text = JSON.stringify({ digest: requested.digest, json: pending.json });
    const bad = await series([pending, { ...requested, mcp: JSON.stringify(rpc) }, terminal]);
    await expect(invoke(bad.args)).rejects.toMatchObject(checksum);
    const value = JSON.parse(requested.json);
    value.requestId = "other";
    const wrong = await series([pending, await replaceExport(requested, value), terminal]);
    await expect(invoke(wrong.args)).rejects.toMatchObject({ ...refusal, stderr: "Evidence scope mismatch\n" });
  });

  it("rejects duplicate keys, extra fields and single-transport lists under their own pins", async () => {
    const { args, rows, manifest } = await series([pending, requested, terminal]);
    for (const text of [manifest.replace('{"transport"', '{"transport":"rest","transport"'),
      JSON.stringify([{ ...rows[0], path: "unused" }, ...rows.slice(1)]),
      JSON.stringify(rows.map(({ digest }) => ({ transport: "rest", digest })))]) {
      args[3] = await save(text);
      args[4] = await save(await sha256Text(text));
      await expect(invoke(args)).rejects.toMatchObject(refusal);
    }
  });

  it("accepts 32 captures but refuses shorter than three or longer than 32", async () => {
    const { args } = await series(Array(32).fill(pending));
    expect((await invoke(args)).captures).toHaveLength(32);
    for (const wrong of [args.slice(0, 10), [...args, args[8]]]) {
      await expect(invoke(wrong)).rejects.toMatchObject({ code: 2, signal: null, stdout: "" });
    }
  });

  describe("retained PostgreSQL series", () => {
    async function compare(current: string[], earlier: unknown, ending = "\r\n") {
      const text = JSON.stringify(earlier) + ending;
      const pin = await sha256Text(text);
      const args = [tool, terminal.command, "--series-history", current[3], current[4],
        await save(text), await save(pin), ...current.slice(5)];
      return { args, pin };
    }

    it("distinguishes appended captures from new receipts and explains without identifiers", async () => {
      const { args: current, rows, pin: seriesDigest } = await series([pending, requested, terminal, terminal, terminal]);
      const { args, pin } = await compare(current, rows.slice(0, 3));
      const report = await invoke(args);
      expect(report).toMatchObject({ seriesDigest, extensions: 2, history: "extended",
        seriesContinuity: { previousSeriesDigest: pin, retainedCaptures: 3, appendedCaptures: 2 },
        transportAuthenticated: false, archiveCompletenessVerified: false, captureOrderVerified: false });
      expect(report.captures).toHaveLength(5);
      expect((await invoke(current)).seriesContinuity).toBeUndefined();
      args.splice(2, 0, "--explain");
      const { stdout, stderr } = await runVerifier(args);
      expect(JSON.parse(stdout)).toEqual(report);
      expect(stderr).toContain("Earlier list: 3 captures retained; 2 appended.");
      expect(stderr).not.toMatch(/tenant-a|sha256:|pg-pending|[0-9a-f]{8}-[0-9a-f]{4}/);
    });

    it("accepts equal entries under separate byte pins including different field order", async () => {
      const { args, rows, pin } = await series([pending, pending, pending], "mcp");
      const earlier = rows.map(({ digest, ...entry }) => ({ digest, ...entry }));
      const retained = await compare(args, earlier);
      expect(retained.pin).not.toBe(pin);
      expect(await invoke(retained.args)).toMatchObject({ history: "unchanged", seriesDigest: pin,
        seriesContinuity: { previousSeriesDigest: retained.pin, retainedCaptures: 3, appendedCaptures: 0 } });
    });

    it("rejects truncation and a dropped middle capture even with valid endpoints", async () => {
      const old = await series([pending, requested, terminal, terminal]);
      const shorter = await series([pending, requested, terminal]);
      const replaced = await series([pending, terminal, terminal, terminal]);
      for (const current of [shorter, replaced]) {
        await invoke(current.args);
        await expect(invoke((await compare(current.args, old.rows)).args)).rejects.toMatchObject(mismatch);
      }
    });

    it("preserves transport, typed MCP id and position even when every export is identical", async () => {
      const { args, rows } = await series([terminal, terminal, terminal, terminal]);
      for (const earlier of [[rows[1], rows[0], rows[2]], [rows[0], { ...rows[1], id: 47 }, rows[2]],
        [rows[0], { ...rows[1], id: "48" }, rows[2]]]) {
        await expect(invoke((await compare(args, earlier)).args)).rejects.toMatchObject(mismatch);
      }
    });

    it("checks both independent pins and validates the old list even if its checksum matches", async () => {
      const { args, rows } = await series([pending, requested, terminal, terminal]);
      const retained = await compare(args, rows.slice(0, 3));
      for (const index of [4, 6]) {
        const wrong = [...retained.args];
        wrong[index] = await save("sha256:" + "0".repeat(64));
        await expect(invoke(wrong)).rejects.toMatchObject(checksum);
      }
      for (const bad of [rows.slice(0, 2), [{ ...rows[0], path: "unused" }, ...rows.slice(1)]]) {
        await expect(invoke((await compare(args, bad)).args)).rejects.toMatchObject(refusal);
      }
    });

    it("still verifies retained files, the boundary transition and the suffix before reporting", async () => {
      const good = await series([pending, requested, requested, terminal]);
      const { args } = await compare(good.args, good.rows.slice(0, 3));
      args[10] = args[12];
      await expect(invoke(args)).rejects.toMatchObject(checksum);
      for (const items of [[pending, requested, pending, terminal], [pending, requested, requested, pending],
        [pending, requested, requested, terminal, requested]]) {
        const current = await series(items);
        const retained = await compare(current.args, current.rows.slice(0, 3));
        retained.args.splice(2, 0, "--explain");
        await expect(runVerifier(retained.args)).rejects.toMatchObject(mismatch);
      }
    });
  });
});

describe("BigQuery cancellation request and optional settlement", () => {
  it("keeps a billed cancellation separate from confirmation by the provider", async () => {
    const { stderr } = await runVerifier([tool, cancellation.command, "--explain", "--compare-responses",
      await save(cancellation.rest), await save(cancellation.mcp), JSON.stringify(cancellation.id),
      ...cancellation.scope, await save(cancellation.digest), "--settled-responses",
      await save(settled.rest), await save(settled.mcp), JSON.stringify(settled.id), await save(settled.digest)]);
    expect(stderr).toContain("Cancellation requested, not confirmed");
    expect(stderr).toContain("Linked settlement: cancelled. SQL cost: 12 micro-USD.");
    expect(stderr).toContain("export bytes match. Settlement bytes also match. Transport not authenticated");
  });

  it("reports only a request unless both settlement responses are verified", async () => {
    expect(await check(cancellation)).toEqual({ ...matched, scope: "recorded-request-only",
      cancellationConfirmed: false, digest: cancellation.digest });
    expect(await check(cancellation, settled)).toEqual({ ...matched, matchingSettlementBytes: true,
      scope: "recorded-request-and-settlement-only", requestDigest: cancellation.digest,
      settlementDigest: settled.digest, recordedOutcome: "cancelled", actualMicroUsd: 12, cancellationConfirmed: false });
  });

  it("checks the second RPC ID and pin independently and never falls back to request-only success", async () => {
    await expect(check(cancellation, { ...settled, id: cancellation.id })).rejects.toMatchObject(refusal);
    await expect(check(cancellation, { ...settled, digest: cancellation.digest })).rejects.toMatchObject({
      ...refusal, stderr: "Evidence checksum mismatch\n"
    });
    await expect(check(cancellation, { ...settled, mcp: cancellation.mcp, id: cancellation.id })).rejects.toMatchObject(refusal);
  });

  it("rejects valid pairs for different dispatches even with the same job and action", async () => {
    const value = JSON.parse(cancellation.json);
    value.claim.claimedBy = "google:other";
    const other = await replaceExport(cancellation, value);
    expect(await check(other)).toMatchObject(matched);
    await expect(check(other, settled)).rejects.toMatchObject({ ...refusal, stderr: "Evidence scope mismatch\n" });
  });

  it.each([{ scope: "settled" }, { cancellationConfirmed: true }, { cancellationAuthorized: true }])(
    "rejects an overstated wrapper: %j", async change => {
      const rest = JSON.parse(cancellation.rest), rpc = JSON.parse(cancellation.mcp);
      Object.assign(rest.evidence, change);
      await expect(check({ ...cancellation, rest: JSON.stringify(rest) })).rejects.toMatchObject(refusal);
      rpc.result.content[0].text = JSON.stringify(rest);
      await expect(check({ ...cancellation, mcp: JSON.stringify(rpc) })).rejects.toMatchObject(refusal);
    });
});

describe("PostgreSQL pre-approval denial", () => {
  it("does not infer execution, action values or an approval", async () => {
    expect(await check(denied)).toEqual({ ...matched, digest: denied.digest, recordedDecision: "denied",
      authorizationGranted: false, executionVerified: false, actionValuesVerified: false });
  });

  it("binds the tenant and server-assigned attempt, not just the action digest", async () => {
    for (const scope of [["tenant-b", denied.scope[1]], ["tenant-a", "pg-missing-" + crypto.randomUUID()]]) {
      await expect(check({ ...denied, scope })).rejects.toMatchObject({ ...refusal, stderr: "Evidence scope mismatch\n" });
    }
  });

  it("cannot substitute an executed read or bind the denial to a contract even with fresh pins", async () => {
    await expect(check({ ...terminal, command: denied.command, scope: denied.scope })).rejects.toMatchObject(refusal);
    const value = JSON.parse(denied.json);
    value.receipt.contractId = JSON.parse(terminal.json).contract.id;
    expect(value.receipt.contractId).toEqual(expect.any(String));
    await expect(check(await replaceExport(denied, value))).rejects.toMatchObject(refusal);
  });
});
