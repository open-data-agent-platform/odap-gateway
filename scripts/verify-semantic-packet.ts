import { verifySemanticRefusalPacket, verifySemanticReviewPacket } from "../integrations/postgresql/semantic-packet-verifier";
import { readEvidenceText } from "./evidence-input";

const usage = "Usage: verify-semantic-packet <claimed|refused> <packet.json> <expected.sha256>";

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const [kind, packet, pin] = args;
  if (args.length !== 3 || (kind !== "claimed" && kind !== "refused") || !packet.trim() || !pin.trim()) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const expected = (await readEvidenceText(pin, 128, true)).replace(/\r?\n$/, "");
  if (!/^sha256:[a-f0-9]{64}$/.test(expected)) throw new Error("Invalid pin");
  const verify = kind === "claimed" ? verifySemanticReviewPacket : verifySemanticRefusalPacket;
  const result = await verify(await readEvidenceText(packet, 8192, true), expected);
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
