import type { ControlAccess } from "../lib/control-storage";
import { isControlTimestamp } from "../lib/control-objects";
import { exportCancellationEvidence } from "../lib/cancellation-evidence-export";
import { validReport } from "../lib/coverage-inspection";
import { loadDelegatedClaimSnapshot } from "../lib/delegated-job-recovery";
import { readEvidenceCoverage } from "../lib/evidence-coverage";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import { parseBatchLists, readPinnedInventory, SqlInventoryBindings } from "./settled-inventory";

const expectNoneFlag = "--expect-no-delegated-requests";
export const cancellationUsage = "check-settled-snapshot --cancellations SNAPSHOT REQUEST_PIN REQUEST_LIST TENANT OWNER " +
  "[--batches LIST ...] [--settled SQL_PIN SQL_LIST [--batches LIST ...]] [--require-settled]\n" +
  `   or: check-settled-snapshot --cancellations SNAPSHOT ${expectNoneFlag} TENANT OWNER [--settled SQL_PIN SQL_LIST [--batches LIST ...]]`;

export async function cancellationInputs(args: string[]) {
  const requireSettled = args.at(-1) === "--require-settled";
  if (requireSettled) args = args.slice(0, -1);
  const [input, pin, list] = args;
  const expectNone = pin === expectNoneFlag;
  const [tenant, owner, ...options] = args.slice(expectNone ? 2 : 3);
  const fields = expectNone ? [input, tenant, owner] : [input, pin, list, tenant, owner];
  const request = parseBatchLists(options, false);
  if (!request || fields.some(v => !v?.trim() || v.startsWith("--"))) return;
  if (expectNone && (requireSettled || request.batches)) return;
  const [flag, sqlPin, sqlList, ...parts] = request.rest;
  const sql = parseBatchLists(parts, false);
  if (!sql || sql.rest.length || (flag !== undefined && (flag !== "--settled" ||
      [sqlPin, sqlList].some(v => !v?.trim() || v.startsWith("--"))))) return;
  // Only the explicit expectation has no request pin. File inputs must still verify.
  const requests = expectNone ? { entries: [], inventoryDigest: null, batches: undefined }
    : await readPinnedInventory(list, pin, false, request.batches);
  if (requests.entries.some(row => row.audience === null)) throw new Error("Missing audience");
  const settlements = flag ? await readPinnedInventory(sqlList, sqlPin, false, sql.batches) : undefined;
  return { input, tenant, owner, requests, settlements, requireSettled };
}

type Inputs = NonNullable<Awaited<ReturnType<typeof cancellationInputs>>>;

