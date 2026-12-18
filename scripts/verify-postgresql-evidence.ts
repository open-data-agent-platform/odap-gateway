import { evidenceOutput } from "./evidence-output";
import { sha256Text } from "../lib/control-objects";
import { postgresEvidenceMaxBytes, verifyPostgresEvidence, type PostgresEvidenceScope } from "../lib/postgresql-evidence";
import { readEvidenceText } from "./evidence-input";
import { matchingResponses, parseResponseSeries, readMatchingResponses, readResponse, readResponsePair } from "./evidence-responses";
import { postgresHistory } from "./postgresql-history";

const { args: input, print } = evidenceOutput(process.argv.slice(2));
const usage = "Usage: verify-postgresql-evidence <bundle.json> <tenant> <request> <intent> <expected.sha256> [--previous <previous.json> <previous.sha256>]\n" +
  "   or: verify-postgresql-evidence --compare-responses <rest.json> <mcp.json> <rpc-id-json> <tenant> <request> <intent> <expected.sha256> [--previous <previous.json> <previous.sha256>]\n" +
  "   or: verify-postgresql-evidence --response-history <rest-then-mcp|mcp-then-rest> <rest.json> <rest.sha256> <mcp.json> <mcp.sha256> <rpc-id-json> <tenant> <request> <intent>\n" +
  "   or: verify-postgresql-evidence --response-series <list.json> <list.sha256> <tenant> <request> <intent> <response1> <response2> <response3> [...]\n" +
  "   or: verify-postgresql-evidence --series-history <list.json> <list.sha256> <earlier.json> <earlier.sha256> <tenant> <request> <intent> <response1> <response2> <response3> [...]";

async function readPin(path: string) {
  const pin = (await readEvidenceText(path, 128)).replace(/\r?\n$/, "");
  if (!/^sha256:[a-f0-9]{64}$/.test(pin)) throw new Error("Invalid pin");
  return pin;
}

function continuity(previous: string, current: string) {
  const history = postgresHistory(previous, current);
  if (!history) throw new Error("Evidence history mismatch");
  return history;
}

async function verifyResponse(response: Awaited<ReturnType<typeof readResponse>>, scope: PostgresEvidenceScope, pin: string) {
  if (pin !== response.digest) throw new Error("Evidence checksum mismatch");
  return { json: response.json, report: await verifyPostgresEvidence(response.json, scope, pin) };
}

async function responseHistory(args: string[]) {
  const [, order, restFile, restPin, mcpFile, mcpPin, id, tenantId, requestId, intentId] = args;
  if (args.length !== 10 || (order !== "rest-then-mcp" && order !== "mcp-then-rest") || args.some(v => !v.trim())) {
    console.error(usage); process.exitCode = 2; return;
  }
  const scope = { tenantId, requestId, intentId };
  const { rest, mcp } = await readResponsePair(restFile, mcpFile, id, postgresEvidenceMaxBytes);
  const fromRest = await verifyResponse(rest, scope, await readPin(restPin));
  const fromMcp = await verifyResponse(mcp, scope, await readPin(mcpPin));
  // Order is a caller assertion, never inferred by trying both directions.
  const [previous, current] = order === "rest-then-mcp" ? [fromRest, fromMcp] : [fromMcp, fromRest];
  const history = continuity(previous.json, current.json);
  print({ ...current.report, scope: "ordered-response-history-only",
    suppliedOrder: order, captureOrderVerified: false, transportAuthenticated: false,
    matchingExportBytes: rest.json === mcp.json, history,
    previousDigest: previous.report.digest, previousState: previous.report.state });
}

async function pinnedSeries(list: string, pinFile: string) {
  const manifest = await readEvidenceText(list, 65536);
  const digest = await readPin(pinFile);
  if (await sha256Text(manifest) !== digest) throw new Error("Evidence checksum mismatch");
  return { digest, entries: parseResponseSeries(manifest) };
}

