type Outcomes = { succeeded: number; failed: number; cancelled: number };
type Components = {
  settledComponents: number; pendingComponents: number;
  settledActualMicroUsd: string; pendingReservedMicroUsd: string;
};
type Report = {
  matchingExportBytes?: boolean;
  matchingSettlementBytes?: boolean;
  history?: string;
  suppliedOrder?: string;
  previousState?: string;
  captures?: { state: string }[];
  extensions?: number;
  seriesContinuity?: { retainedCaptures: number; appendedCaptures: number };
} & (
  | { outcome: string; actualMicroUsd: number; scopeMatched?: never }
  | { outcome: string; actualMicroUsd: number; scopeMatched: true; reservedMicroUsd: number; overrunMicroUsd: number;
      issuedObjectsMatched?: true; pendingState?: string; billedBytesComparison?: string }
  | { verified: number; outcomes: Outcomes; inventoryDigest?: string; continuity?: unknown;
      totalMicroUsd?: string; sqlActualMicroUsd?: string; auxiliary?: Components }
  | Components
  | { cancellationConfirmed: boolean; recordedOutcome?: string; actualMicroUsd?: number }
  | { verifiedRequests: number; requiresReview: boolean;
      requestContinuity?: { retained: number; addedRequestLines: number[] };
      checkpoints?: { firstMatched: { matched: number }; unmatchedRequestLines: number[] }[];
      checkpointOrder?: { listed: number; retained?: number; appended?: number };
      settlements: null | { matched: number; outcomes: Outcomes; totalMicroUsd: string | null;
        unmatchedRequestLines: number[]; continuity?: unknown } }
  | { state: string }
  | { recordedDecision: string }
);

function outcomes(o: Outcomes) {
  return o.succeeded + " succeeded, " + o.failed + " failed, " + o.cancelled + " cancelled";
}

function components(c: Components) {
  return [
    "Components: " + c.settledComponents + " settled, " + c.pendingComponents + " pending.",
    "Costs: " + c.settledActualMicroUsd + " micro-USD settled; " + c.pendingReservedMicroUsd +
      " micro-USD reserved for pending components. Not the full workflow cost.",
  ];
}

const claimTiming = "Timing: recorded claim precedes contract expiry.";
const requestTiming = "Timing: cancellation request at or after the recorded claim.";
const noConfirmation = "Cancellation requested, not confirmed by this check.";
const incomplete = "Only listed records checked; archive completeness not verified.";

