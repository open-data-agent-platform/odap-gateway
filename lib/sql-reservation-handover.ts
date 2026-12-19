import { budgetReconciliationMaxRows } from "./budget-reconciliation";
import { isControlTimestamp } from "./control-objects";
import type { ControlAccess } from "./control-storage";
import type { D1Result } from "./d1";

type Row = {
  kind: "sql" | "model" | "tool" | null; held: number; row_count: number;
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

// A settled SQL intent can still have open model or tool reservations.
const auxiliaryHolds = `UNION ALL
  SELECT r.kind,i.id,r.id,r.reserved_units,NULL,NULL,NULL,NULL,NULL
  FROM scope b JOIN execution_intents i ON i.tenant_id=b.tenant_id AND i.budget_id=b.id
  JOIN auxiliary_cost_reservations r ON r.tenant_id=i.tenant_id AND r.intent_id=i.id
  WHERE NOT EXISTS (SELECT 1 FROM auxiliary_cost_settlements a
    WHERE a.tenant_id=r.tenant_id AND a.reservation_id=r.id)`;

// Keep the owner check, counter and inventory in one statement. The SQL-only
// reader must continue to work before auxiliary accounting is installed.
async function snapshot({ db, tenantId, principalId }: ControlAccess, budgetId: string, combined: boolean) {
  if (!identifier(budgetId)) throw invalid();
  let result: D1Result<Row>;
  try {
    result = await db.prepare(`WITH scope AS (
        SELECT b.tenant_id,b.id,b.reserved_units FROM control_budgets b
        JOIN control_memberships m ON m.tenant_id=b.tenant_id AND m.principal_id=? AND m.role='owner' AND m.active=1
        WHERE b.tenant_id=? AND b.id=?
      ), pending AS (
        SELECT 'sql' AS kind,i.id AS intent,i.reservation_id AS reservation,i.reserved_units AS amount,
          c.intent_id AS claimed,t.intent_id AS stopped,t.stopped_by AS actor,t.stopped_at AS at,t.reason
        FROM scope b JOIN execution_intents i ON i.tenant_id=b.tenant_id AND i.budget_id=b.id
        LEFT JOIN dispatch_claims c ON c.tenant_id=i.tenant_id AND c.intent_id=i.id
        LEFT JOIN dispatch_stopped_intents t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
        WHERE NOT EXISTS (SELECT 1 FROM cost_settlements s WHERE s.tenant_id=i.tenant_id AND s.intent_id=i.id)
        ${combined ? auxiliaryHolds : ""}
        LIMIT ${budgetReconciliationMaxRows + 1}
      )
      SELECT b.reserved_units AS held,p.*,COUNT(*) OVER () AS row_count
      FROM scope b LEFT JOIN pending p ON 1
      ORDER BY p.intent COLLATE BINARY,p.kind,p.reservation COLLATE BINARY`)
      .bind(principalId, tenantId, budgetId).all<Row>();
  } catch { throw new Error("SQL reservation handover unavailable"); }
  const rows = result.results;
  if (!result.success || !Array.isArray(rows) || rows.length > budgetReconciliationMaxRows) throw invalid();
  if (!rows.length) return null;
  const held = rows[0].held;
  if (!Number.isSafeInteger(held) || held < 0 || Object.is(held, -0)) throw invalid();
  const intents = new Set<string>(), reservations = new Set<string>(), components = new Set<string>();
  let sqlTotal = 0n, auxiliaryTotal = 0n;
  const items = [], auxiliary = [];
  for (const row of rows) {
    if (row.row_count !== rows.length || row.held !== held) throw invalid();
    const { kind, intent, reservation, amount } = row;
    const state = dispatchState(row);
    if (kind === null && rows.length === 1 && intent === null && reservation === null && amount === null &&
        state === "unclaimed") break;
    if (!identifier(intent) || !identifier(reservation) || amount === null ||
        !Number.isSafeInteger(amount) || amount < 0 || Object.is(amount, -0)) throw invalid();
    const entry = { intentId: intent, reservationId: reservation, reservedMicroUsd: amount, actualMicroUsd: null };
    if (kind === "sql") {
      if (intents.has(intent) || reservations.has(reservation)) throw invalid();
      intents.add(intent);
      reservations.add(reservation);
      sqlTotal += BigInt(amount);
      items.push({ ...entry, state, stoppedAt: row.at } as const);
    } else {
      if (!combined || (kind !== "model" && kind !== "tool") || state !== "unclaimed" ||
          amount === 0 || components.has(reservation)) throw invalid();
      components.add(reservation);
      auxiliaryTotal += BigInt(amount);
      auxiliary.push({ ...entry, kind } as const);
    }
  }
  const sql = { scope: "pending-sql-reservations-only", tenantId, budgetId, items,
    pendingReservedMicroUsd: sqlTotal.toString(), executionAuthorized: false } as const;
  return { sql, auxiliary, total: sqlTotal + auxiliaryTotal, held: BigInt(held) };
}

export async function readPendingSqlReservations(access: ControlAccess, budgetId: string) {
  return (await snapshot(access, budgetId, false))?.sql ?? null;
}

// Counter agreement does not mean settlement, release or complete attribution.
export async function readReservationHandover(access: ControlAccess, budgetId: string) {
  const view = await snapshot(access, budgetId, true);
  if (!view) return null;
  const { sql, auxiliary, total, held } = view;
  return { scope: "pending-budget-reservations-only", tenantId: sql.tenantId, budgetId, sql, auxiliary,
    pendingReservedMicroUsd: total.toString(), ledgerReservedMicroUsd: held.toString(),
    differenceMicroUsd: (total - held).toString(), reservedMatches: total === held,
    completeWorkflowCost: false, executionAuthorized: false } as const;
}
