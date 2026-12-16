import { postgresEvidenceMaxBytes, verifyPostgresEvidence } from "../lib/postgresql-evidence";
import { readEvidenceText } from "./evidence-input";
import { postgresHistory } from "./postgresql-history";

const usage = "Usage: verify-postgresql-evidence <bundle.json> <tenant> <request> <intent> <expected.sha256> [--previous <previous.json> <previous.sha256>]";

async function readPin(path: string) {
  const pin = (await readEvidenceText(path, 128)).replace(/\r?\n$/, "");
  if (!/^sha256:[a-f0-9]{64}$/.test(pin)) throw new Error("Invalid pin");
  return pin;
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  if ((args.length !== 5 && !(args.length === 8 && args[5] === "--previous")) || args.some(value => !value.trim())) {
    console.error(usage); process.exitCode = 2; return;
  }
  const [file, tenantId, requestId, intentId, pinFile] = args;
  const pin = await readPin(pinFile);
  const json = await readEvidenceText(file, postgresEvidenceMaxBytes);
  const scope = { tenantId, requestId, intentId };
  const result = await verifyPostgresEvidence(json, scope, pin);
  if (args.length === 5) { console.log(JSON.stringify(result)); return; }
  const previous = await readEvidenceText(args[6], postgresEvidenceMaxBytes);
  const before = await verifyPostgresEvidence(previous, scope, await readPin(args[7]));
  const history = postgresHistory(previous, json);
  if (!history) throw new Error("Evidence history mismatch");
  console.log(JSON.stringify({ ...result, history, previousDigest: before.digest }));
}
main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error && ["Invalid pin", "Evidence checksum mismatch", "Evidence scope mismatch", "Evidence history mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input");
  process.exitCode = 1;
});
