import { postgresEvidenceMaxBytes, verifyPostgresEvidence } from "../lib/postgresql-evidence";
import { readEvidenceText } from "./evidence-input";
import { matchingResponses, readMatchingResponses } from "./evidence-responses";
import { postgresHistory } from "./postgresql-history";

const usage = "Usage: verify-postgresql-evidence <bundle.json> <tenant> <request> <intent> <expected.sha256> [--previous <previous.json> <previous.sha256>]\n" +
  "   or: verify-postgresql-evidence --compare-responses <rest.json> <mcp.json> <rpc-id-json> <tenant> <request> <intent> <expected.sha256> [--previous <previous.json> <previous.sha256>]";

async function readPin(path: string) {
  const pin = (await readEvidenceText(path, 128)).replace(/\r?\n$/, "");
  if (!/^sha256:[a-f0-9]{64}$/.test(pin)) throw new Error("Invalid pin");
  return pin;
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const compare = args[0] === "--compare-responses";
  const paths = compare ? args.slice(4) : args.slice(1);
  if ((paths.length !== 4 && !(paths.length === 7 && paths[4] === "--previous")) || args.some(value => !value.trim())) {
    console.error(usage); process.exitCode = 2; return;
  }
  const [tenantId, requestId, intentId, pinFile, , previousFile, previousPin] = paths;
  const pin = await readPin(pinFile);
  const json = compare ? await readMatchingResponses(args[1], args[2], args[3], pin, postgresEvidenceMaxBytes)
    : await readEvidenceText(args[0], postgresEvidenceMaxBytes);
  const scope = { tenantId, requestId, intentId };
  const verified = await verifyPostgresEvidence(json, scope, pin);
  const result = compare ? { ...verified, ...matchingResponses } : verified;
  if (!previousFile) { console.log(JSON.stringify(result)); return; }
  const previous = await readEvidenceText(previousFile, postgresEvidenceMaxBytes);
  const before = await verifyPostgresEvidence(previous, scope, await readPin(previousPin));
  const history = postgresHistory(previous, json);
  if (!history) throw new Error("Evidence history mismatch");
  console.log(JSON.stringify({ ...result, history, previousDigest: before.digest }));
}
main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error && ["Invalid pin", "Evidence checksum mismatch", "Evidence scope mismatch", "Evidence history mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input");
  process.exitCode = 1;
});
