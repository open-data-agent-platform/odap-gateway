import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { exportCancellationEvidence } from "../lib/cancellation-evidence-export";
import type { D1Database } from "../lib/d1";
import { readDelegatedBilling, reconcileDelegatedBill } from "../lib/delegated-billing";
import { requestDelegatedCancellation } from "../lib/delegated-cancellation";
import { observeDelegatedClaim } from "../lib/delegated-job-recovery";
import { cancelPostgresRead, claimPostgresRead, observePostgresRead } from "../lib/postgresql-control";
import { exportPostgresEvidence } from "../lib/postgresql-evidence-export";
import { recordPostgresFailure } from "../lib/postgresql-terminal";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import { digest, preparePostgresRevenue } from "./fixtures/claim-parity";
import { installedDelegationFixture } from "./fixtures/delegation";
import { pgAccess } from "./fixtures/postgresql-control";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

const exec = promisify(execFile);
const tool = "odap-evidence.cjs";
let dir: string, recipient: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "odap-continuity-"));
  recipient = join(dir, "recipient");
  await mkdir(recipient);
  await exec(process.execPath, [resolve("scripts/build-evidence-verifier.mjs")], { cwd: dir });
  await copyFile(join(dir, "dist/evidence-verifier", tool), join(recipient, tool));
  initializePostgresLocalFixture(join(dir, "schema.db"));
}, 30000);
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

async function verify(...args: string[]) {
  const { stdout, stderr } = await exec(process.execPath, [
    "--permission", "--no-global-search-paths", "--allow-fs-read=" + recipient,
    "--import=data:text/javascript,delete%20globalThis.fetch%3Bdelete%20globalThis.WebSocket",
    tool, ...args,
  ], { cwd: recipient, env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot }, timeout: 10000 });
  expect(stderr).toBe("");
  return JSON.parse(stdout);
}

async function deliver(json: string, pin: string) {
  const file = crypto.randomUUID() + ".json";
  await writeFile(join(recipient, file), json);
  await writeFile(join(recipient, file + ".sha256"), pin);
  return { file, pin: file + ".sha256" };
}

async function ledger<T>(base: string, work: (db: D1Database) => Promise<T>) {
  const file = join(dir, crypto.randomUUID() + ".db");
  await copyFile(base, file);
  const store = openPostgresSqliteControl(file);
  try { return { file, result: await work(store.db) }; }
  finally { store.close(); } // Close the last WAL connection before copying the common history.
}

const conflict = { code: 1, signal: null, stdout: "", stderr: "Evidence history mismatch\n" };
const common = { consistent: true, issuerAuthenticated: false, cancellationConfirmed: false };
const owner = (db: D1Database) => ({ db, principalId: "google:operator", tenantId: "t" });
const audience = "test-gateway";

async function requestBigQuery(db: D1Database) {
  const f = await installedDelegationFixture(db);
  const job = await f.seedAmbiguousDelegation(async () => {});
  const { intentId } = job;
  expect(await requestDelegatedCancellation(owner(db), audience, intentId)).toMatchObject({ state: "requested" });
  expect(await readDelegatedBilling(owner(db), audience, intentId)).toEqual({ state: "pending-terminal" });
  const request = await exportCancellationEvidence(owner(db), audience, intentId);
  if (!request) throw new Error("Missing cancellation request");
  expect(JSON.parse(request.json).actionDigest).toBe(digest);
  const input = await deliver(request.json, request.digest);
  const command = ["verify-cancellation-evidence", input.file, "t", intentId, audience, input.pin];
  expect(await verify(...command)).toMatchObject({ ...common, scope: "recorded-request-only", digest: request.digest });
  return { job, request, command };
}

type Job = Awaited<ReturnType<typeof requestBigQuery>>;
async function finishBigQuery(db: D1Database, { job, command, request }: Job, outcome: "succeeded" | "cancelled", amount: number) {
  const { intentId, ref, tag, cap } = job;
  const access = owner(db);
  const observation = await observeDelegatedClaim(access, audience, intentId, async () => Response.json({
    jobReference: ref, configuration: { jobType: "QUERY", labels: { odap_action: tag }, query: { maximumBytesBilled: cap } },
    status: { state: "DONE", ...(outcome === "cancelled" && { errorResult: { reason: "stopped" } }) }
  }));
  expect(observation.observation.state).toBe(outcome);
  expect(await reconcileDelegatedBill(access, audience, intentId, async () => null)).toEqual({ state: "pending-bill" });
  expect(await exportSettledEvidence(access, intentId, audience)).toBeNull();
  await reconcileDelegatedBill(access, audience, intentId, async key => ({
    ...key, reference: "fixture:final", status: "final", unit: "micro-USD", amount
  }));
  expect(await exportCancellationEvidence(access, audience, intentId)).toEqual(request);
  const bundle = await exportSettledEvidence(access, intentId, audience);
  if (!bundle) throw new Error("Missing settled evidence");
  const sql = await deliver(bundle.json, bundle.digest);
  expect(await verify(...command, "--settled", sql.file, sql.pin)).toEqual({
    ...common, scope: "recorded-request-and-settlement-only", requestDigest: request.digest,
    settlementDigest: bundle.digest, recordedOutcome: outcome, actualMicroUsd: amount
  });
  const list = JSON.stringify([intentId, bundle.digest, audience]) + "\n";
  const inventory = await deliver(list, "sha256:" + createHash("sha256").update(list).digest("hex"));
  return { sql, inventory };
}

