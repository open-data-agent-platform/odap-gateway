import { evidenceOutput } from "./evidence-output";
import { postgresDenialEvidenceMaxBytes, verifyPostgresDenialEvidence } from "../lib/postgresql-denial-evidence";
import { readEvidenceText } from "./evidence-input";
import { matchingResponses, readMatchingResponses } from "./evidence-responses";

const { args: input, print } = evidenceOutput(process.argv.slice(2));
const usage = "Usage: verify-postgresql-denial <bundle.json> <tenant> <attempt> <expected.sha256>\n" +
  "   or: verify-postgresql-denial --compare-responses <rest.json> <mcp.json> <rpc-id-json> <tenant> <attempt> <expected.sha256>";
async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const compare = args[0] === "--compare-responses";
  const paths = args.slice(compare ? 4 : 1);
  if (paths.length !== 3 || args.some(value => !value.trim())) { console.error(usage); process.exitCode = 2; return; }
  const [tenantId, attemptId, pinFile] = paths;
  const pin = (await readEvidenceText(pinFile, 128)).replace(/\r?\n$/, "");
  if (!/^sha256:[a-f0-9]{64}$/.test(pin)) throw new Error("Invalid pin");
  const json = compare ? await readMatchingResponses(args[1], args[2], args[3], pin, postgresDenialEvidenceMaxBytes)
    : await readEvidenceText(args[0], postgresDenialEvidenceMaxBytes);
  const verified = await verifyPostgresDenialEvidence(json, { tenantId, attemptId }, pin);
  print(compare ? { ...verified, ...matchingResponses } : verified);
}
main(input).catch((error: unknown) => {
  console.error(error instanceof Error && ["Invalid pin", "Evidence checksum mismatch", "Evidence scope mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input");
  process.exitCode = 1;
});
