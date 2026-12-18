import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresGateway } from "../integrations/postgresql/gateway";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { handleCoverageToolRequest } from "../lib/coverage-mcp";
import type { D1Database } from "../lib/d1";
import { claimPostgresRead, observePostgresRead } from "../lib/postgresql-control";
import { exportPostgresEvidence } from "../lib/postgresql-evidence-export";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import worker from "../worker";
import { digest, preparePostgresRevenue } from "./fixtures/claim-parity";
import { recoveryCookie, recoveryEnv } from "./fixtures/delegated-recovery-request-cases";
import { installedDelegationFixture } from "./fixtures/delegation";
import { pgAccess } from "./fixtures/postgresql-control";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";
import { evidenceRequest, settleEvidenceFixture } from "./fixtures/settled-evidence-request-cases";

const exec = promisify(execFile);
const tool = "odap-evidence.cjs";
let dir: string, recipient: string;
type Capture = { command: string; rest: string; mcp: string; scope: string[]; id: string | number; json: string; digest: string };
let settled: Capture, pending: Capture, terminal: Capture;

async function bigQuery(db: D1Database): Promise<Capture> {
  const f = await installedDelegationFixture(db);
  const job = await f.seedAmbiguousDelegation(async () => {});
  const owner = { tenantId: "t", principalId: "google:operator", db };
  const env = recoveryEnv(db), audience = env.ODAP_DELEGATION_AUDIENCE;
  await settleEvidenceFixture({ ...f, ...job, owner, audience }, "stopped", 12);
  const bundle = await exportSettledEvidence(owner, job.intentId, audience);
  if (!bundle) throw new Error("Expected settled export");
  const id = 47, request = evidenceRequest(await recoveryCookie(), job.intentId);
  const response = await worker.fetch(request, env, { waitUntil: () => undefined });
  expect(response.status).toBe(200);
  const reply = await handleCoverageToolRequest(request, env, { jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "odap_settled_evidence", arguments: { tenantId: "t", intentId: job.intentId } } });
  return { command: "verify-settled-evidence", rest: await response.text(), mcp: JSON.stringify(reply),
    scope: ["t", job.intentId, audience], id, ...bundle };
}

async function postgres(db: D1Database): Promise<Capture> {
  const origin = "https://gateway.test", id = "47";
  const host = createPostgresGateway({ origin, env: recoveryEnv(db), resolve: async () => { throw new Error("No provider"); } });
  const headers = { Origin: origin, Cookie: await recoveryCookie("owner"), "Content-Type": "application/json" };
  async function call(path: string, body: unknown) {
    const reply = await host(new Request(origin + "/postgresql/tenant-a/" + path, {
      method: "POST", headers, body: JSON.stringify(body)
    }));
    expect(reply.status).toBe(200);
    return reply.text();
  }
  const input = { requestId: "request" };
  const rest = await call("export-evidence", input);
  const mcp = await call("mcp", { jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "postgresql_export_evidence", arguments: input } });
  const bundle = await exportPostgresEvidence(pgAccess(db, "owner"), "request");
  return { command: "verify-postgresql-evidence", rest, mcp, id, scope: ["tenant-a", "request", "intent"], ...bundle };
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
    settled = await bigQuery(db);
    const { row } = await preparePostgresRevenue(db);
    expect(await claimPostgresRead(pgAccess(db), row, "intent")).toBe(true);
    pending = await postgres(db);
    expect(await observePostgresRead(pgAccess(db), "request", "intent", "succeeded")).toBe(true);
    terminal = await postgres(db);
    for (const capture of [settled, pending, terminal]) expect(JSON.parse(capture.json).contract.actionDigest).toBe(digest);
  } finally { store.close(); }
}, 30000);
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

async function check(c: Capture, previous?: Capture) {
  const save = async (value: string) => {
    const id = crypto.randomUUID();
    await writeFile(join(recipient, id), value);
    return id;
  };
  const args = [tool, c.command, "--compare-responses", await save(c.rest), await save(c.mcp),
    JSON.stringify(c.id), ...c.scope, await save(c.digest + "\n")];
  if (previous) args.push("--previous", await save(previous.json), await save(previous.digest));
  const { stdout, stderr } = await exec(process.execPath, [
    "--permission", "--allow-fs-read=" + recipient, "--no-global-search-paths", ...args
  ], { cwd: recipient, env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot }, timeout: 10000 });
  expect(stderr).toBe("");
  return JSON.parse(stdout);
}

const refusal = { code: 1, signal: null, stdout: "", stderr: "Unreadable or invalid evidence input\n" };
const matched = { consistent: true, matchingExportBytes: true, transportAuthenticated: false, issuerAuthenticated: false };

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
    const json = canonicalControlJson(value), pin = await sha256Text(json);
    const rest = JSON.parse(c.rest), rpc = JSON.parse(c.mcp);
    const content = JSON.parse(rpc.result.content[0].text);
    Object.assign(rest.evidence ?? rest.result, { json, digest: pin });
    Object.assign(content.evidence ?? content, { json, digest: pin });
    rpc.result.content[0].text = JSON.stringify(content);
    await expect(check({ ...c, rest: JSON.stringify(rest), mcp: JSON.stringify(rpc), digest: pin })).rejects.toMatchObject(refusal);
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
  await expect(check({ ...pending, mcp: terminal.mcp })).rejects.toMatchObject(refusal);
  expect(await check(terminal, pending)).toMatchObject({ ...matched, history: "extended", previousDigest: pending.digest });
  await expect(check(pending, terminal)).rejects.toMatchObject({ ...refusal, stderr: "Evidence history mismatch\n" });
});

it("checks the expected PostgreSQL request ID, not just the transport correlation ID", async () => {
  await expect(check({ ...terminal, scope: ["tenant-a", "other", "intent"] })).rejects.toMatchObject({
    ...refusal, stderr: "Evidence scope mismatch\n"
  });
});
