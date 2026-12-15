import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { auxiliaryEvidence } from "./fixtures/auxiliary-evidence";
import settled from "./fixtures/settled-job.json";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";
import { prepareIntentJob } from "../lib/bigquery-job-storage";
import { reconcileBigQueryBill } from "../lib/bigquery-billing";
import { readBudgetReconciliation } from "../lib/budget-reconciliation";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import { exportAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence-export";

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
  expect(report).not.toHaveProperty("inventory");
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

function component(id: string, kind: "model" | "tool", sequence: number, amount: number | null) {
  const c = auxiliaryEvidence().components[0];
  c.kind = kind;
  c.id = c.reservationEvents[0].objectId = c.settlementEvents[0].objectId = id;
  c.operationRef = c.settlement.operationRef = "fixture:" + id;
  c.reservationEvents[0].sequence = sequence;
  if (amount === null) return { ...c, settlement: null, settlementEvents: [] };
  c.settlementEvents[0].sequence = sequence + 1;
  c.settlement.billingRef = "bill:" + id;
  c.settlement.actualMicroUsd = amount;
  return c;
}

async function archive(components: ReturnType<typeof component>[], changes = {}, prefix = "private-") {
  const aux = auxiliaryEvidence();
  const current = { ...aux, intent: { ...aux.intent, ...settled.intent, ...changes }, components };
  const sql = canonicalControlJson(settled), costs = canonicalControlJson(current);
  const list = JSON.stringify(["i", await sha256Text(sql), null, await sha256Text(costs)]) + "\r\n";
  const digest = await sha256Text(list);
  const files = ["pin", "pairs", "sql", "cost"].map(name => join(dir, prefix + name));
  for (const [index, text] of [digest + "\n", list, sql, costs].entries()) await writeFile(files[index], text);
  return { digest, files };
}

async function checked(files: string[], rest: object, mcp = rest, ...options: string[]) {
  const left = join(dir, "rest"), right = join(dir, "mcp");
  const capture = (fields: object) => body({ tenantId: "t", budgetId: "b", sql: final, ...fields });
  await writeFile(left, capture(rest));
  await writeFile(right, capture(mcp) + "\n");
  return invoke("t", "b", left, right, ...options, "--paired-inventory", ...files);
}

const held = { model: { ...part, recorded: 1, pending: 1, pendingReservedMicroUsd: "30" },
  ledger: { ...empty.ledger, reservedMicroUsd: "30" }, totals: { ...empty.totals, pendingReservedMicroUsd: "30", pendingComponents: 1 } };
const charged = { model: { ...final, recordedActualMicroUsd: "12" }, ledger: { ...empty.ledger, spentMicroUsd: "12" },
  totals: { ...empty.totals, recordedActualMicroUsd: "12" } };

async function historyInputs(opening: object, closing: object, startMcp = opening, endMcp = closing,
  before = [component("model", "model", 1, null)], after = [component("model", "model", 1, 12)]) {
  const start = await archive(before, {}, "private-start-"), end = await archive(after);
  const paths = ["end-rest", "end-mcp", "start-rest", "start-mcp"];
  for (const [i, fields] of [closing, endMcp, opening, startMcp].entries()) {
    await writeFile(join(dir, paths[i]), body({ tenantId: "t", budgetId: "b", sql: final, ...fields }) + (i % 2 ? "\n" : ""));
  }
  const check = (...args: string[]) => invoke("t", "b", paths[0], paths[1], ...args);
  const baseline = ["--baseline", paths[2], paths[3], "--paired-history"];
  const inputs = [...end.files.slice(0, 2), ...start.files.slice(0, 2), ...end.files.slice(2), start.files[3]];
  const run = (...flags: string[]) => check(...flags, ...baseline, ...inputs);
  return { start, end, run, check, baseline, inputs };
}

it("reconciles an opening hold and a late model bill without charging either boundary twice", async () => {
  const { run, start, end } = await historyInputs(held, charged);
  const result = await run("--reject-overrun");
  expect(result.stdout).not.toMatch(/private-|fixture:|intentId|tenantId|budgetId|operationRef/);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ requiresReview: false, reportsMatch: true,
    inventory: { inventoryDigest: end.digest, components: { model: charged.model, sql: final } },
    earlier: { reportsMatch: true, requiresReview: false, inventory: { inventoryDigest: start.digest,
      components: { model: held.model, sql: final }, restDifferences: [], mcpDifferences: [] } },
    continuity: { history: "extended", extendedIntents: 1, lateSettlements: { components: 1, actualMicroUsd: "12" } } });
  expect(report.earlier.rest.inputDigest).not.toBe(report.earlier.mcp.inputDigest);
  const pending = await run("--require-settled").catch(e => e);
  expect(pending.code).toBe(1);
  expect(JSON.parse(pending.stdout)).toMatchObject({ requiresReview: true, closingRequiresReview: false,
    earlier: { requiresReview: true, rest: { totals: { pendingComponents: 1 } } } });
  expect(JSON.parse(pending.stdout)).not.toHaveProperty("continuity");
});

