import type { BudgetReport } from "../lib/budget-inspection";
import type { VerifiedPair } from "./settled-inventory";

// Settlements can release holds, but cannot reallocate prior charges.
export function budgetRegressions(before: BudgetReport["ledger"], after: BudgetReport["ledger"]) {
  return (["spent", "overrun"] as const).filter(kind =>
    BigInt(after[`${kind}MicroUsd`]) < BigInt(before[`${kind}MicroUsd`]));
}

function bucket() {
  let settled = 0, pending = 0, actual = 0n, reserved = 0n;
  return {
    bill(amount: number) { settled++; actual += BigInt(amount); },
    hold(amount: number) { pending++; reserved += BigInt(amount); },
    summary(): BudgetReport["sql"] {
      return { recorded: settled + pending, settled, pending,
        recordedActualMicroUsd: actual.toString(), pendingReservedMicroUsd: reserved.toString() };
    }
  };
}

// Both detached files and recovered snapshots supply verified pairs. Keep
// final amounts and pending holds separate, even when their values are zero.
export function budgetInventory(budgetId: string) {
  const buckets = { sql: bucket(), model: bucket(), tool: bucket() };
  function add(pair: VerifiedPair) {
    if (pair.budgetId !== budgetId) throw new Error("Budget mismatch");
    buckets.sql.bill(pair.sqlActualMicroUsd);
    for (const c of pair.components) {
      if (c.settlement) buckets[c.kind].bill(c.settlement.actualMicroUsd);
      else buckets[c.kind].hold(c.upperBoundMicroUsd);
    }
  }
  function components() {
    return { sql: buckets.sql.summary(), model: buckets.model.summary(), tool: buckets.tool.summary() };
  }
  function differences(capture: BudgetReport) {
    const totals = components();
    const fields = ["recorded", "settled", "pending", "recordedActualMicroUsd", "pendingReservedMicroUsd"] as const;
    return (["sql", "model", "tool"] as const).flatMap(kind =>
      fields.filter(key => totals[kind][key] !== capture[kind][key]).map(key => kind + "." + key));
  }
  return { add, components, differences };
}
