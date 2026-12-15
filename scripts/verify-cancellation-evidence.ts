import { join } from "node:path";
import { cancellationEvidenceMaxBytes, verifyCancellationEvidence } from "../lib/cancellation-evidence";
import { settledEvidenceMaxBytes, verifySettledEvidence } from "../lib/settled-evidence";
import { readEvidenceText } from "./evidence-input";
import { loadInventory, parseInventoryFiles, readPin, readPinnedInventory, SqlInventoryBindings } from "./settled-inventory";

const usage = "Usage: verify-cancellation-evidence <bundle.json> <tenant> <intent> <audience> <expected.sha256> [--settled <settled.json> <settled.sha256>]\n" +
  "   or: verify-cancellation-evidence --pinned-inventory <requests.sha256> <requests.jsonl> <tenant> <request.json> ... " +
  "[--settled <sql.sha256> <sql.jsonl> <settled.json> ... [--require-settled]]\n" +
  "For either indexed inventory, replace its bundle paths with --batches LIST ... --bundles DIR (N.request.json or N.sql.json, starting at 1).";

type Recorded = {
  contractId: string; actionDigest: string; audience: string; job: Record<string, unknown>;
  claim: Record<string, unknown>; request: { requestedAt: string };
};

// Compare only the verified bytes. A job ID alone binds tenant and intent, not the dispatch.
function matchDispatch(recorded: Recorded, settled: ReturnType<SqlInventoryBindings["add"]>,
  report: Awaited<ReturnType<typeof verifySettledEvidence>>) {
  if (recorded.contractId !== settled.intent.contractId || recorded.actionDigest !== settled.intent.actionDigest ||
      ["projectId","location","jobId","actionTag","pendingReceiptId"].some(key => recorded.job[key] !== settled.job[key]) ||
      ["claimedBy","claimedAt","maximumBytesBilled"].some(key => recorded.claim[key] !== settled.job[key]) ||
      recorded.audience !== report.delegation?.audience || recorded.claim.bodyDigest !== report.delegation.claimDigest ||
      Date.parse(recorded.request.requestedAt) > Date.parse(settled.observation.observedAt))
    throw new Error("Evidence scope mismatch");
}

function parseInventory(pin: string, list: string, paths: string[]) {
  const files = parseInventoryFiles(paths, { paired: false });
  if (!files || !pin?.trim() || !list?.trim() || pin.startsWith("--") || list.startsWith("--")) return;
  return { pin, list, files };
}

type Archive = NonNullable<ReturnType<typeof parseInventory>>;

