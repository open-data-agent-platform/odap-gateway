import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { parseMetadataJson } from "../../lib/metadata-json";
import { postgresEvidenceMaxBytes, verifyPostgresEvidence } from "../../lib/postgresql-evidence";

export const reviewProfile = "odap.gateway.local.postgresql-semantic-review.v1";
const required = ["request", "release", "contract", "intent", "definition", "action", "binding",
  "deployment", "evidence", "pendingReceipt"];
const receipts = ["observationReceipt", "failureReceipt", "cancellationReceipt"];
const optional = [...receipts, "decisionRef", "reservationRef"];
const reviewFields = [...required, ...optional, "profile", "claim", "dispatch", "outcome", "lastDecision", "delivery", "monetaryCost"];
const digest = (v: unknown) => typeof v === "string" && /^sha256:[a-f0-9]{64}$/.test(v);
const reject = (...gaps: string[]) => ({ consistent: false as const, gaps });

// The pin must come from a separate trusted channel. Never echo unknown input.
function envelope(json: string, expectedDigest: string, profile: string, fields: string[], depth = 2) {
  if (!digest(expectedDigest)) return reject("expectedDigest");
  let packet: unknown;
  try { packet = parseMetadataJson(json, 8192, depth); } catch { return reject("format"); }
  if (!packet || typeof packet !== "object" || Array.isArray(packet)) return reject("format");
  const p = packet as Record<string, unknown>;
  const missing = fields.filter(k => !Object.hasOwn(p, k));
  if (missing.length) return reject(...missing);
  if (Object.keys(p).length !== fields.length || p.profile !== profile) return reject("format");
  return { consistent: true as const, packet: p };
}

async function checkedReview(json: string, expectedDigest: string) {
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
  if ((delivery === "unconfirmed" && (outcome !== "succeeded" || lastDecision === null || p.cancellationReceipt !== null)) ||
      (delivery === "not-released" && lastDecision !== null && lastDecision !== "denied") ||
      (delivery === "unconfirmed" && (lastDecision === "authorized") !== (p.decisionRef === p.reservationRef)))
    return reject("delivery");
  if (canonicalControlJson(p) !== json) return reject("format");
  if (await sha256Text(json) !== expectedDigest) return reject("digest");
  const summary = { consistent: true, issuerAuthenticated: false, providerVerified: false,
    authorizationGranted: false, claim, dispatch, outcome, lastDecision, delivery, monetaryCost } as const;
  return { consistent: true as const, packet: p, json, summary };
}

export async function verifySemanticReviewPacket(json: string, expectedDigest: string) {
  const review = await checkedReview(json, expectedDigest);
  return review.consistent ? review.summary : review;
}

// Only use with the original bundle after verifyPostgresEvidence has checked it.
export function claimReferences(source: { tenantId: string; intentId: string; receipts: { id: string }[] }) {
  const ref = (kind: string, value: unknown) =>
    sha256Text(canonicalControlJson([reviewProfile, source.tenantId, source.intentId, kind, value]));
  const receipt = (kind: "pending" | "observed" | "failed" | "cancel") => {
    const row = source.receipts.find(r => r.id === "pg-" + kind + "-" + source.intentId);
    return row ? ref("receipt", row) : null;
  };
  return { ref, receipt };
}

// Private reconciliation only. The original export has no semantic deployment
// or disclosure journal, so those claims cannot be corroborated here.
export async function verifySemanticClaimSource(reviewJson: string, reviewPin: string, json: string, pin: string) {
  const review = await checkedReview(reviewJson, reviewPin);
  if (!review.consistent) return reject(...review.gaps.map(key => "review." + key));
  if (typeof json !== "string" || json.length > postgresEvidenceMaxBytes ||
      new TextEncoder().encode(json).length > postgresEvidenceMaxBytes) return reject("source.invalid");
  if (!digest(pin) || await sha256Text(json) !== pin) return reject("source.pin");
  try {
    const raw = JSON.parse(json);
    const { tenantId, requestId, intentId } = raw;
    const verified = await verifyPostgresEvidence(json, { tenantId, requestId, intentId }, pin);
    const { ref, receipt } = claimReferences(raw);
    const expected = {
      evidence: verified.digest, request: await ref("request", requestId), intent: await ref("intent", intentId),
      contract: await ref("contract", raw.contract.id), release: await ref("release", raw.release.id),
      definition: raw.release.definitionDigest, action: raw.contract.actionDigest, outcome: verified.state,
      pendingReceipt: await receipt("pending"), observationReceipt: await receipt("observed"),
      failureReceipt: await receipt("failed"), cancellationReceipt: await receipt("cancel"),
    };
    const gaps = Object.entries(expected).filter(([key, value]) => review.packet[key] !== value);
    if (gaps.length) return reject(...gaps.map(([key]) => "source." + key));
    const { claim, dispatch, outcome, monetaryCost } = review.summary;
    return { consistent: true as const, claim, dispatch, outcome, monetaryCost,
      issuerAuthenticated: false, agentSignatureVerified: false, providerVerified: false, authorizationGranted: false,
      deploymentVerified: false, bindingVerified: false, deliveryVerified: false };
  } catch { return reject("source.invalid"); }
}

