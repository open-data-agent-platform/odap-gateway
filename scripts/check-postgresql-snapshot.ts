import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { routeId } from "../lib/control-command-request";
import { sha256Text } from "../lib/control-objects";
import type { ControlAccess } from "../lib/control-storage";
import { postgresEvidenceMaxBytes, verifyPostgresEvidence } from "../lib/postgresql-evidence";
import { exportPostgresEvidence } from "../lib/postgresql-evidence-export";
import { readEvidenceText } from "./evidence-input";
import { connectSnapshot } from "./evidence-snapshot";
import { postgresHistory } from "./postgresql-history";
import { readPin } from "./settled-inventory";

const usage = "Usage: check-postgresql-snapshot SNAPSHOT PIN INVENTORY TENANT OWNER " +
  "[--retained DIR] [--require-owner-coverage] [--require-terminal]\n" +
  "   or: check-postgresql-snapshot SNAPSHOT --expect-no-claims TENANT OWNER";
function invalid(): never { throw new Error("Invalid snapshot"); }

async function inventory(pin: string, list: string) {
  const inventoryDigest = await readPin(pin);
  const text = await readEvidenceText(list, 65536);
  if (await sha256Text(text) !== inventoryDigest) invalid();
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length > 100) invalid();
  const requests = new Set<string>(), intents = new Set<string>(), digests = new Set<string>();
  const entries = lines.map(line => {
    const row: unknown = JSON.parse(line);
    if (!Array.isArray(row) || row.length !== 3) invalid();
    const [requestId, intentId, digest] = row;
    if (typeof requestId !== "string" || !routeId.test(requestId) || requests.has(requestId) ||
        typeof intentId !== "string" || !routeId.test(intentId) || intents.has(intentId) ||
        typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(digest) || digests.has(digest)) invalid();
    requests.add(requestId);
    intents.add(intentId);
    digests.add(digest);
    return { requestId, intentId, digest };
  });
  return { entries, inventoryDigest };
}

function checkScope(db: DatabaseSync, tenant: string, owner: string) {
  const tables = new Set(db.prepare("PRAGMA main.table_list").all()
    .filter(r => r.schema === "main" && r.type === "table").map(r => r.name));
  for (const name of ["control_tenants", "control_memberships", "postgresql_read_claims", "postgresql_read_requests",
    "postgresql_source_versions", "semantic_releases", "semantic_release_promotions", "semantic_candidate_revisions",
    "postgresql_read_approvals", "approval_contracts", "postgresql_read_observations", "postgresql_terminal_failures",
    "postgresql_cancellation_requests", "evidence_receipts", "control_object_events"]) {
    if (!tables.has(name)) invalid();
  }
  if (!db.prepare("SELECT 1 FROM control_tenants WHERE id=?").get(tenant) ||
      !db.prepare("SELECT 1 FROM control_memberships WHERE tenant_id=? AND principal_id=? AND active=1 AND role='owner'")
        .get(tenant, owner)) invalid();
}

// The exporter checks each payload and its creator. Also require the stored
// parent columns and catch an event left behind by a lost receipt.
async function checkLinks({ db, tenantId }: ControlAccess, intentId: string, expected: number) {
  const row = await db.prepare("SELECT count(*) AS events, count(r.id) AS linked FROM control_object_events e " +
    "LEFT JOIN evidence_receipts r ON r.tenant_id=e.tenant_id AND r.id=e.object_id " +
    "AND r.id=json_extract(r.payload,'$.id') AND r.tenant_id=json_extract(r.payload,'$.tenantId') " +
    "AND r.release_id=json_extract(r.payload,'$.semanticReleaseId') AND r.contract_id=json_extract(r.payload,'$.contractId') " +
    "WHERE e.tenant_id=? AND e.object_kind='receipt' AND e.object_id IN (?,?,?,?)")
    .bind(tenantId, "pg-pending-" + intentId, "pg-observed-" + intentId, "pg-failed-" + intentId, "pg-cancel-" + intentId)
    .first<{ events: number; linked: number }>();
  if (row?.events !== expected || row.linked !== expected) invalid();
}

// Start with claims, not successful exports or active source heads. Broken
// links cannot be silently attributed to a different owner or counted as zero.
async function ownerCoverage({ db, tenantId, principalId }: ControlAccess, listed: number) {
  const row = await db.prepare(`SELECT
      count(*) FILTER (WHERE s.owner_id=?) AS recorded,
      count(*) FILTER (WHERE s.owner_id IS NULL OR s.owner_id='' OR a.approved_by IS NOT s.owner_id) AS unassigned
    FROM postgresql_read_claims c
    LEFT JOIN postgresql_read_requests q ON q.tenant_id=c.tenant_id AND q.id=c.request_id
    LEFT JOIN postgresql_source_versions s ON s.tenant_id=q.tenant_id AND s.id=q.source_id
    LEFT JOIN postgresql_read_approvals a ON a.tenant_id=c.tenant_id AND a.request_id=c.request_id
    WHERE c.tenant_id=?`).bind(principalId, tenantId).first<{ recorded: number; unassigned: number }>();
  if (!row || row.unassigned !== 0 || !Number.isSafeInteger(row.recorded) || row.recorded < listed) invalid();

  // A lost claim may have surviving evidence. Such records no longer
  // have a reliable source owner, so withhold the denominator entirely.
  const orphan = await db.prepare(`WITH results AS (
      SELECT tenant_id,request_id,intent_id FROM postgresql_read_observations
      UNION ALL SELECT tenant_id,request_id,intent_id FROM postgresql_terminal_failures
      UNION ALL SELECT tenant_id,request_id,intent_id FROM postgresql_cancellation_requests
    ), receipts AS (
      SELECT tenant_id,id FROM evidence_receipts
      UNION ALL SELECT tenant_id,object_id FROM control_object_events WHERE object_kind='receipt'
    ), prefixes(prefix) AS (
      VALUES ('pg-pending-'),('pg-observed-'),('pg-failed-'),('pg-cancel-')
    )
    SELECT 1 FROM results r WHERE r.tenant_id=? AND NOT EXISTS (SELECT 1 FROM postgresql_read_claims c
      WHERE c.tenant_id=r.tenant_id AND c.request_id=r.request_id AND c.intent_id=r.intent_id)
    UNION ALL SELECT 1 FROM receipts r JOIN prefixes p ON r.id GLOB (p.prefix||'*')
      WHERE r.tenant_id=? AND NOT EXISTS (SELECT 1 FROM postgresql_read_claims c
        WHERE c.tenant_id=r.tenant_id AND c.intent_id=substr(r.id,length(p.prefix)+1))
    LIMIT 1`).bind(tenantId, tenantId).first();
  if (orphan) invalid();
  return { recordedClaims: row.recorded, unlistedClaims: row.recorded - listed };
}

