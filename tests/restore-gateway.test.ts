import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { jobDatabase, jobSqlite } from "./fixtures/job-sqlite";
import { stopBeforeDispatch } from "../lib/pre-dispatch-stop";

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
  expect(Object.keys(report.checks)).toHaveLength(8);
  return report.checks;
}

it("keeps differences visible even when another comparison is unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-restore-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(a, "setup-v34");
    await jobSqlite(a, "run", "VACUUM INTO ?", [b]);
    expect(Object.values(await compare(a, b, 0))).toEqual(Array(8).fill("equal"));
    await stopBeforeDispatch({ db: jobDatabase(() => b), tenantId: "t", principalId: "owner" }, "i");
    expect((await compare(a, b, 1)).stops).toBe("different");
    await jobSqlite(a, "run", "DROP TABLE bigquery_cancellation_requests");
    expect(await compare(a, b, 2)).toMatchObject({ stops: "different", cancellations: "unavailable" });
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);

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