it("flags matching opening reports that omit a reserve even when the closing budget agrees", async () => {
  const { run } = await historyInputs({}, charged);
  const result = await run().catch(e => e);
  expect(result.code).toBe(1);
  const delta = ["model.recorded", "model.pending", "model.pendingReservedMicroUsd"];
  expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: true, reportsMatch: true, closingRequiresReview: false,
    inventory: { restDifferences: [], mcpDifferences: [] }, earlier: { reportsMatch: true, requiresReview: true,
      inventory: { restDifferences: delta, mcpDifferences: delta } } });
  expect(JSON.parse(result.stdout)).not.toHaveProperty("continuity");
});

it("keeps disagreements on each transport separate across the two budget boundaries", async () => {
  const { run } = await historyInputs(held, { ...charged, tool: final }, { ...held, tool: final }, charged);
  const result = await run().catch(e => e);
  expect(result.code).toBe(1);
  const missing = ["tool.recorded", "tool.settled"];
  expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: true, reportsMatch: false, differences: ["tool"],
    inventory: { restDifferences: missing, mcpDifferences: [] }, earlier: { reportsMatch: false, differences: ["tool"],
      inventory: { restDifferences: [], mcpDifferences: missing } } });
});

it.each(["spent", "overrun"])("flags a falling %s counter with individually balanced snapshots", async which => {
  const components = [component("model", "model", 1, 12)];
  const split = { ...charged, ledger: { ...empty.ledger, spentMicroUsd: "11", overrunMicroUsd: "1" } };
  const [before, after] = which === "spent" ? [charged, split] : [split, charged];
  const { run } = await historyInputs(before, after, before, after, components, components);
  const result = await run().catch(e => e);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: true, closingRequiresReview: false,
    earlier: { requiresReview: false }, regressedBudgetCounters: { rest: [which], mcp: [which] } });
  expect(JSON.parse(result.stdout)).not.toHaveProperty("continuity");
});

it("detects a one-unit overrun regression above the safe integer range on just one transport", async () => {
  const components = [component("a", "model", 1, Number.MAX_SAFE_INTEGER), component("b", "model", 3, 2)];
  const value = "9007199254740993";
  const before = { model: { ...final, recorded: 2, settled: 2, recordedActualMicroUsd: value },
    totals: { ...empty.totals, recordedActualMicroUsd: value }, ledger: { ...empty.ledger, overrunMicroUsd: value } };
  const after = { ...before, ledger: { ...empty.ledger, spentMicroUsd: "1", overrunMicroUsd: "9007199254740992" } };
  const { run } = await historyInputs(before, after, after, after, components, components);
  const result = await run().catch(e => e);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ closingRequiresReview: false,
    earlier: { differences: ["ledger"] }, regressedBudgetCounters: { rest: ["overrun"], mcp: [] } });
  const same = await historyInputs(before, before, before, before, components, components);
  expect(JSON.parse((await same.run()).stdout)).toMatchObject({ requiresReview: false, continuity: { history: "unchanged" } });
  const strict = await same.run("--reject-overrun").catch(e => e);
  expect(strict.code).toBe(1);
  expect(JSON.parse(strict.stdout)).toMatchObject({ requiresReview: true, closingRequiresReview: true, earlier: { requiresReview: true } });
});

it("reconciles indexed budget history including a late zero bill and new tool cost", async () => {
  const closing = { ...charged, model: final, tool: charged.model };
  const { start, end, check, baseline } = await historyInputs(held, closing, held, closing, undefined,
    [component("model", "model", 1, 0), component("tool", "tool", 3, 12)]);
  for (const [name, data] of [["start", start.digest], ["end", end.digest]]) {
    await writeFile(join(dir, name + ".index"), data);
    await writeFile(join(dir, name + ".pin"), await sha256Text(data));
  }
  await copyFile(end.files[2], join(dir, "1.sql.json"));
  await copyFile(end.files[3], join(dir, "1.aux.json"));
  await copyFile(start.files[3], join(dir, "1.previous.json"));
  const result = await check(...baseline, "end.pin", "end.index", "start.pin", "start.index",
    "--batches", end.files[1], "--earlier-batches", start.files[1], "--bundles", ".");
  const batches = [{ firstLine: 1, listed: 1 }];
  expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: false,
    inventory: { inventoryDigest: await sha256Text(end.digest), batches, components: { tool: charged.model } },
    earlier: { inventory: { inventoryDigest: await sha256Text(start.digest), batches, components: { tool: part } } },
    continuity: { lateSettlements: { components: 1, actualMicroUsd: "0" },
      addedComponents: { recorded: 1, settled: 1, settledActualMicroUsd: "12" } } });
});

