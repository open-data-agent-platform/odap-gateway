import { exactFields } from "../../lib/control-command-request";
import { parseMetadataJson } from "../../lib/metadata-json";
import { compareMonthlyCatalog } from "./monthly-catalog";

async function main() {
  const args = process.argv.slice(2);
  if (args[0] !== "--authorized") {
    process.exitCode = 2;
    return { status: "unknown", authority: "none", gap: "AUTHORIZATION_REQUIRED" };
  }
  if (args.length !== 3 || !args.slice(1).every(pin => /^sha256:[a-f0-9]{64}$/.test(pin))) throw new Error();
  const limit = 20 * 1024 * 1024;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) throw new Error();
    chunks.push(chunk);
  }
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  const input = parseMetadataJson(raw, limit, 8);
  if (!exactFields(input, ["dbt", "catalog"])) throw new Error();
  type Inputs = Parameters<typeof compareMonthlyCatalog>;
  const result = await compareMonthlyCatalog(input.dbt as Inputs[0], input.catalog as Inputs[1], [args[1], args[2]]);
  if (result.status === "unknown") {
    process.exitCode = 2;
    return result;
  }
  if (result.status === "different") process.exitCode = 1;
  return { ...result, differences: result.differences.map(d => d.key) };
}

// No diagnostic may echo caller data, paths, SQL or parser messages.
main().catch(() => {
  process.exitCode = 2;
  return { status: "unknown", authority: "none", gap: "INVALID_INPUT" };
}).then(report => process.stdout.write(JSON.stringify(report) + "\n"));
