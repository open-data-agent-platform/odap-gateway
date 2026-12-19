import { canonicalControlJson, sha256Text } from "./control-objects";
import { bindMetricRead, type MetricRead } from "./dispatch-authority";

type Attempt = {
  tenantId: string; intentId: string; operatorId: string;
  audience: string; principalId: string; agentId: string;
  action: MetricRead; review: string | null;
};

const digest = (value: unknown) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
const attemptIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function readObservation(json: string, review: string | null) {
  let record;
  try {
    record = JSON.parse(json);
  } catch {
    throw new Error("Invalid handoff observation");
  }
  const { kind, attemptId, recordedAt, attemptDigest, reason }: Record<string, unknown> = record ?? {};
  if (kind !== "odap.gateway.local.delegated-handoff-block.v1" ||
      typeof attemptId !== "string" || !attemptIdPattern.test(attemptId) ||
      typeof recordedAt !== "string" || !Number.isFinite(Date.parse(recordedAt)) ||
      new Date(recordedAt).toISOString() !== recordedAt || !digest(attemptDigest) ||
      (reason !== "unavailable" && reason !== "review-mismatch" && reason !== "claim-unconfirmed") ||
      (reason === "review-mismatch" && review === null)) throw new Error("Invalid handoff observation");

  const claim = reason === "claim-unconfirmed" ? "unknown" : "not-attempted";
  const expected = { kind, attemptId, recordedAt, attemptDigest, reason, claim,
    senderInvoked: false, providerExecution: "unknown" } as const;
  if (canonicalControlJson(expected) !== json) throw new Error("Invalid handoff observation");
  return expected;
}

// The attempt digest alone covers neither the outcome nor which invocation
// was recorded. Pin the full local observation separately at capture time.
export async function verifyBlockedDelegatedRead(
  observationJson: string,
  { tenantId, intentId, operatorId, audience, principalId, agentId, action, review }: Attempt,
  expectedObservationDigest: string,
) {
  if (!digest(expectedObservationDigest) || typeof observationJson !== "string" || observationJson.length > 1024)
    throw new Error("Pinned handoff observation required");
  // Malformed review inputs share one marker, so they cannot be matched exactly.
  if (![tenantId, intentId, operatorId, audience, principalId, agentId].every(id => typeof id === "string" && id.trim()) ||
      (review !== null && !digest(review))) throw new Error("Invalid attempted handoff");
  const { actionDigest } = await bindMetricRead(action);
  if (await sha256Text(observationJson) !== expectedObservationDigest) throw new Error("Observation checksum mismatch");

  const record = readObservation(observationJson, review);
  const attempt = { tenantId, intentId, operatorId, audience, principalId, agentId, actionDigest, review };
  if (await sha256Text(canonicalControlJson(attempt)) !== record.attemptDigest)
    throw new Error("Handoff attempt mismatch");
  return {
    attemptMatched: true, reason: record.reason, claim: record.claim, senderInvoked: record.senderInvoked,
    providerExecution: record.providerExecution, issuerAuthenticated: false, executionAuthorized: false,
  } as const;
}
