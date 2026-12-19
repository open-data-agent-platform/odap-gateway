// Run against a locally built kit, never against a download or the source directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

export function exerciseKit(root) {
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const trusted = hash(readFileSync(join(root, "manifest.json")));

  function trial(name, mutate, expectedError) {
    test(name, () => {
      const dir = mkdtempSync(join(tmpdir(), "odap-kit-"));
      try {
        cpSync(root, dir, { recursive: true });
        const pin = mutate(dir) ?? trusted;
        const result = spawnSync(process.execPath, ["--no-global-search-paths", "review.mjs", pin],
          { cwd: dir, timeout: 90000, encoding: "utf8", env: { SystemRoot: process.env.SystemRoot,
            TEMP: tmpdir(), TMP: tmpdir(), TMPDIR: tmpdir() } });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        if (expectedError) {
          assert.equal(result.status, 1);
          assert.match(result.stderr, expectedError);
          assert.equal(result.stdout, "");
        } else {
          assert.equal(result.status, 0, result.stderr);
          assert.equal(result.stderr, "");
          const report = JSON.parse(result.stdout);
          assert(report.fixedAndFresh && report.editedAndUnknownRejected && report.tenantAndRevocationBlocked);
          assert.equal(report.providerExecution, false);
          assert.equal(report.independentReview, false);
          assert.equal(report.revisedNetCents, 950);
          assert.equal(report.staleReleaseSends, 0);
          assert.equal(report.claimAtExpiryBlocked, true);
          assert.deepEqual(report.expiryOffsetsMs, [-1, 0, 1]);
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  function edited(update, repin = false) {
    return dir => {
      const file = join(dir, "trace.json");
      const trace = JSON.parse(readFileSync(file, "utf8"));
      update(trace);
      writeFileSync(file, JSON.stringify(trace));
      if (!repin) return;
      const path = join(dir, "manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.files["trace.json"] = hash(readFileSync(file));
      writeFileSync(path, JSON.stringify(manifest));
      return hash(readFileSync(path));
    };
  }

  trial("portable offline replay", () => {});
  trial("wrong external digest", () => "0".repeat(64), /Unexpected review manifest/);
  trial("missing verifier", dir => unlinkSync(join(dir, "odap-evidence.cjs")), /odap-evidence\.cjs/);
  trial("extra file", dir => writeFileSync(join(dir, "surprise"), "extra"), /surprise/);
  trial("untrusted replay rejected before execution", dir => writeFileSync(join(dir, "replay.cjs"), "process.exit(37)"),
    /replay\.cjs/);
  trial("repinned wrong job lookup", edited(t => { t.recovery.lookedUp = t.paid.lookedUp; }, true),
    /jobId/);
  trial("edited result", edited(t => { t.paid.netCents++; }), /trace\.json/);
  trial("repinned incorrect result", edited(t => { t.paid.netCents++; }, true), /1101 !== 1100/);
  trial("repinned extra dispatch", edited(t => { t.refused.filter.additionalSends++; }, true), /1 !== 0/);
  trial("repinned duplicate after lost ack", edited(t => { t.recovery.sends++; }, true), /2 !== 1/);
  trial("repinned unknown cost changed to zero", edited(t => { t.paid.beforeSettlement.actualMicroUsd = 0; }, true),
    /actualMicroUsd/);
  trial("repinned stale authorization", edited(t => { t.replacement.contractId = t.stale.contractId; }, true),
    /Duplicate contractId/);
  trial("repinned release without definition change", edited(t => { t.revised = t.definition; }, true), /after_tax_cents/);
  trial("repinned competing policy expiry", edited(t => { t.expiry.priceExpiry = t.expiry.expiresAt; }, true),
    /Competing scan expiry/);
  trial("repinned missing final eligibility check", edited(t => { t.expiry.attempts[0].steps.pop(); }, true),
    /claim:0/);
  trial("repinned claim at expiry", edited(t => { t.expiry.attempts[0].claims = 1; }, true), /claims: 1/);
  trial("repinned send after expiry", edited(t => { t.expiry.attempts[2].sends = 1; }, true), /sends: 1/);
}
