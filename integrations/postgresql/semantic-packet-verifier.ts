import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { parseMetadataJson } from "../../lib/metadata-json";

export const reviewProfile = "odap.gateway.local.postgresql-semantic-review.v1";
const required = ["request", "release", "contract", "intent", "definition", "action", "binding",
  "deployment", "evidence", "pendingReceipt"];
const optional = ["observationReceipt", "failureReceipt", "cancellationReceipt", "decisionRef", "reservationRef"];
const reviewFields = [...required, ...optional, "profile", "claim", "dispatch", "outcome", "lastDecision", "delivery", "monetaryCost"];
const digest = (v: unknown) => typeof v === "string" && /^sha256:[a-f0-9]{64}$/.test(v);
const reject = (...gaps: string[]) => ({ consistent: false as const, gaps });

// The pin must come from a separate trusted channel. Never echo unknown input.
function envelope(json: string, expectedDigest: string, profile: string, fields: string[]) {
  if (!digest(expectedDigest)) return reject("expectedDigest");
  let packet: unknown;
  try { packet = parseMetadataJson(json, 8192, 2); } catch { return reject("format"); }
  if (!packet || typeof packet !== "object" || Array.isArray(packet)) return reject("format");
  const p = packet as Record<string, unknown>;
  const missing = fields.filter(k => !Object.hasOwn(p, k));
  if (missing.length) return reject(...missing);
  if (Object.keys(p).length !== fields.length || p.profile !== profile) return reject("format");
  return { consistent: true as const, packet: p };
}

export async function verifySemanticReviewPacket(json: string, expectedDigest: string) {
  const parsed = envelope(json, expectedDigest, reviewProfile, reviewFields);
  if (!parsed.consistent) return parsed;
  const p = parsed.packet;
  const invalid = [...required, ...optional.filter(k => p[k] !== null)].filter(k => !digest(p[k]));
  if (invalid.length) return reject(...invalid);
  const { claim, monetaryCost, dispatch, outcome, lastDecision, delivery } = p;
  if (claim !== "confirmed" || monetaryCost !== "unpriced" ||
      (outcome !== "observation-required" && outcome !== "failed" && outcome !== "succeeded") ||
      dispatch !== (outcome === "observation-required" ? "unknown" : "acknowledged") ||
      (lastDecision !== null && lastDecision !== "authorized" && lastDecision !== "denied" && lastDecision !== "unconfirmed") ||
      (delivery !== "unconfirmed" && delivery !== "not-released")) return reject("state");
  if (outcome === "succeeded" && !p.observationReceipt) return reject("observationReceipt");
  if ((outcome === "failed") !== !!p.failureReceipt) return reject("failureReceipt");
  if ((lastDecision !== null) !== !!p.decisionRef) return reject("decisionRef");
  if ((delivery === "unconfirmed") !== !!p.reservationRef) return reject("reservationRef");
  if ((delivery === "unconfirmed" && (outcome !== "succeeded" || lastDecision === null)) ||
      (delivery === "not-released" && lastDecision !== null && lastDecision !== "denied") ||
      (delivery === "unconfirmed" && (lastDecision === "authorized") !== (p.decisionRef === p.reservationRef)))
    return reject("delivery");
  if (canonicalControlJson(p) !== json) return reject("format");
  if (await sha256Text(json) !== expectedDigest) return reject("digest");
  return { consistent: true as const, issuerAuthenticated: false as const, providerVerified: false as const,
    authorizationGranted: false as const, claim, dispatch, outcome, lastDecision, delivery, monetaryCost };
}

export const refusalProfile = "odap.gateway.local.postgresql-semantic-refusal.v1";
const inputs = ["request", "release", "contract", "definition", "action", "statement", "eventRef"];
const refs = [...inputs, "decisionRef"];
const refusalFields = [...refs, "profile", "binding", "reviewedDeployment", "stage", "reason", "claim",
  "dispatch", "outcome", "delivery", "monetaryCost"];
const reasons = new Set(["INVALID_REQUEST", "TENANT_CHANGED", "PRINCIPAL_CHANGED", "AGENT_CHANGED",
  "GRANT_CHANGED", "PARAMETERS_CHANGED", "BINDING_MISSING", "REAPPROVAL_REQUIRED", "DEPLOYMENT_UNVERIFIED",
  "BINDING_SUPERSEDED", "BINDING_OR_AUTHORITY_CHANGED"]);

// A link check for accidentally mixed records, not a substitute for the external pin.
export function decisionRef(p: Record<string, unknown>) {
  return sha256Text(canonicalControlJson([refusalProfile, ...inputs.map(key => p[key]), p.binding, p.reviewedDeployment, p.stage, p.reason]));
}

// An absent claim in one local snapshot is not a provider observation.
export async function verifySemanticRefusalPacket(json: string, expectedDigest: string) {
  const parsed = envelope(json, expectedDigest, refusalProfile, refusalFields);
  if (!parsed.consistent) return parsed;
  const p = parsed.packet;
  const { stage, reason, claim, dispatch, outcome, delivery, monetaryCost } = p;
  if ((stage !== "preflight" && stage !== "claim") || typeof reason !== "string" ||
      !(reasons.has(reason) || (stage === "preflight" && (reason === "DELEGATION_REVOKED" || reason === "AUTHORITY_UNAVAILABLE"))))
    return reject("decision");
  const invalid = refs.filter(key => !digest(p[key]));
  for (const key of ["binding", "reviewedDeployment"]) {
    if (reason === "BINDING_MISSING" ? p[key] !== null : !digest(p[key])) invalid.push(key);
  }
  if (invalid.length) return reject(...invalid);
  if (claim !== "absent-at-snapshot" || dispatch !== "unknown" || outcome !== "unknown" ||
      delivery !== "unknown" || monetaryCost !== "unpriced") return reject("state");
  if (await decisionRef(p) !== p.decisionRef) return reject("decisionRef");
  if (canonicalControlJson(p) !== json) return reject("format");
  if (await sha256Text(json) !== expectedDigest) return reject("digest");
  return { consistent: true as const, issuerAuthenticated: false as const, providerVerified: false as const,
    authorizationGranted: false as const, stage, reason, claim, dispatch, outcome, delivery, monetaryCost };
}
