import { compareSemanticDisclosures, compareSemanticReviewPackets, verifySemanticClaimSource, verifySemanticDisclosures,
  verifySemanticRefusalPacket, verifySemanticReviewPacket } from "../integrations/postgresql/semantic-packet-verifier";
import { postgresEvidenceMaxBytes } from "../lib/postgresql-evidence";
import { readEvidenceText } from "./evidence-input";

const usage = "Usage: verify-semantic-packet <claimed|refused> <packet.json> <expected.sha256>\n" +
  "       verify-semantic-packet claimed-pair <before.json> <before.sha256> <after.json> <after.sha256>\n" +
  "       verify-semantic-packet claimed-source <review.json> <review.sha256> <private-bundle.json> <bundle.sha256>\n" +
  "       verify-semantic-packet disclosures <review.json> <review.sha256> <events.json> <events.sha256>\n" +
  "       verify-semantic-packet disclosures-pair <before-review> <pin> <before-events> <pin> <after-review> <pin> <after-events> <pin>";

async function read(packet: string, pin: string, limit = 8192) {
  const expected = (await readEvidenceText(pin, 128, true)).replace(/\r?\n$/, "");
  if (!/^sha256:[a-f0-9]{64}$/.test(expected)) throw new Error("Invalid pin");
  return [await readEvidenceText(packet, limit, true), expected] as const;
}

async function readSnapshot(args: string[], start: number) {
  const [json, digest] = await read(args[start], args[start + 1]);
  const [events, pin] = await read(args[start + 2], args[start + 3]);
  return { review: { json, digest }, disclosures: { json: events, digest: pin } };
}

async function verify(args: string[]) {
  const [kind, packet, pin, later, laterPin] = args;
  if (kind === "disclosures-pair") {
    return compareSemanticDisclosures(await readSnapshot(args, 1), await readSnapshot(args, 5));
  }
  const first = await read(packet, pin);
  if (kind === "claimed") return verifySemanticReviewPacket(...first);
  if (kind === "refused") return verifySemanticRefusalPacket(...first);
  if (kind === "claimed-source") {
    return verifySemanticClaimSource(...first, ...await read(later, laterPin, postgresEvidenceMaxBytes));
  }
  const verifyPair = kind === "disclosures" ? verifySemanticDisclosures : compareSemanticReviewPackets;
  return verifyPair(...first, ...await read(later, laterPin));
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const [kind] = args;
  const paired = kind === "claimed-pair" || kind === "claimed-source" || kind === "disclosures";
  const count = kind === "disclosures-pair" ? 9 : paired ? 5 : kind === "claimed" || kind === "refused" ? 3 : -1;
  if (args.length !== count || args.some(arg => !arg.trim())) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const result = await verify(args);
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
