import type { ControlAccess } from "../../lib/control-storage";
import { PostgresControlDenied, postgresImpactGrantLimit } from "../../lib/postgresql-control";
import type { FieldReview } from "./field-impact";
import { forecastPostgresImpact, type ConsumerInventory, type ImpactBinding } from "./postgres-impact";

export type ImpactExpectation = {
  tenantId: string; releaseId: string; requestId: string; contractId: string; expected: "affected" | "unchanged";
};

type GrantEvents = {
  requestId: string; contractId: string; latest: number; hasClaim: number; paired: number; claimEvents: number;
  reapproval: number; paused: number; otherDenial: number; checked: number; bound: number;
};

// One local semantic ledger snapshot. Do not use the current grant queue here:
// consumption, retirement and a source switch must not erase the original cohort.
async function events(access: ControlAccess, release: string, source: string, requests: string, after: number) {
  const rows = await access.db.prepare(`SELECT q.id AS requestId,a.contract_id AS contractId,
      coalesce(max(d.id),0) AS latest,c.intent_id IS NOT NULL AS hasClaim,
      sum(CASE WHEN d.reason='CLAIMED' THEN 1 ELSE 0 END) AS claimEvents,
      max(CASE WHEN d.reason='CLAIMED' AND d.intent_id=c.intent_id THEN 1 ELSE 0 END) AS paired,
      max(CASE WHEN d.reason='REAPPROVAL_REQUIRED' THEN 1 ELSE 0 END) AS reapproval,
      max(CASE WHEN d.reason='DEPLOYMENT_UNVERIFIED' THEN 1 ELSE 0 END) AS paused,
      max(CASE WHEN d.reason NOT IN ('CHECKED','CLAIMED','REAPPROVAL_REQUIRED','DEPLOYMENT_UNVERIFIED')
        THEN 1 ELSE 0 END) AS otherDenial,
      max(CASE WHEN d.reason='CHECKED' THEN 1 ELSE 0 END) AS checked,
      b.generation IS NOT NULL AS bound
    FROM control_memberships m
    JOIN postgresql_read_approvals a ON a.tenant_id=m.tenant_id AND a.approved_by=m.principal_id
    JOIN postgresql_read_requests q ON q.tenant_id=a.tenant_id AND q.id=a.request_id
    JOIN postgresql_source_versions s ON s.tenant_id=q.tenant_id AND s.id=q.source_id AND s.owner_id=m.principal_id
    LEFT JOIN pg_semantic_pins p ON p.tenant_id=q.tenant_id AND p.request_id=q.id
    LEFT JOIN pg_semantic_bindings b ON b.tenant_id=p.tenant_id AND b.generation=p.generation
      AND b.release_id=q.release_id AND b.owner_id=m.principal_id
    LEFT JOIN postgresql_read_claims c ON c.tenant_id=q.tenant_id AND c.request_id=q.id
    LEFT JOIN pg_semantic_decisions d ON d.tenant_id=q.tenant_id AND d.request_id=q.id AND d.id>?
    WHERE m.tenant_id=? AND m.principal_id=? AND m.active=1 AND m.role='owner'
      AND q.release_id=? AND q.source_id=? AND q.id IN (SELECT value FROM json_each(?))
    GROUP BY q.id,a.contract_id ORDER BY q.id`)
    .bind(after, access.tenantId, access.principalId, release, source, requests).all<GrantEvents>();
  if (!rows.success || !rows.results) throw new PostgresControlDenied();
  return rows.results;
}

// Prelabels are owner assertions, not an independent verdict. Do not count
// a flag as a block, or silence as proof that an unaffected grant worked.
function comparison(rows: GrantEvents[], labels: Map<string, ImpactExpectation["expected"]>, prediction: string) {
  const affected = rows.filter(row => labels.get(row.requestId) === "affected");
  const unchanged = rows.filter(row => labels.get(row.requestId) === "unchanged");
  return {
    affected: affected.length, unchanged: unchanged.length, unlabeled: rows.length - labels.size,
    missedByForecast: prediction === "unchanged" ? affected.length : 0,
    extraFlags: prediction === "affected" ? unchanged.length : 0,
    reapprovalOnUnchanged: unchanged.filter(row => row.reapproval).length,
    unresolvedUnchanged: unchanged.filter(row => !row.reapproval && !row.paired).length,
  };
}

// Retain the callback only in the trusted host. A forecast is not a decision;
// a decision is not evidence of a warehouse result or successful delivery.
export async function trackPostgresImpact(access: ControlAccess, binding: ImpactBinding, review: FieldReview,
  inventory: ConsumerInventory | null, before: string, proposed: string, expectations: readonly ImpactExpectation[] = []) {
  const scope = { ...access };
  const prior = structuredClone(expectations);
  const forecast = await forecastPostgresImpact(scope, binding, review, inventory, before, proposed);
  if (forecast.status === "unknown" || !forecast.grants.length) return { forecast, followUp: null };

  const { releaseId, sourceRevision, status: prediction } = forecast;
  const contracts = new Map(forecast.grants.map(g => [g.requestId, g.contractId]));
  if (contracts.size !== forecast.grants.length || contracts.size > postgresImpactGrantLimit) throw new PostgresControlDenied();
  const labels = new Map<string, ImpactExpectation["expected"]>();
  for (const label of prior) {
    if (label.tenantId !== scope.tenantId || label.releaseId !== releaseId || labels.has(label.requestId) ||
        !contracts.has(label.requestId) || contracts.get(label.requestId) !== label.contractId ||
        (label.expected !== "affected" && label.expected !== "unchanged")) throw new PostgresControlDenied();
    labels.set(label.requestId, label.expected);
  }
  const requests = JSON.stringify([...contracts.keys()]);
  const snapshot = async (after: number) => {
    const rows = await events(scope, releaseId, sourceRevision, requests, after);
    if (rows.length !== contracts.size || rows.some(row =>
      contracts.get(row.requestId) !== row.contractId || row.hasClaim !== row.paired || row.paired !== row.claimEvents ||
      !Number.isSafeInteger(row.latest))) throw new PostgresControlDenied();
    return rows;
  };
  const baseline = await snapshot(0);
  if (baseline.some(row => row.hasClaim)) throw new PostgresControlDenied();
  const cursor = Math.max(...baseline.map(row => row.latest));

  async function followUp(current: ControlAccess) {
    if (current.db !== scope.db || current.tenantId !== scope.tenantId || current.principalId !== scope.principalId)
      throw new PostgresControlDenied();
    const rows = await snapshot(cursor);
    const count = (field: keyof Omit<GrantEvents, "requestId" | "contractId" | "latest">) =>
      rows.filter(row => row[field] === 1).length;
    // Count each grant at most once per event kind. A pause and a later
    // reapproval can both be real; a later retry cannot overwrite either.
    return { phase: "follow-up" as const, prediction, grants: rows.length, bound: count("bound"),
      checked: count("checked"), claimed: count("paired"), reapprovalRequired: count("reapproval"),
      paused: count("paused"), otherDenials: count("otherDenial"),
      unobserved: rows.filter(row => row.latest === 0).length, authorizationGranted: false as const,
      prelabels: comparison(rows, labels, prediction) };
  }
  return { forecast, followUp };
}
