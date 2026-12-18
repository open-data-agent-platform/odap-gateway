import { evidenceOutput } from "./evidence-output";
import { join } from "node:path";
import { cancellationEvidenceMaxBytes, verifyCancellationEvidence } from "../lib/cancellation-evidence";
import { settledEvidenceMaxBytes, verifySettledEvidence } from "../lib/settled-evidence";
import { readEvidenceText } from "./evidence-input";
import { matchingResponses, readMatchingResponses } from "./evidence-responses";
import {
  alignInventory, loadInventory, parseBatchLists, parseInventoryFiles, readPin, readPinnedInventory, readPinnedRows, SqlInventoryBindings,
} from "./settled-inventory";

const { args: input, print } = evidenceOutput(process.argv.slice(2));
const usage = "Usage: verify-cancellation-evidence <bundle.json> <tenant> <intent> <audience> <expected.sha256> [--settled <settled.json> <settled.sha256>]\n" +
  "   or: verify-cancellation-evidence --compare-responses <rest.json> <mcp.json> <rpc-id-json> <tenant> <intent> <audience> <expected.sha256> " +
  "[--settled-responses <rest.json> <mcp.json> <rpc-id-json> <settled.sha256>]\n" +
  "   or: verify-cancellation-evidence --pinned-inventory <requests.sha256> <requests.jsonl> <tenant> <request.json> ... " +
  "[--settled <sql.sha256> <sql.jsonl> <settled.json> ... [--require-settled]]\n" +
  "For request continuity replace --pinned-inventory and its inputs with --request-history <requests.sha256> <requests.jsonl> <earlier.sha256> <earlier.jsonl> <tenant> <request.json> ...\n" +
  "For SQL continuity replace --settled and its inputs with --sql-history <sql.sha256> <sql.jsonl> <earlier.sha256> <earlier.jsonl> <settled.json> ...\n" +
  "With both histories, append up to eight intermediate pairs (oldest first) before any --require-settled:\n" +
  "--checkpoint <requests.sha256> <requests.jsonl> [--batches LIST ...] --bills <sql.sha256> <sql.jsonl> [--batches LIST ...]\n" +
  "With both histories, check all rounds including endpoints after any intermediate pairs, before --require-settled:\n" +
  "--checkpoint-order <order.sha256> <order.jsonl> [--previous-order <prior.sha256> <prior.jsonl>]\n" +
  "For indexed inventories replace paths with [--batches LIST ...] [--earlier-batches OLD_LIST ... (history only)] --bundles DIR " +
  "(N.request.json or N.sql.json in current order from 1; at least one index required).";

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

function parseInventory(args: string[], history = false) {
  const count = history ? 4 : 2;
  if (args.length <= count || args.slice(0, count).some(v => !v.trim() || v.startsWith("--"))) return;
  const files = parseInventoryFiles(args.slice(count), { paired: false, history });
  if (!files) return;
  return { pin: args[0], list: args[1], files, earlier: history ? { pin: args[2], list: args[3] } : undefined };
}

type Archive = NonNullable<ReturnType<typeof parseInventory>>;
type Match = { line: number; outcome: "succeeded" | "failed" | "cancelled"; amount: number; retained: boolean };
type Snapshot = { pin: string; list: string; batches?: string[] };
type Checkpoint = { requests: Snapshot; bills: Snapshot };
type Register = { pin: string; list: string };
type Order = Register & { previous?: Register };

function parseOrder(args: string[]): Order | undefined {
  if (args.length !== 3 && !(args.length === 6 && args[3] === "--previous-order")) return;
  const paths = [args[1], args[2], ...args.slice(4)];
  if (paths.some(path => !path.trim() || path.startsWith("--"))) return;
  return { pin: args[1], list: args[2], previous: args.length === 6 ? { pin: args[4], list: args[5] } : undefined };
}

