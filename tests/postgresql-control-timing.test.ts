import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { isEvidenceReceipt } from "../lib/control-objects";
import { claimPostgresRead, observePostgresRead, preparePostgresDispatch } from "../lib/postgresql-control";
import { recordPostgresFailure } from "../lib/postgresql-terminal";
import { approvePostgresFixture, pgAccess, publishPostgresFixture, seedPostgresControl } from "./fixtures/postgresql-control";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: sorted.length, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
}

it.each([1, 4])("measures local control and committed receipt visibility at batch width %i", async width => {
  const dir = await mkdtemp(join(tmpdir(), "odap-pg-timing-"));
  const path = join(dir, "control.sqlite");
  const attempts = 40;
  try {
    initializePostgresLocalFixture(path);
    const store = openPostgresSqliteControl(path);
    try {
      await seedPostgresControl(store.db, undefined, attempts, undefined, width);
      await publishPostgresFixture(store.db);
      const access = pgAccess(store.db);
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        const read = reader.prepare("SELECT payload FROM evidence_receipts WHERE tenant_id=? AND id=?");
        async function measure(index: number) {
          const request = "read-" + index, intent = "attempt-" + index;
          const failed = index % 5 === 0;
          const id = (failed ? "pg-failed-" : "pg-observed-") + intent;
          const start = performance.now();
          const { row } = await preparePostgresDispatch(access, request);
          if (!await claimPostgresRead(access, row, intent)) throw new Error("Claim not recorded");
          // Inject a synthetic terminal signal; no warehouse or network call.
          const terminal = performance.now();
          const recorded = failed
            ? await recordPostgresFailure(access, request, intent, row.statement_digest, "42501")
            : await observePostgresRead(access, request, intent, "succeeded");
          const payload = read.get(access.tenantId, id)?.payload;
          const end = performance.now();
          if (!recorded || typeof payload !== "string") throw new Error("Receipt not visible");
          const receipt = JSON.parse(payload);
          expect(isEvidenceReceipt(receipt)).toBe(true);
          expect(receipt).toMatchObject({ id, intentId: intent, contractId: row.contract_id,
            outcome: failed ? "failed" : "succeeded" });
          return { failed, controlMs: end - start, receiptMs: end - terminal };
        }
        const results = [];
        for (let offset = 0; offset < attempts; offset += width) {
          const batch = Array.from({ length: width }, (_, i) => offset + i);
          for (const index of batch) await approvePostgresFixture(store.db, "read-" + index);
          const settled = await Promise.allSettled(batch.map(measure));
          for (const result of settled) {
            if (result.status === "rejected") throw result.reason;
            results.push(result.value);
          }
        }
        expect(results).toHaveLength(attempts);
        expect(read.get(access.tenantId, "pg-observed-attempt-0")).toBeUndefined();
        console.log("local-pg-timing", JSON.stringify({ width, attempts, syntheticFailures: results.filter(r => r.failed).length,
          controlMs: summarize(results.map(r => r.controlMs)), receiptMs: summarize(results.map(r => r.receiptMs)) }));
      } finally { reader.close(); }
    } finally { store.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);
