import { sha256Text } from "../lib/control-objects";
import { settledEvidenceMaxBytes, verifySettledEvidence } from "../lib/settled-evidence";
import { readEvidenceText as readText } from "./evidence-input";

const usage = "Usage: verify-settled-evidence <bundle.json> <tenant> <intent> <expected.sha256> [--audience <expected-audience>]\n" +
  "   or: verify-settled-evidence --inventory <pins.jsonl> <tenant> <bundle.json> ...\n" +
  "   or: verify-settled-evidence --pinned-inventory <expected.sha256> <pins.jsonl> <tenant> <bundle.json> ...";

async function readPin(path: string) {
  const pin = await readText(path, 128);
  if (!/^sha256:[0-9a-f]{64}(?:\r?\n)?$/.test(pin)) throw new Error("Invalid pin");
  return pin.trimEnd();
}

async function verifyInventory(path: string, tenantId: string, files: string[], inventoryDigest?: string) {
  const text = await readText(path, 65536);
  if (inventoryDigest && await sha256Text(text) !== inventoryDigest) throw new Error("Inventory checksum mismatch");
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length !== files.length) throw new Error("Inventory count mismatch");
  const seen = new Set<string>();
  const outcomes = { succeeded: 0, failed: 0, cancelled: 0 };
  let total = 0n;
  for (const [index, line] of lines.entries()) {
    // Only caller-supplied paths are opened. The retained inventory supplies scope and pins.
    const entry: unknown = JSON.parse(line);
    if (!Array.isArray(entry) || entry.length !== 3) throw new Error("Invalid inventory");
    const [intentId, digest, audience] = entry;
    if (typeof intentId !== "string" || !intentId.trim() || seen.has(intentId) ||
        typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest) ||
        !(audience === null || (typeof audience === "string" && audience.trim()))) throw new Error("Invalid inventory");
    seen.add(intentId);
    const json = await readText(files[index], settledEvidenceMaxBytes);
    const report = await verifySettledEvidence(json, { tenantId, intentId, audience: audience ?? undefined }, digest);
    if (audience === null && report.delegation) throw new Error("Evidence scope mismatch");
    if (report.outcome === "succeeded") outcomes.succeeded++;
    else if (report.outcome === "failed") outcomes.failed++;
    else if (report.outcome === "cancelled") outcomes.cancelled++;
    else throw new Error("Invalid outcome");
    total += BigInt(report.actualMicroUsd);
  }
  return { scope: "listed-settlements-only", verified: seen.size, outcomes, totalMicroUsd: total.toString(),
    inventoryDigest,
    issuerAuthenticated: false, archiveCompletenessVerified: false };
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  if (args[0] === "--inventory" || args[0] === "--pinned-inventory") {
    const pinned = args[0] === "--pinned-inventory";
    const [list, tenant, ...files] = args.slice(pinned ? 2 : 1);
    if (!files.length || files.length > 100 || args.some(v => !v.trim())) {
      console.error(usage);
      process.exitCode = 2;
      return;
    }
    console.log(JSON.stringify(await verifyInventory(list, tenant, files, pinned ? await readPin(args[1]) : undefined)));
    return;
  }
  if (!(args.length === 4 || (args.length === 6 && args[4] === "--audience")) || args.some(v => !v.trim())) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const [bundle, tenantId, intentId, pinFile, , audience] = args;
  const pin = await readPin(pinFile);
  const json = await readText(bundle, settledEvidenceMaxBytes);
  const report = await verifySettledEvidence(json, { tenantId, intentId, audience }, pin);
  console.log(JSON.stringify(report));
}

main(process.argv.slice(2)).catch((error: unknown) => {
  // File and parser errors can contain private paths or excerpts from evidence.
  const message = error instanceof Error && ["Invalid pin", "Inventory checksum mismatch", "Evidence checksum mismatch", "Evidence scope mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input";
  console.error(message);
  process.exitCode = 1;
});
