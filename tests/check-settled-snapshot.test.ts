import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { exportAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence-export";
import { reserveAuxiliaryCost, settleAuxiliaryCost } from "../lib/auxiliary-costs";
import { prepareIntentJob } from "../lib/bigquery-job-storage";
import { reconcileBigQueryBill } from "../lib/bigquery-billing";
import { sha256Text } from "../lib/control-objects";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import { recordMissingReleaseDenial } from "../lib/preapproval-denial";
import { bill, reservation } from "./fixtures/auxiliary-cost-cases";
import { delegationFixture } from "./fixtures/delegation";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";
import { settleEvidenceFixture } from "./fixtures/settled-evidence-request-cases";

type Row = [string, string, string | null];
type Pair = [...Row, string];
const rows: Row[] = [];
const empty: Pair[] = [], pending: Pair[] = [], late: Pair[] = [], final: Pair[] = [];
const overrun: Pair[] = [];
let dir: string, check: Awaited<ReturnType<typeof buildDetachedVerifier>>;
const file = (name: string) => join(dir, name);
const invalid = { code: 2, stdout: "", stderr: expect.stringContaining("Unreadable or invalid snapshot input") };

async function inventory(entries: Row[] | Pair[] = rows, prefix = "") {
  const text = entries.map(row => JSON.stringify(row)).join("\r\n") + "\r\n";
  const digest = await sha256Text(text);
  await writeFile(file(prefix + "inventory"), text);
  await writeFile(file(prefix + "pin"), digest + "\n");
  return digest;
}
const run = (snapshot = "after.db", owner = "owner", tenant = "t") => check(snapshot, "pin", "inventory", tenant, owner);

async function batches(groups: (Row | Pair)[][], prefix = "") {
  const files: string[] = [], digests: string[] = [];
  for (const group of groups) {
    const name = prefix + "part-" + files.length;
    const data = group.map(row => JSON.stringify(row)).join("\n") + "\n";
    await writeFile(file(name), data);
    files.push(name);
    digests.push(await sha256Text(data));
  }
  const index = digests.join("\r\n") + "\r\n";
  const digest = await sha256Text(index);
  await writeFile(file(prefix + "inventory"), index);
  await writeFile(file(prefix + "pin"), digest);
  return { files, digest };
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "odap-snapshot-"));
  check = await buildDetachedVerifier(dir, "check-settled-snapshot");
  const path = file("live.db");
  await jobSqlite(path, "setup");
  const owner = { db: jobTransactionalDatabase(() => path), tenantId: "t", principalId: "owner" };
  const sql = (query: string, ...args: string[]) => jobSqlite(path, "run", query, args);
  await sql("INSERT INTO control_memberships VALUES ('t','inactive','owner',0)");
  await sql(`INSERT INTO approval_contracts(tenant_id,id,release_id,payload,created_by)
    SELECT tenant_id,'c2',release_id,json_set(payload,'$.id','c2','$.reservationId','s2'),'owner'
    FROM approval_contracts WHERE id='c'`);
  await sql(`INSERT INTO execution_intents(tenant_id,id,contract_id,budget_id,reservation_id,principal_id,action_digest,reserved_units)
    SELECT tenant_id,'i2','c2',budget_id,'s2',principal_id,action_digest,reserved_units FROM execution_intents WHERE id='i'`);
  for (const id of ["i", "i2"]) {
    await prepareIntentJob(owner, id, { BIGQUERY_PROJECT_ID: "demo-project", BIGQUERY_LOCATION: "US" });
    await sql("INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t',?,'owner',1024)", id);
    await sql("INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,observed_by,has_bytes) VALUES('t',?,'failed','owner',0)", id);
    if (id === "i2") await sql("VACUUM INTO ?", file("before.db"));
    await reconcileBigQueryBill(owner, id, async key => ({ ...key, reference: "fixture:" + id,
      status: "final", unit: "micro-USD", amount: 4 }));
    const result = await exportSettledEvidence(owner, id);
    if (!result) throw new Error("Missing fixture");
    rows.push([id, result.digest, null]);
  }
  const capture = async (name: string, list: Pair[]) => {
    for (const row of rows) {
      const costs = await exportAuxiliaryCostEvidence(owner, row[0]);
      if (!costs) throw new Error("Missing fixture costs");
      list.push([...row, costs.digest]);
    }
    await sql("VACUUM INTO ?", file(name));
  };
  await capture("after.db", empty);
  await reserveAuxiliaryCost(owner, reservation);
  await capture("pending.db", pending);
  await settleAuxiliaryCost(owner, reservation.id, { ...bill, actualMicroUsd: 0 });
  await reserveAuxiliaryCost(owner, { ...reservation, intentId: "i2", id: "tool", kind: "tool", operationRef: "fixture:tool" });
  await capture("late.db", late);
  await settleAuxiliaryCost(owner, "tool", { ...bill, operationRef: "fixture:tool", reference: "fixture:tool-bill" });
  await capture("final.db", final);
  await reserveAuxiliaryCost(owner, { ...reservation, id: "extra", operationRef: "fixture:extra", upperBoundMicroUsd: 1 });
  await settleAuxiliaryCost(owner, "extra", { ...bill, operationRef: "fixture:extra", reference: "fixture:extra-bill", actualMicroUsd: 150 });
  await capture("overrun.db", overrun);
}, 60000);

afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

const paired = (snapshot: string) => check("--paired-inventory", snapshot, "pin", "inventory", "t", "owner");
const history = (current = "late.db", earlier = "pending.db") =>
  check("--paired-history", current, "pin", "inventory", earlier, "old-pin", "old-inventory", "t", "owner");
const sqlHistory = (current = "after.db", earlier = "before.db", owner = "owner") =>
  check("--sql-history", current, "pin", "inventory", earlier, "old-pin", "old-inventory", "t", owner);
const budget = (snapshot: string, ...options: string[]) =>
  check("--paired-inventory", snapshot, "pin", "inventory", "t", "owner", "--budget", "b", ...options);

