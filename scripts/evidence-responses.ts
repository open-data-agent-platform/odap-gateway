import { cancellationEvidenceScope } from "../lib/cancellation-evidence";
import { readEvidenceText } from "./evidence-input";

type DelegatedScope = { kind: "settled" | "cancellation"; tenantId: string; intentId: string; audience: string };
type Envelope = Record<string, unknown>;

function invalid(): never { throw new Error("Invalid evidence response"); }

function fields(value: unknown, keys: string[]): value is Envelope {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

// Only the compact Gateway encodings are supported. Round-tripping also rejects
// duplicate properties and lossy numeric RPC IDs before comparing the messages.
function compact(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  if (JSON.stringify(parsed) !== text) invalid();
  return parsed;
}

function unpack(value: unknown, scope?: DelegatedScope) {
  if (scope) {
    if (!fields(value, ["ok", "evidence"]) || value.ok !== true) invalid();
    const e = value.evidence;
    const cancellation = scope.kind === "cancellation";
    if (!fields(e, ["tenantId", "intentId", "audience", "json", "digest", "source", "issuerAuthenticated",
      "providerContacted", "executionAuthorized", "settlementAuthorized",
      ...(cancellation ? ["scope", "cancellationConfirmed", "cancellationAuthorized"] : [])]) ||
      (cancellation && (e.scope !== cancellationEvidenceScope || e.cancellationConfirmed !== false ||
        e.cancellationAuthorized !== false)) ||
      e.tenantId !== scope.tenantId || e.intentId !== scope.intentId || e.audience !== scope.audience ||
      e.source !== "stored-evidence" || e.issuerAuthenticated !== false || e.providerContacted !== false ||
      e.executionAuthorized !== false || e.settlementAuthorized !== false) invalid();
    return { json: e.json, digest: e.digest };
  }
  if (!fields(value, ["json", "digest"])) invalid();
  return value;
}

type Capture = { transport: "rest" } | { transport: "mcp"; id: string | number };

function rpcId(value: unknown): string | number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && value.trim()) return value;
  return invalid();
}

// The independently pinned list describes the expected captures, never file paths.
export function parseResponseSeries(text: string, count: number) {
  const entries = compact(text.replace(/\r?\n$/, ""));
  if (!Array.isArray(entries) || entries.length !== count || count < 3 || count > 32) invalid();
  const series = entries.map((item: unknown): Capture & { digest: string } => {
    if (fields(item, ["transport", "digest"]) && item.transport === "rest" && typeof item.digest === "string") {
      return { transport: "rest", digest: item.digest };
    }
    if (fields(item, ["transport", "id", "digest"]) && item.transport === "mcp" && typeof item.digest === "string") {
      return { transport: "mcp", id: rpcId(item.id), digest: item.digest };
    }
    return invalid();
  });
  if (new Set(series.map(c => c.transport)).size !== 2 || series.some(c => !/^sha256:[a-f0-9]{64}$/.test(c.digest))) invalid();
  return series;
}

// Decode wrappers only. Each inner export still needs an external pin and
// platform verification before it can be used as evidence.
export async function readResponse(file: string, capture: Capture, maxBytes: number, scope?: DelegatedScope) {
  // The evidence is a JSON string in REST, nested inside another string in MCP.
  const envelopeLimit = 2 * maxBytes + 4096;
  const limit = capture.transport === "rest" ? envelopeLimit : 2 * envelopeLimit + 4096;
  const body = compact((await readEvidenceText(file, limit)).replace(/\r?\n$/, ""));
  let value;
  if (capture.transport === "rest") {
    if (!fields(body, ["ok", scope ? "evidence" : "result"]) || body.ok !== true) invalid();
    value = unpack(scope ? body : body.result, scope);
  } else {
    if (!fields(body, ["jsonrpc", "id", "result"]) || body.jsonrpc !== "2.0" || body.id !== capture.id ||
        !fields(body.result, ["isError", "content"]) || body.result.isError !== false ||
        !Array.isArray(body.result.content) || body.result.content.length !== 1) invalid();
    const [block] = body.result.content;
    if (!fields(block, ["type", "text"]) || block.type !== "text" || typeof block.text !== "string") invalid();
    value = unpack(compact(block.text), scope);
  }
  if (typeof value.json !== "string" || typeof value.digest !== "string") invalid();
  return { json: value.json, digest: value.digest };
}

export async function readResponsePair(rest: string, mcp: string, id: string,
  maxBytes: number, scope?: DelegatedScope) {
  const expected = rpcId(compact(id));
  return {
    rest: await readResponse(rest, { transport: "rest" }, maxBytes, scope),
    mcp: await readResponse(mcp, { transport: "mcp", id: expected }, maxBytes, scope),
  };
}

export async function readMatchingResponses(rest: string, mcp: string, id: string, pin: string,
  maxBytes: number, scope?: DelegatedScope) {
  const { rest: left, mcp: right } = await readResponsePair(rest, mcp, id, maxBytes, scope);
  if (left.json !== right.json || left.digest !== right.digest) invalid();
  if (left.digest !== pin) throw new Error("Evidence checksum mismatch");
  return left.json;
}

export const matchingResponses = { matchingExportBytes: true, transportAuthenticated: false } as const;
