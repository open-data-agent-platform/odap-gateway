import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";

let dir: string, invoke: Awaited<ReturnType<typeof buildDetachedVerifier>>;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "budget-check-"));
  invoke = await buildDetachedVerifier(dir, "compare-budget");
}, 30000);
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

const part = { recorded: 0, settled: 0, pending: 0, recordedActualMicroUsd: "0", pendingReservedMicroUsd: "0" };
const final = { ...part, recorded: 1, settled: 1 };
const empty = {
  tenantId: "tenant-private", budgetId: "budget-private", scope: "recorded-budget-accounting-only",
  consistent: true, countersConsistent: true, attributionConsistent: true,
  completeWorkflowCost: false, issuerAuthenticated: false, executionAuthorized: false,
  sql: part, model: part, tool: part,
  ledger: { limitMicroUsd: "100", reservedMicroUsd: "0", spentMicroUsd: "0", overrunMicroUsd: "0" },
  totals: { pendingComponents: 0, pendingReservedMicroUsd: "0", recordedActualMicroUsd: "0" },
  difference: { reservedMicroUsd: "0", chargedMicroUsd: "0" },
  issues: { hasUnattributedRecords: false, invalidSqlReceipts: 0, invalidAuxiliaryAudits: 0, invalidAuxiliaryBills: 0 }
};
const body = (changes = {}) => JSON.stringify({ ok: true, reconciliation: { ...empty, ...changes } });
async function compare(a: string, b = a, strict = false, ...flags: string[]) {
  const left = join(dir, "left.json"), right = join(dir, "right.json");
  await writeFile(left, a);
  await writeFile(right, b);
  return invoke(empty.tenantId, empty.budgetId, left, right, ...(strict ? ["--require-settled"] : []), ...flags);
}
it("distinguishes empty and zero holds from final zero bills", async () => {
  const pending = body({ tool: { ...part, recorded: 1, pending: 1 }, totals: { ...empty.totals, pendingComponents: 1 } });
  for (const input of [body(), pending]) {
    expect(JSON.parse((await compare(input)).stdout).requiresReview).toBe(false);
    await expect(compare(input, input, true)).rejects.toMatchObject({ code: 1 });
  }
  const data = body({ tool: final });
  const result = await compare(data, data + "\n", true);
  expect(result.stdout).not.toContain("private");
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ reportsMatch: true, requiresReview: false, pilotAcceptance: false });
  expect(report.rest.inputDigest).not.toBe(report.mcp.inputDigest);
});
it("retains historical overrun even when releasing a hold brought actuals below the limit", async () => {
  const model = { ...final, recordedActualMicroUsd: "95" };
  const ledger = { ...empty.ledger, spentMicroUsd: "80", overrunMicroUsd: "15" };
  const data = body({ sql: final, model, ledger, totals: { ...empty.totals, recordedActualMicroUsd: "95" } });
  expect(JSON.parse((await compare(data, data, true)).stdout).requiresReview).toBe(false);
  for (const strict of [false, true]) {
    const result = await compare(data, data, strict, "--reject-overrun").catch(e => e);
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("private");
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ reportsMatch: true, rejectOverrun: true, requiresReview: true });
    for (const side of [report.rest, report.mcp]) {
      expect(side).toMatchObject({ hasRecordedOverrun: true, ledger, components: { sql: final, model, tool: part } });
    }
  }
});
it("separates pending work from overrun and rejects invalid options", async () => {
  const data = body({ tool: { ...part, recorded: 1, pending: 1 }, totals: { ...empty.totals, pendingComponents: 1 } });
  const report = JSON.parse((await compare(data, data, false, "--reject-overrun")).stdout);
  expect(report.rest).toMatchObject({ hasRecordedOverrun: false, components: { tool: { pending: 1 } } });
  await expect(compare(data, data, true, "--reject-overrun")).rejects.toMatchObject({ code: 1 });
  for (const flags of [["--reject-overrun", "--reject-overrun"], ["--unknown"]]) {
    await expect(compare(data, data, false, ...flags)).rejects.toMatchObject({ code: 2, stdout: "" });
  }
});
it("reports component drift even when totals agree", async () => {
  const result = await compare(body({ tool: final }), body({ model: final })).catch(e => e);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).differences).toEqual(["model", "tool"]);
});
it("preserves exact totals and flags matching counter errors", async () => {
  const actual = "9007199254740993";
  const data = { sql: { ...final, recordedActualMicroUsd: "9007199254740991" },
    model: { ...final, recordedActualMicroUsd: "2" }, totals: { ...empty.totals, recordedActualMicroUsd: actual } };
  const matched = body({ ...data, ledger: { ...empty.ledger, spentMicroUsd: "100", overrunMicroUsd: "9007199254740893" } });
  expect(JSON.parse((await compare(matched)).stdout).rest.totals.recordedActualMicroUsd).toBe(actual);
  const bad = body({ ...data, consistent: false, countersConsistent: false,
    difference: { ...empty.difference, chargedMicroUsd: actual } });
  const result = await compare(bad).catch(e => e);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ reportsMatch: true, requiresReview: true });
});
it("rejects wrong scope, duplicate fields and invalid totals without partial output", async () => {
  for (const data of [body({ tenantId: "peer" }), body({ budgetId: "peer" }),
    body().replace('"ok":true', '"ok":false,"ok":true'), body({ sql: { ...final, recordedActualMicroUsd: "1" } })]) {
    await expect(compare(body(), data)).rejects.toMatchObject({ code: 2, stdout: "" });
  }
});
