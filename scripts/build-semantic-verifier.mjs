import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, version } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = async path => (await readFile(join(root, path), "utf8")).replaceAll("\r\n", "\n");
const lock = JSON.parse(await read("package-lock.json")).packages;
if (version !== lock["node_modules/esbuild"].version ||
    JSON.parse(await read("node_modules/jsonc-parser/package.json")).version !== lock["node_modules/jsonc-parser"].version)
  throw new Error("Expected locked build dependencies");

const notices = await read("LICENSE") + "\njsonc-parser\n" + await read("node_modules/jsonc-parser/LICENSE.md");
const result = await build({
  absWorkingDir: root, entryPoints: ["scripts/verify-semantic-packet.ts"],
  platform: "node", format: "cjs", target: "node24", bundle: true, write: false, metafile: true,
  // The parser's default UMD entry resolves relative modules at runtime.
  mainFields: ["module", "main"], banner: { js: notices.split("\n").map(line => "// " + line).join("\n") },
  logOverride: { "unsupported-require-call": "error", "unsupported-dynamic-import": "error" },
});
const allowed = new Set(["scripts/verify-semantic-packet.ts", "scripts/evidence-input.ts",
  "lib/postgresql-evidence.ts", "lib/postgresql-metric-compiler.ts", "lib/postgresql-parameter.ts",
  "integrations/postgresql/semantic-packet-verifier.ts", "lib/control-objects.ts", "lib/metadata-json.ts"]);
if (result.outputFiles.length !== 1 || Object.keys(result.metafile.inputs).some(
  path => !allowed.has(path) && !path.startsWith("node_modules/jsonc-parser/lib/esm/")) ||
  Object.values(result.metafile.outputs).some(output => output.imports.some(
    item => item.path !== "node:fs" && item.path !== "node:fs/promises")))
  throw new Error("Unexpected semantic verifier dependency");

const directory = resolve("dist/semantic-verifier"), file = "verify-semantic-packet.cjs";
const bytes = result.outputFiles[0].contents;
await mkdir(directory, { recursive: true });
await writeFile(join(directory, file), bytes);
console.log(JSON.stringify({ file, sha256: createHash("sha256").update(bytes).digest("hex") }));