it("rejects incomplete budget history, substituted earlier captures and invalid earlier evidence without totals", async () => {
  const { run, check, baseline, inputs, start } = await historyInputs(held, charged);
  const invalid = { code: 2, stdout: "" };
  for (const args of [baseline, baseline.slice(0, 3), ["--paired-history", ...inputs], [...baseline, ...inputs.slice(0, -1)],
    [...baseline, ...inputs, "--require-settled"], [...baseline.slice(0, 3), "--paired-inventory", ...inputs]]) {
    await expect(check(...args)).rejects.toMatchObject({ ...invalid, stderr: expect.stringContaining("Usage:") });
  }
  await writeFile(join(dir, "start-rest"), body({ tenantId: "t", budgetId: "other", sql: final, ...held }));
  await expect(run()).rejects.toMatchObject(invalid);
  await writeFile(join(dir, "start-rest"), body({ tenantId: "t", budgetId: "b", sql: final, ...held }));
  await writeFile(start.files[3], "private-damaged");
  await expect(run()).rejects.toMatchObject({ ...invalid, stderr: "Unreadable or invalid budget input\n" });
});

it("rejects replacement of a prior final bill even if each budget balances independently", async () => {
  const old = { ...charged, model: final, ledger: empty.ledger, totals: empty.totals };
  const { run } = await historyInputs(old, charged, old, charged, [component("model", "model", 1, 0)]);
  await expect(run()).rejects.toMatchObject({ code: 2, stdout: "", stderr: "Unreadable or invalid budget input\n" });
});

it("applies budget policies to indexed pairs and withholds totals for unreadable bundles", async () => {
  const { digest, files: [, list, sql, costs] } = await archive([component("one", "model", 1, null)]);
  await writeFile(join(dir, "set"), digest);
  await writeFile(join(dir, "pin"), await sha256Text(digest));
  await copyFile(sql, join(dir, "1.sql.json"));
  await copyFile(costs, join(dir, "1.aux.json"));
  const args = ["pin", "set", "--batches", list, "--bundles", "."];
  const report = { model: { ...part, recorded: 1, pending: 1, pendingReservedMicroUsd: "30" },
    ledger: { ...empty.ledger, reservedMicroUsd: "30" }, totals: { ...empty.totals, pendingReservedMicroUsd: "30", pendingComponents: 1 } };
  expect(JSON.parse((await checked(args, report)).stdout)).toMatchObject({ requiresReview: false, inventory: {
    inventoryDigest: await sha256Text(digest), verified: 1, restDifferences: [], mcpDifferences: [] } });
  await expect(checked(args, report, report, "--require-settled")).rejects.toMatchObject({ code: 1 });
  await writeFile(join(dir, "1.aux.json"), "partial");
  await expect(checked(args, report)).rejects.toMatchObject({ code: 2, stdout: "" });
});

it("checks pinned SQL, model and tool totals against both captures without double counting", async () => {
  const { files, digest } = await archive([component("one", "model", 1, 12), component("two", "tool", 3, null)]);
  const model = { ...final, recordedActualMicroUsd: "12" };
  const tool = { ...part, recorded: 1, pending: 1, pendingReservedMicroUsd: "30" };
  const snapshot = { model, tool, ledger: { ...empty.ledger, spentMicroUsd: "12", reservedMicroUsd: "30" },
    totals: { recordedActualMicroUsd: "12", pendingReservedMicroUsd: "30", pendingComponents: 1 } };
  const result = await checked(files, snapshot);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toMatch(/private-|fixture:|bill:|operationDigest|principalId|budgetId/);
  expect(JSON.parse(result.stdout)).toMatchObject({ reportsMatch: true, requiresReview: false,
    inventory: { inventoryDigest: digest, verified: 1, components: { sql: final, model, tool },
      restDifferences: [], mcpDifferences: [], archiveCompletenessVerified: false },
    completeWorkflowCost: false, issuerAuthenticated: false, executionAuthorized: false, pilotAcceptance: false });
  await expect(checked(files, snapshot, snapshot, "--require-settled")).rejects.toMatchObject({ code: 1 });
});

