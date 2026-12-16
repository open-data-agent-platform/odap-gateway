import { join } from "node:path";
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
  file: string; auxiliary?: EvidenceFile; previous?: EvidenceFile; retained: boolean; numbered: boolean;
};

async function readRows<T>(path: string, parse: (entry: unknown) => T, inventoryDigest?: string): Promise<T[]> {
  const text = await readText(path, 65536);
  if (inventoryDigest && await sha256Text(text) !== inventoryDigest) throw new Error("Inventory checksum mismatch");
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length > 100) throw new Error("Inventory count mismatch");
  return lines.map(line => parse(JSON.parse(line)));
}

function sqlRowParser(paired: boolean) {
  const seen = new Set<string>();
  return (entry: unknown): InventoryPin => {
    if (!Array.isArray(entry) || entry.length !== (paired ? 4 : 3)) throw new Error("Invalid inventory");
    const [intentId, digest, audience, auxiliaryDigest] = entry;
    if (typeof intentId !== "string" || !intentId.trim() ||
        typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest) ||
        (paired && (typeof auxiliaryDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(auxiliaryDigest))) ||
        !(audience === null || (typeof audience === "string" && audience.trim()))) throw new Error("Invalid inventory");
    unique(seen, intentId);
    return { intentId, digest, audience, auxiliaryDigest };
  };
}

const maxBatches = 10;

export function parseBatchLists(args: string[], history: boolean) {
  let cursor = 0;
  function paths(flag: string) {
    if (args[cursor] !== flag) return;
    const start = ++cursor;
    while (cursor < args.length && !args[cursor].startsWith("--")) cursor++;
    return args.slice(start, cursor);
  }
  const batches = paths("--batches");
  const earlierBatches = history ? paths("--earlier-batches") : undefined;
  for (const group of [batches, earlierBatches]) {
    if (group && (!group.length || group.some(file => !file.trim()))) return;
  }
  return { batches, earlierBatches, rest: args.slice(cursor) };
}

type BatchRange = { firstLine: number; listed: number };

export function batchMismatches(batches: BatchRange[] | undefined, lines: number[]) {
  return batches?.map(({ firstLine, listed }) => ({
    firstLine, listed, mismatchLines: lines.filter(n => n >= firstLine && n < firstLine + listed).map(n => n - firstLine + 1)
  }));
}

// Reuse the same row parser for the whole index so uniqueness checks
// span batch boundaries, but never carry over into the next inventory.
export async function readPinnedRows<T>(list: string, pinFile: string, parse: (entry: unknown) => T, files?: string[]) {
  const inventoryDigest = await readPin(pinFile);
  if (!files) return { inventoryDigest, entries: await readRows(list, parse, inventoryDigest) };

  // The pinned index names no files. Only open paths explicitly supplied
  // by the caller, checking each digest before accepting any of its rows.
  if (!files.length || files.length > maxBatches) throw new Error("Invalid batch count");
  const index = await readText(list, 1024);
  if (await sha256Text(index) !== inventoryDigest) throw new Error("Batch index checksum mismatch");
  const digests = index.replace(/\r?\n$/, "").split(/\r?\n/);
  if (digests.length !== files.length || digests.some(d => !/^sha256:[0-9a-f]{64}$/.test(d))) {
    throw new Error("Invalid batch index");
  }
  const entries: T[] = [];
  const batches: BatchRange[] = [];
  for (const [i, file] of files.entries()) {
    const batch = await readRows(file, parse, digests[i]);
    batches.push({ firstLine: entries.length + 1, listed: batch.length });
    entries.push(...batch);
  }
  return { inventoryDigest, entries, batches };
}

export function readPinnedInventory(list: string, pinFile: string, paired: boolean, files?: string[]) {
  return readPinnedRows(list, pinFile, sqlRowParser(paired), files);
}

// Pass only canonical SQL bytes already checked by the profile verifier.
export class SqlInventoryBindings {
  private contracts = new Set<string>();
  private reservations = new Set<string>();
  private bills = new Set<string>();

  add(json: string) {
    const sql: { intent: Intent; bill: { reference: string; actualMicroUsd: number }; delegation?: { claimAudience: string };
      job: Record<string, unknown>; observation: { observedAt: string } } = JSON.parse(json);
    unique(this.contracts, sql.intent.contractId);
    unique(this.reservations, sql.intent.reservationId);
    unique(this.bills, sql.bill.reference);
    return sql;
  }

  async verify(entry: InventoryEntry, tenantId: string) {
    const { file, numbered, intentId, digest, audience } = entry;
    const json = await readText(file, settledEvidenceMaxBytes, numbered);
    const report = await verifySettledEvidence(json, { tenantId, intentId, audience: audience ?? undefined }, digest);
    if (audience === null && report.delegation) throw new Error("Evidence scope mismatch");
    const outcome = report.outcome;
    if (outcome !== "succeeded" && outcome !== "failed" && outcome !== "cancelled") throw new Error("Invalid outcome");
    return { sql: this.add(json), report, outcome };
  }
}

