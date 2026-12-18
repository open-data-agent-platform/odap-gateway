import { evidenceOutput } from "./evidence-output";
import { postgresEvidenceMaxBytes, verifyPostgresEvidence } from "../lib/postgresql-evidence";
import { readEvidenceText } from "./evidence-input";
import { matchingResponses, readMatchingResponses, readResponsePair } from "./evidence-responses";
import { postgresHistory } from "./postgresql-history";

const { args: input, print } = evidenceOutput(process.argv.slice(2));
const usage = "Usage: verify-postgresql-evidence <bundle.json> <tenant> <request> <intent> <expected.sha256> [--previous <previous.json> <previous.sha256>]\n" +
  "   or: verify-postgresql-evidence --compare-responses <rest.json> <mcp.json> <rpc-id-json> <tenant> <request> <intent> <expected.sha256> [--previous <previous.json> <previous.sha256>]\n" +
  "   or: verify-postgresql-evidence --response-history <rest-then-mcp|mcp-then-rest> <rest.json> <rest.sha256> <mcp.json> <mcp.sha256> <rpc-id-json> <tenant> <request> <intent>";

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

async function responseHistory(args: string[]) {
  const [, order, restFile, restPin, mcpFile, mcpPin, id, tenantId, requestId, intentId] = args;
  if (args.length !== 10 || (order !== "rest-then-mcp" && order !== "mcp-then-rest") || args.some(v => !v.trim())) {
    console.error(usage); process.exitCode = 2; return;
  }
  const scope = { tenantId, requestId, intentId };
  const { rest, mcp } = await readResponsePair(restFile, mcpFile, id, postgresEvidenceMaxBytes);
  async function verify(response: typeof rest, pinFile: string) {
    const pin = await readPin(pinFile);
    if (pin !== response.digest) throw new Error("Evidence checksum mismatch");
    return { json: response.json, report: await verifyPostgresEvidence(response.json, scope, pin) };
  }
  const fromRest = await verify(rest, restPin);
  const fromMcp = await verify(mcp, mcpPin);
  // Order is a caller assertion, never inferred by trying both directions.
  const [previous, current] = order === "rest-then-mcp" ? [fromRest, fromMcp] : [fromMcp, fromRest];
  const history = continuity(previous.json, current.json);
  print({ ...current.report, scope: "ordered-response-history-only",
    suppliedOrder: order, captureOrderVerified: false, transportAuthenticated: false,
    matchingExportBytes: rest.json === mcp.json, history,
    previousDigest: previous.report.digest, previousState: previous.report.state });
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  if (args[0] === "--response-history") return responseHistory(args);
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
