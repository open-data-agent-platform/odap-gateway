import { sha256Text } from "../lib/control-objects";
import { auxiliaryCostMaxBytes, verifyAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence";
import { settledEvidenceMaxBytes, verifySettledEvidence } from "../lib/settled-evidence";
import { AuxiliaryCostHistory, type AuxiliaryComponent } from "./auxiliary-cost-history";
import { readEvidenceText as readText } from "./evidence-input";

const usage = "Usage: verify-settled-evidence <bundle.json> <tenant> <intent> <expected.sha256> [--audience <expected-audience>]\n" +
  "   or: verify-settled-evidence --inventory <pins.jsonl> <tenant> <bundle.json> ...\n" +
  "   or: verify-settled-evidence [--diagnose-transfers] --pinned-inventory <expected.sha256> <pins.jsonl> <tenant> <bundle.json> ...\n" +
  "   or: verify-settled-evidence [--diagnose-transfers] --paired-inventory <expected.sha256> <pins.jsonl> <tenant> <sql.json> <aux.json> ...\n" +
  "   or: verify-settled-evidence --paired-history <current.sha256> <current.jsonl> <previous.sha256> <previous.jsonl> <tenant> <sql.json> <current-aux.json> <previous-aux.json> ...";

async function readPin(path: string) {
  const pin = await readText(path, 128);
  if (!/^sha256:[0-9a-f]{64}(?:\r?\n)?$/.test(pin)) throw new Error("Invalid pin");
  return pin.trimEnd();
}

type Intent = {
  tenantId: string; intentId: string; contractId: string; principalId: string; reservationId: string; actionDigest: string;
};

function unique<T>(seen: Set<T>, value: T) {
  if (seen.has(value)) throw new Error("Duplicate inventory binding");
  seen.add(value);
}

type InventoryPin = {
  intentId: string; digest: string; audience: string | null; auxiliaryDigest?: string;
};
type EvidenceFile = { digest: string; file: string };
type InventoryEntry = InventoryPin & {
  file: string; auxiliary?: EvidenceFile; previous?: EvidenceFile;
};

async function readInventory(path: string, paired: boolean, inventoryDigest?: string): Promise<InventoryPin[]> {
  const text = await readText(path, 65536);
  if (inventoryDigest && await sha256Text(text) !== inventoryDigest) throw new Error("Inventory checksum mismatch");
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length > 100) throw new Error("Inventory count mismatch");
  const seen = new Set<string>();
  return lines.map(line => {
    const entry: unknown = JSON.parse(line);
    if (!Array.isArray(entry) || entry.length !== (paired ? 4 : 3)) throw new Error("Invalid inventory");
    const [intentId, digest, audience, auxiliaryDigest] = entry;
    if (typeof intentId !== "string" || !intentId.trim() ||
        typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest) ||
        (paired && (typeof auxiliaryDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(auxiliaryDigest))) ||
        !(audience === null || (typeof audience === "string" && audience.trim()))) throw new Error("Invalid inventory");
    unique(seen, intentId);
    return { intentId, digest, audience, auxiliaryDigest };
  });
}

// File paths always come from the caller in current inventory order. The same
// SQL bytes must match both pins; only the auxiliary snapshot may advance.
function bindFiles(pins: InventoryPin[], files: string[], stride: number, earlier?: InventoryPin[]): InventoryEntry[] {
  if (pins.length * stride !== files.length) throw new Error("Inventory count mismatch");
  const prior = earlier && new Map(earlier.map(pin => [pin.intentId, pin]));
  if (prior && prior.size !== pins.length) throw new Error("Evidence history mismatch");
  return pins.map((pin, index) => {
    const offset = index * stride;
    const old = prior?.get(pin.intentId);
    if (prior && (!old?.auxiliaryDigest || old.digest !== pin.digest || old.audience !== pin.audience)) {
      throw new Error("Evidence history mismatch");
    }
    return { ...pin, file: files[offset],
      auxiliary: pin.auxiliaryDigest ? { digest: pin.auxiliaryDigest, file: files[offset + 1] } : undefined,
      previous: old?.auxiliaryDigest ? { digest: old.auxiliaryDigest, file: files[offset + 2] } : undefined };
  });
}