// Preserve both manifest orders for diagnostics. Only the auxiliary pin may advance.
export function alignInventory(pins: InventoryPin[], earlier: InventoryPin[], requireSameSet: boolean) {
  const prior = new Map(earlier.map((pin, index) => [pin.intentId, { pin, index }]));
  const matches = pins.map(pin => {
    const match = prior.get(pin.intentId);
    const old = match?.pin;
    if ((requireSameSet && !old) || (old && (old.digest !== pin.digest || old.audience !== pin.audience))) {
      throw new Error("Evidence history mismatch");
    }
    prior.delete(pin.intentId);
    return match;
  });
  if (prior.size) throw new Error("Evidence history mismatch");
  return matches;
}

export const batchUsage = "Replace paths for indexed inputs: [--batches LIST ...] [--earlier-batches OLD_LIST ... (history only)] " +
  "--bundles DIR. Supply at least one index. In current order from 1: N.sql.json, plus N.aux.json for pairs and N.previous.json for retained pairs in history. " +
  "With --paired-growth use - instead of the previous auxiliary path for new rows in flat input.";

export type InventorySources = string[] | { directory: string; batches?: string[]; earlierBatches?: string[] };

export function parseInventoryFiles(args: string[], { paired, history = false, pinned = true }:
  { paired: boolean; history?: boolean; pinned?: boolean }): InventorySources | undefined {
  const parsed = parseBatchLists(args, history);
  if (!parsed) return;
  const { batches, earlierBatches, rest } = parsed;
  if (batches || earlierBatches) {
    if ((batches?.length ?? 0) > maxBatches || (earlierBatches?.length ?? 0) > maxBatches) return;
    if (pinned && rest.length === 2 && rest[0] === "--bundles" && rest[1].trim() && !rest[1].startsWith("--")) {
      return { directory: rest[1], batches, earlierBatches };
    }
    return;
  }
  const stride = paired ? (history ? 3 : 2) : 1;
  if (args.length && args.length <= 100 * stride && args.length % stride === 0 &&
      args.every(file => file.trim() && !file.startsWith("--"))) return args;
}

// No values from the manifest are interpolated into a filename.
function bindFiles(pins: InventoryPin[], sources: InventorySources, paired: boolean, growth: boolean, earlier?: InventoryPin[]): InventoryEntry[] {
  const stride = paired ? (earlier ? 3 : 2) : 1;
  if (Array.isArray(sources) && pins.length * stride !== sources.length) throw new Error("Inventory count mismatch");
  const matches = earlier && alignInventory(pins, earlier, paired && !growth);
  return pins.map((pin, index) => {
    const path = (offset: number, role: string) => Array.isArray(sources) ? sources[index * stride + offset] :
      join(sources.directory, (index + 1) + "." + role + ".json");
    const old = matches?.[index]?.pin;
    if (growth && Array.isArray(sources)) {
      const placeholder = path(2, "previous") === "-";
      if (placeholder !== (old === undefined)) throw new Error("Evidence history mismatch");
    }
    return { ...pin, file: path(0, "sql"), retained: Boolean(old), numbered: !Array.isArray(sources),
      auxiliary: pin.auxiliaryDigest ? { digest: pin.auxiliaryDigest, file: path(1, "aux") } : undefined,
      previous: old?.auxiliaryDigest ? { digest: old.auxiliaryDigest, file: path(2, "previous") } : undefined };
  });
}

export async function loadInventory(list: string, files: InventorySources, paired: boolean, pinFile?: string,
  earlier?: { pin: string; list: string; growth?: boolean }) {
  const indexed = Array.isArray(files) ? undefined : files;
  if (((earlier || indexed) && !pinFile) || (indexed?.earlierBatches && !earlier)) throw new Error("Invalid pin");
  const current = pinFile === undefined ? { entries: await readRows(list, sqlRowParser(paired)), inventoryDigest: undefined, batches: undefined } :
    await readPinnedInventory(list, pinFile, paired, indexed?.batches);
  const previous = earlier && await readPinnedInventory(earlier.list, earlier.pin, paired, indexed?.earlierBatches);
  const growth = paired && earlier?.growth === true;
  const entries = bindFiles(current.entries, files, paired, growth, previous?.entries);
  return { ...current, entries, paired, growth, previousInventoryDigest: previous?.inventoryDigest, earlierBatches: previous?.batches };
}

async function matchesTransfer(input: EvidenceFile, limit: number, numbered: boolean) {
  try {
    return await sha256Text(await readText(input.file, limit, numbered)) === input.digest;
  } catch {
    return false;
  }
}

