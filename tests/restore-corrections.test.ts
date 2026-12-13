import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { persistControlObject } from "../lib/control-storage";
import { appendReceiptReasonCorrection } from "../lib/receipt-reason-correction";
import { jobDatabase, jobSqlite } from "./fixtures/job-sqlite";

const exec = promisify(execFile);
const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");

it("compares historical notes without exposing content or treating shared gaps as equality", async () => {
  const dir = await mkdtemp(join(tmpdir(), "restore-corrections-"));
  const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
  const owner = { db: jobDatabase(() => b), tenantId: "t", principalId: "owner" };
  const id = "synthetic-receipt";
  async function compare(code: number) {
    const result = await exec(python, ["-B", "scripts/check-restore-corrections.py",
      "--restored", a, "--reference", b, "--tenant", "t"]).then(r => ({ ...r, code: 0 }),
      (e: { code: number; stdout: string; stderr: string }) => e);
    expect(result.code).toBe(code);
    expect(result.stdout + result.stderr).not.toMatch(/synthetic|ticket|owner|sqlite/);
    if (code === 2) {
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("No comparison");
      return;
    }
    expect(result.stderr).toBe("");
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ servingAuthorized: false, correctionComparison: code ? "different" : "equal" });
    return report;
  }
  try {
    await jobSqlite(b, "setup-v34");
    await persistControlObject(owner, "receipt", { tenantId: "t", id, schemaVersion: "0.1",
      intentId: "attempt", semanticReleaseId: null, contractId: null, outcome: "denied",
      reason: "Missing release", recordedAt: "2026-01-01T00:00:00.000Z" });
    await copyFile(b, a);
    for (const expectedRevision of [0, 1]) {
      await appendReceiptReasonCorrection(owner, id, { expectedRevision,
        correctedReason: "synthetic note " + expectedRevision, evidenceRef: "ticket:42" });
    }
    expect(await compare(1)).toMatchObject({ referenceOnly: 2, changed: 0 });
    await copyFile(b, a);
    await compare(0);
    await jobSqlite(a, "run", "DROP TRIGGER receipt_correction_no_update");
    await jobSqlite(a, "run", "UPDATE receipt_reason_corrections SET evidence_ref='ticket:43' WHERE revision=1");
    expect(await compare(1)).toMatchObject({ referenceOnly: 0, changed: 1 });
    await jobSqlite(a, "run", "DROP TRIGGER receipt_correction_no_delete");
    await jobSqlite(a, "run", "DELETE FROM receipt_reason_corrections WHERE revision=1");
    await copyFile(a, b);
    await compare(2);
    await jobSqlite(a, "run", "DELETE FROM receipt_reason_corrections");
    await copyFile(a, b);
    await compare(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
