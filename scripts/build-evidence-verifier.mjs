import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const directory = resolve("dist/evidence-verifier");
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
async function writeTool(file, bytes) {
  const output = join(directory, file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await writeFile(output, bytes);
  await writeFile(output + ".sha256", sha256 + "  " + file + "\n");
  return { file, bytes: bytes.length, sha256 };
}

async function packagePython(file) {
  const source = await readFile(join(root, "scripts", file), "utf8");
  return writeTool(file, Buffer.from(source.replaceAll("\r\n", "\n")));
}

await mkdir(directory, { recursive: true });
await copyFile(join(root, "LICENSE"), join(directory, "LICENSE"));
const node = await writeTool("odap-evidence.cjs", outputFiles[0].contents);
const python = await packagePython("verify-postgresql-denial.py");
const auxiliary = await packagePython("verify-auxiliary-cost-evidence.py");
console.log(JSON.stringify({ ...node, python, auxiliary }));