async function reconcile(tenantId: string, requests: Archive, settlements: Archive | undefined, requireSettled: boolean) {
  const { files } = requests;
  const source = await readPinnedInventory(requests.list, requests.pin, false, Array.isArray(files) ? undefined : files.batches);
  if (Array.isArray(files) && files.length !== source.entries.length) throw new Error("Inventory count mismatch");
  const waiting = new Map<string, { line: number; recorded: Recorded }>();
  const contracts = new Map<string, string>();
  for (const [i, { intentId, audience, digest }] of source.entries.entries()) {
    if (!audience) throw new Error("Evidence scope mismatch");
    const path = Array.isArray(files) ? files[i] : join(files.directory, (i + 1) + ".request.json");
    const json = await readEvidenceText(path, cancellationEvidenceMaxBytes, !Array.isArray(files));
    await verifyCancellationEvidence(json, { tenantId, intentId, audience }, digest);
    const recorded: Recorded = JSON.parse(json);
    if (contracts.has(recorded.contractId)) throw new Error("Duplicate request contract");
    contracts.set(recorded.contractId, intentId);
    waiting.set(intentId, { line: i + 1, recorded });
  }
  const verifiedRequests = waiting.size;
  const common = { scope: "listed-cancellation-requests-only", verifiedRequests, requestInventoryDigest: source.inventoryDigest,
    requestBatches: source.batches, issuerAuthenticated: false, cancellationConfirmed: false,
    archiveCompletenessVerified: false, requireSettled };
  if (!settlements) return { ...common, settlements: null, requiresReview: false };

  const archive = await loadInventory(settlements.list, settlements.files, false, settlements.pin);
  const bindings = new SqlInventoryBindings();
  const outcomes = { succeeded: 0, failed: 0, cancelled: 0 };
  let total = 0n, cancelled = 0n, chargedCancellations = 0;
  for (const entry of archive.entries) {
    const { sql, report, outcome } = await bindings.verify(entry, tenantId);
    const requestIntent = contracts.get(sql.intent.contractId);
    if (requestIntent !== undefined && requestIntent !== entry.intentId) throw new Error("Evidence scope mismatch");
    const request = waiting.get(entry.intentId);
    if (!request) continue;
    matchDispatch(request.recorded, sql, report);
    waiting.delete(entry.intentId);
    outcomes[outcome]++;
    total += BigInt(report.actualMicroUsd);
    if (outcome === "cancelled") {
      cancelled += BigInt(report.actualMicroUsd);
      if (report.actualMicroUsd > 0) chargedCancellations++;
    }
  }
  const matched = verifiedRequests - waiting.size;
  return { ...common, requiresReview: requireSettled && waiting.size > 0, settlements: {
    inventoryDigest: archive.inventoryDigest, batches: archive.batches, verified: archive.entries.length,
    matched, unrelated: archive.entries.length - matched, unmatchedRequestLines: [...waiting.values()].map(r => r.line),
    outcomes, chargedCancellations, cancelledMicroUsd: outcomes.cancelled ? cancelled.toString() : null,
    totalMicroUsd: matched ? total.toString() : null
  } };
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  if (args[0] === "--pinned-inventory") {
    const requireSettled = args.at(-1) === "--require-settled";
    if (requireSettled) args = args.slice(0, -1);
    const tenant = args[3], split = args.indexOf("--settled", 4);
    const requests = parseInventory(args[1], args[2], args.slice(4, split < 0 ? undefined : split));
    const settlements = split < 0 ? undefined : parseInventory(args[split + 1], args[split + 2], args.slice(split + 3));
    if (!tenant?.trim() || tenant.startsWith("--") || !requests || ((split >= 0 || requireSettled) && !settlements)) {
      console.error(usage); process.exitCode = 2; return;
    }
    const report = await reconcile(tenant, requests, settlements, requireSettled);
    console.log(JSON.stringify(report));
    if (report.requiresReview) process.exitCode = 1;
    return;
  }
  const paired = args.length === 8 && args[5] === "--settled";
  if ((!paired && args.length !== 5) || args.some(value => !value.trim())) { console.error(usage); process.exitCode = 2; return; }
  const [bundle,tenantId,intentId,audience,pinFile,,settledFile,settledPinFile] = args;
  const scope = {tenantId,intentId,audience};
  const pin = await readPin(pinFile);
  const json = await readEvidenceText(bundle,cancellationEvidenceMaxBytes);
  const request = await verifyCancellationEvidence(json,scope,pin);
  if (!paired) { console.log(JSON.stringify(request)); return; }

  const settledPin = await readPin(settledPinFile);
  const settledJson = await readEvidenceText(settledFile,settledEvidenceMaxBytes);
  const report = await verifySettledEvidence(settledJson,scope,settledPin);
  matchDispatch(JSON.parse(json), JSON.parse(settledJson), report);

  console.log(JSON.stringify({consistent:true,issuerAuthenticated:false,cancellationConfirmed:false,
    scope:"recorded-request-and-settlement-only",requestDigest:request.digest,settlementDigest:report.digest,
    recordedOutcome:report.outcome,actualMicroUsd:report.actualMicroUsd}));
}
main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error && ["Invalid pin","Evidence checksum mismatch","Evidence scope mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input");
  process.exitCode = 1;
});
