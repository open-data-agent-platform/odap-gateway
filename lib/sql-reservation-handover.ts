import { budgetReconciliationMaxRows } from "./budget-reconciliation";
import { isControlTimestamp } from "./control-objects";
import type { ControlAccess } from "./control-storage";
import type { D1Result } from "./d1";

type Row = {
  intent: string | null; reservation: string | null; amount: number | null;
  claimed: string | null; stopped: string | null; actor: string | null; at: string | null; reason: string | null;
};

const invalid = () => new Error("Invalid SQL reservation handover");

function identifier(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value);
}

function dispatchState(row: Row) {
  if (row.claimed !== null && row.claimed !== row.intent) throw invalid();
  if (row.stopped === null) {
    if (row.actor !== null || row.at !== null || row.reason !== null) throw invalid();
    return row.claimed === null ? "unclaimed" : "claimed";
  }
  if (row.stopped !== row.intent || !identifier(row.reason)) throw invalid();
  // A claim can coexist with an unattributed stop from before migration 0011.
  if (row.actor === null && row.at === null) return row.claimed === null ? "legacy-stop" : "claimed";
  if (row.claimed !== null || row.reason !== "owner_requested_stop" || !identifier(row.actor) ||
      row.at === null || !isControlTimestamp(row.at)) throw invalid();
  return "stopped";
}

// Owner-only, one local snapshot. A hold is not a bill or permission to release funds.
export async function readPendingSqlReservations({ db, tenantId, principalId }: ControlAccess, budgetId: string) {
  if (!identifier(budgetId)) throw invalid();
  let result: D1Result<Row>;
  try {
    // Keep the budget row even when every intent has settled. No budget row
    // means the caller cannot inspect this scope, not that the inventory is empty.
    result = await db.prepare(`SELECT i.id AS intent,i.reservation_id AS reservation,i.reserved_units AS amount,
        c.intent_id AS claimed,t.intent_id AS stopped,t.stopped_by AS actor,t.stopped_at AS at,t.reason
      FROM control_budgets b
      JOIN control_memberships m ON m.tenant_id=b.tenant_id AND m.principal_id=? AND m.role='owner' AND m.active=1
      LEFT JOIN execution_intents i ON i.tenant_id=b.tenant_id AND i.budget_id=b.id
        AND NOT EXISTS (SELECT 1 FROM cost_settlements s WHERE s.tenant_id=i.tenant_id AND s.intent_id=i.id)
      LEFT JOIN dispatch_claims c ON c.tenant_id=i.tenant_id AND c.intent_id=i.id
      LEFT JOIN dispatch_stopped_intents t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
      WHERE b.tenant_id=? AND b.id=? ORDER BY i.id COLLATE BINARY LIMIT ${budgetReconciliationMaxRows + 1}`)
      .bind(principalId, tenantId, budgetId).all<Row>();
  } catch { throw new Error("SQL reservation handover unavailable"); }
  const rows = result.results;
  if (!result.success || !Array.isArray(rows) || rows.length > budgetReconciliationMaxRows) throw invalid();
  if (!rows.length) return null;
  const intents = new Set<string>(), reservations = new Set<string>();
  let total = 0n;
  const items = [];
  for (const row of rows) {
    if (row.intent === null && rows.length === 1 && row.reservation === null && row.amount === null &&
        row.claimed === null && dispatchState(row) === "unclaimed") break;
    const { intent, reservation, amount } = row;
    if (!identifier(intent) || !identifier(reservation) || intents.has(intent) || reservations.has(reservation) ||
        amount === null || !Number.isSafeInteger(amount) || amount < 0 || Object.is(amount, -0)) throw invalid();
    intents.add(intent);
    reservations.add(reservation);
    total += BigInt(amount);
    items.push({ intentId: intent, reservationId: reservation, reservedMicroUsd: amount, actualMicroUsd: null,
      state: dispatchState(row), stoppedAt: row.at } as const);
  }
  return { scope: "pending-sql-reservations-only", tenantId, budgetId, items,
    pendingReservedMicroUsd: total.toString(), executionAuthorized: false } as const;
}
