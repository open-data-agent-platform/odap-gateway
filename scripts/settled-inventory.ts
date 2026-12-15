import { sha256Text } from "../lib/control-objects";
import { auxiliaryCostMaxBytes, verifyAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence";
import { settledEvidenceMaxBytes, verifySettledEvidence } from "../lib/settled-evidence";
import { AuxiliaryCostHistory, type AuxiliaryComponent } from "./auxiliary-cost-history";
import { readEvidenceText as readText } from "./evidence-input";

export async function readPin(path: string) {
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
  file: string; auxiliary?: EvidenceFile; previous?: EvidenceFile; retained: boolean;
};

async function readInventory(path: string, paired: boolean, inventoryDigest?: string, seen = new Set<string>()): Promise<InventoryPin[]> {
  const text = await readText(path, 65536);
  if (inventoryDigest && await sha256Text(text) !== inventoryDigest) throw new Error("Inventory checksum mismatch");
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length > 100) throw new Error("Inventory count mismatch");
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

export async function readPinnedInventory(list: string, pinFile: string, paired: boolean, files?: string[]) {
  const inventoryDigest = await readPin(pinFile);
  if (!files) return { inventoryDigest, entries: await readInventory(list, paired, inventoryDigest) };

  // The pinned index names no files. Only open paths explicitly supplied
  // by the caller, checking each digest before accepting any of its rows.
  if (!files.length || files.length > 10) throw new Error("Invalid batch count");
  const index = await readText(list, 1024);
  if (await sha256Text(index) !== inventoryDigest) throw new Error("Batch index checksum mismatch");
  const digests = index.replace(/\r?\n$/, "").split(/\r?\n/);
  if (digests.length !== files.length || digests.some(d => !/^sha256:[0-9a-f]{64}$/.test(d))) {
    throw new Error("Invalid batch index");
  }
  const seen = new Set<string>(), entries: InventoryPin[] = [];
  const batches: { firstLine: number; listed: number }[] = [];
  for (const [i, file] of files.entries()) {
    const batch = await readInventory(file, paired, digests[i], seen);
    batches.push({ firstLine: entries.length + 1, listed: batch.length });
    entries.push(...batch);
  }
  return { inventoryDigest, entries, batches };
}

// Pass only canonical SQL bytes already checked by the profile verifier.
export class SqlInventoryBindings {
  private contracts = new Set<string>();
  private reservations = new Set<string>();
  private bills = new Set<string>();

  add(json: string) {
    const sql: { intent: Intent; bill: { reference: string; actualMicroUsd: number }; delegation?: { claimAudience: string } } = JSON.parse(json);
    unique(this.contracts, sql.intent.contractId);
    unique(this.reservations, sql.intent.reservationId);
    unique(this.bills, sql.bill.reference);
    return sql;
  }
}

// Preserve both manifest orders for diagnostics. Only the auxiliary pin may advance.
export function alignInventory(pins: InventoryPin[], earlier: InventoryPin[], paired: boolean) {
  const prior = new Map(earlier.map((pin, index) => [pin.intentId, { pin, index }]));
  const matches = pins.map(pin => {
    const match = prior.get(pin.intentId);
    const old = match?.pin;
    // SQL history can grow. Paired history compares only the same intent set.
    if ((paired && !old) || (old && (old.digest !== pin.digest || old.audience !== pin.audience))) {
      throw new Error("Evidence history mismatch");
    }
    prior.delete(pin.intentId);
    return match;
  });
  if (prior.size) throw new Error("Evidence history mismatch");
  return matches;
}

// File paths always come from the caller in current inventory order.
function bindFiles(pins: InventoryPin[], files: string[], paired: boolean, earlier?: InventoryPin[]): InventoryEntry[] {
  const stride = paired ? (earlier ? 3 : 2) : 1;
  if (pins.length * stride !== files.length) throw new Error("Inventory count mismatch");
  const matches = earlier && alignInventory(pins, earlier, paired);
  return pins.map((pin, index) => {
    const offset = index * stride;
    const old = matches?.[index]?.pin;
    return { ...pin, file: files[offset], retained: Boolean(old),
      auxiliary: pin.auxiliaryDigest ? { digest: pin.auxiliaryDigest, file: files[offset + 1] } : undefined,
      previous: old?.auxiliaryDigest ? { digest: old.auxiliaryDigest, file: files[offset + 2] } : undefined };
  });
}

export async function loadInventory(list: string, files: string[], paired: boolean, pinFile?: string,
  earlier?: { pin: string; list: string }) {
  if (earlier && !pinFile) throw new Error("Invalid pin");
  const inventoryDigest = pinFile === undefined ? undefined : await readPin(pinFile);
  const pins = await readInventory(list, paired, inventoryDigest);
  const previousInventoryDigest = earlier && await readPin(earlier.pin);
  const previous = earlier && await readInventory(earlier.list, paired, previousInventoryDigest);
  const entries = bindFiles(pins, files, paired, previous);
  return { entries, paired, inventoryDigest, previousInventoryDigest };
}

async function matchesTransfer(input: EvidenceFile, limit: number) {
  try {
    return await sha256Text(await readText(input.file, limit)) === input.digest;
  } catch {
    return false;
  }
}

export async function diagnoseTransfers(entries: InventoryEntry[]) {
  const sqlLines: number[] = [], auxiliaryLines: number[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!await matchesTransfer(entry, settledEvidenceMaxBytes)) sqlLines.push(index + 1);
    if (entry.auxiliary && !await matchesTransfer(entry.auxiliary, auxiliaryCostMaxBytes)) auxiliaryLines.push(index + 1);
  }
  if (sqlLines.length || auxiliaryLines.length) return { error: "transfer_mismatch", sqlLines, auxiliaryLines };
}