type Settlement = Awaited<ReturnType<typeof finishBigQuery>>;
function compareSql(current: Settlement, earlier: Settlement) {
  return verify("verify-settled-evidence", "--sql-history", current.inventory.pin, current.inventory.file,
    earlier.inventory.pin, earlier.inventory.file, "t", current.sql.file);
}

async function postgresSnapshot(db: D1Database) {
  const bundle = await exportPostgresEvidence(pgAccess(db, "owner"), "request");
  expect(JSON.parse(bundle.json).contract.actionDigest).toBe(digest);
  return { ...await deliver(bundle.json, bundle.digest), digest: bundle.digest };
}

type Snapshot = Awaited<ReturnType<typeof postgresSnapshot>>;
function comparePg(current: Snapshot, earlier?: Snapshot) {
  return verify("verify-postgresql-evidence", current.file, "tenant-a", "request", "intent", current.pin,
    ...(earlier ? ["--previous", earlier.file, earlier.pin] : []));
}

async function requestPostgres(db: D1Database) {
  const { row } = await preparePostgresRevenue(db);
  const access = pgAccess(db);
  expect(await claimPostgresRead(access, row, "intent")).toBe(true);
  expect(await cancelPostgresRead(access, "request")).toMatchObject({ cancellationConfirmed: false });
  const request = await postgresSnapshot(db);
  expect(await comparePg(request)).toMatchObject({ ...common, state: "observation-required", monetaryCost: "unpriced" });
  return { request, statement: row.statement_digest };
}

type PgClaim = Awaited<ReturnType<typeof requestPostgres>>;
async function finishPostgres(db: D1Database, claim: PgClaim, result: "succeeded" | "57014" | "42501") {
  const access = pgAccess(db);
  const saved = result === "succeeded" ? await observePostgresRead(access, "request", "intent", result)
    : await recordPostgresFailure(access, "request", "intent", claim.statement, result);
  expect(saved).toBe(true);
  const snapshot = await postgresSnapshot(db);
  const report = await comparePg(snapshot, claim.request);
  expect(report).toMatchObject({ ...common, monetaryCost: "unpriced", history: "extended", providerVerified: false,
    previousDigest: claim.request.digest, digest: snapshot.digest, state: result === "succeeded" ? result : "failed" });
  expect(report).not.toHaveProperty("actualMicroUsd");
  return snapshot;
}

describe("conflicting terminal evidence from one cancellation request", { timeout: 30000 }, () => {
  it.each([
    { outcome: "succeeded", amount: 12, difference: "outcome" },
    { outcome: "cancelled", amount: 0, difference: "charge" },
  ] as const)("BigQuery rejects a replaced $difference after a charged cancellation", async ({ outcome, amount }) => {
    const { file, result } = await ledger(join(dir, "schema.db"), requestBigQuery);
    const a = (await ledger(file, db => finishBigQuery(db, result, "cancelled", 12))).result;
    const b = (await ledger(file, db => finishBigQuery(db, result, outcome, amount))).result;
    expect(await compareSql(a, a)).toMatchObject({ verified: 1, continuity: { retained: 1 }, totalMicroUsd: "12" });
    expect(await compareSql(b, b)).toMatchObject({ verified: 1, continuity: { retained: 1 }, totalMicroUsd: String(amount) });
    await expect(compareSql(b, a)).rejects.toMatchObject(conflict);
    await expect(compareSql(a, b)).rejects.toMatchObject(conflict);
  });

  it.each(["succeeded", "42501"] as const)("PostgreSQL rejects replacing 57014 with %s", async result => {
    const { file, result: claim } = await ledger(join(dir, "schema.db"), requestPostgres);
    const a = (await ledger(file, db => finishPostgres(db, claim, "57014"))).result;
    const b = (await ledger(file, db => finishPostgres(db, claim, result))).result;
    expect(await comparePg(a, a)).toMatchObject({ history: "unchanged", state: "failed" });
    expect(await comparePg(b, b)).toMatchObject({ history: "unchanged", state: result === "succeeded" ? "succeeded" : "failed" });
    await expect(comparePg(b, a)).rejects.toMatchObject(conflict);
    await expect(comparePg(a, b)).rejects.toMatchObject(conflict);
  });
});