export const disclosureProfile = "odap.gateway.local.postgresql-disclosures.v1";
export const maxDisclosureEvents = 48;

// The two pins are independent inputs. References bind the latest decision and
// the unique reservation to the claimed packet, not to a delivery receipt.
export async function verifySemanticDisclosures(reviewJson: string, reviewPin: string, json: string, pin: string) {
  const checked = await checkedDisclosures(reviewJson, reviewPin, json, pin);
  return checked.consistent ? checked.summary : checked;
}

async function checkedDisclosures(reviewJson: string, reviewPin: string, json: string, pin: string) {
  const review = await checkedReview(reviewJson, reviewPin);
  if (!review.consistent) return reject(...review.gaps.map(key => "review." + key));
  const parsed = envelope(json, pin, disclosureProfile, ["profile", "reviewDigest", "eventCount", "events"], 3);
  if (!parsed.consistent) return parsed;
  const { reviewDigest, eventCount, events } = parsed.packet;
  if (reviewDigest !== reviewPin) return reject("reviewDigest");
  if (!Array.isArray(events) || eventCount !== events.length || events.length > maxDisclosureEvents)
    return reject("events");
  const counts = () => ({ authorized: 0, denied: 0, unconfirmed: 0 });
  const channels = { direct: counts(), cache: counts(), retry: counts() };
  const seen = new Set<string>();
  let reservation: string | null = null, last: string | null = null, decision: string | null = null;
  for (const event of events) {
    if (!Array.isArray(event) || event.length !== 3) return reject("event");
    const [channel, status, ref] = event as unknown[];
    if ((channel !== "direct" && channel !== "cache" && channel !== "retry") ||
        (status !== "authorized" && status !== "denied" && status !== "unconfirmed") ||
        typeof ref !== "string" || !digest(ref) || seen.has(ref)) return reject("event");
    if (status === "authorized") {
      if (reservation !== null) return reject("reservationRef");
      reservation = ref;
    }
    if (status === "unconfirmed" && !reservation) return reject("reservationRef");
    channels[channel][status]++;
    seen.add(ref);
    last = ref;
    decision = status;
  }
  if (reservation !== review.packet.reservationRef) return reject("reservationRef");
  if (last !== review.packet.decisionRef || decision !== review.packet.lastDecision) return reject("decisionRef");
  if (canonicalControlJson(parsed.packet) !== json) return reject("format");
  if (await sha256Text(json) !== pin) return reject("digest");
  const summary = { ...review.summary, eventCount: events.length, channels, chronologyVerified: false as const };
  return { consistent: true as const, review, events, summary };
}

// Caller supplies the order. Two pinned summaries can contradict it, but cannot
// prove chronology, disclose intermediate decisions or authenticate a signer.
export async function compareSemanticReviewPackets(beforeJson: string, beforePin: string,
  afterJson: string, afterPin: string) {
  const before = await checkedReview(beforeJson, beforePin);
  const after = await checkedReview(afterJson, afterPin);
  if (!before.consistent || !after.consistent) {
    return reject(...(before.consistent ? [] : before.gaps.map(k => "before." + k)),
      ...(after.consistent ? [] : after.gaps.map(k => "after." + k)));
  }
  return compareReviews(before, after);
}

type CheckedReview = Extract<Awaited<ReturnType<typeof checkedReview>>, { consistent: true }>;