async function retainedPrefix(series: ReturnType<typeof parseResponseSeries>, list: string, pinFile: string) {
  const { entries, digest } = await pinnedSeries(list, pinFile);
  // Different list encodings are allowed, but not a change of client or RPC ID type.
  const retained = entries.every((entry, i) => {
    const current = series[i];
    return current && entry.digest === current.digest && (entry.transport === "rest"
      ? current.transport === "rest" : current.transport === "mcp" && current.id === entry.id);
  });
  if (!retained) throw new Error("Evidence history mismatch");
  return { previousSeriesDigest: digest, retainedCaptures: entries.length, appendedCaptures: series.length - entries.length };
}

async function responseSeries(args: string[]) {
  const [mode, list, listPin, ...paths] = args;
  const compare = mode === "--series-history";
  const [tenantId, requestId, intentId, ...files] = compare ? paths.slice(2) : paths;
  if (files.length < 3 || files.length > 32 || args.some(v => !v.trim())) {
    console.error(usage); process.exitCode = 2; return;
  }
  const { entries: series, digest: seriesDigest } = await pinnedSeries(list, listPin);
  if (series.length !== files.length) throw new Error("Invalid evidence response");
  const seriesContinuity = compare ? await retainedPrefix(series, paths[0], paths[1]) : undefined;
  const scope = { tenantId, requestId, intentId };
  const captures = [];
  let previous: Awaited<ReturnType<typeof verifyResponse>> | undefined;
  let extensions = 0, matchingExportBytes = true;
  for (const [index, entry] of series.entries()) {
    const response = await readResponse(files[index], entry, postgresEvidenceMaxBytes);
    const current = await verifyResponse(response, scope, entry.digest);
    // Endpoint agreement alone cannot exclude a rollback in the middle.
    const change = previous ? continuity(previous.json, current.json) : "initial";
    if (change === "extended") extensions++;
    if (previous && previous.json !== current.json) matchingExportBytes = false;
    captures.push({ transport: entry.transport, digest: current.report.digest, state: current.report.state, change });
    previous = current;
  }
  if (!previous) throw new Error("Missing captures");
  print({ ...previous.report, scope: "ordered-response-series-only", seriesDigest, captures, extensions,
    ...(seriesContinuity ? { seriesContinuity } : {}),
    history: extensions ? "extended" : "unchanged", matchingExportBytes,
    captureOrderVerified: false, transportAuthenticated: false, archiveCompletenessVerified: false });
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  if (args[0] === "--response-history") return responseHistory(args);
  if (args[0] === "--response-series" || args[0] === "--series-history") return responseSeries(args);
  const compare = args[0] === "--compare-responses";
  const paths = compare ? args.slice(4) : args.slice(1);
  if ((paths.length !== 4 && !(paths.length === 7 && paths[4] === "--previous")) || args.some(value => !value.trim())) {
    console.error(usage); process.exitCode = 2; return;
  }
  const [tenantId, requestId, intentId, pinFile, , previousFile, previousPin] = paths;
  const pin = await readPin(pinFile);
  const json = compare ? await readMatchingResponses(args[1], args[2], args[3], pin, postgresEvidenceMaxBytes)
    : await readEvidenceText(args[0], postgresEvidenceMaxBytes);
  const scope = { tenantId, requestId, intentId };
  const verified = await verifyPostgresEvidence(json, scope, pin);
  const result = compare ? { ...verified, ...matchingResponses } : verified;
  if (!previousFile) { print(result); return; }
  const previous = await readEvidenceText(previousFile, postgresEvidenceMaxBytes);
  const before = await verifyPostgresEvidence(previous, scope, await readPin(previousPin));
  const history = continuity(previous, json);
  print({ ...result, history, previousDigest: before.digest });
}
main(input).catch((error: unknown) => {
  console.error(error instanceof Error && ["Invalid pin", "Evidence checksum mismatch", "Evidence scope mismatch", "Evidence history mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input");
  process.exitCode = 1;
});
