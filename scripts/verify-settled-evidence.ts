import { sha256Text } from "../lib/control-objects";
import { auxiliaryCostMaxBytes, verifyAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence";
import { settledEvidenceMaxBytes, verifySettledEvidence } from "../lib/settled-evidence";
import { readEvidenceText as readText } from "./evidence-input";

const usage = "Usage: verify-settled-evidence <bundle.json> <tenant> <intent> <expected.sha256> [--audience <expected-audience>]\n" +
  "   or: verify-settled-evidence --inventory <pins.jsonl> <tenant> <bundle.json> ...\n" +
  "   or: verify-settled-evidence [--diagnose-transfers] --pinned-inventory <expected.sha256> <pins.jsonl> <tenant> <bundle.json> ...\n" +
  "   or: verify-settled-evidence [--diagnose-transfers] --paired-inventory <expected.sha256> <pins.jsonl> <tenant> <sql.json> <aux.json> ...";

async function readPin(path: string) {
  const pin = await readText(path, 128);
  if (!/^sha256:[0-9a-f]{64}(?:\r?\n)?$/.test(pin)) throw new Error("Invalid pin");
  return pin.trimEnd();
}

type Intent = {
  tenantId: string; intentId: string; contractId: string; principalId: string; reservationId: string; actionDigest: string;
};
type Component = {
  id: string; operationRef: string; settlement: { billingRef: string } | null;
  reservationEvents: { sequence: number }[]; settlementEvents: { sequence: number }[];
};

function unique<T>(seen: Set<T>, value: T) {
  if (seen.has(value)) throw new Error("Duplicate inventory binding");
  seen.add(value);
}

type InventoryEntry = {
  intentId: string; digest: string; audience: string | null; file: string;
  auxiliary?: { digest: string; file: string };
};

async function readInventory(path: string, files: string[], paired: boolean, inventoryDigest?: string): Promise<InventoryEntry[]> {
  const text = await readText(path, 65536);
  if (inventoryDigest && await sha256Text(text) !== inventoryDigest) throw new Error("Inventory checksum mismatch");
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  const stride = paired ? 2 : 1;
  if (lines.length * stride !== files.length) throw new Error("Inventory count mismatch");
  const seen = new Set<string>();
  return lines.map((line, index) => {
    // Only caller-supplied paths are opened. The retained inventory supplies scope and pins.
    const entry: unknown = JSON.parse(line);
    if (!Array.isArray(entry) || entry.length !== (paired ? 4 : 3)) throw new Error("Invalid inventory");
    const [intentId, digest, audience, auxiliaryDigest] = entry;
    if (typeof intentId !== "string" || !intentId.trim() ||
        typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest) ||
        (paired && (typeof auxiliaryDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(auxiliaryDigest))) ||
        !(audience === null || (typeof audience === "string" && audience.trim()))) throw new Error("Invalid inventory");
    unique(seen, intentId);
    return { intentId, digest, audience, file: files[index * stride],
      auxiliary: paired ? { digest: auxiliaryDigest, file: files[index * stride + 1] } : undefined };
  });
}

async function matchesTransfer(input: { file: string; digest: string }, limit: number) {
  try {
    return await sha256Text(await readText(input.file, limit)) === input.digest;
  } catch {
    return false;
  }
}

async function diagnoseTransfers(entries: InventoryEntry[]) {
  const sqlLines: number[] = [], auxiliaryLines: number[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!await matchesTransfer(entry, settledEvidenceMaxBytes)) sqlLines.push(index + 1);
    if (entry.auxiliary && !await matchesTransfer(entry.auxiliary, auxiliaryCostMaxBytes)) auxiliaryLines.push(index + 1);
  }
  if (sqlLines.length || auxiliaryLines.length) return { error: "transfer_mismatch", sqlLines, auxiliaryLines };
}

