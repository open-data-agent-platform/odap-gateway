import { postgresEvidenceMaxBytes, verifyPostgresEvidence } from "../lib/postgresql-evidence";
import { readEvidenceText } from "./evidence-input";
import { canonicalControlJson } from "../lib/control-objects";

const usage = "Usage: verify-postgresql-evidence <bundle.json> <tenant> <request> <intent> <expected.sha256> [--previous <previous.json> <previous.sha256>]";

async function readPin(path: string) {
  const pin = (await readEvidenceText(path, 128)).replace(/\r?\n$/, "");
  if (!/^sha256:[a-f0-9]{64}$/.test(pin)) throw new Error("Invalid pin");
  return pin;
}

// Both snapshots have already passed the same scoped, pinned verifier.
function continuity(previous: string, current: string, terminal: boolean) {
  const old = JSON.parse(previous), next = JSON.parse(current);
  const retained = new Set<string>();
  let latest = -Infinity;
  for (const receipt of old.receipts) {
    retained.add(receipt.id);
    latest = Math.max(latest, Date.parse(receipt.recordedAt));
  }
  const added = next.receipts.filter((r: { id: string }) => !retained.has(r.id));
  if ((terminal && added.length) || added.some((r: { recordedAt: string }) => Date.parse(r.recordedAt) < latest)) {
    throw new Error("Evidence history mismatch");
  }
  // Project the later snapshot back onto the earlier one, ignoring receipt order.
  for (const key of ["observation", "failure", "cancellation"]) {
    if (old[key] === null) next[key] = null;
  }
  next.receipts = next.receipts.filter((r: { id: string }) => retained.has(r.id));
  const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  old.receipts.sort(byId);
  next.receipts.sort(byId);
  if (canonicalControlJson(old) !== canonicalControlJson(next)) throw new Error("Evidence history mismatch");
  return added.length ? "extended" : "unchanged";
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
  const history = continuity(previous, json, before.state === "succeeded" || before.state === "failed");
  console.log(JSON.stringify({ ...result, history, previousDigest: before.digest }));
}
main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error && ["Invalid pin", "Evidence checksum mismatch", "Evidence scope mismatch", "Evidence history mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input");
  process.exitCode = 1;
});