it("flags equal captures with charges attributed to the wrong kinds even if total cost matches", async () => {
  const { files } = await archive([component("a", "model", 1, 3), component("b", "tool", 3, 7)]);
  const model = { ...final, recordedActualMicroUsd: "3" }, tool = { ...final, recordedActualMicroUsd: "7" };
  const correct = { model, tool, ledger: { ...empty.ledger, spentMicroUsd: "10" },
    totals: { ...empty.totals, recordedActualMicroUsd: "10" } };
  const swapped = { ...correct, model: tool, tool: model };
  const delta = ["model.recordedActualMicroUsd", "tool.recordedActualMicroUsd"];
  for (const [a, b] of [[swapped, swapped], [correct, swapped], [swapped, correct]]) {
    const result = await checked(files, a, b).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ reportsMatch: a === b, requiresReview: true,
      inventory: { restDifferences: a === correct ? [] : delta, mcpDifferences: b === correct ? [] : delta } });
  }
});

it("keeps uncovered zero bills and pending SQL visible in a partial inventory", async () => {
  const { files } = await archive([]);
  const result = await checked(files, { model: final, sql: { ...final, recorded: 2, pending: 1 },
    totals: { ...empty.totals, pendingComponents: 1 } }).catch(e => e);
  expect(result.code).toBe(1);
  const missing = ["sql.recorded", "sql.pending", "model.recorded", "model.settled"];
  expect(JSON.parse(result.stdout)).toMatchObject({ reportsMatch: true, requiresReview: true,
    inventory: { restDifferences: missing, mcpDifferences: missing, archiveCompletenessVerified: false } });
});

it("checks hold amounts separately even with identical pending counts and overall reserves", async () => {
  const { files } = await archive([component("a", "model", 1, null), component("b", "tool", 2, null)]);
  const pending = { ...part, recorded: 1, pending: 1 };
  const result = await checked(files, { model: { ...pending, pendingReservedMicroUsd: "20" },
    tool: { ...pending, pendingReservedMicroUsd: "40" }, ledger: { ...empty.ledger, reservedMicroUsd: "60" },
    totals: { ...empty.totals, pendingComponents: 2, pendingReservedMicroUsd: "60" } }).catch(e => e);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).inventory.restDifferences).toEqual(["model.pendingReservedMicroUsd", "tool.pendingReservedMicroUsd"]);
});

it("preserves exact export sums above the safe range and honors overrun policy", async () => {
  const { files } = await archive([component("a", "tool", 1, Number.MAX_SAFE_INTEGER), component("b", "tool", 3, 2)]);
  const actual = "9007199254740993";
  const data = { tool: { ...final, recorded: 2, settled: 2, recordedActualMicroUsd: actual },
    totals: { ...empty.totals, recordedActualMicroUsd: actual },
    ledger: { ...empty.ledger, spentMicroUsd: "100", overrunMicroUsd: "9007199254740893" } };
  const result = await checked(files, data, data, "--require-settled");
  expect(JSON.parse(result.stdout).inventory.components.tool.recordedActualMicroUsd).toBe(actual);
  await expect(checked(files, data, data, "--reject-overrun", "--require-settled")).rejects.toMatchObject({ code: 1 });
});

it("rejects wrong budgets and broken SQL or auxiliary bindings without partial output", async () => {
  for (const changes of [{ budgetId: "other" }, { tenantId: "peer" }, { principalId: "other" },
    { contractId: "other" }, { reservationId: "other" }]) {
    const { files } = await archive([], changes);
    await expect(checked(files, {})).rejects.toMatchObject({ code: 2, stdout: "", stderr: "Unreadable or invalid budget input\n" });
  }
  for (const index of [0, 1, 2, 3]) {
    const { files } = await archive([]);
    await writeFile(files[index], "private-invalid");
    await expect(checked(files, {})).rejects.toMatchObject({ code: 2, stdout: "", stderr: "Unreadable or invalid budget input\n" });
  }
});

it("requires one bounded trailing list of file pairs after policy flags", async () => {
  const { files } = await archive([]);
  expect(JSON.parse((await checked(files, {})).stdout).requiresReview).toBe(false);
  for (const bad of [[], files.slice(0, 3), [...files, ""], [...files, "--paired-inventory", "x"],
    [...files, "--reject-overrun", "--require-settled"], Array(204).fill("x")]) {
    await expect(checked(bad, {})).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("Usage:") });
  }
});