async function review(command: ReturnType<typeof check>) {
  const result = await command.catch(error => error);
  expect(result.code).toBe(1);
  const report = JSON.parse(result.stdout);
  expect(report.requiresReview).toBe(true);
  return report;
}

const growth = (current: string, earlier: string, ...args: string[]) =>
  check("--paired-growth", current, "pin", "inventory", earlier, "old-pin", "old-inventory", "t", "owner", ...args);

it("checks paired growth against separate snapshot cohorts and keeps opening holds visible", async () => {
  await inventory([empty[0]], "old-");
  await inventory([final[1], final[0]]);
  await expect(history("final.db", "before.db")).rejects.toMatchObject(invalid);
  const result = await growth("final.db", "before.db", "--coverage", "--require-attribution");
  expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: false, matched: 2,
    earlier: { matched: 1, coverage: { settlementDelta: 0, counts: { pendingBilling: 1 } } },
    continuity: { history: "extended", extendedIntents: 1, addedComponents: 2, addedSettled: 2,
      growth: { retained: 1, added: { count: 1 } } } });
  expect(result.stdout).not.toMatch(/fixture|owner|tenantId|intentId|MicroUsd|\.db/);
  const report = await review(growth("final.db", "before.db", "--budget", "b"));
  expect(report.earlier.budget.differences).toContain("sql.pending");
  expect(report).not.toHaveProperty("continuity");
});

it("withholds paired growth for a mismatched new auxiliary export across batches", async () => {
  const old = await batches([[empty[0]]], "old-"), current = await batches([[final[0]], [final[1]]]);
  const flags = ["--batches", ...current.files, "--earlier-batches", ...old.files];
  const clean = await growth("final.db", "before.db", ...flags);
  expect(JSON.parse(clean.stdout).continuity.growth).toEqual({ retained: 1, added: { count: 1 } });
  const report = await review(growth("late.db", "before.db", ...flags));
  expect(report).toMatchObject({ matched: 1, auxiliaryMismatchLines: [2], addedMismatchLines: [2], retainedMismatchLines: [] });
  expect(report).not.toHaveProperty("continuity");
});

it("checks new snapshot components against the entire retained audit history", async () => {
  await inventory([late[1]], "old-");
  await inventory(final);
  await expect(growth("final.db", "late.db")).rejects.toMatchObject(invalid);
});

it("compares the full budget in the same read-only copy without printing amounts or identifiers", async () => {
  await inventory(final);
  const before = await readFile(file("final.db"));
  const result = await budget("final.db", "--require-settled", "--reject-overrun");
  expect(JSON.parse(result.stdout)).toMatchObject({ matched: 2, requiresReview: false, archiveCompletenessVerified: false,
    budget: { consistent: true, countersConsistent: true, attributionConsistent: true, differences: [],
      pendingComponents: 0, hasRecordedOverrun: false, requireSettled: true, rejectOverrun: true } });
  expect(result.stdout).not.toMatch(/fixture|owner|tenantId|intentId|budgetId|MicroUsd|bill-|\.db/);
  expect((await readFile(file("final.db"))).equals(before)).toBe(true);
});

it("flags a valid subset missing a charged SQL receipt and pending tool hold", async () => {
  await inventory([late[0]]);
  expect(JSON.parse((await paired("late.db")).stdout).requiresReview).toBe(false);
  const report = await review(budget("late.db"));
  expect(report).toMatchObject({ matched: 1, mismatchLines: [], budget: { consistent: true, pendingComponents: 1,
    differences: ["sql.recorded", "sql.settled", "sql.recordedActualMicroUsd",
      "tool.recorded", "tool.pending", "tool.pendingReservedMicroUsd"] } });
  expect(JSON.stringify(report)).not.toMatch(/"[^"]*MicroUsd":|fixture|owner|budgetId|\.db/);
});

it("detects an omitted zero model bill by count alone", async () => {
  await inventory([final[1]]);
  const report = await review(budget("final.db"));
  expect(report.budget.differences).toEqual(["sql.recorded", "sql.settled", "sql.recordedActualMicroUsd",
    "model.recorded", "model.settled"]);
});

async function addZeroHold(path: string, budgetId = "b") {
  await jobSqlite(path, "run", `INSERT INTO approval_contracts(tenant_id,id,release_id,payload,created_by)
    SELECT tenant_id,'c3',release_id,json_set(payload,'$.id','c3','$.reservationId','s3'),'owner'
    FROM approval_contracts WHERE id='c'`);
  await jobSqlite(path, "run", `INSERT INTO execution_intents(tenant_id,id,contract_id,budget_id,reservation_id,principal_id,action_digest,reserved_units)
    SELECT tenant_id,'i3','c3',?,'s3',principal_id,action_digest,0 FROM execution_intents WHERE id='i'`, [budgetId]);
}

it("finds an unlisted zero SQL hold with every pinned pair still present", async () => {
  await inventory(final);
  const path = file("zero.db");
  await copyFile(file("final.db"), path);
  await addZeroHold(path);
  expect(await review(budget(path))).toMatchObject({ matched: 2, mismatchLines: [],
    budget: { consistent: true, pendingComponents: 1, differences: ["sql.recorded", "sql.pending"] } });
});

it("applies finality and overrun policies independently to matching pairs", async () => {
  await inventory(late);
  expect(JSON.parse((await budget("late.db", "--reject-overrun")).stdout).requiresReview).toBe(false);
  expect((await review(budget("late.db", "--require-settled"))).budget).toMatchObject({
    differences: [], pendingComponents: 1, hasRecordedOverrun: false, requireSettled: true });
  await inventory(overrun);
  expect(JSON.parse((await budget("overrun.db", "--require-settled")).stdout).requiresReview).toBe(false);
  expect((await review(budget("overrun.db", "--reject-overrun"))).budget).toMatchObject({
    differences: [], pendingComponents: 0, hasRecordedOverrun: true, rejectOverrun: true });
});