export async function diagnoseTransfers(entries: InventoryEntry[]) {
  const sqlLines: number[] = [], auxiliaryLines: number[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!await matchesTransfer(entry, settledEvidenceMaxBytes, entry.numbered)) sqlLines.push(index + 1);
    if (entry.auxiliary && !await matchesTransfer(entry.auxiliary, auxiliaryCostMaxBytes, entry.numbered)) auxiliaryLines.push(index + 1);
  }
  if (sqlLines.length || auxiliaryLines.length) return { error: "transfer_mismatch", sqlLines, auxiliaryLines };
}

export type VerifiedPair = { budgetId: string; sqlActualMicroUsd: number; components: AuxiliaryComponent[] };

// The profile verifier checks one export; these bindings span the entire tenant inventory.
export class AuxiliaryInventoryBindings {
  private components = new Set<string>();
  private operations = new Set<string>();
  private bills = new Set<string>();
  private events = new Set<number>();

  add(json: string, intent?: Intent) {
    const auxiliary: { intent: Intent & { budgetId: string }; components: AuxiliaryComponent[] } = JSON.parse(json);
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
  onPair?: (pair: VerifiedPair) => void, onEarlierPair?: (pair: VerifiedPair) => void) {
  const { entries, paired, growth, inventoryDigest, previousInventoryDigest, batches, earlierBatches } = inventory;
  const history = paired && previousInventoryDigest ? new AuxiliaryCostHistory() : undefined;
  let extendedIntents = 0;
  const bindings = new SqlInventoryBindings();
  const costBindings = new AuxiliaryInventoryBindings();
  const outcomes = { succeeded: 0, failed: 0, cancelled: 0 };
  const added = (!paired || growth) && previousInventoryDigest ? { count: 0, outcomes: { ...outcomes }, total: 0n } : undefined;
  let total = 0n, auxiliaryActual = 0n, pendingReserved = 0n, intentsWithPendingComponents = 0;
  for (const entry of entries) {
    const { intentId, auxiliary: pair, previous, retained, numbered } = entry;
    const { sql, report, outcome } = await bindings.verify(entry, tenantId);
    outcomes[outcome]++;
    total += BigInt(report.actualMicroUsd);
    if (added && !retained) {
      added.count++;
      added.outcomes[outcome]++;
      added.total += BigInt(report.actualMicroUsd);
    }
    if (!paired) continue;
    if (!pair) throw new Error("Missing auxiliary input");
    const auxiliaryJson = await readText(pair.file, auxiliaryCostMaxBytes, numbered);
    const costs = await verifyAuxiliaryCostEvidence(auxiliaryJson, { tenantId, intentId }, pair.digest);
    const auxiliary = costBindings.add(auxiliaryJson, sql.intent);
    const amounts = { budgetId: auxiliary.intent.budgetId, sqlActualMicroUsd: report.actualMicroUsd };
    if (history && growth && !retained) {
      history.addIntent(auxiliary);
    } else if (history) {
      if (!previous) throw new Error("Missing historical input");
      const earlier = await readText(previous.file, auxiliaryCostMaxBytes, numbered);
      await verifyAuxiliaryCostEvidence(earlier, { tenantId, intentId }, previous.digest);
      // The SQL pin is immutable; compare also checks the earlier budget binding.
      const components = history.compare(earlier, auxiliary);
      onEarlierPair?.({ ...amounts, components });
      if (previous.digest !== pair.digest) extendedIntents++;
    }
    onPair?.({ ...amounts, components: auxiliary.components });
    if (costs.pendingComponents) intentsWithPendingComponents++;
    auxiliaryActual += BigInt(costs.settledActualMicroUsd);
    pendingReserved += BigInt(costs.pendingReservedMicroUsd);
  }
  const expansion = added && { retained: entries.length - added.count,
    added: { count: added.count, outcomes: added.outcomes, totalMicroUsd: added.total.toString() } };
  if (paired) return {
    scope: "listed-settlements-and-recorded-components-only", verified: entries.length, outcomes, inventoryDigest, batches, earlierBatches,
    ...(history && { previousInventoryDigest, extendedIntents, growth: expansion, ...history.report() }),
    sqlActualMicroUsd: total.toString(),
    auxiliary: { ...costBindings.counts(), intentsWithPendingComponents,
      settledActualMicroUsd: auxiliaryActual.toString(), pendingReservedMicroUsd: pendingReserved.toString() },
    completeWorkflowCost: false, issuerAuthenticated: false, archiveCompletenessVerified: false
  };
  return { scope: "listed-settlements-only", verified: entries.length, outcomes, totalMicroUsd: total.toString(),
    inventoryDigest, batches, earlierBatches, continuity: expansion && { previousInventoryDigest, ...expansion },
    issuerAuthenticated: false, archiveCompletenessVerified: false };
}
