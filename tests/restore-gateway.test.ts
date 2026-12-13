import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { jobDatabase, jobSqlite } from "./fixtures/job-sqlite";
import { stopBeforeDispatch } from "../lib/pre-dispatch-stop";
import { persistControlObject } from "../lib/control-storage";
import { recordMissingReleaseDenial } from "../lib/preapproval-denial";
import { appendReceiptReasonCorrection } from "../lib/receipt-reason-correction";

const exec = promisify(execFile);
const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");

async function compare(restored: string, reference: string, code: number) {
  const result = await exec(python, ["-B", "scripts/check-restore-gateway.py", "--restored", restored,
    "--reference", reference, "--tenant", "t"]).then(r => ({ ...r, code: 0 }),
    (e: { stdout: string; stderr: string; code: number }) => e);
  expect(result.code).toBe(code);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toMatch(/owner|sha256:|sqlite|"user"/);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ complete: code !== 2, servingAuthorized: false,
    executionAuthorized: false, retryAuthorized: false, settlementAuthorized: false });
  expect(Object.keys(report.checks)).toHaveLength(10);
  return report.checks;
}

it("keeps differences visible even when another comparison is unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-restore-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(a, "setup-v34");
    await jobSqlite(a, "run", "VACUUM INTO ?", [b]);
    expect(Object.values(await compare(a, b, 0))).toEqual(Array(10).fill("equal"));
    await stopBeforeDispatch({ db: jobDatabase(() => b), tenantId: "t", principalId: "owner" }, "i");
    expect((await compare(a, b, 1)).stops).toBe("different");
    await jobSqlite(a, "run", "DROP TABLE bigquery_cancellation_requests");
    expect(await compare(a, b, 2)).toMatchObject({ stops: "different", cancellations: "unavailable" });
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);

it("detects a lost annotation even when the original receipt and accounting match", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-notes-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(b, "setup-v34");
    const owner = { db: jobDatabase(() => b), tenantId: "t", principalId: "owner" };
    const id = "annotated-receipt";
    await persistControlObject(owner, "receipt", { tenantId: "t", id, schemaVersion: "0.1",
      intentId: "attempt", semanticReleaseId: null, contractId: null, outcome: "denied",
      reason: "Missing release", recordedAt: "2026-01-01T00:00:00.000Z" });
    await copyFile(b, a);
    await appendReceiptReasonCorrection(owner, id, {
      expectedRevision: 0, correctedReason: "Release was not selected", evidenceRef: "ticket:42",
    });
    const { corrections, ...other } = await compare(a, b, 1);
    expect(corrections).toBe("different");
    expect(Object.values(other)).toEqual(Array(9).fill("equal"));
    await jobSqlite(a, "run", "DROP TABLE receipt_reason_corrections");
    expect((await compare(a, b, 2)).corrections).toBe("unavailable");
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);

it("detects missing or changed pre-approval refusals without counting exact retries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-denials-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(b, "setup-v34");
    await jobSqlite(b, "run", "VACUUM INTO ?", [a]);
    const deny = (file: string, agent: string) => recordMissingReleaseDenial(
      { db: jobDatabase(() => file), tenantId: "t", principalId: "owner" }, "attempt", agent, "missing",
      { target: "orders", metricId: "revenue", parameters: {} });
    await deny(b, "agent");
    const { denials, ...other } = await compare(a, b, 1);
    expect(denials).toBe("different");
    expect(Object.values(other)).toEqual(Array(9).fill("equal"));
    await deny(a, "other");
    expect((await compare(a, b, 1)).denials).toBe("different");
    await copyFile(b, a);
    await deny(b, "agent");
    expect((await compare(a, b, 0)).denials).toBe("equal");
    await jobSqlite(a, "run", "DROP TRIGGER missing_release_denial_no_delete");
    await jobSqlite(a, "run", "DELETE FROM missing_release_denials");
    await copyFile(a, b);
    expect((await compare(a, b, 2)).denials).toBe("unavailable");
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 90000);

it("reports inconsistent counters even for identical copies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-counters-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(a, "setup-v34");
    await jobSqlite(a, "run", "UPDATE control_budgets SET reserved_units=21");
    await copyFile(a, b);
    expect((await compare(a, b, 1)).costs).toBe("inconsistent");
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30000);
