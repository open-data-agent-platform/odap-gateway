import { canonicalControlJson, isControlTimestamp, sha256Text } from "../../lib/control-objects";
import { postgresEvidenceMaxBytes, verifyPostgresEvidence } from "../../lib/postgresql-evidence";

// Historical comparison only. Each API supplies aliases after validating its own
// access token. Neither a token nor an identity assertion is accepted here.
export const profile = "odap.local.entra-obo-review.v1";
type Pinned = { json: string; digest: string };
type Stage = "middle" | "resource";
type Result = "consistent" | "conflict" | "insufficient" | "unsupported";
type Mapping = {
  tenantId: string; requestId: string; intentId: string; principalId: string; agentId: string;
  exchangeRef: string; directory: string; user: string; client: string; middle: string; resource: string;
  middleScopes: string[]; resourceScopes: string[];
};

function report(status: Result, reason: string) {
  return { profile, status, reason, issuerAuthenticated: false, exchangeVerified: false,
    providerVerified: false, authorizationGranted: false };
}

const alias = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_:-]{0,127}$/.test(v);
function scopes(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 32 && new Set(value).size === value.length &&
    value.every(v => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(v));
}

function parse(json: string, fields: string[]) {
  const row: unknown = JSON.parse(json);
  if (!row || typeof row !== "object" || Array.isArray(row) || canonicalControlJson(row) !== json ||
      Object.keys(row).length !== fields.length || !fields.every(k => Object.hasOwn(row, k))) throw new Error();
  const record = row as Record<string, unknown>;
  if (record.profile !== profile) throw new Error();
  return record;
}

function mapping(json: string) {
  const ids = ["tenantId", "requestId", "intentId", "principalId", "agentId", "exchangeRef",
    "directory", "user", "client", "middle", "resource"];
  const m = parse(json, ["profile", ...ids, "middleScopes", "resourceScopes"]);
  if (!ids.every(k => alias(m[k])) || new Set([m.client, m.middle, m.resource]).size !== 3 ||
      !scopes(m.middleScopes) || !m.middleScopes.length || !scopes(m.resourceScopes) || !m.resourceScopes.length)
    throw new Error();
  return m as Mapping;
}

function compare(json: string, stage: Stage, expected: Mapping, claimedAt: string) {
  const ids = ["tenantId", "requestId", "exchangeRef", "hopRef", "issuerTenant", "tid", "oid", "azp", "aud"];
  const event = parse(json, ["profile", "ver", "stage", ...ids, "kind", "validation", "scp", "notBefore", "expiresAt", "observedAt"]);
  const { scp, observedAt, notBefore, expiresAt, kind, validation } = event;
  if (event.ver !== "2.0" || !ids.every(k => alias(event[k])) || !scopes(scp) ||
      ![notBefore, expiresAt, observedAt].every(isControlTimestamp) ||
      typeof observedAt !== "string" || typeof notBefore !== "string" || typeof expiresAt !== "string" ||
      (kind !== "user" && kind !== "application") ||
      (validation !== "validated" && validation !== "invalid" && validation !== "unknown")) throw new Error();
  const required = stage === "middle" ? expected.middleScopes : expected.resourceScopes;
  let conflict: string | null = null;
  if (event.stage !== stage || event.exchangeRef !== expected.exchangeRef ||
      event.tenantId !== expected.tenantId || event.requestId !== expected.requestId) conflict = "correlation";
  else if (kind !== "user" || validation === "invalid") conflict = "identity";
  else if (event.issuerTenant !== expected.directory || event.tid !== expected.directory ||
      event.oid !== expected.user) conflict = "subject";
  else if (event.azp !== (stage === "middle" ? expected.client : expected.middle) ||
      event.aud !== expected[stage]) conflict = "application";
  else if (scp.length !== required.length || !required.every(s => scp.includes(s))) conflict = "scope";
  else if (notBefore > observedAt || observedAt > claimedAt || expiresAt <= claimedAt) conflict = "time";
  return { conflict, observedAt, hopRef: event.hopRef, unconfirmed: validation === "unknown" };
}