// Count from the tenant's request table, not just exportable rows. A legacy
// delegated request without a witness cannot be counted as a direct request.
async function requestTotals({ db, tenantId }: ControlAccess) {
  const row = await db.prepare(`SELECT COUNT(*) AS recordedRequests,
      COUNT(*) FILTER (WHERE a.intent_id IS NULL AND d.intent_id IS NOT NULL AND i.id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM delegated_contract_issuances h
          WHERE h.tenant_id=i.tenant_id AND h.contract_id=i.contract_id)
        AND d.delegation_audience IS NULL AND d.compiled_body_digest IS NULL
        AND j.job_id=r.job_id AND j.delegation_audience IS NULL
        AND r.delegation_audience IS NULL AND r.claim_body_digest IS NULL) AS excludedDirect,
      COUNT(*) FILTER (WHERE a.intent_id IS NOT NULL AND
        (r.delegation_audience IS NULL OR r.claim_body_digest IS NULL)) AS unattributedDelegated
    FROM bigquery_cancellation_requests r
    LEFT JOIN execution_intents i ON i.tenant_id=r.tenant_id AND i.id=r.intent_id
    LEFT JOIN delegated_admissions a ON a.tenant_id=r.tenant_id AND a.intent_id=r.intent_id
    LEFT JOIN dispatch_claims d ON d.tenant_id=r.tenant_id AND d.intent_id=r.intent_id
    LEFT JOIN bigquery_job_bindings j ON j.tenant_id=r.tenant_id AND j.intent_id=r.intent_id
    WHERE r.tenant_id=?`).bind(tenantId)
    .first<{ recordedRequests: number; excludedDirect: number; unattributedDelegated: number }>();
  if (!row || Object.values(row).some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error("Invalid request counts");
  return row;
}

// A partial settlement or an orphan final receipt is not an unpaid job.
async function state(access: ControlAccess, intentId: string, audience: string, requestedAt: string) {
  const { db, tenantId, principalId } = access;
  const { row } = await loadDelegatedClaimSnapshot(db, [tenantId, intentId, audience, principalId]);
  const facts = await db.prepare(`SELECT
      (SELECT MIN(o.observed_at) FROM bigquery_terminal_observations o
        WHERE o.tenant_id=r.tenant_id AND o.intent_id=r.intent_id) AS firstObservation,
      (EXISTS (SELECT 1 FROM cost_settlements s WHERE s.tenant_id=r.tenant_id AND s.intent_id=r.intent_id)
       OR EXISTS (SELECT 1 FROM bigquery_billing_evidence b WHERE b.tenant_id=r.tenant_id AND b.intent_id=r.intent_id)
       OR EXISTS (SELECT 1 FROM evidence_receipts f WHERE f.tenant_id=r.tenant_id AND f.id='final_'||r.job_id)) AS final
    FROM bigquery_cancellation_requests r WHERE r.tenant_id=? AND r.intent_id=?`)
    .bind(tenantId, intentId).first<{firstObservation: string | null; final: number}>();
  if (!facts || (facts.firstObservation === null) !== (row.outcome === null) ||
      (facts.firstObservation !== null && (!isControlTimestamp(facts.firstObservation) ||
        facts.firstObservation < requestedAt || !isControlTimestamp(row.observed_at) ||
        !["succeeded","failed","cancelled"].includes(row.outcome ?? "")))) throw new Error("Invalid terminal evidence");
  return facts.final ? "settled" : row.outcome === null ? "pendingOutcome" : "pendingBilling";
}

export async function compareCancellations(access: ControlAccess, { requests, settlements, requireSettled }: Inputs) {
  const bindings = new SqlInventoryBindings();
  const verified = new Map<string, string | null>();
  const sqlMismatch: number[] = [], requestMismatch: number[] = [];
  const pendingOutcomeLines: number[] = [], pendingBillingLines: number[] = [];
  const settledLines: number[] = [], omittedSettlementLines: number[] = [];
  for (const [i, entry] of (settlements?.entries ?? []).entries()) {
    const result = await exportSettledEvidence(access, entry.intentId, entry.audience ?? undefined);
    const sql = result && bindings.add(result.json);
    if (result?.digest !== entry.digest || (sql?.delegation?.claimAudience ?? null) !== entry.audience) sqlMismatch.push(i + 1);
    else verified.set(entry.intentId, entry.audience);
  }
  const contracts = new Set<string>();
  for (const [i, { intentId, audience, digest }] of requests.entries.entries()) {
    const line = i + 1;
    if (!audience) throw new Error("Missing audience");
    const result = await exportCancellationEvidence(access, audience, intentId);
    if (result?.digest !== digest) { requestMismatch.push(line); continue; }
    const { contractId, request } = JSON.parse(result.json);
    if (contracts.has(contractId)) throw new Error("Repeated contract");
    contracts.add(contractId);
    if (sqlMismatch.length) continue;
    const status = await state(access, intentId, audience, request.requestedAt);
    if (verified.has(intentId)) {
      if (status !== "settled" || verified.get(intentId) !== audience) throw new Error("Inconsistent settlement");
      settledLines.push(line);
    } else if (status === "settled") {
      const missing = await exportSettledEvidence(access, intentId, audience);
      if (!missing) throw new Error("Incomplete settlement");
      bindings.add(missing.json);
      omittedSettlementLines.push(line);
    } else if (status === "pendingOutcome") pendingOutcomeLines.push(line);
    else pendingBillingLines.push(line);
  }
  const listed = requests.entries.length;
  const report = { scope: "snapshot-delegated-requests-and-tenant-sql-only", requireSettled,
    issuerAuthenticated: false, archiveCompletenessVerified: false, cancellationConfirmed: false, executionAuthorized: false,
    requests: { inventoryDigest: requests.inventoryDigest, batches: requests.batches, listed,
      ...(requests.inventoryDigest === null && { expectedNone: true }),
      matched: listed - requestMismatch.length, mismatchLines: requestMismatch },
    settlements: { inventoryDigest: settlements?.inventoryDigest ?? null, batches: settlements?.batches,
      listed: settlements?.entries.length ?? 0, matched: verified.size, mismatchLines: sqlMismatch } };
  if (requestMismatch.length || sqlMismatch.length) return { ...report, requiresReview: true };

  const totals = await requestTotals(access);
  const counts = await readEvidenceCoverage(access);
  if (!validReport(counts)) throw new Error("Invalid settlement counts");
  const unlistedRequests = totals.recordedRequests - totals.excludedDirect - listed;
  const unlistedSettlements = counts.attributedSettlements - verified.size;
  if (unlistedRequests < totals.unattributedDelegated || unlistedSettlements < omittedSettlementLines.length ||
      pendingOutcomeLines.length > counts.pendingOutcome || pendingBillingLines.length > counts.pendingBilling) {
    throw new Error("Inconsistent coverage");
  }
  const requiresReview = unlistedRequests > 0 || unlistedSettlements > 0 ||
    counts.missingEvidence > 0 || counts.unattributedSettlements > 0 ||
    (requireSettled && settledLines.length !== listed);
  return { ...report, requiresReview, coverage: { ...totals, counts, unlistedRequests, unlistedSettlements,
    settledLines, omittedSettlementLines, pendingOutcomeLines, pendingBillingLines } };
}