it("checks both historical budgets and distinguishes inconsistent counters from missing evidence", async () => {
  await inventory(final);
  await inventory(late, "old-");
  const path = file("counters.db");
  await copyFile(file("late.db"), path);
  const verify = (...options: string[]) => check("--paired-history", "final.db", "pin", "inventory",
    path, "old-pin", "old-inventory", "t", "owner", "--budget", "b", ...options);
  expect(JSON.parse((await verify()).stdout)).toMatchObject({ requiresReview: false, continuity: { lateSettlements: 1 },
    earlier: { budget: { pendingComponents: 1 } }, budget: { pendingComponents: 0 } });
  expect((await review(verify("--require-settled"))).earlier.requiresReview).toBe(true);
  await jobSqlite(path, "run", "UPDATE control_budgets SET spent_units=spent_units+1 WHERE id='b'");
  const report = await review(verify());
  expect(report).toMatchObject({ budget: { consistent: true }, earlier: { matched: 2, requiresReview: true,
    budget: { consistent: false, countersConsistent: false, attributionConsistent: true, differences: [] } } });
  expect(report).not.toHaveProperty("continuity");
});

it("detects redistributed overrun across two balanced budget copies without disclosing amounts", async () => {
  await inventory(final);
  await inventory(final, "old-");
  const path = file("redistributed.db");
  await copyFile(file("final.db"), path);
  await jobSqlite(path, "run", "UPDATE control_budgets SET spent_units=spent_units-1,overrun_units=overrun_units+1 WHERE id='b'");
  for (const [current, earlier, field] of [[path, "final.db", "spent"], ["final.db", path, "overrun"]]) {
    const report = await review(check("--paired-history", current, "pin", "inventory",
      earlier, "old-pin", "old-inventory", "t", "owner", "--budget", "b"));
    expect(report).toMatchObject({ regressedBudgetCounters: [field], budget: { consistent: true, differences: [] },
      earlier: { budget: { consistent: true, differences: [] } } });
    expect(report).not.toHaveProperty("continuity");
    expect(JSON.stringify(report)).not.toMatch(/MicroUsd|owner|fixture|\.db/);
  }
});

it("reports unattributed audit entries even when every pinned amount and counter agrees", async () => {
  await inventory(final);
  const path = file("unassigned.db");
  await copyFile(file("final.db"), path);
  await jobSqlite(path, "run", `INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor)
    VALUES('t','auxiliary_cost_reserved','missing','owner')`);
  expect(await review(budget(path))).toMatchObject({ matched: 2, mismatchLines: [], budget: {
    differences: [], consistent: false, countersConsistent: true, attributionConsistent: false,
    issues: { hasUnattributedRecords: true } } });
});

it("does not compare partial totals when a pinned digest differs", async () => {
  await inventory(final);
  const report = await review(budget("late.db"));
  expect(report.auxiliaryMismatchLines).toEqual([2]);
  expect(report).not.toHaveProperty("budget");
});

it("rejects a missing or unrelated budget and a substituted ledger view", async () => {
  await inventory(final);
  const path = file("other.db");
  await copyFile(file("final.db"), path);
  await jobSqlite(path, "run", "INSERT INTO control_budgets(tenant_id,id,limit_units) VALUES('t','other',100)");
  for (const name of ["other", "missing"]) {
    await expect(check("--paired-inventory", path, "pin", "inventory", "t", "owner", "--budget", name))
      .rejects.toMatchObject(invalid);
  }
  await jobSqlite(path, "run", "ALTER TABLE control_budgets RENAME TO saved_budgets");
  await jobSqlite(path, "run", "CREATE VIEW control_budgets AS SELECT * FROM saved_budgets");
  await expect(budget(path)).rejects.toMatchObject(invalid);
}, 15000);

it("allows one budget and known non-repeated policies only on paired modes", async () => {
  const base = ["final.db", "pin", "inventory", "t", "owner"];
  for (const args of [[...base, "--budget", "b"], ...[["--budget"], ["--budget", "bad/id"], ["--require-settled"],
    ["--budget", "b", "--unknown"], ["--budget", "b", "--budget", "b"],
    ["--budget", "b", "--reject-overrun", "--reject-overrun"]].map(flags => ["--paired-inventory", ...base, ...flags])]) {
    await expect(check(...args)).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("Usage:") });
  }
});

it("recovers pinned empty and pending components without treating pending as a final bill", async () => {
  await inventory(empty);
  expect(JSON.parse((await paired("after.db")).stdout)).toMatchObject({ matched: 2, requiresReview: false,
    auxiliary: { recordedComponents: 0, pendingComponents: 0 }, completeWorkflowCost: false });
  await inventory(pending);
  expect(JSON.parse((await paired("pending.db")).stdout)).toMatchObject({ matched: 2, requiresReview: false,
    auxiliary: { recordedComponents: 1, settledComponents: 0, pendingComponents: 1 } });
});

it("distinguishes SQL and auxiliary mismatches and counts a broken pair only once", async () => {
  await inventory(late);
  const result = await paired("before.db").catch(error => error);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ matched: 0, mismatchLines: [1, 2],
    sqlMismatchLines: [2], auxiliaryMismatchLines: [1, 2], requiresReview: true });
  expect(JSON.parse(result.stdout)).not.toHaveProperty("auxiliary");
});

it("separates a late zero bill from a new hold across reordered backups without writing or disclosing amounts", async () => {
  const inventoryDigest = await inventory(late), oldDigest = await inventory([pending[1], pending[0]], "old-");
  const files = ["pending.db", "late.db"];
  const before = await Promise.all(files.map(name => readFile(file(name))));
  const names = await readdir(dir);
  const result = await history();
  expect(JSON.parse(result.stdout)).toMatchObject({ inventoryDigest, matched: 2, requiresReview: false,
    earlier: { inventoryDigest: oldDigest, matched: 2, mismatchLines: [] },
    auxiliary: { recordedComponents: 2, pendingComponents: 1, settledComponents: 1 },
    continuity: { history: "extended", extendedIntents: 2, lateSettlements: 1, addedComponents: 1, addedSettled: 0 } });
  expect(result.stdout).not.toMatch(/fixture|owner|intentId|\.db|MicroUsd|model-1|billingRef/);
  for (const [index, name] of files.entries()) expect((await readFile(file(name))).equals(before[index])).toBe(true);
  expect(await readdir(dir)).toEqual(names);
});