function parseCheckpoints(args: string[]) {
  function snapshot(flag: string) {
    const [marker, pin, list, ...rest] = args;
    if (marker !== flag || !pin?.trim() || !list?.trim() || pin.startsWith("--") || list.startsWith("--")) return;
    const files = parseBatchLists(rest, false);
    if (!files || (files.batches?.length ?? 0) > 10) return;
    args = files.rest;
    return { pin, list, batches: files.batches };
  }
  const checkpoints: Checkpoint[] = [];
  while (args.length) {
    if (checkpoints.length >= 8) return;
    const requests = snapshot("--checkpoint");
    if (!requests) return;
    const bills = snapshot("--bills");
    if (!bills) return;
    checkpoints.push({ requests, bills });
  }
  return checkpoints;
}

function summarize(matches: Match[]) {
  const outcomes = { succeeded: 0, failed: 0, cancelled: 0 };
  let total = 0n, cancelled = 0n, chargedCancellations = 0;
  for (const { outcome, amount } of matches) {
    outcomes[outcome]++;
    total += BigInt(amount);
    if (outcome === "cancelled") {
      cancelled += BigInt(amount);
      if (amount > 0) chargedCancellations++;
    }
  }
  return { matched: matches.length, outcomes, chargedCancellations,
    cancelledMicroUsd: outcomes.cancelled ? cancelled.toString() : null,
    totalMicroUsd: matches.length ? total.toString() : null };
}

// SQL retention and request retention are independent: a new request may
// already have a matching bill in the earlier SQL inventory.
function splitByRequest(retained: boolean[], matches: Match[]) {
  const group = () => ({ earlierSettlementLines: [] as number[], addedSettlementLines: [] as number[], unmatchedLines: [] as number[] });
  const groups = { retained: group(), added: group() };
  const bills = new Map(matches.map(m => [m.line, m]));
  retained.forEach((known, index) => {
    const target = known ? groups.retained : groups.added;
    const bill = bills.get(index + 1);
    if (!bill) target.unmatchedLines.push(index + 1);
    else if (bill.retained) target.earlierSettlementLines.push(index + 1);
    else target.addedSettlementLines.push(index + 1);
  });
  return groups;
}

type Inventory = Pick<Awaited<ReturnType<typeof readPinnedInventory>>, "inventoryDigest" | "entries">;

// Every row must survive each adjacent handoff. The already verified final
// exports then cover every round, even if the supplier changed batch order.
async function traceCheckpoints(intermediate: Checkpoint[], matches: Match[],
  start: { requests: Inventory; bills: Inventory }, end: { requests: Inventory; bills: Inventory }) {
  const lines = new Map(end.requests.entries.map((row, i) => [row.intentId, i + 1]));
  const byLine = new Map(matches.map(m => [m.line, m]));
  const counted = new Set<number>();
  let previous: typeof start | undefined;
  function record(current: typeof start) {
    const { requests, bills } = current;
    if (previous) {
      alignInventory(requests.entries, previous.requests.entries, false);
      alignInventory(bills.entries, previous.bills.entries, false);
    }
    previous = current;
    const listed = new Set(bills.entries.map(row => row.intentId));
    const unmatchedRequestLines: number[] = [], first: Match[] = [];
    for (const { intentId } of requests.entries) {
      const line = lines.get(intentId);
      if (!line) throw new Error("Evidence history mismatch");
      if (!listed.has(intentId)) unmatchedRequestLines.push(line);
      else if (!counted.has(line)) {
        const match = byLine.get(line);
        if (!match) throw new Error("Evidence history mismatch");
        counted.add(line);
        first.push(match);
      }
    }
    return { requestInventoryDigest: requests.inventoryDigest, sqlInventoryDigest: bills.inventoryDigest,
      requests: requests.entries.length, settlements: bills.entries.length,
      unmatchedRequestLines: unmatchedRequestLines.sort((a, b) => a - b),
      firstMatched: { ...summarize(first), requestLines: first.map(m => m.line).sort((a, b) => a - b) } };
  }
  const read = (s: Snapshot) => readPinnedInventory(s.list, s.pin, false, s.batches);
  const rounds = [record(start)];
  for (const pair of intermediate) rounds.push(record({ requests: await read(pair.requests), bills: await read(pair.bills) }));
  rounds.push(record(end));
  return rounds;
}

