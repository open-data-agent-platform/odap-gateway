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

// Decode wrappers only. Each inner export still needs an external pin and
// platform verification before it can be used as evidence.
export async function readResponsePair(rest: string, mcp: string, id: string,
  maxBytes: number, scope?: DelegatedScope) {
  const expected = compact(id);
  if (!(Number.isSafeInteger(expected) || (typeof expected === "string" && expected.trim()))) invalid();
  const read = async (file: string, limit: number) =>
    compact((await readEvidenceText(file, limit)).replace(/\r?\n$/, ""));
  // The evidence is a JSON string in REST, nested inside another string in MCP.
  const envelopeLimit = 2 * maxBytes + 4096;
  const body = await read(rest, envelopeLimit);
  if (!fields(body, ["ok", scope ? "evidence" : "result"]) || body.ok !== true) invalid();
  const left = unpack(scope ? body : body.result, scope);
  const rpc = await read(mcp, 2 * envelopeLimit + 4096);
  if (!fields(rpc, ["jsonrpc", "id", "result"]) || rpc.jsonrpc !== "2.0" || rpc.id !== expected ||
      !fields(rpc.result, ["isError", "content"]) || rpc.result.isError !== false ||
      !Array.isArray(rpc.result.content) || rpc.result.content.length !== 1) invalid();
  const [block] = rpc.result.content;
  if (!fields(block, ["type", "text"]) || block.type !== "text" || typeof block.text !== "string") invalid();
  const right = unpack(compact(block.text), scope);
  if (typeof left.json !== "string" || typeof right.json !== "string" ||
      typeof left.digest !== "string" || typeof right.digest !== "string") invalid();
  return {
    rest: { json: left.json, digest: left.digest },
    mcp: { json: right.json, digest: right.digest },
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
