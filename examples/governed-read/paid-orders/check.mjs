// Verify a fixed delivery, then exercise its bundled Gateway path with fresh IDs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const hash = data => createHash("sha256").update(data).digest("hex");
const digest = value => "sha256:" + hash(JSON.stringify(value));
const files = ["LICENSE", "odap-evidence.cjs", "replay.cjs", "review.mjs", "trace.json"];
function read(name) {
  const path = join(root, name);
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.size < 4 * 1024 * 1024, "Expected a regular review file");
  return readFileSync(path);
}

function checkInventory(pin, extraFiles) {
  const expected = [...files, ...extraFiles].sort();
  assert.match(pin, /^[0-9a-f]{64}$/);
  const raw = read("manifest.json");
  assert.equal(hash(raw), pin, "Unexpected review manifest");
  const manifest = JSON.parse(raw.toString("utf8"));
  assert.equal(manifest.version, "paid-orders-review-2");
  assert.equal(manifest.synthetic, true);
  assert.equal(manifest.node, process.version);
  assert.deepEqual(Object.keys(manifest.files).sort(), expected);
  assert.deepEqual(readdirSync(root).sort(), [...expected, "manifest.json"].sort());
  for (const name of expected) assert.equal(hash(read(name)), manifest.files[name], name);
}

function run(name, args = [], error = null) {
  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(root, name), ...args],
    { encoding: "utf8", cwd: root, timeout: 60000, env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "" } });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.equal(child.status, error ? 1 : 0, child.stderr.slice(-512));
  assert.equal(child.stderr.trim(), error ?? "");
  if (!error) return JSON.parse(child.stdout);
  assert.equal(child.stdout, "");
}

function verify(dir, item, testEdits = false) {
  const { bundle, intentId, actionDigest, job } = item;
  assert.equal(bundle.contract.actionDigest, actionDigest);
  assert.equal(digest(item.action), actionDigest);
  assert.equal(bundle.delegation.claimDigest, digest(job));
  assert.equal(bundle.contract.id, item.contractId);
  assert.equal(bundle.job.jobId, job.jobReference.jobId);
  assert.equal(bundle.job.maximumBytesBilled, 17592186);
  assert.equal(bundle.job.claimedBy, "google:operator");
  assert.equal(digest(bundle), item.digest);
  const bundlePath = join(dir, "evidence.json"), pinPath = join(dir, "pin.sha256");
  const args = ["verify-settled-evidence", bundlePath, "t", intentId, pinPath, "--audience", "test-gateway"];
  writeFileSync(bundlePath, JSON.stringify(bundle));
  writeFileSync(pinPath, item.digest);
  const result = run("odap-evidence.cjs", args);
  assert.deepEqual(result, { consistent: true, issuerAuthenticated: false, digest: item.digest,
    receiptId: bundle.final.id, outcome: "succeeded", actualMicroUsd: 12,
    delegation: { audience: "test-gateway", claimDigest: digest(job) } });
  if (testEdits) {
    const changed = structuredClone(bundle);
    changed.bill.actualMicroUsd = changed.settlement.actualMicroUsd = 13;
    writeFileSync(bundlePath, JSON.stringify(changed));
    run("odap-evidence.cjs", args, "Evidence checksum mismatch");
    const unknown = { ...bundle, profile: "unsupported.review.v999" };
    writeFileSync(bundlePath, JSON.stringify(unknown));
    writeFileSync(pinPath, digest(unknown));
    run("odap-evidence.cjs", args, "Unreadable or invalid evidence input");
  }
}

