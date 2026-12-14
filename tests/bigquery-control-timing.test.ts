import { on, once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";
import { expect, it, vi } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { recordHumanGrant } from "../lib/contract-human-grants";
import { requestMetricContract } from "../lib/contract-requests";
import { timingReader, type TimingJob, type TimingSample } from "./fixtures/bigquery-timing";
import { installedDelegationFixture } from "./fixtures/delegation";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const attempts = 40;

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: sorted.length, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
}

function report(results: TimingSample[]) {
  return {
    attempts: results.length,
    failures: results.filter(r => r.outcome === "failed").length,
    cancellations: results.filter(r => r.outcome === "cancelled").length,
    controlMs: summarize(results.map(r => r.controlMs)), receiptMs: summarize(results.map(r => r.receiptMs)),
    prepareMs: summarize(results.map(r => r.prepareMs)), handoffMs: summarize(results.map(r => r.handoffMs)),
    observeMs: summarize(results.map(r => r.observeMs)), settleAndReadMs: summarize(results.map(r => r.settleAndReadMs)),
    controlAtOrAbove300Ms: results.filter(r => r.controlMs >= 300).length,
    receiptAbove5000Ms: results.filter(r => r.receiptMs > 5000).length
  };
}

async function setup(path: string, index: number, cleanup: (() => void)[]) {
  // Reuse the local control binding and schema only. Neither warehouse is contacted.
  const { db, close } = openPostgresSqliteControl(path);
  cleanup.push(close);
  const fixture = await installedDelegationFixture(db);
  const { intentId, contractId } = await fixture.seedAdmittedDelegation();
  const reader = new DatabaseSync(path, { readOnly: true });
  cleanup.push(() => reader.close());
  const measure = timingReader(db, reader);
  return () => measure({ intentId, contractId, index });
}

