// Run from a reviewed six-file kit. Keep this helper and all output outside it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
function read(file, limit) {
  const info = lstatSync(file);
  assert(info.isFile() && info.size > 0 && info.size <= limit, "Expected a regular review file");
  return readFileSync(file);
}

const [reviewerSha256, manifestSha256, destination] = process.argv.slice(2);
assert(process.argv.length === 5 && destination,
  "Usage from kit: node ../capture.mjs <reviewerSha256> <manifestSha256> <new-directory>");
assert.equal(process.version, "v24.22.1");
assert.equal(hash(read("review.mjs", 4 * 1024 * 1024)), reviewerSha256, "Unexpected reviewer");
const manifest = read("manifest.json", 65536);
assert.equal(hash(manifest), manifestSha256, "Unexpected manifest");
assert.equal(JSON.parse(manifest).files["review.mjs"], reviewerSha256, "Reviewer not in manifest");

const output = resolve(destination);
const parent = statSync(dirname(output), { bigint: true }), kit = statSync(".", { bigint: true });
assert(parent.dev !== kit.dev || parent.ino !== kit.ino, "Save outside the review kit");
mkdirSync(output, { mode: 0o700 });
const trace = join(output, "rerun.json");
const child = spawnSync(process.execPath,
  ["--no-global-search-paths", "review.mjs", manifestSha256, "--save-rerun", trace],
  { windowsHide: true, timeout: 90000, stdio: ["ignore", "pipe", "pipe"],
    env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir(), TMPDIR: tmpdir() } });
assert.ifError(child.error);
assert.equal(child.signal, null);
assert.equal(child.status, 0, "Review exited with status " + child.status);
assert.equal(child.stderr.length, 0, "Unexpected reviewer diagnostics");

// Check the binding without changing the report's original bytes or line ending.
const raw = child.stdout;
assert(raw.length > 0 && raw.length <= 4096, "Unexpected report size");
const report = JSON.parse(raw.toString("utf8"));
const ending = raw.at(-2) === 13 ? "\r\n" : "\n";
assert(raw.equals(Buffer.from(JSON.stringify(report) + ending)), "Expected one review report");
assert.equal(report.version, "paid-orders-review-2");
assert.equal(report.synthetic, true);
assert.equal(report.providerExecution, false);
assert.equal(report.independentReview, false);
assert.equal(report.fixedAndFresh, true);
const traceSha256 = hash(read(trace, 524288));
assert.deepEqual(report.rerun, {
  manifestSha256, traceSha256, node: process.version, platform: process.platform, arch: process.arch,
});
const index = { reviewerSha256, manifestSha256, exitCode: child.status, reportSha256: hash(raw), traceSha256 };
const exclusive = { flag: "wx", mode: 0o600 };
writeFileSync(join(output, "report.json"), raw, exclusive);
writeFileSync(join(output, "capture.json"), JSON.stringify(index) + "\n", exclusive);
console.log(JSON.stringify(index));