it("reconciles two SQLite settlements across paired growth and detects a pinned subset", async () => {
  const path = join(dir, "budget.sqlite");
  await jobSqlite(path, "setup");
  const owner = { db: jobTransactionalDatabase(() => path), tenantId: "t", principalId: "owner" };
  const run = (sql: string, ...args: string[]) => owner.db.prepare(sql).bind(...args).run();
  await run(`INSERT INTO approval_contracts(tenant_id,id,release_id,payload,created_by)
    SELECT tenant_id,'c2',release_id,json_set(payload,'$.id','c2','$.reservationId','s2'),'owner'
    FROM approval_contracts WHERE id='c'`);
  await run(`INSERT INTO execution_intents(tenant_id,id,contract_id,budget_id,reservation_id,principal_id,action_digest,reserved_units)
    SELECT tenant_id,'i2','c2',budget_id,'s2',principal_id,action_digest,reserved_units FROM execution_intents WHERE id='i'`);
  const rows: string[] = [], files: string[] = [];
  for (const id of ["i", "i2"]) {
    await prepareIntentJob(owner, id, { BIGQUERY_PROJECT_ID: "demo-project", BIGQUERY_LOCATION: "US" });
    await run("INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t',?,'owner',1024)", id);
    await run("INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,observed_by,has_bytes) VALUES('t',?,'failed','owner',0)", id);
    await reconcileBigQueryBill(owner, id, async key => ({ ...key, reference: "fixture:" + id,
      status: "final", unit: "micro-USD", amount: id === "i" ? 4 : 9 }));
    const sql = await exportSettledEvidence(owner, id), aux = await exportAuxiliaryCostEvidence(owner, id);
    if (!sql || !aux) throw new Error("Missing fixture export");
    rows.push(JSON.stringify([id, sql.digest, null, aux.digest]));
    for (const bundle of [sql, aux]) {
      const file = join(dir, "pair-" + files.length);
      await writeFile(file, bundle.json);
      files.push(file);
    }
  }
  const report = await readBudgetReconciliation(owner, "b");
  if (!report) throw new Error("Missing fixture budget");
  const verify = async (count: number) => {
    const list = join(dir, "inventory-" + count), text = rows.slice(0, count).join("\n");
    await writeFile(list, text);
    await writeFile(list + ".pin", await sha256Text(text));
    return checked([list + ".pin", list, ...files.slice(0, 2 * count)], report);
  };
  expect(JSON.parse((await verify(2)).stdout)).toMatchObject({ requiresReview: false, inventory: { verified: 2,
    components: { sql: { settled: 2, recordedActualMicroUsd: "13" } } } });
  const partial = await verify(1).catch(e => e);
  expect(partial.code).toBe(1);
  expect(JSON.parse(partial.stdout)).toMatchObject({ reportsMatch: true, requiresReview: true, inventory: {
    verified: 1, restDifferences: ["sql.recorded", "sql.settled", "sql.recordedActualMicroUsd"] } });
  const opening = body({ tenantId: "t", budgetId: "b", sql: { ...final, recordedActualMicroUsd: "4" },
    ledger: { ...empty.ledger, spentMicroUsd: "4" }, totals: { ...empty.totals, recordedActualMicroUsd: "4" } });
  await writeFile(join(dir, "opening"), opening);
  const compareHistory = (mode: string, old = "opening") => invoke("t", "b", "rest", "mcp",
    "--baseline", old, old, mode, "inventory-2.pin", "inventory-2", "inventory-1.pin", "inventory-1",
    files[0], files[1], files[1], files[2], files[3], "-");
  await expect(compareHistory("--paired-history")).rejects.toMatchObject({ code: 2, stdout: "" });
  const growth = JSON.parse((await compareHistory("--paired-growth")).stdout);
  expect(growth).toMatchObject({ requiresReview: false, inventory: { verified: 2 },
    earlier: { inventory: { verified: 1, components: { sql: { settled: 1, recordedActualMicroUsd: "4" } } } },
    continuity: { history: "extended", extendedIntents: 0,
      growth: { retained: 1, added: { count: 1, outcomes: { failed: 1 }, totalMicroUsd: "9" } } } });
  const substituted = await compareHistory("--paired-growth", "rest").catch(e => e);
  expect(substituted.code).toBe(1);
  expect(JSON.parse(substituted.stdout)).not.toHaveProperty("continuity");
  expect(await readBudgetReconciliation(owner, "b")).toEqual(report);
}, 30000);