async function verifyInventory(entries: InventoryEntry[], tenantId: string, paired: boolean, inventoryDigest?: string) {
  const contracts = new Set<string>(), reservations = new Set<string>(), bills = new Set<string>();
  const components = new Set<string>(), operations = new Set<string>(), auxiliaryBills = new Set<string>(), events = new Set<number>();
  const outcomes = { succeeded: 0, failed: 0, cancelled: 0 };
  let total = 0n, auxiliaryActual = 0n, pendingReserved = 0n, intentsWithPendingComponents = 0;
  for (const { intentId, digest, audience, file, auxiliary: pair } of entries) {
    const json = await readText(file, settledEvidenceMaxBytes);
    const report = await verifySettledEvidence(json, { tenantId, intentId, audience: audience ?? undefined }, digest);
    if (audience === null && report.delegation) throw new Error("Evidence scope mismatch");
    // Use only the exact canonical bytes already checked by each profile verifier.
    const sql: { intent: Intent; bill: { reference: string } } = JSON.parse(json);
    unique(contracts, sql.intent.contractId);
    unique(reservations, sql.intent.reservationId);
    unique(bills, sql.bill.reference);
    if (report.outcome === "succeeded") outcomes.succeeded++;
    else if (report.outcome === "failed") outcomes.failed++;
    else if (report.outcome === "cancelled") outcomes.cancelled++;
    else throw new Error("Invalid outcome");
    total += BigInt(report.actualMicroUsd);
    if (!paired) continue;
    if (!pair) throw new Error("Missing auxiliary input");
    const auxiliaryJson = await readText(pair.file, auxiliaryCostMaxBytes);
    const costs = await verifyAuxiliaryCostEvidence(auxiliaryJson, { tenantId, intentId }, pair.digest);
    const auxiliary: { intent: Intent; components: Component[] } = JSON.parse(auxiliaryJson);
    for (const key of ["contractId", "principalId", "reservationId", "actionDigest"] as const) {
      if (sql.intent[key] !== auxiliary.intent[key]) throw new Error("Evidence scope mismatch");
    }
    for (const component of auxiliary.components) {
      unique(components, component.id);
      unique(operations, component.operationRef);
      if (component.settlement) unique(auxiliaryBills, component.settlement.billingRef);
      for (const event of [...component.reservationEvents, ...component.settlementEvents]) unique(events, event.sequence);
    }
    if (costs.pendingComponents) intentsWithPendingComponents++;
    auxiliaryActual += BigInt(costs.settledActualMicroUsd);
    pendingReserved += BigInt(costs.pendingReservedMicroUsd);
  }
  if (paired) return {
    scope: "listed-settlements-and-recorded-components-only", verified: entries.length, outcomes, inventoryDigest,
    sqlActualMicroUsd: total.toString(),
    auxiliary: { recordedComponents: components.size, settledComponents: auxiliaryBills.size,
      pendingComponents: components.size - auxiliaryBills.size, intentsWithPendingComponents,
      settledActualMicroUsd: auxiliaryActual.toString(), pendingReservedMicroUsd: pendingReserved.toString() },
    completeWorkflowCost: false, issuerAuthenticated: false, archiveCompletenessVerified: false
  };
  return { scope: "listed-settlements-only", verified: entries.length, outcomes, totalMicroUsd: total.toString(),
    inventoryDigest,
    issuerAuthenticated: false, archiveCompletenessVerified: false };
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const diagnose = args[0] === "--diagnose-transfers";
  if (diagnose) args = args.slice(1);
  const paired = args[0] === "--paired-inventory";
  const pinned = paired || args[0] === "--pinned-inventory";
  if (diagnose && !pinned) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  if (args[0] === "--inventory" || pinned) {
    const [list, tenant, ...files] = args.slice(pinned ? 2 : 1);
    if (!files.length || (paired ? files.length > 200 || files.length % 2 !== 0 : files.length > 100) ||
        args.some(v => !v.trim())) {
      console.error(usage);
      process.exitCode = 2;
      return;
    }
    const inventoryDigest = pinned ? await readPin(args[1]) : undefined;
    const entries = await readInventory(list, files, paired, inventoryDigest);
    if (diagnose) {
      const mismatch = await diagnoseTransfers(entries);
      if (mismatch) {
        console.error(JSON.stringify(mismatch));
        process.exitCode = 1;
        return;
      }
    }
    // A clean transfer scan never substitutes for verification of the bytes read here.
    console.log(JSON.stringify(await verifyInventory(entries, tenant, paired, inventoryDigest)));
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