function compareReviews(before: CheckedReview, after: CheckedReview) {
  const a = before.packet, b = after.packet;
  const gaps = new Set<string>();
  for (const key of required) {
    if (key !== "evidence" && a[key] !== b[key]) gaps.add(key);
  }
  // Only appended observation, failure or cancellation receipts change the evidence export.
  // An observation, even an inconclusive one, is immutable. A separate terminal
  // failure can follow it; a second observation cannot replace it.
  const terminal = a.outcome !== "observation-required";
  const receiptChanges = receipts.filter(key => a[key] !== b[key]);
  for (const key of receiptChanges) {
    if (terminal || a[key] !== null) gaps.add(key);
  }
  if ((terminal && a.outcome !== b.outcome) ||
      (a.observationReceipt !== null && a.outcome !== "succeeded" && b.outcome === "succeeded")) gaps.add("outcome");
  if ((receiptChanges.length > 0) !== (a.evidence !== b.evidence)) gaps.add("evidence");

  if (a.reservationRef !== null && a.reservationRef !== b.reservationRef) gaps.add("reservationRef");
  if (a.decisionRef !== null && a.lastDecision !== "authorized" && a.decisionRef === b.reservationRef) {
    gaps.add("reservationRef");
  }
  if (a.decisionRef !== null && b.decisionRef === null) gaps.add("decisionRef");
  if (a.decisionRef === b.decisionRef && (a.lastDecision !== b.lastDecision || a.reservationRef !== b.reservationRef)) {
    gaps.add("decisionRef");
  }
  // The original reservation cannot become the latest event again after a denial or retry.
  if (a.reservationRef !== null && b.lastDecision === "authorized" && a.lastDecision !== "authorized") {
    gaps.add("lastDecision");
  }
  if (gaps.size) return reject(...Array.from(gaps, key => "history." + key));
  return { consistent: true as const, comparison: before.json === after.json ? "unchanged" : "compatible",
    appendedReceipts: receiptChanges, reservationAdded: a.reservationRef === null && b.reservationRef !== null,
    decisionChanged: a.decisionRef !== b.decisionRef,
    chronologyVerified: false as const, before: before.summary, after: after.summary };
}

type PinnedPacket = { json: string; digest: string };
type DisclosureSnapshot = { review: PinnedPacket; disclosures: PinnedPacket };

// The latest decision alone cannot reveal a missing intermediate denial. Check
// both supplied histories, retaining the event references only inside this verifier.
export async function compareSemanticDisclosures(before: DisclosureSnapshot, after: DisclosureSnapshot) {
  const check = ({ review, disclosures }: DisclosureSnapshot) =>
    checkedDisclosures(review.json, review.digest, disclosures.json, disclosures.digest);
  const [a, b] = await Promise.all([check(before), check(after)]);
  if (!a.consistent || !b.consistent) {
    return reject(...(a.consistent ? [] : a.gaps.map(k => "before." + k)),
      ...(b.consistent ? [] : b.gaps.map(k => "after." + k)));
  }
  const history = compareReviews(a.review, b.review);
  if (!history.consistent) return history;
  const conflict = a.events.findIndex((event, index) =>
    index >= b.events.length || canonicalControlJson(event) !== canonicalControlJson(b.events[index]));
  if (conflict !== -1) return reject("history.events[" + conflict + "]");
  return { ...history, appendedEvents: b.events.length - a.events.length, before: a.summary, after: b.summary };
}

export const refusalProfile = "odap.gateway.local.postgresql-semantic-refusal.v1";
const inputs = ["request", "release", "contract", "definition", "action", "statement", "eventRef"];
const refs = [...inputs, "decisionRef"];
const refusalFields = [...refs, "profile", "binding", "reviewedDeployment", "stage", "reason", "claim",
  "dispatch", "outcome", "delivery", "monetaryCost"];
const reasons = new Set(["INVALID_REQUEST", "TENANT_CHANGED", "PRINCIPAL_CHANGED", "AGENT_CHANGED",
  "GRANT_CHANGED", "PARAMETERS_CHANGED", "BINDING_MISSING", "REAPPROVAL_REQUIRED", "DEPLOYMENT_UNVERIFIED",
  "BINDING_SUPERSEDED", "BINDING_OR_AUTHORITY_CHANGED", "ATTEMPT_BUDGET_EXHAUSTED"]);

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
