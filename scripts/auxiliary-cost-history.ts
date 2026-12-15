import { canonicalControlJson } from "../lib/control-objects";

type Audit = { sequence: number; recordedAt: string };
export type AuxiliaryComponent = {
  id: string;
  kind: "model" | "tool";
  upperBoundMicroUsd: number;
  operationRef: string;
  settlement: { billingRef: string; actualMicroUsd: number } | null;
  reservationEvents: Audit[];
  settlementEvents: Audit[];
};

// One comparison can cover multiple intents from a single audit ledger.
// Keep only the extrema and exact sums between pairs, not the archive.
export class AuxiliaryCostHistory {
  private lastSequence = 0;
  private latestTime = "";
  private firstAddition = Infinity;
  private earliestAddition = "";
  private late = 0;
  private lateActual = 0n;
  private added = 0;
  private addedSettled = 0;
  private addedActual = 0n;

  private append(events: Audit[]) {
    for (const event of events) {
      this.firstAddition = Math.min(this.firstAddition, event.sequence);
      if (!this.earliestAddition || event.recordedAt < this.earliestAddition) this.earliestAddition = event.recordedAt;
    }
  }

  // Only use canonical bytes already verified against the same scope and separate pins.
  compare(previous: string, current: { components: AuxiliaryComponent[] }) {
    const old: { components: AuxiliaryComponent[] } = JSON.parse(previous);
    const byId = new Map(old.components.map(component => [component.id, component]));
    for (const c of old.components) {
      for (const event of [...c.reservationEvents, ...c.settlementEvents]) {
        this.lastSequence = Math.max(this.lastSequence, event.sequence);
        if (event.recordedAt > this.latestTime) this.latestTime = event.recordedAt;
      }
    }

    const retained: AuxiliaryComponent[] = [];
    for (const c of current.components) {
      const before = byId.get(c.id);
      if (!before) {
        this.append(c.reservationEvents);
        this.append(c.settlementEvents);
        this.added++;
        if (c.settlement) {
          this.addedSettled++;
          this.addedActual += BigInt(c.settlement.actualMicroUsd);
        }
      } else if (!before.settlement && c.settlement) {
        this.append(c.settlementEvents);
        this.late++;
        this.lateActual += BigInt(c.settlement.actualMicroUsd);
        retained.push({ ...c, settlement: null, settlementEvents: [] });
      } else {
        retained.push(c);
      }
    }
    // Removing only new components and newly final bills must reproduce the original export.
    if (canonicalControlJson({ ...current, components: retained }) !== previous) {
      throw new Error("Evidence history mismatch");
    }
    return old.components;
  }

  report() {
    // A later pair can raise the cutoff for earlier pairs regardless of file order.
    if (this.firstAddition <= this.lastSequence || (this.earliestAddition && this.earliestAddition < this.latestTime)) {
      throw new Error("Evidence history mismatch");
    }
    return {
      history: this.added || this.late ? "extended" : "unchanged",
      lateSettlements: { components: this.late, actualMicroUsd: this.lateActual.toString() },
      addedComponents: { recorded: this.added, settled: this.addedSettled, settledActualMicroUsd: this.addedActual.toString() }
    };
  }
}
