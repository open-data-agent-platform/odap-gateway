import { auxiliaryCostMaxBytes, verifyAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence";
import { canonicalControlJson } from "../lib/control-objects";
import { readEvidenceText } from "./evidence-input";

const usage = "Usage: verify-auxiliary-cost-evidence <bundle.json> <tenant> <intent> <expected.sha256> [--previous <previous.json> <previous.sha256>]";

async function readSnapshot(bundle: string, pinFile: string, scope: { tenantId: string; intentId: string }) {
  const pin = await readEvidenceText(pinFile,128);
  const expectedDigest = pin.replace(/\r?\n$/, "");
  if (expectedDigest.length !== 71 || !/^sha256:[0-9a-f]{64}$/.test(expectedDigest)) throw new Error("Invalid pin");
  const json = await readEvidenceText(bundle,auxiliaryCostMaxBytes);
  const report = await verifyAuxiliaryCostEvidence(json, scope, expectedDigest);
  return { json, report };
}

type Audit = { sequence: number; recordedAt: string };
type Component = {
  id: string; settlement: { actualMicroUsd: number } | null;
  reservationEvents: Audit[]; settlementEvents: Audit[];
};

// Compare only canonical bytes already verified against the same scope and separate pins.
function continuity(previous: string, current: string) {
  const old: { components: Component[] } = JSON.parse(previous);
  const next: { components: Component[] } = JSON.parse(current);
  const byId = new Map(old.components.map(component => [component.id, component]));
  let lastSequence = 0, latestTime = "";
  for (const c of old.components) {
    for (const event of [...c.reservationEvents, ...c.settlementEvents]) {
      lastSequence = Math.max(lastSequence, event.sequence);
      if (event.recordedAt > latestTime) latestTime = event.recordedAt;
    }
  }

  const retained: Component[] = [], additions: Audit[] = [];
  let late = 0, lateActual = 0n, addedSettled = 0, addedActual = 0n;
  for (const c of next.components) {
    const before = byId.get(c.id);
    if (!before) {
      additions.push(...c.reservationEvents, ...c.settlementEvents);
      if (c.settlement) {
        addedSettled++;
        addedActual += BigInt(c.settlement.actualMicroUsd);
      }
    } else if (!before.settlement && c.settlement) {
      additions.push(...c.settlementEvents);
      late++;
      lateActual += BigInt(c.settlement.actualMicroUsd);
      retained.push({ ...c, settlement: null, settlementEvents: [] });
    } else {
      retained.push(c);
    }
  }
  // Removing only new components and newly final bills must reproduce the original export.
  if (canonicalControlJson({ ...next, components: retained }) !== previous ||
      additions.some(event => event.sequence <= lastSequence || event.recordedAt < latestTime)) {
    throw new Error("Evidence history mismatch");
  }
  return { history: additions.length ? "extended" : "unchanged",
    lateSettlements: { components: late, actualMicroUsd: lateActual.toString() },
    addedComponents: { recorded: next.components.length - old.components.length,
      settled: addedSettled, settledActualMicroUsd: addedActual.toString() } };
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  if ((args.length !== 4 && !(args.length === 7 && args[4] === "--previous")) || args.some(value => !value.trim())) {
    console.error(usage); process.exitCode = 2; return;
  }
  const [bundle, tenantId, intentId, pinFile] = args;
  const scope = { tenantId, intentId };
  const current = await readSnapshot(bundle, pinFile, scope);
  if (args.length === 4) { console.log(JSON.stringify(current.report)); return; }
  const previous = await readSnapshot(args[5], args[6], scope);
  console.log(JSON.stringify({ ...current.report, previousDigest: previous.report.digest,
    ...continuity(previous.json, current.json) }));
}
main(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof Error && ["Invalid pin","Evidence checksum mismatch","Evidence scope mismatch","Evidence history mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input";
  console.error(message); process.exitCode = 1;
});