type CostComponent = AuxiliaryComponent & { kind: "model" | "tool"; upperBoundMicroUsd: number };
export type VerifiedPair = { budgetId: string; sqlActualMicroUsd: number; components: CostComponent[] };

// The profile verifier checks one export; these bindings span the entire tenant inventory.
export class AuxiliaryInventoryBindings {
  private components = new Set<string>();
  private operations = new Set<string>();
  private bills = new Set<string>();
  private events = new Set<number>();

  add(json: string, intent?: Intent) {
    const auxiliary: { intent: Intent & { budgetId: string }; components: CostComponent[] } = JSON.parse(json);
    if (intent) {
      for (const key of ["contractId", "principalId", "reservationId", "actionDigest"] as const) {
        if (intent[key] !== auxiliary.intent[key]) throw new Error("Evidence scope mismatch");
      }
    }
    for (const component of auxiliary.components) {
      unique(this.components, component.id);
      unique(this.operations, component.operationRef);
      if (component.settlement) unique(this.bills, component.settlement.billingRef);
      for (const event of [...component.reservationEvents, ...component.settlementEvents]) unique(this.events, event.sequence);
    }
    return auxiliary;
  }

  counts() {
    return { recordedComponents: this.components.size, settledComponents: this.bills.size,
      pendingComponents: this.components.size - this.bills.size };
  }
}

export async function verifyInventory(inventory: Awaited<ReturnType<typeof loadInventory>>, tenantId: string,
  onPair?: (pair: VerifiedPair) => void) {
  const { entries, paired, inventoryDigest, previousInventoryDigest } = inventory;
  const history = paired && previousInventoryDigest ? new AuxiliaryCostHistory() : undefined;
  let extendedIntents = 0;
  const bindings = new SqlInventoryBindings();
  const costBindings = new AuxiliaryInventoryBindings();
  const outcomes = { succeeded: 0, failed: 0, cancelled: 0 };
  const added = !paired && previousInventoryDigest ? { count: 0, outcomes: { ...outcomes }, total: 0n } : undefined;
  let total = 0n, auxiliaryActual = 0n, pendingReserved = 0n, intentsWithPendingComponents = 0;
  for (const { intentId, digest, audience, file, auxiliary: pair, previous, retained } of entries) {
    const json = await readText(file, settledEvidenceMaxBytes);
    const report = await verifySettledEvidence(json, { tenantId, intentId, audience: audience ?? undefined }, digest);
    if (audience === null && report.delegation) throw new Error("Evidence scope mismatch");
    const sql = bindings.add(json);
    const outcome: unknown = report.outcome;
    if (outcome !== "succeeded" && outcome !== "failed" && outcome !== "cancelled") throw new Error("Invalid outcome");
    outcomes[outcome]++;
    total += BigInt(report.actualMicroUsd);
    if (added && !retained) {
      added.count++;
      added.outcomes[outcome]++;
      added.total += BigInt(report.actualMicroUsd);
    }
    if (!paired) continue;
    if (!pair) throw new Error("Missing auxiliary input");
    const auxiliaryJson = await readText(pair.file, auxiliaryCostMaxBytes);
    const costs = await verifyAuxiliaryCostEvidence(auxiliaryJson, { tenantId, intentId }, pair.digest);
    const auxiliary = costBindings.add(auxiliaryJson, sql.intent);
    if (history) {
      if (!previous) throw new Error("Missing historical input");
      const earlier = await readText(previous.file, auxiliaryCostMaxBytes);
      await verifyAuxiliaryCostEvidence(earlier, { tenantId, intentId }, previous.digest);
      history.compare(earlier, auxiliary);
      if (previous.digest !== pair.digest) extendedIntents++;
    }
    onPair?.({ budgetId: auxiliary.intent.budgetId, sqlActualMicroUsd: report.actualMicroUsd, components: auxiliary.components });
    if (costs.pendingComponents) intentsWithPendingComponents++;
    auxiliaryActual += BigInt(costs.settledActualMicroUsd);
    pendingReserved += BigInt(costs.pendingReservedMicroUsd);
  }
  if (paired) return {
    scope: "listed-settlements-and-recorded-components-only", verified: entries.length, outcomes, inventoryDigest,
    ...(history && { previousInventoryDigest, extendedIntents, ...history.report() }),
    sqlActualMicroUsd: total.toString(),
    auxiliary: { ...costBindings.counts(), intentsWithPendingComponents,
      settledActualMicroUsd: auxiliaryActual.toString(), pendingReservedMicroUsd: pendingReserved.toString() },
    completeWorkflowCost: false, issuerAuthenticated: false, archiveCompletenessVerified: false
  };
  return { scope: "listed-settlements-only", verified: entries.length, outcomes, totalMicroUsd: total.toString(),
    inventoryDigest, continuity: added && { previousInventoryDigest, retained: entries.length - added.count,
      added: { count: added.count, outcomes: added.outcomes, totalMicroUsd: added.total.toString() } },
    issuerAuthenticated: false, archiveCompletenessVerified: false };
}
