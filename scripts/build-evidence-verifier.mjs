import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, version } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const directory = resolve("dist/evidence-verifier");
const source = async file => (await readFile(join(root, file), "utf8")).replaceAll("\r\n", "\n");
const lock = await source("package-lock.json");
if (JSON.parse(lock).packages["node_modules/esbuild"].version !== version) {
  throw new Error("Expected the locked esbuild version");
}
const { outputFiles, metafile } = await build({
  absWorkingDir: root,
  entryPoints: ["scripts/evidence-verifier.mjs"],
  platform: "node",
  target: "node22",
  format: "cjs",
  bundle: true,
  packages: "external",
  write: false,
  metafile: true,
  logOverride: { "unsupported-require-call": "error", "unsupported-dynamic-import": "error" },
});

// Keep the runtime independent of packages, database drivers and network clients.
const allowed = new Set(["node:fs", "node:fs/promises", "node:path"]);
if (outputFiles.length !== 1 || Object.values(metafile.outputs).some(
  ({ imports }) => imports.some(({ path }) => !allowed.has(path))
)) {
  throw new Error("Expected a single offline verifier with only filesystem and path imports");
}
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
async function emit(file, bytes) {
  await writeFile(join(directory, file), bytes);
  return { file, bytes: Buffer.byteLength(bytes), sha256: sha256(bytes) };
}

const files = [];
async function writeTool(file, bytes) {
  const tool = await emit(file, bytes);
  files.push(tool, await emit(file + ".sha256", tool.sha256 + "  " + file + "\n"));
  return tool;
}

await mkdir(directory, { recursive: true });
files.push(await emit("LICENSE", await source("LICENSE")));
const node = await writeTool("odap-evidence.cjs", outputFiles[0].contents);
const python = await writeTool("verify-postgresql-denial.py", await source("scripts/verify-postgresql-denial.py"));
const auxiliary = await writeTool("verify-auxiliary-cost-evidence.py", await source("scripts/verify-auxiliary-cost-evidence.py"));
const manifest = await emit("build.json", JSON.stringify({
  format: "odap-evidence-package-v1", license: "Apache-2.0",
  builder: { node: process.version, esbuild: version, lockSha256: sha256(lock) },
  files,
}, null, 2) + "\n");
console.log(JSON.stringify({ ...node, python, auxiliary, manifest }));