it("classifies a final tool charge relative to the earlier reservation without double counting", async () => {
  await inventory(final);
  await inventory(pending, "old-");
  const fromPending = JSON.parse((await history("final.db")).stdout);
  expect(fromPending).toMatchObject({ requiresReview: false, auxiliary: { settledComponents: 2, pendingComponents: 0 },
    continuity: { extendedIntents: 2, lateSettlements: 1, addedComponents: 1, addedSettled: 1 } });
  await inventory(late, "old-");
  const fromLate = JSON.parse((await history("final.db", "late.db")).stdout);
  expect(fromLate).toMatchObject({ requiresReview: false, auxiliary: fromPending.auxiliary,
    continuity: { extendedIntents: 1, lateSettlements: 1, addedComponents: 0, addedSettled: 0 } });
});

it("accepts identical history only from distinct snapshots", async () => {
  await inventory(pending);
  await inventory([pending[1], pending[0]], "old-");
  await expect(history("pending.db")).rejects.toMatchObject(invalid);
  await copyFile(file("pending.db"), file("equal.db"));
  expect(JSON.parse((await history("equal.db")).stdout)).toMatchObject({ requiresReview: false,
    continuity: { history: "unchanged", extendedIntents: 0, lateSettlements: 0, addedComponents: 0 } });
});

it("reports earlier mismatches in earlier line order and suppresses continuity for either stale pin set", async () => {
  await inventory(late);
  await inventory([pending[1], pending[0]], "old-");
  const stale = await history("late.db", "after.db").catch(error => error);
  expect(stale.code).toBe(1);
  expect(JSON.parse(stale.stdout)).toMatchObject({ matched: 2, requiresReview: true, mismatchLines: [],
    earlier: { matched: 1, mismatchLines: [2], auxiliaryMismatchLines: [2], sqlMismatchLines: [] } });
  expect(JSON.parse(stale.stdout)).not.toHaveProperty("continuity");
  await inventory(pending);
  const current = await history().catch(error => error);
  expect(current.code).toBe(1);
  expect(JSON.parse(current.stdout)).toMatchObject({ matched: 0, earlier: { matched: 2 }, auxiliaryMismatchLines: [1, 2] });
  expect(JSON.parse(current.stdout)).not.toHaveProperty("continuity");
});

it("rejects reversed settlements even with two individually correct pins", async () => {
  await inventory(pending);
  await inventory(late, "old-");
  await expect(history("pending.db", "late.db")).rejects.toMatchObject(invalid);
});

it("requires both independent pins, the same SQL bindings and real auxiliary tables", async () => {
  await inventory(late);
  const wrongBindings: Pair[][] = [[pending[1]], [pending[0], [rows[1][0], rows[1][1], "other", pending[1][3]]],
    [[rows[0][0], rows[1][1], null, pending[0][3]], pending[1]]];
  for (const prior of wrongBindings) {
    await inventory(prior, "old-");
    await expect(history()).rejects.toMatchObject(invalid);
  }
  await inventory(pending, "old-");
  await writeFile(file("old-pin"), await sha256Text("bad"));
  await expect(history()).rejects.toMatchObject(invalid);
  const path = file("aux-view.db");
  await copyFile(file("late.db"), path);
  await jobSqlite(path, "run", "ALTER TABLE auxiliary_cost_settlements RENAME TO saved_costs");
  await jobSqlite(path, "run", "CREATE VIEW auxiliary_cost_settlements AS SELECT * FROM saved_costs");
  await expect(paired(path)).rejects.toMatchObject(invalid);
}, 15000);

const coverage = (snapshot: string, ...flags: string[]) =>
  check(snapshot, "pin", "inventory", "t", "owner", "--coverage", ...flags);
const coverageHistory = (current: string, earlier: string, ...flags: string[]) =>
  check("--sql-history", current, "pin", "inventory", earlier, "old-pin", "old-inventory", "t", "owner", "--coverage", ...flags);

it("exposes a shared omission even when both SQL inventories reproduce every pin", async () => {
  await inventory([rows[0]]);
  await inventory([rows[0]], "old-");
  expect(JSON.parse((await sqlHistory("late.db", "after.db")).stdout)).toHaveProperty("continuity");
  const result = await review(coverageHistory("late.db", "after.db"));
  const partial = { matched: 1, mismatchLines: [], requiresReview: true, coverage: {
    counts: { attributedSettlements: 2 }, settlementDelta: -1, attributionGaps: [], requiresReview: true } };
  expect(result).toMatchObject({ ...partial, earlier: partial, regressedCounters: [] });
  expect(result).not.toHaveProperty("continuity");
  expect(JSON.stringify(result)).not.toMatch(/\.db|fixture|intentId|tenantId|owner|budgetId|MicroUsd/);
});

it("detects an opening-only coverage gap with a complete closing inventory", async () => {
  await inventory();
  await inventory([rows[0]], "old-");
  const report = await review(coverageHistory("late.db", "after.db"));
  expect(report).toMatchObject({ matched: 2, coverage: { settlementDelta: 0, requiresReview: false },
    earlier: { coverage: { settlementDelta: -1, requiresReview: true } } });
  expect(report).not.toHaveProperty("continuity");
});

it("requires attribution at closing only and allows a pending opening bill to settle", async () => {
  await inventory([rows[0]]);
  const pendingReport = { counts: { admitted: 2, pendingBilling: 1, attributedSettlements: 1 },
    settlementDelta: 0, attributionGaps: ["pendingBilling"] };
  expect(JSON.parse((await coverage("before.db")).stdout).coverage).toMatchObject({
    ...pendingReport, requireAttribution: false, requiresReview: false });
  expect((await review(coverage("before.db", "--require-attribution"))).coverage).toMatchObject({
    ...pendingReport, requireAttribution: true, requiresReview: true });
  await inventory([rows[0]], "old-");
  await inventory([rows[1], rows[0]]);
  const report = JSON.parse((await coverageHistory("after.db", "before.db", "--require-attribution")).stdout);
  expect(report).toMatchObject({ requiresReview: false, regressedCounters: [],
    earlier: { coverage: { ...pendingReport, requireAttribution: false } },
    coverage: { requireAttribution: true, settlementDelta: 0, attributionGaps: [] },
    continuity: { retained: 1, added: { count: 1 } } });
});

