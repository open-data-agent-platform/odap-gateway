import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { isEvidenceReceipt } from "../lib/control-objects";
import { reconcileDelegatedBill } from "../lib/delegated-billing";
import { handoffDelegatedRead } from "../lib/delegated-handoff";
import { prepareDelegatedJob } from "../lib/delegated-job-preparation";
import { observeDelegatedClaim } from "../lib/delegated-job-recovery";
import { delegationFixture } from "./fixtures/delegation";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const audience = "test-gateway";
const attempts = 40;

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: sorted.length, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
}

async function setup(path: string, index: number, cleanup: (() => void)[]) {
  // Reuse the local control binding and schema only. Neither warehouse is contacted.
  const { db, close } = openPostgresSqliteControl(path);
  cleanup.push(close);
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const sql = (q: string, params: string[] = []) => db.prepare(q).bind(...params).run();
  await sql("INSERT INTO control_tenants VALUES('t','Tenant')");
  await sql("INSERT INTO control_budgets(tenant_id,id,limit_units) VALUES('t','b',100)");
  const fixture = delegationFixture(() => path, () => pair, {
    db, sql, first: q => db.prepare(q).first(), migrate: async () => {} // Already installed the full schema.
  });
  const { intentId, contractId } = await fixture.seedAdmittedDelegation();
  const owner = { db, tenantId: "t", principalId: "google:operator" };
  const reader = new DatabaseSync(path, { readOnly: true });
  cleanup.push(() => reader.close());
  const read = reader.prepare(`SELECT r.payload,s.actual_units FROM evidence_receipts r
    JOIN cost_settlements s ON s.tenant_id=r.tenant_id AND s.receipt_id=r.id
    WHERE r.tenant_id=? AND r.id=? AND s.intent_id=?`);
  const reason = index % 5 === 0 ? "invalidQuery" : index % 5 === 1 ? "stopped" : null;
  const outcome = reason === "invalidQuery" ? "failed" : reason ? "cancelled" : "succeeded";
  const amount = outcome === "cancelled" ? 0 : 12;
  return async () => {
    const sent: string[] = [];
    const start = performance.now();
    const prepared = await prepareDelegatedJob(owner, audience, intentId);
    if (!prepared || prepared.replay) throw new Error("Missing new preparation");
    const ready = performance.now();
    const claim = await handoffDelegatedRead(owner, intentId,
      { audience, principalId: "google:reader", agentId: "reporter" },
      { target: "orders", metricId: "revenue", parameters: { year: 2026 } },
      async body => { sent.push(body); });
    if (claim.state !== "handed-off" || sent.length !== 1) throw new Error("Unexpected handoff");
    const { jobReference, configuration } = JSON.parse(sent[0]);
    const terminal = performance.now();
    const observed = await observeDelegatedClaim(owner, audience, intentId, async () => Response.json({
      jobReference, configuration: { jobType: "QUERY", labels: configuration.labels,
        query: { maximumBytesBilled: configuration.query.maximumBytesBilled } },
      status: { state: "DONE", ...(reason && { errorResult: { reason } }) }
    }));
    const recorded = performance.now();
    const settled = await reconcileDelegatedBill(owner, audience, intentId, async () => ({
      tenantId: owner.tenantId, jobReference, status: "final", unit: "micro-USD", reference: "fixture:timing", amount
    }));
    const id = "final_" + claim.jobReference.jobId;
    const row = read.get(owner.tenantId, id, intentId);
    const end = performance.now();
    if (typeof row?.payload !== "string") throw new Error("Committed receipt not visible");
    const receipt = JSON.parse(row.payload);
    expect(isEvidenceReceipt(receipt)).toBe(true);
    expect(receipt).toMatchObject({ id, intentId, contractId, tenantId: owner.tenantId, outcome });
    expect(observed.observation.state).toBe(outcome);
    expect(row.actual_units).toBe(amount);
    expect(settled).toEqual({ state: "settled", receipt, actualMicroUsd: amount, reference: "fixture:timing" });
    return { outcome, controlMs: end - start, receiptMs: end - terminal,
      prepareMs: ready - start, handoffMs: terminal - ready, observeMs: recorded - terminal, settleAndReadMs: end - recorded };
  };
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
    console.log("local-bq-timing", JSON.stringify({ width, attempts,
      failures: results.filter(r => r.outcome === "failed").length,
      cancellations: results.filter(r => r.outcome === "cancelled").length,
      controlMs: summarize(results.map(r => r.controlMs)), receiptMs: summarize(results.map(r => r.receiptMs)),
      prepareMs: summarize(results.map(r => r.prepareMs)), handoffMs: summarize(results.map(r => r.handoffMs)),
      observeMs: summarize(results.map(r => r.observeMs)), settleAndReadMs: summarize(results.map(r => r.settleAndReadMs)),
      controlAtOrAbove300Ms: results.filter(r => r.controlMs >= 300).length,
      receiptAbove5000Ms: results.filter(r => r.receiptMs > 5000).length }));
  } finally {
    network.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
