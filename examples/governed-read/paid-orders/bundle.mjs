// Compile with the locked tools, then run the same offline check as the recipient.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, version } from "esbuild";

export const source = path => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

async function compile(entry, format, define = {}) {
  const { outputFiles, metafile } = await build({
    entryPoints: [entry], bundle: true, platform: "node", target: "node24", format,
    packages: "external", write: false, metafile: true, define,
    logOverride: { "unsupported-require-call": "error", "unsupported-dynamic-import": "error" },
  });
  const allowed = new Set(["node:assert/strict", "node:fs", "node:os", "node:path", "node:crypto",
    ...(format === "esm" ? ["node:child_process", "node:url"] : ["node:sqlite"])]);
  assert.equal(outputFiles.length, 1);
  assert(Object.values(metafile.outputs).every(o => o.imports.every(i => allowed.has(i.path))));
  return outputFiles[0].contents;
}

export async function compileExercise(entry) {
  assert(["run.ts", "exit.ts"].includes(entry));
  assert.equal(process.version, "v24.22.1");
  const lock = JSON.parse(source("package-lock.json")).packages;
  assert.equal(lock["node_modules/esbuild"].version, version);
  const migrations = readdirSync("db/migrations").filter(name => name.endsWith(".sql")).sort()
    .map(name => source(join("db/migrations", name)));
  const replay = await compile("examples/governed-read/paid-orders/" + entry, "cjs",
    { REVIEW_MIGRATIONS: JSON.stringify(migrations) });
  return { replay, migrations };
}

export async function buildKit(output, reviewer, extend) {
  const { replay, migrations } = await compileExercise("run.ts");
  const review = await compile(reviewer, "esm");
  const files = {};
  const emit = (name, bytes) => {
    writeFileSync(join(output, name), bytes, { flag: "wx" });
    files[name] = hash(bytes);
    return files[name];
  };
  const tmp = mkdtempSync(join(tmpdir(), "odap-build-"));
  const node = (path, ...args) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", path, ...args],
    { cwd: tmp, encoding: "utf8", timeout: 90000, env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "" } });
  try {
    const built = JSON.parse(node(resolve("scripts/build-evidence-verifier.mjs")));
    const verifier = readFileSync(join(tmp, "dist/evidence-verifier/odap-evidence.cjs"));
    assert.equal(hash(verifier), built.sha256);
    mkdirSync(resolve(output, ".."), { recursive: true });
    mkdirSync(output);
    emit("LICENSE", source("LICENSE"));
    emit("odap-evidence.cjs", verifier);
    emit("replay.cjs", replay);
    emit("review.mjs", review);
    const raw = node(join(output, "replay.cjs")).trimEnd();
    const trace = JSON.parse(raw);
    emit("trace.json", raw);
    extend?.(trace, emit);
    const manifest = JSON.stringify({ version: trace.version, synthetic: true, node: process.version, esbuild: version,
      migrationsSha256: hash(JSON.stringify(migrations)), files }, null, 2) + "\n";
    writeFileSync(join(output, "manifest.json"), manifest, { flag: "wx" });
    const result = JSON.parse(node(join(output, "review.mjs"), hash(manifest)));
    assert(result.fixedAndFresh);
    return { manifestSha256: hash(manifest), reviewerSha256: files["review.mjs"], result };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
