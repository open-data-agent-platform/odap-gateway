import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, version } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = async path => (await readFile(join(root, path), "utf8")).replaceAll("\r\n", "\n");
const lock = JSON.parse(await read("package-lock.json")).packages;
let notices = await read("LICENSE");
for (const [name, license] of [["esbuild", null], ["js-yaml", "LICENSE"], ["jsonc-parser", "LICENSE.md"]]) {
  const installed = "node_modules/" + name;
  if (JSON.parse(await read(installed + "/package.json")).version !== lock[installed].version ||
      (name === "esbuild" && version !== lock[installed].version)) throw new Error("Expected locked " + name);
  if (license) notices += "\n" + name + "\n" + await read(installed + "/" + license);
}

const entry = "scripts/review-monthly-catalog.ts";
const result = await build({
  absWorkingDir: root, entryPoints: [entry], platform: "node", format: "cjs", target: "node24",
  bundle: true, write: false, metafile: true, mainFields: ["module", "main"],
  banner: { js: notices.split("\n").map(line => "// " + line).join("\n") },
  logOverride: { "unsupported-require-call": "error", "unsupported-dynamic-import": "error" },
  // Only use the pure shape check and manifest constants from the shared host
  // modules. Omit initialization of their unrelated session and storage imports.
  plugins: [{ name: "offline-only", setup(builder) {
    builder.onResolve({ filter: /^\.\/(auth-request|control-storage|semantic-candidate-storage|request-json)$/ }, args => {
      if (args.resolveDir !== resolve(root, "lib")) return;
      return { path: resolve(args.resolveDir, args.path + ".ts"), sideEffects: false };
    });
  } }],
});
const allowed = new Set([entry, "scripts/evidence-input.ts", "lib/control-objects.ts", "lib/control-command-request.ts",
  "lib/metadata-json.ts", "lib/semantic-metadata-import.ts", "integrations/dbt/field-impact.ts",
  "integrations/unity-catalog/metric-view.mjs", "integrations/semantic-metadata/monthly-scope.ts",
  "integrations/semantic-metadata/monthly-catalog.ts", "integrations/semantic-metadata/monthly-catalog-review.ts",
  "node_modules/js-yaml/dist/js-yaml.mjs"]);
const [output] = Object.values(result.metafile.outputs);
if (result.outputFiles.length !== 1 || Object.entries(output.inputs).some(([path, info]) =>
  info.bytesInOutput && !allowed.has(path) && !path.startsWith("node_modules/jsonc-parser/lib/esm/")) ||
  output.imports.some(item => item.path !== "node:fs" && item.path !== "node:fs/promises"))
  throw new Error("Unexpected catalog reviewer dependency");

const directory = resolve("dist/catalog-review"), file = "review-monthly-catalog.cjs";
const bytes = result.outputFiles[0].contents;
await mkdir(directory, { recursive: true });
await writeFile(join(directory, file), bytes);
console.log(JSON.stringify({ file, sha256: createHash("sha256").update(bytes).digest("hex") }));