it("separates refusals by tenant and flags lost refusals despite equal settlement counts", async () => {
  await inventory();
  await inventory(rows, "old-");
  const path = file("denials.db");
  await copyFile(file("after.db"), path);
  await jobSqlite(path, "run", "INSERT INTO control_tenants VALUES('other','Other')");
  await jobSqlite(path, "run", "INSERT INTO control_memberships VALUES('other','owner','owner',1)");
  for (const tenantId of ["t", "other"]) {
    await recordMissingReleaseDenial({ db: jobTransactionalDatabase(() => path), tenantId, principalId: "owner" },
      "deny", "agent", "absent", { target: "orders", metricId: "revenue", parameters: {} });
  }
  const before = await readFile(path);
  const result = JSON.parse((await coverage(path, "--require-attribution")).stdout);
  expect(result.coverage).toMatchObject({ counts: { recordedAttempts: 3, admitted: 2, missingReleaseRefusals: 1 },
    settlementDelta: 0, attributionGaps: [], requiresReview: false });
  const regression = await review(coverageHistory("after.db", path));
  expect(regression.regressedCounters).toEqual(["missingReleaseRefusals"]);
  expect(regression).not.toHaveProperty("continuity");
  expect((await readFile(path)).equals(before)).toBe(true);
}, 15000);

it("detects lost admissions separately from missing receipt evidence", async () => {
  await inventory();
  await inventory(rows, "old-");
  const path = file("gap.db");
  await copyFile(file("after.db"), path);
  await addZeroHold(path);
  expect((await review(coverage(path, "--require-attribution"))).coverage).toMatchObject({
    settlementDelta: 0, attributionGaps: ["missingEvidence"] });
  const report = await review(coverageHistory("after.db", path));
  expect(report).toMatchObject({ regressedCounters: ["admitted"], earlier: { coverage: { settlementDelta: 0 } } });
  expect(report).not.toHaveProperty("continuity");
});

it("counts an unlisted zero bill in another budget even when the selected budget balances", async () => {
  const path = file("two-budgets.db");
  await copyFile(file("after.db"), path);
  await jobSqlite(path, "run", "INSERT INTO control_budgets(tenant_id,id,limit_units) VALUES('t','second',100)");
  await addZeroHold(path, "second");
  const owner = { db: jobTransactionalDatabase(() => path), tenantId: "t", principalId: "owner" };
  await prepareIntentJob(owner, "i3", { BIGQUERY_PROJECT_ID: "demo-project", BIGQUERY_LOCATION: "US" });
  await jobSqlite(path, "run", `INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed)
    VALUES('t','i3','owner',1024)`);
  await jobSqlite(path, "run", `INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,observed_by,has_bytes)
    VALUES('t','i3','cancelled','owner',0)`);
  await reconcileBigQueryBill(owner, "i3", async key => ({ ...key, reference: "fixture:i3",
    status: "final", unit: "micro-USD", amount: 0 }));
  await inventory(empty);
  expect(JSON.parse((await budget(path)).stdout).requiresReview).toBe(false);
  const report = await review(check("--paired-inventory", path, "pin", "inventory", "t", "owner", "--coverage"));
  expect(report).toMatchObject({ matched: 2, coverage: { counts: { attributedSettlements: 3 }, settlementDelta: -1 } });
}, 30000);

it("checks paired snapshots across the tenant without treating model holds as pending SQL", async () => {
  await inventory(late);
  await inventory(pending, "old-");
  const report = JSON.parse((await check("--paired-history", "late.db", "pin", "inventory",
    "pending.db", "old-pin", "old-inventory", "t", "owner", "--coverage", "--require-attribution")).stdout);
  expect(report).toMatchObject({ auxiliary: { pendingComponents: 1 },
    coverage: { counts: { pendingBilling: 0, attributedSettlements: 2 }, settlementDelta: 0 },
    earlier: { coverage: { settlementDelta: 0 } }, continuity: { lateSettlements: 1 } });
  await inventory([late[0]]);
  const partial = await review(check("--paired-inventory", "late.db", "pin", "inventory", "t", "owner", "--coverage"));
  expect(partial.coverage.settlementDelta).toBe(-1);
});

it("withholds coverage comparisons for stale pins without masking the other copy", async () => {
  await inventory();
  await inventory(rows, "old-");
  const report = await review(coverageHistory("after.db", "before.db"));
  expect(report.coverage.settlementDelta).toBe(0);
  expect(report.earlier.mismatchLines).toEqual([2]);
  expect(report.earlier).not.toHaveProperty("coverage");
  expect(report).not.toHaveProperty("regressedCounters");
  expect(report).not.toHaveProperty("continuity");
});

it("refuses a replacement denial view in coverage mode", async () => {
  await inventory();
  const path = file("denial-view.db");
  await copyFile(file("after.db"), path);
  await jobSqlite(path, "run", "ALTER TABLE missing_release_denials RENAME TO saved_denials");
  await jobSqlite(path, "run", "CREATE VIEW missing_release_denials AS SELECT * FROM saved_denials");
  await expect(coverage(path)).rejects.toMatchObject(invalid);
});

it("keeps tenant coverage and single-budget policies mutually exclusive", async () => {
  await inventory(late);
  for (const flags of [["--require-attribution"], ["--coverage", "--coverage"], ["--coverage", "--unknown"],
    ["--coverage", "--require-attribution", "--require-attribution"], ["--coverage", "--budget", "b"],
    ["--budget", "b", "--coverage"], ["--coverage", "--require-settled"]]) {
    await expect(check("--paired-inventory", "late.db", "pin", "inventory", "t", "owner", ...flags))
      .rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("Usage:") });
  }
});

