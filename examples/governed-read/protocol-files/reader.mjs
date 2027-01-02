import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import Ajv2020 from "ajv/dist/2020.js";
import jsonc from "jsonc-parser";

export const schemaHash = "d9f87a00a8e4154f57cd1bdcc4bcc53af379cd13d11c419571c24fb4b49d9f13";
const invalid = "INVALID_MESSAGE";
const conflict = "REFERENCE_CONFLICT";
const gap = "HISTORY_GAP";
const illegal = "INVALID_TRANSITION";
const versions = ["coreVersion", "profileVersion", "bindingVersion"];

export function decode(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > 1048576) return;
  const keys = [];
  let inexact = false;
  const reject = () => { throw new SyntaxError("invalid trace"); };
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.startsWith("\uFEFF")) return;
    // Detect repeated *decoded* members before a last-key-wins parser loses them.
    jsonc.visit(text, {
      onObjectBegin() { keys.push(new Set()); },
      onObjectEnd() { keys.pop(); },
      onObjectProperty(key) {
        if (!key.isWellFormed() || keys.at(-1).has(key)) reject();
        keys.at(-1).add(key);
      },
      onLiteralValue(value, offset, length) {
        if (typeof value === "string" && !value.isWellFormed()) reject();
        if (typeof value !== "number") return;
        // All numeric fields here are small nonnegative integers. Reject fractions
        // even when binary rounding would make them indistinguishable from 1.
        // Don't apply this version's field bounds to an unsupported body.
        if (!Number.isSafeInteger(value) || value < 0 || value > 64) return;
        const [mantissa, exponent = "0"] = text.slice(offset, offset + length).split(/e/i);
        if (value === 0) {
          // Underflow must not silently produce an integer.
          if (mantissa.startsWith("-") || /[1-9]/.test(mantissa)) inexact = true;
          return;
        }
        const scale = (mantissa.split(".")[1] ?? "").length - Number(exponent);
        if (scale > 0 && !mantissa.replace(".", "").endsWith("0".repeat(scale))) inexact = true;
      },
      onError: reject,
    }, { disallowComments: true, allowTrailingComma: false });
    return { file: JSON.parse(text), inexact };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError)) throw error;
  }
}

function instant(value) {
  const time = Date.parse(value);
  return !value.startsWith("0000") && Number.isFinite(time) &&
    new Date(time).toISOString() === value.slice(0, -1) + ".000Z";
}

function parse(bytes, schema, validate) {
  const { file, inexact } = decode(bytes) ?? {};
  if (!file || !versions.every(k => typeof file[k] === "string") ||
      !Array.isArray(file.requiredExtensions)) return invalid;
  if (versions.some(k => file[k] !== schema.properties[k].const) ||
      file.requiredExtensions.length) return "UNSUPPORTED";
  if (inexact || !validate(file)) return invalid;
  const dates = [file.release.start, file.release.end, file.decision.checkedAt,
    ...file.reports.map(r => r.receipt.recordedAt)];
  if (file.contract) dates.push(file.contract.validFrom, file.contract.expiresAt);
  return dates.every(instant) ? file : invalid;
}

function links({ requestId, intentId, request, release, decision, contract, reports, queries }) {
  const ids = [request, decision, ...reports, ...queries].map(m => m.messageId);
  const messageIds = new Set(ids);
  const receiptIds = new Set(reports.map(r => r.receipt.id));
  if (request.messageId === requestId || messageIds.size !== ids.length ||
      receiptIds.size !== reports.length ||
      decision.inReplyTo !== request.messageId || release.start >= release.end) return conflict;
  if (decision.decision === "allow") {
    const { action } = request;
    if (action.target !== release.target || action.status !== release.status || action.releaseId !== release.id ||
        !contract || contract.id !== decision.contractId || contract.decisionId !== decision.messageId ||
        contract.issuerId !== decision.issuerId || contract.policyRevision !== decision.policyRevision ||
        !equal(contract.action, action) || !equal(contract.scope, request.scope) ||
        contract.validFrom > decision.checkedAt || decision.checkedAt >= contract.expiresAt) return conflict;
  } else if (contract || reports.length) return conflict;

  // Missing records stay missing. Visible links can still contradict each other
  // or reuse the identity of a record elsewhere in the file.
  let missing = false;

  let previous = null;
  for (const r of reports) {
    const c = r.receipt;
    if (r.inReplyTo !== decision.messageId || c.reportId !== r.messageId ||
        c.decisionId !== decision.messageId || c.releaseId !== release.id ||
        c.contractId !== decision.contractId || r.sequence !== c.sequence ||
        c.recordedAt < (previous?.receipt.recordedAt ?? decision.checkedAt)) return conflict;
    const next = (previous?.sequence ?? 0) + 1;
    if (r.sequence < next) return conflict;
    if (r.sequence > next) {
      if (r.previousReportId === null || messageIds.has(r.previousReportId) ||
          c.previousReceiptId === null || receiptIds.has(c.previousReceiptId)) return conflict;
      missing = true;
      messageIds.add(r.previousReportId);
      receiptIds.add(c.previousReceiptId);
    } else if (r.previousReportId !== (previous?.messageId ?? null) ||
               c.previousReceiptId !== (previous?.receipt.id ?? null)) return conflict;
    previous = r;
  }
  for (const q of queries) {
    const lost = q.intentId === null && q.lostClaimAck && q.stage === "claim";
    if (q.inReplyTo !== request.messageId || (!lost && q.intentId !== intentId)) return conflict;
    if (q.outcome === "STATUS_UNAVAILABLE") {
      if (q.originalMessageId !== null) return conflict;
      continue;
    }
    if (q.originalMessageId !== (previous ?? decision).messageId) return conflict;
  }
  return missing ? gap : null;
}

