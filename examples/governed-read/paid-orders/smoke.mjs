import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { exerciseKit } from "./regressions.mjs";

const work = mkdtempSync(join(tmpdir(), "odap builder "));
after(() => rmSync(work, { recursive: true, force: true }));
const output = join(work, "paid orders");
const args = [join(import.meta.dirname, "build.mjs"), output];
const options = { encoding: "utf8", timeout: 90000 };
const built = JSON.parse(execFileSync(process.execPath, args, options));
const hash = name => createHash("sha256").update(readFileSync(join(output, name))).digest("hex");

test("shutdown blocks new sends without writing off stopped or uncertain reservations", () => {
  const exit = join(import.meta.dirname, "exit.mjs");
  const report = JSON.parse(execFileSync(process.execPath, [exit], options));
  assert.deepEqual(report, {
    synthetic: true, providerExecution: false, customerAcceptance: false, netCents: 1100, sends: 1,
    beforeClaim: "stopped", afterClaim: "already-claimed", readerDisabled: true,
    notFound: { pendingOutcome: 2, pendingBilling: 0, settled: 0, reservedMicroUsd: "160", spentMicroUsd: "0",
      claimedBill: "pending-terminal", claimedActualMicroUsd: null },
    estimated: { pendingOutcome: 1, pendingBilling: 1, settled: 0, reservedMicroUsd: "160", spentMicroUsd: "0",
      claimedBill: "pending-bill", claimedActualMicroUsd: null },
    reconciled: { pendingOutcome: 1, pendingBilling: 0, settled: 1, reservedMicroUsd: "80", spentMicroUsd: "12",
      claimedBill: "settled", claimedActualMicroUsd: 12 },
    outstanding: "stopped-read-reservation",
  });
});

test("shutdown never accepts an external ledger", () => {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "exit.mjs"), "existing.db"], options);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /This synthetic exercise takes no arguments/);
  assert.equal(result.stdout, "");
});

test("ship just the offline programs, synthetic trace, license and inventory", () => {
  assert.deepEqual(readdirSync(output).sort(), [
    "LICENSE", "manifest.json", "odap-evidence.cjs", "replay.cjs", "review.mjs", "trace.json",
  ]);
  assert.equal(hash("manifest.json"), built.manifestSha256);
  assert.equal(hash("review.mjs"), built.reviewerSha256);
  assert.deepEqual(built.result, {
    version: "paid-orders-review-2", synthetic: true, fixedAndFresh: true,
    paidNetCents: 1100, changedFilterSends: 0, newlyApprovedNetCents: 3900,
    tenantAndRevocationBlocked: true, expiryOffsetsMs: [-1, 0, 1], claimAtExpiryBlocked: true,
    staleReleaseSends: 0, revisedNetCents: 950, sendsWithLostAck: 1,
    estimateMicroUsd: 9, reservedMicroUsd: 80, maximumBytesBilled: 17592186,
    pendingActualMicroUsd: null, finalMicroUsd: 12, editedAndUnknownRejected: true,
    issuerAuthenticated: false, providerExecution: false, independentReview: false,
  });
});

test("never overwrite a review delivery", () => {
  const result = spawnSync(process.execPath, args, options);
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /EEXIST/);
  assert.equal(result.stdout, "");
  assert.equal(hash("manifest.json"), built.manifestSha256);
});

exerciseKit(output);