const batchCheck = (...files: string[]) => check("after.db", "pin", "inventory", "t", "owner", "--batches", ...files);

it("reconciles 101 actual receipts across two pinned batches and one tenant snapshot", async () => {
  const path = file("many-live.db");
  await copyFile(file("after.db"), path);
  const { db, close } = openPostgresSqliteControl(path);
  const owner = { db, tenantId: "t", principalId: "owner" };
  const all = [...rows];
  const sql = (query: string, ...args: string[]) => db.prepare(query).bind(...args).run();
  try {
    for (let n = 3; n <= 101; n++) {
      const id = "i" + n, contract = "c" + n, reservationId = "s" + n;
      await sql(`INSERT INTO approval_contracts(tenant_id,id,release_id,payload,created_by)
        SELECT tenant_id,?,release_id,json_set(payload,'$.id',?,'$.reservationId',?),'owner'
        FROM approval_contracts WHERE id='c'`, contract, contract, reservationId);
      await sql(`INSERT INTO execution_intents(tenant_id,id,contract_id,budget_id,reservation_id,principal_id,action_digest,reserved_units)
        SELECT tenant_id,?,?,budget_id,?,principal_id,action_digest,0 FROM execution_intents WHERE id='i'`, id, contract, reservationId);
      await prepareIntentJob(owner, id, { BIGQUERY_PROJECT_ID: "demo-project", BIGQUERY_LOCATION: "US" });
      await sql("INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t',?,'owner',1024)", id);
      await sql("INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,observed_by,has_bytes) VALUES('t',?,'failed','owner',0)", id);
      await reconcileBigQueryBill(owner, id, async key => ({ ...key, reference: "fixture:" + id,
        status: "final", unit: "micro-USD", amount: 0 }));
      const receipt = await exportSettledEvidence(owner, id);
      if (!receipt) throw new Error("Missing batch fixture");
      all.push([id, receipt.digest, null]);
    }
  } finally { close(); }
  await jobSqlite(path, "run", "VACUUM INTO ?", [file("many.db")]);
  const { digest, files } = await batches([all.slice(0, 100), all.slice(100)]);
  const before = await readFile(file("many.db"));
  const result = await check("many.db", "pin", "inventory", "t", "owner", "--batches", ...files,
    "--coverage", "--require-attribution");
  expect(JSON.parse(result.stdout)).toMatchObject({ inventoryDigest: digest, listed: 101, matched: 101,
    batches: [{ firstLine: 1, listed: 100, mismatchLines: [] }, { firstLine: 101, listed: 1, mismatchLines: [] }],
    coverage: { counts: { attributedSettlements: 101 }, settlementDelta: 0 }, archiveCompletenessVerified: false });
  expect((await readFile(file("many.db"))).equals(before)).toBe(true);
  await inventory(all.slice(0, 100));
  expect((await review(coverage("many.db"))).coverage.settlementDelta).toBe(-1);
}, 60000);

it("maps global mismatches to one-based batch lines without disclosing filenames", async () => {
  const { files } = await batches([[rows[1]], [rows[0], ["absent", rows[0][1], null]]]);
  const report = await review(batchCheck(...files, "--coverage"));
  expect(report).toMatchObject({ matched: 2, mismatchLines: [3],
    batches: [{ firstLine: 1, listed: 1, mismatchLines: [] }, { firstLine: 2, listed: 2, mismatchLines: [2] }] });
  expect(report).not.toHaveProperty("coverage");
  expect(JSON.stringify(report)).not.toMatch(/part-|absent|fixture|owner|\.db/);
});

it("allows SQL history to grow from a single list into reordered batches", async () => {
  await inventory([rows[0]], "old-");
  const { files } = await batches([[rows[1]], [rows[0]]]);
  const report = JSON.parse((await coverageBatchHistory("before.db", ...files, "--coverage")).stdout);
  expect(report).toMatchObject({ matched: 2, earlier: { matched: 1 }, continuity: { retained: 1, added: { count: 1 } } });
  expect(report.earlier).not.toHaveProperty("batches");
});

function coverageBatchHistory(old: string, ...args: string[]) {
  return check("--sql-history", "after.db", "pin", "inventory", old, "old-pin", "old-inventory", "t", "owner",
    "--batches", ...args);
}

it("preserves earlier batch line order and requires both index pins", async () => {
  const current = await batches([[rows[0]], [rows[1]]]);
  const prior = await batches([[rows[1]], [rows[0]]], "old-");
  const verify = () => coverageBatchHistory("before.db", ...current.files, "--earlier-batches", ...prior.files);
  const report = await review(verify());
  expect(report.earlier).toMatchObject({ mismatchLines: [1], batches: [{ mismatchLines: [1] }, { mismatchLines: [] }] });
  expect(report).not.toHaveProperty("continuity");
  await writeFile(file("old-pin"), current.digest);
  await expect(verify()).rejects.toMatchObject(invalid);
});

it("checks one budget and one append-only history across every batch", async () => {
  const current = await batches([[late[0]], [late[1]]]);
  const prior = await batches([[pending[1]], [pending[0]]], "old-");
  const verify = (...flags: string[]) => check("--paired-history", "late.db", "pin", "inventory",
    "pending.db", "old-pin", "old-inventory", "t", "owner", "--batches", ...current.files,
    "--earlier-batches", ...prior.files, "--budget", "b", ...flags);
  expect(JSON.parse((await verify()).stdout)).toMatchObject({ budget: { differences: [] },
    earlier: { budget: { differences: [] } }, continuity: { lateSettlements: 1, addedComponents: 1 } });
  expect(await review(verify("--require-settled"))).not.toHaveProperty("continuity");
});

it("rejects duplicate intent bindings across individually valid batches", async () => {
  const { files } = await batches([[rows[0]], [rows[1], [rows[0][0], rows[1][1], "other"]]]);
  await expect(batchCheck(...files)).rejects.toMatchObject(invalid);
});

