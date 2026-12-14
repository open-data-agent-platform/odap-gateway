import { cancellationEvidenceMaxBytes, verifyCancellationEvidence } from "../lib/cancellation-evidence";
import { settledEvidenceMaxBytes, verifySettledEvidence } from "../lib/settled-evidence";
import { readEvidenceText } from "./evidence-input";

const usage = "Usage: verify-cancellation-evidence <bundle.json> <tenant> <intent> <audience> <expected.sha256> [--settled <settled.json> <settled.sha256>]";

async function readPin(path: string) {
  const pin = (await readEvidenceText(path,128)).replace(/\r?\n$/, "");
  if (pin.length !== 71 || !/^sha256:[a-f0-9]{64}$/.test(pin)) throw new Error("Invalid pin");
  return pin;
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const paired = args.length === 8 && args[5] === "--settled";
  if ((!paired && args.length !== 5) || args.some(value => !value.trim())) { console.error(usage); process.exitCode = 2; return; }
  const [bundle,tenantId,intentId,audience,pinFile,,settledFile,settledPinFile] = args;
  const scope = {tenantId,intentId,audience};
  const pin = await readPin(pinFile);
  const json = await readEvidenceText(bundle,cancellationEvidenceMaxBytes);
  const request = await verifyCancellationEvidence(json,scope,pin);
  if (!paired) { console.log(JSON.stringify(request)); return; }

  const settledPin = await readPin(settledPinFile);
  const settledJson = await readEvidenceText(settledFile,settledEvidenceMaxBytes);
  const report = await verifySettledEvidence(settledJson,scope,settledPin);
  // Compare only the verified bytes. A job ID alone binds tenant and intent, not the dispatch.
  const recorded = JSON.parse(json), settled = JSON.parse(settledJson);
  if (recorded.contractId !== settled.intent.contractId || recorded.actionDigest !== settled.intent.actionDigest ||
      ["projectId","location","jobId","actionTag","pendingReceiptId"].some(key => recorded.job[key] !== settled.job[key]) ||
      ["claimedBy","claimedAt","maximumBytesBilled"].some(key => recorded.claim[key] !== settled.job[key]) ||
      recorded.claim.bodyDigest !== report.delegation?.claimDigest ||
      Date.parse(recorded.request.requestedAt) > Date.parse(settled.observation.observedAt))
    throw new Error("Evidence scope mismatch");

  console.log(JSON.stringify({consistent:true,issuerAuthenticated:false,cancellationConfirmed:false,
    scope:"recorded-request-and-settlement-only",requestDigest:request.digest,settlementDigest:report.digest,
    recordedOutcome:report.outcome,actualMicroUsd:report.actualMicroUsd}));
}
main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error && ["Invalid pin","Evidence checksum mismatch","Evidence scope mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input");
  process.exitCode = 1;
});