// Only project validated states, counts and exact amounts. Never dump identifiers,
// paths, digests or evidence into the operator's diagnostic stream.
function describe(r: Report) {
  if ("verifiedRequests" in r) {
    const s = r.settlements;
    const requests = r.requestContinuity;
    const order = r.checkpointOrder;
    return [
      "BigQuery cancellation requests: " + r.verifiedRequests + ". " + noConfirmation,
      requestTiming,
      ...(requests ? ["Earlier requests: " + requests.retained + " retained; " + requests.addedRequestLines.length + " added."] : []),
      ...(s ? [
        "Settlements matched: " + s.matched + " (" + outcomes(s.outcomes) + "). Unmatched requests: " +
          s.unmatchedRequestLines.length + ".",
        s.totalMicroUsd === null ? "Matched cost unknown." : "Matched SQL cost: " + s.totalMicroUsd + " micro-USD.",
        ...(s.continuity ? ["Earlier SQL inventory retained."] : []),
        ...(order ? ["Checkpoint register: " + order.listed + " rounds matched. Capture times and order not verified."] : []),
        ...(order?.retained !== undefined ? ["Previous register: " + order.retained + " retained; " + order.appended + " appended."] : []),
        ...(r.checkpoints ?? []).map((step, i) => "Checkpoint " + (i + 1) + ": first matches " +
          step.firstMatched.matched + ", unmatched requests " + step.unmatchedRequestLines.length + "."),
      ] : ["No settlement inventory supplied."]),
      incomplete,
    ];
  }
  if ("verified" in r) return [
    "BigQuery SQL settlements: " + r.verified + " (" + outcomes(r.outcomes) + ").",
    claimTiming,
    "SQL cost: " + (r.sqlActualMicroUsd ?? r.totalMicroUsd) + " micro-USD.",
    ...(r.auxiliary ? components(r.auxiliary) : []),
    r.inventoryDigest ? "Inventory checksum matched." : "Inventory itself not pinned.",
    ...(r.continuity ? ["Earlier SQL inventory retained."] : []),
    incomplete,
  ];
  if ("outcome" in r) return [
    "BigQuery recorded outcome: " + r.outcome + ".", claimTiming,
    "SQL cost: " + r.actualMicroUsd + " micro-USD.",
    ...(r.scopeMatched ? [
      "Retained review and settlement match. Review enforcement and warehouse result not verified.",
      "Reviewed reservation: " + r.reservedMicroUsd + " micro-USD. Overrun: " + r.overrunMicroUsd + " micro-USD.",
      ...(r.issuedObjectsMatched ? ["Issued objects match. Recorded review time is within preparation and claim. No execution authorized."] : []),
      ...(r.pendingState ? ["Handover: " + r.pendingState + ". Billed bytes: " + r.billedBytesComparison +
        ". One-sided counts are not confirmed."] : []),
    ] : []),
  ];
  if ("settledComponents" in r) return [
    "Auxiliary costs. Timing: recorded settlements checked against reservations.", ...components(r),
  ];
  if ("recordedDecision" in r) return [
    "PostgreSQL: missing release; denial recorded, no approval issued.",
    "Timing: denial and receipt creation times agree. Non-execution not proven.",
  ];
  if ("state" in r) return [
    "PostgreSQL recorded state: " + (r.previousState ? r.previousState + " -> " : "") + r.state + ".",
    claimTiming,
    ...(r.state === "observation-required" ? ["No confirmed terminal outcome. Do not retry the original execution."] : []),
    "Cost unpriced. Cancellation not confirmed.",
  ];
  return [
    "BigQuery: " + noConfirmation, requestTiming,
    ...(r.recordedOutcome ? [
      "Linked settlement: " + r.recordedOutcome + ". SQL cost: " + r.actualMicroUsd + " micro-USD.",
      claimTiming,
    ] : ["No settlement supplied; outcome and cost unknown."]),
  ];
}

function explain(report: Report) {
  const lines = [
    "verifiedRequests" in report && report.requiresReview
      ? "REVIEW REQUIRED: settlement missing for at least one request."
      : "ODAP evidence consistency check",
    "Format, evidence checksums, supplied scope and record links match.",
    ...describe(report),
  ];
  if (report.history) lines.push("History: " + report.history + ".");
  if (report.matchingExportBytes !== undefined) {
    lines.push("REST and MCP export bytes " + (report.matchingExportBytes ? "match." : "differ.") +
      (report.matchingSettlementBytes ? " Settlement bytes also match." : "") + " Transport not authenticated.");
  }
  if (report.suppliedOrder) lines.push("Capture order: " + report.suppliedOrder + " (supplied, not verified).");
  if (report.captures) lines.push("Captures: " + report.captures.length + "; extensions: " + report.extensions +
    ". Capture order supplied, not verified. " + incomplete);
  if (report.seriesContinuity) {
    const { retainedCaptures, appendedCaptures } = report.seriesContinuity;
    lines.push("Earlier list: " + retainedCaptures + " captures retained; " + appendedCaptures + " appended.");
  }
  lines.push("Issuer not authenticated. No independent provider check or current authorization.");
  return lines.join("\n");
}

export function evidenceOutput(input: string[]) {
  const requested = input[0] === "--explain";
  return {
    args: requested ? input.slice(1) : input,
    print<T extends Report>(report: T) {
      if (requested) console.error(explain(report));
      console.log(JSON.stringify(report));
    },
  };
}