function inspectBoundaries(trace) {
  const { paid, stale, replacement, expiry, revoked } = trace;
  for (const item of [stale, expiry, revoked]) {
    assert.equal(item.contract.id, item.contractId);
    assert.deepEqual(item.action, paid.action);
    assert.equal(item.actionDigest, item.contract.actionDigest);
    assert.equal(item.contract.actionDigest, paid.actionDigest);
    assert.deepEqual(item.release, paid.bundle.release);
    assert.equal(item.contract.semanticReleaseId, item.release.id);
    for (const key of ["sourceRevision", "target", "principalId", "agentId", "tenantId", "policyRevision"]) {
      assert.equal(item.contract[key], paid.bundle.contract[key]);
    }
  }
  assert.equal(expiry.expiresAt, expiry.contract.expiresAt);
  assert(Date.parse(expiry.priceExpiry) > Date.parse(expiry.expiresAt) + 1, "Competing scan expiry");
  assert.deepEqual(expiry.attempts, [-1, 0, 1].map(start => ({
    start, steps: start < 0 ? ["read:-1", "claim:0"] : ["read:" + start],
    diagnostic: start < 0 ? "Delegated handoff not confirmed" : "Delegated handoff unavailable",
    claims: 0, sends: 0,
  })));
  assert.deepEqual(trace.revised, { ...trace.definition, measure: { aggregate: "SUM", column: "after_tax_cents" } });
  assert.deepEqual(replacement.action, stale.action);
  assert.equal(replacement.actionDigest, stale.actionDigest);
  assert.equal(replacement.bundle.release.sourceRevision, stale.release.sourceRevision);
  assert.notEqual(replacement.bundle.release.id, stale.release.id);
  assert.notEqual(replacement.bundle.release.definitionDigest, stale.release.definitionDigest);
  assert.notEqual(replacement.bundle.contract.authority.reference, stale.contract.authority.reference);
}

function inspect(dir, trace, used) {
  const { paid, refused, reapproved, recovery, revoked } = trace;
  const { stale, expiry, replacement } = trace;
  assert.equal(trace.version, "paid-orders-review-2");
  assert.equal(trace.synthetic, true);
  assert.equal(trace.providerExecution, false);
  assert.deepEqual(trace.rows, [["paid", 2026, 1250, 1100], ["paid", 2026, -150, -150],
    ["refunded", 2026, 3900, 3600], ["paid", 2025, 7000, 6400]]);
  const requests = [paid, reapproved, recovery, revoked, stale, expiry, replacement];
  // One set spans every case in both the fixed and fresh synthetic runs.
  for (const item of requests) {
    const contract = (item.bundle ?? item).contract;
    const ids = { contractId: item.contractId, intentId: item.intentId, reservationId: contract.reservationId };
    for (const [key, id] of Object.entries(ids)) {
      assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert(!used.has(id), "Duplicate " + key);
      used.add(id);
    }
  }
  inspectBoundaries(trace);
  for (const item of [paid, reapproved, recovery, replacement]) {
    const status = item === reapproved ? "refunded" : "paid";
    assert.equal(item.bundle.release.definitionDigest, digest(item === replacement ? trace.revised : trace.definition));
    assert.deepEqual(item.action.parameters, { status, year: 2026 });
    assert.equal(item.netCents, item === replacement ? 950 : status === "paid" ? 1100 : 3900);
    assert.equal(item.sends, 1);
    assert.equal(item.handoff, item === recovery ? "observation-required" : "handed-off");
    assert.deepEqual(item.before.jobReference, item.job.jobReference);
    assert.equal(item.before.observation, null);
    assert.deepEqual(item.lookedUp, [item.job.jobReference]);
    assert.equal(item.execution, "succeeded");
    assert.equal(item.bundle.job.jobId, item.before.jobReference.jobId);
    assert.deepEqual(item.beforeSettlement, { actualMicroUsd: null, estimateMicroUsd: 9,
      maximumBytesBilled: 17592186, reservedMicroUsd: 80, state: "pending-bill" });
    assert.equal(item.settlement, "settled");
    assert.equal(item.actualMicroUsd, 12);
    verify(dir, item, item === paid);
  }
  assert.equal(refused.contractId, paid.contractId);
  assert.notEqual(paid.bundle.job.jobId, recovery.bundle.job.jobId);
  assert.equal(refused.intentId, paid.intentId);
  assert.notEqual(paid.actionDigest, reapproved.actionDigest);
  assert.equal(recovery.actionDigest, paid.actionDigest);
  assert.equal(revoked.actionDigest, paid.actionDigest);
  assert(Number.isFinite(Date.parse(revoked.revokedAt)));
  for (const [change, attempt] of Object.entries({ filter: refused.filter, tenant: refused.tenant,
    retry: recovery.retry, revoked: revoked.refusal, release: stale.refusal })) {
    assert.equal(attempt.change, change);
    assert.equal(attempt.diagnostic, "Delegated handoff unavailable");
    assert.equal(attempt.attemptedTenant, change === "tenant" ? "other" : "t");
    assert.equal(attempt.attemptedDigest, digest(attempt.attemptedAction));
    assert.equal(attempt.attemptedDigest, change === "filter" ? reapproved.actionDigest : paid.actionDigest);
    assert.equal(attempt.priorSends, change === "retry" ? 1 : 0);
    assert.equal(attempt.additionalSends, 0);
  }
}