it("binds batch order, count and exact bytes before reporting any receipts", async () => {
  const { files } = await batches([[rows[0]], [rows[1]]]);
  for (const paths of [[files[1], files[0]], [files[0]], [...files, "extra"]]) {
    await expect(batchCheck(...paths)).rejects.toMatchObject(invalid);
  }
  await writeFile(file(files[1]), JSON.stringify(rows[1]) + "\r\n");
  await expect(batchCheck(...files)).rejects.toMatchObject(invalid);
  await batches([[rows[0]], [rows[1]]]);
  await writeFile(file("pin"), await sha256Text("other index"));
  await expect(batchCheck(...files)).rejects.toMatchObject(invalid);
}, 15000);

it("bounds both batch size and batch count and refuses misplaced flags", async () => {
  const group = (offset: number, n: number) => Array.from({ length: n }, (_, i): Row => ["absent" + (i + offset), rows[0][1], null]);
  const limit = await batches(Array.from({ length: 10 }, (_, i) => group(100 * i, 100)));
  expect(await review(batchCheck(...limit.files))).toMatchObject({ listed: 1000, matched: 0 });
  for (const groups of [[group(0, 101)], Array.from({ length: 11 }, (_, i) => group(i, 1)), [[]]]) {
    await expect(batchCheck(...(await batches(groups)).files)).rejects.toMatchObject(invalid);
  }
  for (const flags of [[], ["--coverage"], ["a", "--batches", "b"], ["a", "--earlier-batches", "b"]]) {
    await expect(batchCheck(...flags)).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("Usage:") });
  }
}, 30000);

it("checks a growing SQL list against both backups without changing either copy", async () => {
  const inventoryDigest = await inventory([rows[1], rows[0]]);
  const baseline = await inventory([rows[0]], "old-");
  const copies = ["before.db", "after.db"];
  const readCopies = () => Promise.all(copies.map(name => readFile(file(name))));
  const bytes = await readCopies(), names = await readdir(dir);
  const result = await sqlHistory();
  expect(JSON.parse(result.stdout)).toEqual({ scope: "listed-snapshot-settlements-only",
    inventoryDigest, listed: 2, matched: 2, mismatchLines: [], requiresReview: false,
    earlier: { inventoryDigest: baseline, listed: 1, matched: 1, mismatchLines: [], requiresReview: false },
    continuity: { retained: 1, added: { count: 1 } },
    issuerAuthenticated: false, archiveCompletenessVerified: false, executionAuthorized: false });
  expect((await readCopies()).every((copy, i) => copy.equals(bytes[i]))).toBe(true);
  expect(await readdir(dir)).toEqual(names);
});

it("accepts reordered SQL snapshots without counting an addition and refuses a single shared copy", async () => {
  await inventory();
  await inventory([rows[1], rows[0]], "old-");
  expect(JSON.parse((await sqlHistory("late.db", "after.db")).stdout)).toMatchObject({
    matched: 2, earlier: { matched: 2 }, continuity: { retained: 2, added: { count: 0 } } });
  await expect(sqlHistory("after.db", "after.db")).rejects.toMatchObject(invalid);
});

it("locates a stale earlier SQL line even when all closing receipts verify", async () => {
  await inventory();
  await inventory([rows[1], rows[0]], "old-");
  const report = await review(sqlHistory());
  expect(report).toMatchObject({ matched: 2, mismatchLines: [],
    earlier: { matched: 1, mismatchLines: [1], requiresReview: true } });
  expect(report).not.toHaveProperty("continuity");
});

it("distinguishes lost retained SQL from missing additions in closing line order", async () => {
  await inventory([rows[1], rows[0]]);
  for (const [old, retainedMismatchLines, addedMismatchLines] of [
    [rows, [1], []], [[rows[0]], [], [1]]
  ] as const) {
    await inventory([...old], "old-");
    const report = await review(sqlHistory("before.db", "after.db"));
    expect(report).toMatchObject({ matched: 1, mismatchLines: [1], retainedMismatchLines, addedMismatchLines,
      earlier: { matched: old.length, requiresReview: false } });
    expect(report).not.toHaveProperty("continuity");
  }
});

it("refuses dropped or rebound SQL pins across backups even with equal totals", async () => {
  await inventory([rows[0]]);
  const earlier: Row[][] = [rows, [rows[1]], [[rows[0][0], rows[1][1], null]], [[rows[0][0], rows[0][1], "other"]]];
  for (const previous of earlier) {
    await inventory(previous, "old-");
    await expect(sqlHistory("late.db", "after.db")).rejects.toMatchObject(invalid);
  }
});

it("checks the earlier SQL pin and owner independently and forbids paired flags", async () => {
  await inventory();
  await inventory([rows[0]], "old-");
  await writeFile(file("old-pin"), await sha256Text("unrelated"));
  await expect(sqlHistory()).rejects.toMatchObject(invalid);
  await inventory([rows[0]], "old-");
  const copy = file("earlier-owner.db");
  await copyFile(file("before.db"), copy);
  await jobSqlite(copy, "run", "UPDATE control_memberships SET active=0 WHERE principal_id='owner'");
  await expect(sqlHistory("after.db", copy)).rejects.toMatchObject(invalid);
  await expect(check("--sql-history", "after.db", "pin", "inventory", "before.db", "old-pin", "old-inventory",
    "t", "owner", "--budget", "b")).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("Usage:") });
  await inventory(empty, "old-");
  await expect(sqlHistory()).rejects.toMatchObject(invalid);
});

it("reproduces both retained receipts from an isolated copy without changing files or printing contents", async () => {
  const inventoryDigest = await inventory([rows[1], rows[0]]);
  const before = await readFile(file("after.db")), names = await readdir(dir);
  expect(JSON.parse((await run()).stdout)).toEqual({ scope: "listed-snapshot-settlements-only", inventoryDigest,
    listed: 2, matched: 2, mismatchLines: [], requiresReview: false, issuerAuthenticated: false,
    archiveCompletenessVerified: false, executionAuthorized: false });
  expect((await readFile(file("after.db"))).equals(before)).toBe(true);
  expect(await readdir(dir)).toEqual(names);
}, 15000);

