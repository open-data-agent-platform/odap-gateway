import { createHash } from "node:crypto";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const directory = resolve("dist/evidence-verifier");
const output = join(directory, "odap-evidence.cjs");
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
const bytes = outputFiles[0].contents;
const digest = createHash("sha256").update(bytes).digest("hex");
await mkdir(directory, { recursive: true });
await copyFile(join(root, "LICENSE"), join(directory, "LICENSE"));
await writeFile(output, bytes);
await writeFile(output + ".sha256", digest + "  odap-evidence.cjs\n");
console.log(JSON.stringify({ file: "odap-evidence.cjs", bytes: bytes.length, sha256: digest }));