it.each([1, 4])("measures delegated BigQuery control and committed receipts at batch width %i", async width => {
  const dir = await mkdtemp(join(tmpdir(), "odap-bq-timing-"));
  const schema = join(dir, "empty.sqlite");
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network call"));
  try {
    initializePostgresLocalFixture(schema);
    const results = [];
    for (let offset = 0; offset < attempts; offset += width) {
      const cleanup: (() => void)[] = [];
      try {
        const batch = [];
        for (let index = offset; index < offset + width; index++) {
          const path = join(dir, index + ".sqlite");
          await copyFile(schema, path);
          batch.push(await setup(path, index, cleanup));
        }
        for (const result of await Promise.allSettled(batch.map(measure => measure()))) {
          if (result.status === "rejected") throw result.reason;
          results.push(result.value);
        }
      } finally { for (const close of cleanup.reverse()) close(); }
    }
    expect(network).not.toHaveBeenCalled();
    expect(results).toHaveLength(attempts);
    console.log("local-bq-timing", JSON.stringify({ width, ...report(results) }));
  } finally {
    network.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

async function admitNext(f: Awaited<ReturnType<typeof installedDelegationFixture>>, index: number) {
  const request = { requestId: "req" + index, releaseId: "released", requestedAgentId: "reporter" };
  const action = { profile: "odap.metric-read.v1", target: "orders", metricId: "revenue", parameters: { year: 2026 } };
  const grantId = "grant" + index, access = { db: f.db, tenantId: "t", principalId: "google:reader" };
  expect(await requestMetricContract(access, { ...request, action })).toBeTruthy();
  expect(await recordHumanGrant({ ...access, principalId: "google:owner" },
    { ...request, grantId, requesterId: access.principalId, reviewedAction: action, policyRevision: "p1" })).toBeTruthy();
  const { delegationId, challenge } = await f.challenge("t", grantId);
  expect((await f.post("t/delegation-proofs", { delegationId, signature: await f.sign(challenge) })).status).toBe(201);
  const issued = await f.post("t/contract-issuances", { delegationId }, "reader");
  expect(issued.status).toBe(201);
  const { contractId } = (await issued.json() as { issuance: { contractId: string } }).issuance;
  const admitted = await f.post("t/budget-admissions", { contractId }, "reader");
  expect(admitted.status).toBe(201);
  return { contractId, intentId: (await admitted.json() as { admission: { intentId: string } }).admission.intentId };
}

function startLane(entry: string, path: string, barrier: SharedArrayBuffer, rounds: number) {
  const worker = new Worker(entry, { workerData: { path, barrier, rounds }, env: {} });
  const replies = on(worker, "message", { close: ["exit"] });
  const exit = once(worker, "exit").then(([code]) => code, () => -1);
  const receive = async () => {
    const message = await replies.next();
    if (message.done) throw new Error("Timing worker exited before replying");
    return message.value[0];
  };
  return { worker, exit, async ready(job: TimingJob) {
    worker.postMessage(job);
    expect(await receive()).toBe("ready");
  }, async sample(): Promise<TimingSample> { return receive(); } };
}

it("reconciles concurrent writers on a shared budget and WAL file", async () => {
  const full = process.env.ODAP_TIMING_STRESS === "1";
  const width = full ? 4 : 2, rounds = full ? 60 : 5;
  const dir = await mkdtemp(join(tmpdir(), "odap-bq-shared-"));
  const path = join(dir, "control.sqlite"), entry = join(dir, "lane.cjs");
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const lanes: ReturnType<typeof startLane>[] = [];
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network call"));
  let store: ReturnType<typeof openPostgresSqliteControl> | undefined;
  try {
    await build({ entryPoints: ["tests/fixtures/bigquery-timing-worker.ts"], outfile: entry,
      bundle: true, format: "cjs", platform: "node", target: "node24" });
    initializePostgresLocalFixture(path);
    store = openPostgresSqliteControl(path);
    const fixture = await installedDelegationFixture(store.db);
    await fixture.sql("UPDATE control_budgets SET limit_units=4000 WHERE tenant_id='t' AND id='b'");
    const first = await fixture.seedAdmittedDelegation();
    const ledger = () => fixture.first(`SELECT reserved_units,spent_units,overrun_units,
      (SELECT count(*) FROM dispatch_claims) claims, (SELECT count(*) FROM cost_settlements) bills,
      (SELECT count(*) FROM evidence_receipts) receipts FROM control_budgets WHERE tenant_id='t' AND id='b'`);
    for (let i = 0; i < width; i++) lanes.push(startLane(entry, path, gate.buffer, rounds));
    const results: TimingSample[] = [];
    let spent = 0;
    for (let round = 0; round < rounds; round++) {
      const jobs: TimingJob[] = [];
      for (let index = round * width; index < (round + 1) * width; index++) {
        const ids = index === 0 ? first : await admitNext(fixture, index);
        jobs.push({ index, intentId: ids.intentId, contractId: ids.contractId });
      }
      expect(await ledger()).toMatchObject({ reserved_units: 80 * width, spent_units: spent, overrun_units: 0 });
      await Promise.all(lanes.map((lane, i) => lane.ready(jobs[i])));
      Atomics.store(gate, 0, round + 1);
      Atomics.notify(gate, 0);
      const batch = await Promise.all(lanes.map(lane => lane.sample()));
      expect(batch.map(r => r.index)).toEqual(jobs.map(job => job.index));
      results.push(...batch);
      spent += 12 * batch.filter(r => r.outcome !== "cancelled").length;
      expect(await ledger()).toEqual({ reserved_units: 0, spent_units: spent, overrun_units: 0,
        claims: results.length, bills: results.length, receipts: 2 * results.length });
    }
    expect(await Promise.all(lanes.map(lane => lane.exit))).toEqual(Array(width).fill(0));
    expect(spent).toBe(width * rounds * 4 / 5 * 12);
    expect(network).not.toHaveBeenCalled();
    console.log("shared-bq-timing", JSON.stringify({ width, rounds, spent, ...report(results) }));
  } finally {
    await Promise.allSettled(lanes.map(lane => lane.worker.terminate()));
    network.mockRestore();
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 240_000);