// Matching subjects at two APIs is not evidence of an exchange. Require a
// separately retained broker record linking the two server-side observations.
function exchangeRecord(json: string, expected: Mapping, claimedAt: string) {
  const ids = ["tenantId", "requestId", "exchangeRef", "inputRef", "outputRef", "middle", "resource"];
  const row = parse(json, ["profile", ...ids, "flow", "outcome", "recordedAt"]);
  const { inputRef, outputRef, recordedAt, outcome } = row;
  if (!ids.every(k => alias(row[k])) || typeof recordedAt !== "string" || !isControlTimestamp(recordedAt) ||
      (outcome !== "issued" && outcome !== "failed" && outcome !== "unknown")) throw new Error();
  const conflict = row.flow !== "on_behalf_of" || outcome === "failed" || recordedAt > claimedAt ||
    row.tenantId !== expected.tenantId || row.requestId !== expected.requestId || row.exchangeRef !== expected.exchangeRef ||
    row.middle !== expected.middle || row.resource !== expected.resource || inputRef === outputRef;
  return { conflict, inputRef, outputRef, recordedAt, unconfirmed: outcome === "unknown" };
}

export async function reviewEntraDelegation(input: {
  mapping: Pinned; evidence: Pinned; middle: Pinned | null; exchange: Pinned | null; resource: Pinned | null;
}) {
  try {
    // Snapshot all strings before any async verification. A missing digest must
    // never fall back to the unpinned mode of the general evidence verifier.
    const data = structuredClone(input);
    for (const part of ["mapping", "evidence", "middle", "exchange", "resource"] as const) {
      const item = data[part];
      if (item === null && part !== "mapping" && part !== "evidence") continue;
      const limit = part === "evidence" ? postgresEvidenceMaxBytes : 8192;
      if (!item || typeof item.json !== "string" || item.json.length > limit ||
          new TextEncoder().encode(item.json).length > limit) return report("unsupported", part);
      if (typeof item.digest !== "string" || await sha256Text(item.json) !== item.digest)
        return report("conflict", part + ".pin");
    }
    const expected = mapping(data.mapping.json);
    try {
      await verifyPostgresEvidence(data.evidence.json, expected, data.evidence.digest);
    } catch {
      return report("conflict", "evidence");
    }
    const { claim, contract } = JSON.parse(data.evidence.json);
    if (claim.principalId !== expected.principalId || contract.agentId !== expected.agentId ||
        contract.agentId === "postgresql-session") return report("conflict", "holder");
    const middle = data.middle && compare(data.middle.json, "middle", expected, claim.claimedAt);
    const exchange = data.exchange && exchangeRecord(data.exchange.json, expected, claim.claimedAt);
    const resource = data.resource && compare(data.resource.json, "resource", expected, claim.claimedAt);
    if (middle?.conflict) return report("conflict", "middle." + middle.conflict);
    if (resource?.conflict) return report("conflict", "resource." + resource.conflict);
    if (exchange?.conflict || (exchange && middle && exchange.inputRef !== middle.hopRef) ||
        (exchange && resource && exchange.outputRef !== resource.hopRef) ||
        (middle && resource && middle.hopRef === resource.hopRef)) return report("conflict", "exchange");
    if ((middle && resource && middle.observedAt > resource.observedAt) ||
        (middle && exchange && middle.observedAt > exchange.recordedAt) ||
        (resource && exchange && exchange.recordedAt > resource.observedAt)) return report("conflict", "order");
    if (!middle || middle.unconfirmed) return report("insufficient", "middle");
    if (!exchange || exchange.unconfirmed) return report("insufficient", "exchange");
    if (!resource || resource.unconfirmed) return report("insufficient", "resource");
    return report("consistent", "recorded-chain");
  } catch {
    return report("unsupported", "format");
  }
}
