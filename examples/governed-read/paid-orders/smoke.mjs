import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

function saveRerun(file, kit = output, pin = built.manifestSha256) {
  const result = spawnSync(process.execPath, [join(kit, "review.mjs"), pin, "--save-rerun", file], options);
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test("retain the checked rerun and bind the report to the original manifest and the exact bytes", () => {
  const file = join(work, "fresh run.json");
  const result = saveRerun(file);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const bytes = readFileSync(file);
  const fresh = JSON.parse(bytes);
  const fixed = JSON.parse(readFileSync(join(output, "trace.json")));
  assert.notEqual(fixed.paid.intentId, fresh.paid.intentId);
  assert.equal(fresh.paid.bundle.final.intentId, fresh.paid.intentId);
  assert.equal(fresh.paid.netCents, 1100);
  assert.deepEqual(JSON.parse(result.stdout), { ...built.result, rerun: {
    manifestSha256: built.manifestSha256, traceSha256: createHash("sha256").update(bytes).digest("hex"),
    node: process.version, platform: process.platform, arch: process.arch,
  } });
  assert.equal(hash("manifest.json"), built.manifestSha256);
});

test("never save a rerun inside the kit", () => {
  const file = join(output, "fresh.json");
  const result = saveRerun(file);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Save outside the review kit/);
  assert.equal(result.stdout, "");
  assert(!existsSync(file));
});

test("never replace a retained rerun or report a write failure as success", () => {
  const file = join(work, "prior.json");
  writeFileSync(file, "prior");
  const result = saveRerun(file);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /EEXIST/);
  assert.equal(result.stdout, "");
  assert.equal(readFileSync(file, "utf8"), "prior");
});

test("wrong manifest leaves no return trace", () => {
  const file = join(work, "rejected.json");
  const result = saveRerun(file, output, "0".repeat(64));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unexpected review manifest/);
  assert.equal(result.stdout, "");
  assert(!existsSync(file));
});

test("a fresh paid intent cannot hide another case reusing a fixed reservation", () => {
  const kit = join(work, "reused"), file = join(work, "mixed.json");
  cpSync(output, kit, { recursive: true });
  const fresh = JSON.parse(execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(kit, "replay.cjs")], options));
  const fixed = JSON.parse(readFileSync(join(kit, "trace.json")));
  fresh.expiry.contract.reservationId = fixed.stale.contract.reservationId;
  const replay = "console.log(" + JSON.stringify(JSON.stringify(fresh)) + ");";
  const manifest = JSON.parse(readFileSync(join(kit, "manifest.json")));
  writeFileSync(join(kit, "replay.cjs"), replay);
  manifest.files["replay.cjs"] = createHash("sha256").update(replay).digest("hex");
  const raw = JSON.stringify(manifest);
  writeFileSync(join(kit, "manifest.json"), raw);
  const result = saveRerun(file, kit, createHash("sha256").update(raw).digest("hex"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Duplicate reservationId/);
  assert.equal(result.stdout, "");
  assert(!existsSync(file));
});

function capture(dir, kit = output, reviewer = built.reviewerSha256, manifest = built.manifestSha256) {
  const script = join(import.meta.dirname, "capture.mjs");
  const result = spawnSync(process.execPath, [script, reviewer, manifest, dir], { ...options, cwd: kit });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test("capture preserves the runner's exact output and binds both files to this check", () => {
  const dir = join(work, "review return");
  const result = capture(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(readdirSync(dir).sort(), ["capture.json", "report.json", "rerun.json"]);
  const bytes = readFileSync(join(dir, "report.json"));
  const trace = readFileSync(join(dir, "rerun.json"));
  const traceSha256 = createHash("sha256").update(trace).digest("hex");
  const rerun = { manifestSha256: built.manifestSha256, traceSha256,
    node: process.version, platform: process.platform, arch: process.arch };
  assert.deepEqual(bytes, Buffer.from(JSON.stringify({ ...built.result, rerun }) + "\n"));
  const index = { reviewerSha256: built.reviewerSha256, manifestSha256: built.manifestSha256,
    exitCode: 0, reportSha256: createHash("sha256").update(bytes).digest("hex"), traceSha256 };
  assert.deepEqual(JSON.parse(result.stdout), index);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "capture.json"))), index);
  assert.notEqual(JSON.parse(trace).paid.intentId, JSON.parse(readFileSync(join(output, "trace.json"))).paid.intentId);
  assert.equal(hash("manifest.json"), built.manifestSha256);
  const again = capture(dir);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /EEXIST/);
  assert.equal(again.stdout, "");
  assert.deepEqual(readFileSync(join(dir, "report.json")), bytes);
});

test("capture checks both external pins before creating the return directory", () => {
  const dir = join(work, "unverified");
  for (const [runner, manifest, error] of [
    ["0".repeat(64), built.manifestSha256, /Unexpected reviewer/],
    [built.reviewerSha256, "0".repeat(64), /Unexpected manifest/],
  ]) {
    const result = capture(dir, output, runner, manifest);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.equal(result.stdout, "");
    assert(!existsSync(dir));
  }
});

test("capture refuses to create a return inside the kit", () => {
  const dir = join(output, "unwanted");
  const result = capture(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Save outside the review kit/);
  assert.equal(result.stdout, "");
  assert(!existsSync(dir));
});

test("failed kit verification cannot leave a completion record", () => {
  const kit = join(work, "inconsistent kit"), dir = join(work, "unfinished");
  cpSync(output, kit, { recursive: true });
  writeFileSync(join(kit, "trace.json"), "{}");
  const result = capture(dir, kit);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Review exited with status 1/);
  assert.equal(result.stdout, "");
  assert.deepEqual(readdirSync(dir), []);
});

exerciseKit(output);
