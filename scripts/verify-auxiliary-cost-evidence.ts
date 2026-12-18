import { evidenceOutput } from "./evidence-output";
import { auxiliaryCostMaxBytes, verifyAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence";
import { AuxiliaryCostHistory } from "./auxiliary-cost-history";
import { readEvidenceText } from "./evidence-input";

const { args: input, print } = evidenceOutput(process.argv.slice(2));
const usage = "Usage: verify-auxiliary-cost-evidence <bundle.json> <tenant> <intent> <expected.sha256> [--previous <previous.json> <previous.sha256>]";

async function readSnapshot(bundle: string, pinFile: string, scope: { tenantId: string; intentId: string }) {
  const pin = await readEvidenceText(pinFile,128);
  const expectedDigest = pin.replace(/\r?\n$/, "");
  if (expectedDigest.length !== 71 || !/^sha256:[0-9a-f]{64}$/.test(expectedDigest)) throw new Error("Invalid pin");
  const json = await readEvidenceText(bundle,auxiliaryCostMaxBytes);
  const report = await verifyAuxiliaryCostEvidence(json, scope, expectedDigest);
  return { json, report };
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  if ((args.length !== 4 && !(args.length === 7 && args[4] === "--previous")) || args.some(value => !value.trim())) {
    console.error(usage); process.exitCode = 2; return;
  }
  const [bundle, tenantId, intentId, pinFile] = args;
  const scope = { tenantId, intentId };
  const current = await readSnapshot(bundle, pinFile, scope);
  if (args.length === 4) { print(current.report); return; }
  const previous = await readSnapshot(args[5], args[6], scope);
  const history = new AuxiliaryCostHistory();
  history.compare(previous.json, JSON.parse(current.json));
  print({ ...current.report, previousDigest: previous.report.digest, ...history.report() });
}
main(input).catch((error: unknown) => {
  const message = error instanceof Error && ["Invalid pin","Evidence checksum mismatch","Evidence scope mismatch","Evidence history mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input";
  console.error(message); process.exitCode = 1;
});
