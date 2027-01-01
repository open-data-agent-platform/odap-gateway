import { compareSemanticReviewPackets, verifySemanticDisclosures, verifySemanticRefusalPacket,
  verifySemanticReviewPacket } from "../integrations/postgresql/semantic-packet-verifier";
import { readEvidenceText } from "./evidence-input";

const usage = "Usage: verify-semantic-packet <claimed|refused> <packet.json> <expected.sha256>\n" +
  "       verify-semantic-packet claimed-pair <before.json> <before.sha256> <after.json> <after.sha256>\n" +
  "       verify-semantic-packet disclosures <review.json> <review.sha256> <events.json> <events.sha256>";

async function read(packet: string, pin: string) {
  const expected = (await readEvidenceText(pin, 128, true)).replace(/\r?\n$/, "");
  if (!/^sha256:[a-f0-9]{64}$/.test(expected)) throw new Error("Invalid pin");
  return [await readEvidenceText(packet, 8192, true), expected] as const;
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const [kind, packet, pin, later, laterPin] = args;
  const paired = kind === "claimed-pair" || kind === "disclosures";
  const count = paired ? 5 : kind === "claimed" || kind === "refused" ? 3 : -1;
  if (args.length !== count || args.some(arg => !arg.trim())) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const first = await read(packet, pin);
  const verify = kind === "claimed" ? verifySemanticReviewPacket : verifySemanticRefusalPacket;
  const verifyPair = kind === "disclosures" ? verifySemanticDisclosures : compareSemanticReviewPackets;
  const result = paired
    ? await verifyPair(...first, ...await read(later, laterPin))
    : await verify(...first);
  if (!result.consistent) {
    console.error(JSON.stringify(result));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(result));
}

main(process.argv.slice(2)).catch(() => {
  console.error("Unreadable or invalid evidence input");
  process.exitCode = 1;
});