type Inventory = Awaited<ReturnType<typeof inventory>> | { entries: []; inventoryDigest: null };

async function compare(access: ControlAccess, { entries, inventoryDigest }: Inventory, directory: string | undefined,
  requireTerminal: boolean, requireOwnerCoverage: boolean) {
  const exactLines: number[] = [], extendedLines: number[] = [], mismatchLines: number[] = [];
  const succeededLines: number[] = [], failedLines: number[] = [], pendingLines: number[] = [], cancellationRequestLines: number[] = [];
  const contracts = new Set<string>();
  for (const [index, { requestId, intentId, digest }] of entries.entries()) {
    const line = index + 1;
    const scope = { tenantId: access.tenantId, requestId, intentId };
    let previous: string | undefined;
    if (directory) {
      const json = await readEvidenceText(join(directory, line + ".json"), postgresEvidenceMaxBytes, true);
      const before = await verifyPostgresEvidence(json, scope, digest);
      if (before.state === "observation-required") previous = json;
    }
    const claim = await access.db.prepare("SELECT intent_id FROM postgresql_read_claims WHERE tenant_id=? AND request_id=?")
      .bind(access.tenantId, requestId).first<{ intent_id: string }>();
    if (claim?.intent_id !== intentId) { mismatchLines.push(line); continue; }

    // Re-export through the same active source-owner and metric checks as the live service.
    const current = await exportPostgresEvidence(access, requestId);
    const data = JSON.parse(current.json);
    if (data.intentId !== intentId || data.source.ownerId !== access.principalId || contracts.has(data.contract.id)) invalid();
    contracts.add(data.contract.id);
    await checkLinks(access, intentId, data.receipts.length);
    if (current.digest === digest) exactLines.push(line);
    else if (previous && postgresHistory(previous, current.json) === "extended") extendedLines.push(line);
    else { mismatchLines.push(line); continue; }
    if (data.cancellation) cancellationRequestLines.push(line);
    if (data.failure) failedLines.push(line);
    else if (data.observation?.outcome === "succeeded") succeededLines.push(line);
    else pendingLines.push(line);
  }
  const coverage = requireOwnerCoverage && !mismatchLines.length ? await ownerCoverage(access, entries.length) : undefined;
  const incomplete = mismatchLines.length > 0 || (coverage?.unlistedClaims ?? 0) > 0;
  const requiresReview = incomplete || (requireTerminal && pendingLines.length > 0);
  return { scope: requireOwnerCoverage ? "snapshot-postgresql-owner-claims" : "listed-postgresql-claims-only",
    inventoryDigest, ...(inventoryDigest === null && { expectedNone: true }), coverage,
    listed: entries.length, matched: entries.length - mismatchLines.length,
    exactLines, extendedLines, mismatchLines, retainedBundles: !!directory, requireTerminal, requiresReview,
    outcomes: incomplete ? undefined : { succeededLines, failedLines, pendingLines, cancellationRequestLines },
    monetaryCost: "unpriced", issuerAuthenticated: false, providerVerified: false, executionAuthorized: false,
    cancellationConfirmed: false, archiveCompletenessVerified: false };
}

async function main(args: string[]) {
  const [path, pin, list] = args;
  const expectNone = pin === "--expect-no-claims";
  const requireTerminal = !expectNone && args.at(-1) === "--require-terminal";
  if (requireTerminal) args = args.slice(0, -1);
  const coverage = !expectNone && args.at(-1) === "--require-owner-coverage";
  if (coverage) args = args.slice(0, -1);
  const [tenant, owner, flag, directory] = args.slice(expectNone ? 2 : 3);
  const fields = expectNone ? [path, tenant, owner] : [path, pin, list, tenant, owner];
  const validOptions = expectNone ? args.length === 4 : args.length === 5 ||
    (args.length === 7 && flag === "--retained" && !!directory.trim() && !directory.startsWith("--"));
  if (!validOptions || fields.some(v => !v?.trim() || v.startsWith("--"))) {
    console.error(usage); process.exitCode = 2; return;
  }
  if (directory && !lstatSync(directory).isDirectory()) invalid();
  const inputs: Inventory = expectNone ? { entries: [], inventoryDigest: null } : await inventory(pin, list);
  const snapshot = connectSnapshot(path, tenant, owner, db => checkScope(db, tenant, owner));
  let report;
  try { report = await compare(snapshot.access, inputs, directory, requireTerminal, coverage || expectNone); }
  finally { snapshot.close(); }
  console.log(JSON.stringify(report));
  if (report.requiresReview) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  console.error("Unreadable or invalid snapshot input");
  process.exitCode = 2;
});