// GR-02 is a closed list. The event, never the diagnostic reason, selects the row.
const rules = {
  CLAIM_BLOCKED: ["executor", ["ready"], "closed"],
  CLAIMED: ["executor", ["ready"], "claimed"],
  CLAIM_UNKNOWN: ["executor", ["ready"], "lost"],
  CLAIM_FOUND: ["reporter", ["lost"], "sending"],
  CLAIM_EXCLUDED: ["reporter", ["lost"], "closed"],
  DISPATCH_BLOCKED: ["executor", ["claimed"], "closed"],
  DISPATCH_UNCONFIRMED: ["executor", ["claimed"], "sending"],
  JOB_ACCEPTED: ["reporter", ["sending"], "pending"],
  CANCEL_REQUESTED: ["executor", ["sending", "pending"]],
  JOB_FAILED: ["reporter", ["sending", "pending"], "closed"],
  JOB_CANCELLED: ["reporter", ["sending", "pending"], "closed"],
  RESULT_OBSERVED: ["reporter", ["sending", "pending"], "available"],
  RESULT_UNOBSERVED: ["reporter", ["sending", "pending"], "missing"],
  RESULT_RECOVERED: ["reporter", ["missing"], "available"],
  RELEASE_DENIED: ["discloser", ["missing", "available"]],
  DELIVERY_UNCONFIRMED: ["discloser", ["available"], "transferring"],
  DELIVERED: ["reporter", ["transferring"], "closed"],
};

function transitions(reports) {
  let phase = "ready", cancelled = false, denied = false;
  for (const { receipt: { event, observer } } of reports) {
    const [role, from, to] = rules[event];
    if (role !== observer || !from.includes(phase)) return illegal;
    if (event === "CANCEL_REQUESTED") {
      if (cancelled) return illegal;
      cancelled = true;
    }
    if (event === "RELEASE_DENIED") {
      if (denied) return illegal;
      denied = true;
    }
    if (event === "DELIVERY_UNCONFIRMED" && (cancelled || denied)) return illegal;
    phase = to ?? phase;
  }
  return "LINKED";
}

export function reviewer(schemaBytes) {
  if (createHash("sha256").update(schemaBytes).digest("hex") !== schemaHash) throw Error("schema mismatch");
  const schema = JSON.parse(schemaBytes);
  if (!equal(Object.keys(rules).sort(), [...schema.$defs.receipt.properties.event.enum].sort())) {
    throw Error("unmapped events");
  }
  const validate = new Ajv2020({ strict: true, ownProperties: true }).compile(schema);
  // This scope is an exercise input, not authority to run or disclose anything.
  return function review(bytes, scope, prior) {
    const result = {
      structure: "INSUFFICIENT_EVIDENCE", localLinks: "INSUFFICIENT_EVIDENCE",
      origin: "INSUFFICIENT_EVIDENCE", execution: "INSUFFICIENT_EVIDENCE", delivery: "INSUFFICIENT_EVIDENCE",
    };
    const finish = status => ({ status, ...result });
    const file = parse(bytes, schema, validate);
    if (typeof file === "string") {
      if (file === invalid) result.structure = "CONTRADICTED";
      return finish(file);
    }
    result.structure = "VERIFIED";
    const { tenantId, requestId, intentId, request } = file;
    if (!equal(scope, { tenantId, requestId, intentId, actors: request.scope })) return finish("ACCESS_DENIED");
    const status = links(file);
    if (status === conflict) {
      result.localLinks = "CONTRADICTED";
      return finish(conflict);
    }
    if (status === gap) return finish(gap);
    result.localLinks = "VERIFIED";
    const outcome = transitions(file.reports);
    if (prior === undefined || outcome !== "LINKED") return finish(outcome);
    // The only replay in this exercise is F8, an exact repeat of accepted F1.
    return finish(Buffer.from(prior).equals(bytes) ? "DUPLICATE" : conflict);
  };
}