async function matchesTransfer(input: EvidenceFile, limit: number) {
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

async function verifyInventory(entries: InventoryEntry[], tenantId: string, paired: boolean, inventoryDigest?: string,
  previousInventoryDigest?: string) {
  const history = previousInventoryDigest ? new AuxiliaryCostHistory() : undefined;
  let extendedIntents = 0;
  const contracts = new Set<string>(), reservations = new Set<string>(), bills = new Set<string>();
  const components = new Set<string>(), operations = new Set<string>(), auxiliaryBills = new Set<string>(), events = new Set<number>();
  const outcomes = { succeeded: 0, failed: 0, cancelled: 0 };
  let total = 0n, auxiliaryActual = 0n, pendingReserved = 0n, intentsWithPendingComponents = 0;
  for (const { intentId, digest, audience, file, auxiliary: pair, previous } of entries) {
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
    const auxiliary: { intent: Intent; components: AuxiliaryComponent[] } = JSON.parse(auxiliaryJson);
    for (const key of ["contractId", "principalId", "reservationId", "actionDigest"] as const) {
      if (sql.intent[key] !== auxiliary.intent[key]) throw new Error("Evidence scope mismatch");
    }
    for (const component of auxiliary.components) {
      unique(components, component.id);
      unique(operations, component.operationRef);
      if (component.settlement) unique(auxiliaryBills, component.settlement.billingRef);
      for (const event of [...component.reservationEvents, ...component.settlementEvents]) unique(events, event.sequence);
    }
    if (history) {
      if (!previous) throw new Error("Missing historical input");
      const earlier = await readText(previous.file, auxiliaryCostMaxBytes);
      await verifyAuxiliaryCostEvidence(earlier, { tenantId, intentId }, previous.digest);
      history.compare(earlier, auxiliary);
      if (previous.digest !== pair.digest) extendedIntents++;
    }
    if (costs.pendingComponents) intentsWithPendingComponents++;
    auxiliaryActual += BigInt(costs.settledActualMicroUsd);
    pendingReserved += BigInt(costs.pendingReservedMicroUsd);
  }
  if (paired) return {
    scope: "listed-settlements-and-recorded-components-only", verified: entries.length, outcomes, inventoryDigest,
    ...(history && { previousInventoryDigest, extendedIntents, ...history.report() }),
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
  const compare = args[0] === "--paired-history";
  const paired = compare || args[0] === "--paired-inventory";
  const pinned = paired || args[0] === "--pinned-inventory";
  if (diagnose && (!pinned || compare)) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  if (args[0] === "--inventory" || pinned) {
    const list = args[pinned ? 2 : 1];
    const [tenant, ...files] = args.slice(compare ? 5 : pinned ? 3 : 2);
    const stride = compare ? 3 : paired ? 2 : 1;
    if (!files.length || files.length > 100 * stride || files.length % stride !== 0 ||
        args.some(v => !v.trim())) {
      console.error(usage);
      process.exitCode = 2;
      return;
    }
    const inventoryDigest = pinned ? await readPin(args[1]) : undefined;
    const pins = await readInventory(list, paired, inventoryDigest);
    const previousDigest = compare ? await readPin(args[3]) : undefined;
    const previous = compare ? await readInventory(args[4], true, previousDigest) : undefined;
    const entries = bindFiles(pins, files, stride, previous);
    if (diagnose) {
      const mismatch = await diagnoseTransfers(entries);
      if (mismatch) {
        console.error(JSON.stringify(mismatch));
        process.exitCode = 1;
        return;
      }
    }
    // A clean transfer scan never substitutes for verification of the bytes read here.
    console.log(JSON.stringify(await verifyInventory(entries, tenant, paired, inventoryDigest, previousDigest)));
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
  const message = error instanceof Error && ["Invalid pin", "Inventory checksum mismatch", "Evidence checksum mismatch", "Evidence scope mismatch", "Evidence history mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input";
  console.error(message);
  process.exitCode = 1;
});