it("locates a pending settlement and a same-amount substitution by manifest line", async () => {
  await inventory([rows[1], rows[0]]);
  await expect(run("before.db")).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"mismatchLines":[1]') });
  await inventory([[rows[0][0], rows[1][1], null], [rows[1][0], rows[0][1], null]]);
  const result = await run().catch(error => error);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ matched: 0, requiresReview: true, mismatchLines: [1, 2] });
  expect(result.stdout).not.toMatch(/fixture|owner|intent|\.db|MicroUsd|i2/);
  await inventory([rows[0]]);
  expect(JSON.parse((await run()).stdout)).toMatchObject({ matched: 1, archiveCompletenessVerified: false });
});

it("rejects a view standing in for an export table", async () => {
  await inventory();
  const path = file("view.db");
  await copyFile(file("after.db"), path);
  await jobSqlite(path, "run", "ALTER TABLE control_memberships RENAME TO saved_memberships");
  await jobSqlite(path, "run", "CREATE VIEW control_memberships AS SELECT * FROM saved_memberships");
  await expect(run(path)).rejects.toMatchObject(invalid);
});

async function delegatedSnapshot() {
  const path = file(crypto.randomUUID() + ".db");
  const fixture = delegationFixture(() => path, (): CryptoKeyPair => enrolled);
  const enrolled: CryptoKeyPair = await fixture.keys();
  const job = await fixture.seedAmbiguousDelegation(async () => {});
  await jobSqlite(path, "apply-delegated-observations");
  await jobSqlite(path, "apply-delegated-billing");
  const owner = { db: fixture.db, tenantId: "t", principalId: "google:operator" }, audience = "test-gateway";
  await settleEvidenceFixture({ ...job, owner, audience, sql: fixture.sql, first: fixture.first, revoke: fixture.revoke });
  const result = await exportSettledEvidence(owner, job.intentId, audience);
  if (!result) throw new Error("Missing delegated fixture");
  return { path, owner: owner.principalId, row: [job.intentId, result.digest, audience] as Row };
}

it("requires the exact delegated audience even when the receipt digest matches", async () => {
  const { path, owner, row } = await delegatedSnapshot();
  await inventory([row]);
  expect(JSON.parse((await run(path, owner)).stdout)).toMatchObject({ matched: 1 });
  for (const wrong of [null, "other"]) {
    await inventory([[row[0], row[1], wrong]]);
    await expect(run(path, owner)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"mismatchLines":[1]') });
  }
}, 60000);

it("rechecks delegated SQL history on two legacy copies without auxiliary tables", async () => {
  const { path, owner, row } = await delegatedSnapshot();
  const earlier = file("prior-delegated.db");
  await copyFile(path, earlier);
  await inventory([row]);
  await inventory([row], "old-");
  const result = await sqlHistory(path, earlier, owner);
  expect(JSON.parse(result.stdout)).toMatchObject({ matched: 1, earlier: { matched: 1 }, continuity: { retained: 1 } });
  expect(result.stdout).not.toMatch(/test-gateway|google:operator|intentId|MicroUsd|\.db/);
  const wrong: Row = [row[0], row[1], null];
  await inventory([wrong]);
  await inventory([wrong], "old-");
  const report = await review(sqlHistory(path, earlier, owner));
  expect(report).toMatchObject({ mismatchLines: [1], retainedMismatchLines: [1], earlier: { mismatchLines: [1] } });
  expect(report).not.toHaveProperty("continuity");
}, 60000);

it("flags an ambiguous receipt event on a legacy 0026 copy without relying on newer constraints", async () => {
  const { path, owner, row } = await delegatedSnapshot();
  await inventory([row]);
  await jobSqlite(path, "run", `INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
    SELECT e.tenant_id,e.object_kind,e.object_id,e.actor,e.recorded_at FROM control_object_events e
    JOIN cost_settlements s ON s.tenant_id=e.tenant_id AND s.receipt_id=e.object_id
    WHERE e.object_kind='receipt' AND s.intent_id=?`, [row[0]]);
  const result = await run(path, owner).catch(error => error);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ matched: 0, listed: 1, mismatchLines: [1], requiresReview: true });
}, 60000);

it("rejects wrong tenant, reader and inactive owner without a partial report", async () => {
  await inventory();
  for (const [principal, tenant] of [["owner", "other"], ["user", "t"], ["inactive", "t"]]) {
    await expect(run("after.db", principal, tenant)).rejects.toMatchObject(invalid);
  }
});

it("refuses missing, duplicate, oversized and unpinned inputs", async () => {
  await inventory();
  await writeFile(file("inventory"), JSON.stringify(rows[0]));
  await expect(run()).rejects.toMatchObject(invalid);
  for (const entries of [[], [rows[0], rows[0]], Array.from({ length: 101 }, (_, i): Row => [String(i), rows[0][1], null])]) {
    await inventory(entries);
    await expect(run()).rejects.toMatchObject(invalid);
  }
  await expect(check("after.db", "inventory", "t", "owner")).rejects.toMatchObject({ code: 2, stdout: "" });
});

it.each(["-wal", "-shm", "-journal"])("rejects a detached copy with a %s sidecar before SQLite opens it", async suffix => {
  await inventory();
  const path = file("copy" + suffix + ".db");
  await copyFile(file("after.db"), path);
  await writeFile(path + suffix, "untouched");
  await expect(run(path)).rejects.toMatchObject(invalid);
  expect(await readFile(path + suffix, "utf8")).toBe("untouched");
});

it("refuses a clean WAL header, missing file, invalid header and old schema without creating files", async () => {
  await inventory();
  await copyFile(file("after.db"), file("wal.db"));
  await jobSqlite(file("wal.db"), "first", "PRAGMA journal_mode=WAL");
  await jobSqlite(file("old.db"), "setup-v6");
  const names = await readdir(dir);
  expect(names).not.toContain("wal.db-wal");
  for (const path of ["wal.db", "absent.db", "inventory", "old.db"]) {
    await expect(run(path)).rejects.toMatchObject(invalid);
  }
  expect(await readdir(dir)).toEqual(names);
}, 15000);