export function checkKit(extraFiles = [], checkExtra) {
  assert.equal(process.version, "v24.22.1", "Use the pinned Node runtime");
  const [pin, mode, destination] = process.argv.slice(2);
  assert(process.argv.length === 3 || (process.argv.length === 5 && mode === "--save-rerun" && destination.endsWith(".json")),
    "Usage: node review.mjs <trusted-manifest-sha256> [--save-rerun <new-file.json>]");
  checkInventory(pin, extraFiles);
  const output = destination && resolve(destination);
  if (output) {
    const parent = statSync(dirname(output)), kit = statSync(root);
    assert(parent.isDirectory() && (parent.dev !== kit.dev || parent.ino !== kit.ino), "Save outside the review kit");
  }
  const trace = JSON.parse(read("trace.json").toString("utf8"));
  checkExtra?.(trace, read, digest);
  const dir = mkdtempSync(join(tmpdir(), "odap-check-"));
  const used = new Set();
  let fresh;
  try {
    inspect(dir, trace, used);
    fresh = run("replay.cjs");
    assert.deepEqual(fresh.definition, trace.definition);
    for (const key of ["paid", "reapproved", "recovery", "replacement"]) {
      const fixed = trace[key], current = fresh[key];
      assert.deepEqual(fixed.action, current.action);
      assert.deepEqual(fixed.job.configuration.query, current.job.configuration.query);
      for (const field of ["principalId", "agentId", "target", "policyRevision", "sourceRevision", "authority"]) {
        assert.deepEqual(fixed.bundle.contract[field], current.bundle.contract[field]);
      }
    }
    inspect(dir, fresh, used);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  let rerun;
  if (output) {
    const bytes = Buffer.from(JSON.stringify(fresh));
    writeFileSync(output, bytes, { flag: "wx", mode: 0o600 });
    rerun = { manifestSha256: pin, traceSha256: hash(bytes), node: process.version,
      platform: process.platform, arch: process.arch };
  }
  console.log(JSON.stringify({ version: trace.version, synthetic: true, fixedAndFresh: true,
    paidNetCents: trace.paid.netCents, changedFilterSends: trace.refused.filter.additionalSends,
    newlyApprovedNetCents: trace.reapproved.netCents, tenantAndRevocationBlocked: true,
    expiryOffsetsMs: trace.expiry.attempts.map(attempt => attempt.start), claimAtExpiryBlocked: true,
    staleReleaseSends: trace.stale.refusal.additionalSends, revisedNetCents: trace.replacement.netCents,
    sendsWithLostAck: trace.recovery.sends, estimateMicroUsd: trace.paid.beforeSettlement.estimateMicroUsd,
    reservedMicroUsd: trace.paid.beforeSettlement.reservedMicroUsd,
    maximumBytesBilled: trace.paid.beforeSettlement.maximumBytesBilled,
    pendingActualMicroUsd: trace.paid.beforeSettlement.actualMicroUsd,
    finalMicroUsd: trace.paid.actualMicroUsd, editedAndUnknownRejected: true,
    issuerAuthenticated: false, providerExecution: false, independentReview: false, rerun }));
}
