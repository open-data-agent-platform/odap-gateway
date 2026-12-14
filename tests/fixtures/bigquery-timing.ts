import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import type { D1Database } from "../../lib/d1";
import { isEvidenceReceipt } from "../../lib/control-objects";
import { reconcileDelegatedBill } from "../../lib/delegated-billing";
import { handoffDelegatedRead } from "../../lib/delegated-handoff";
import { prepareDelegatedJob } from "../../lib/delegated-job-preparation";
import { observeDelegatedClaim } from "../../lib/delegated-job-recovery";

const audience = "test-gateway";
export type TimingJob = { intentId: string; contractId: string; index: number };

export function timingReader(db: D1Database, reader: DatabaseSync) {
  const owner = { db, tenantId: "t", principalId: "google:operator" };
  const read = reader.prepare(`SELECT r.payload,s.actual_units FROM evidence_receipts r
    JOIN cost_settlements s ON s.tenant_id=r.tenant_id AND s.receipt_id=r.id
    WHERE r.tenant_id=? AND r.id=? AND s.intent_id=?`);
  return async ({ intentId, contractId, index }: TimingJob) => {
    const reason = index % 5 === 0 ? "invalidQuery" : index % 5 === 1 ? "stopped" : null;
    const outcome = reason === "invalidQuery" ? "failed" : reason ? "cancelled" : "succeeded";
    const amount = outcome === "cancelled" ? 0 : 12;
    const reference = "fixture:timing:" + index;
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
      tenantId: owner.tenantId, jobReference, status: "final", unit: "micro-USD", reference, amount
    }));
    const id = "final_" + claim.jobReference.jobId;
    const row = read.get(owner.tenantId, id, intentId);
    const end = performance.now();
    if (typeof row?.payload !== "string") throw new Error("Committed receipt not visible");
    const receipt = JSON.parse(row.payload);
    assert(isEvidenceReceipt(receipt));
    assert.equal(receipt.id, id);
    assert.equal(receipt.intentId, intentId);
    assert.equal(receipt.contractId, contractId);
    assert.equal(receipt.tenantId, owner.tenantId);
    assert.equal(receipt.outcome, outcome);
    assert.equal(observed.observation.state, outcome);
    assert.equal(row.actual_units, amount);
    assert.deepEqual(settled, { state: "settled", receipt, actualMicroUsd: amount, reference });
    return { index, outcome, controlMs: end - start, receiptMs: end - terminal,
      prepareMs: ready - start, handoffMs: terminal - ready, observeMs: recorded - terminal, settleAndReadMs: end - recorded };
  };
}

export type TimingSample = Awaited<ReturnType<ReturnType<typeof timingReader>>>;