// Match both registers against the same verified sequence. The current one
// must cover every round; the independently retained one must be a prefix.
async function verifyOrder(order: Order, tenantId: string, rounds: Awaited<ReturnType<typeof traceCheckpoints>>) {
  async function check({ pin, list }: Register, prefix: boolean) {
    let index = 0;
    const { inventoryDigest } = await readPinnedRows(list, pin, row => {
      const round = rounds[index++];
      if (!round || !Array.isArray(row) || row.length !== 3 || row[0] !== tenantId ||
          row[1] !== round.requestInventoryDigest || row[2] !== round.sqlInventoryDigest) {
        throw new Error("Evidence history mismatch");
      }
      return round;
    });
    if (index < 2 || (!prefix && index !== rounds.length)) throw new Error("Evidence history mismatch");
    return { digest: inventoryDigest, listed: index };
  }
  const current = await check(order, false);
  const earlier = order.previous && await check(order.previous, true);
  return { ...current, captureOrderVerified: false,
    ...(earlier && { previousDigest: earlier.digest, retained: earlier.listed, appended: current.listed - earlier.listed }) };
}

async function reconcile(tenantId: string, requests: Archive, settlements: Archive | undefined, requireSettled: boolean,
  intermediate: Checkpoint[], order?: Order) {
  const { files } = requests;
  const indexed = Array.isArray(files) ? undefined : files;
  const source = await readPinnedInventory(requests.list, requests.pin, false, indexed?.batches);
  if (Array.isArray(files) && files.length !== source.entries.length) throw new Error("Inventory count mismatch");
  const previous = requests.earlier && await readPinnedInventory(requests.earlier.list, requests.earlier.pin, false, indexed?.earlierBatches);
  const retained = previous && alignInventory(source.entries, previous.entries, false).map(Boolean);
  const requestContinuity = previous && retained && {
    previousInventoryDigest: previous.inventoryDigest, earlierBatches: previous.batches, retained: previous.entries.length,
    addedRequestLines: retained.flatMap((known, index) => known ? [] : [index + 1]),
  };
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
    requestBatches: source.batches, requestContinuity, issuerAuthenticated: false, cancellationConfirmed: false,
    archiveCompletenessVerified: false, requireSettled };
  if (!settlements) return { ...common, settlements: null, requiresReview: false };

  const archive = await loadInventory(settlements.list, settlements.files, false, settlements.pin, settlements.earlier);
  const bindings = new SqlInventoryBindings();
  const matches: Match[] = [];
  for (const entry of archive.entries) {
    const { sql, report, outcome } = await bindings.verify(entry, tenantId);
    const requestIntent = contracts.get(sql.intent.contractId);
    if (requestIntent !== undefined && requestIntent !== entry.intentId) throw new Error("Evidence scope mismatch");
    const request = waiting.get(entry.intentId);
    if (!request) continue;
    matchDispatch(request.recorded, sql, report);
    waiting.delete(entry.intentId);
    matches.push({ line: request.line, outcome, amount: report.actualMicroUsd, retained: entry.retained });
  }
  let continuity;
  if (archive.previousInventoryDigest) {
    const added = matches.filter(m => !m.retained);
    continuity = { previousInventoryDigest: archive.previousInventoryDigest, earlierBatches: archive.earlierBatches,
      byRequest: retained && splitByRequest(retained, matches),
      retained: summarize(matches.filter(m => m.retained)),
      added: { ...summarize(added), requestLines: added.map(m => m.line).sort((a,b) => a-b) } };
  }
  let checkpoints, checkpointOrder;
  if (intermediate.length || order) {
    if (!previous || !archive.previousInventoryDigest || !archive.inventoryDigest) throw new Error("Invalid pin");
    // Retained SQL rows are exactly the pinned earlier set, aligned by loadInventory.
    checkpoints = await traceCheckpoints(intermediate, matches,
      { requests: previous, bills: { entries: archive.entries.filter(row => row.retained), inventoryDigest: archive.previousInventoryDigest } },
      { requests: source, bills: { entries: archive.entries, inventoryDigest: archive.inventoryDigest } });
    if (order) checkpointOrder = await verifyOrder(order, tenantId, checkpoints);
  }
  return { ...common, checkpoints, checkpointOrder, requiresReview: requireSettled && waiting.size > 0, settlements: {
    inventoryDigest: archive.inventoryDigest, batches: archive.batches, verified: archive.entries.length,
    unrelated: archive.entries.length - matches.length, unmatchedRequestLines: [...waiting.values()].map(r => r.line),
    ...summarize(matches), continuity
  } };
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const history = args[0] === "--request-history";
  if (args[0] === "--pinned-inventory" || history) {
    const requireSettled = args.at(-1) === "--require-settled";
    if (requireSettled) args = args.slice(0, -1);
    const orderAt = args.indexOf("--checkpoint-order");
    const order = orderAt < 0 ? undefined : parseOrder(args.slice(orderAt));
    if (orderAt >= 0) args = args.slice(0, orderAt);
    const start = args.indexOf("--checkpoint");
    const checkpoints = start < 0 ? [] : parseCheckpoints(args.slice(start));
    if (start >= 0) args = args.slice(0, start);
    const tenantIndex = history ? 5 : 3;
    const tenant = args[tenantIndex];
    const split = args.findIndex((v, i) => i > tenantIndex && (v === "--settled" || v === "--sql-history"));
    const requests = parseInventory(args.slice(1, tenantIndex).concat(args.slice(tenantIndex + 1, split < 0 ? undefined : split)), history);
    const settlements = split < 0 ? undefined : parseInventory(args.slice(split + 1), args[split] === "--sql-history");
    const paired = requests?.earlier && settlements?.earlier;
    if (!tenant?.trim() || tenant.startsWith("--") || !requests || ((split >= 0 || requireSettled) && !settlements) ||
        !checkpoints || (orderAt >= 0 && !order) || ((checkpoints.length || order) && !paired)) {
      console.error(usage); process.exitCode = 2; return;
    }
    const report = await reconcile(tenant, requests, settlements, requireSettled, checkpoints, order);
    print(report);
    if (report.requiresReview) process.exitCode = 1;
    return;
  }
  const compare = args[0] === "--compare-responses";
  const paths = args.slice(compare ? 4 : 1);
  const paired = compare ? paths.length === 9 && paths[4] === "--settled-responses"
    : paths.length === 7 && paths[4] === "--settled";
  if ((!paired && paths.length !== 4) || args.some(value => !value.trim())) { console.error(usage); process.exitCode = 2; return; }
  const [tenantId, intentId, audience, pinFile, , ...settlement] = paths;
  const scope = { tenantId, intentId, audience };
  const pin = await readPin(pinFile);
  const json = compare ? await readMatchingResponses(args[1], args[2], args[3], pin, cancellationEvidenceMaxBytes,
    { ...scope, kind: "cancellation" }) : await readEvidenceText(args[0], cancellationEvidenceMaxBytes);
  const request = await verifyCancellationEvidence(json,scope,pin);
  if (!paired) { print(compare ? { ...request, ...matchingResponses } : request); return; }

  const settledPin = await readPin(settlement[compare ? 3 : 1]);
  const settledJson = compare ? await readMatchingResponses(settlement[0], settlement[1], settlement[2], settledPin,
    settledEvidenceMaxBytes, { ...scope, kind: "settled" }) : await readEvidenceText(settlement[0], settledEvidenceMaxBytes);
  const report = await verifySettledEvidence(settledJson,scope,settledPin);
  matchDispatch(JSON.parse(json), JSON.parse(settledJson), report);

  print({consistent:true,issuerAuthenticated:false,cancellationConfirmed:false,
    ...(compare ? { ...matchingResponses, matchingSettlementBytes: true } : {}),
    scope:"recorded-request-and-settlement-only",requestDigest:request.digest,settlementDigest:report.digest,
    recordedOutcome:report.outcome,actualMicroUsd:report.actualMicroUsd});
}
main(input).catch((error: unknown) => {
  console.error(error instanceof Error && ["Invalid pin","Evidence checksum mismatch","Evidence scope mismatch","Evidence history mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input");
  process.exitCode = 1;
});
