// Local, read-only review of authorized, redacted metric view captures.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { FAILSAFE_SCHEMA, load } from "js-yaml";
import { visit } from "jsonc-parser";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const key = (...parts) => sha(JSON.stringify(parts));
const pin = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const name = value => typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_ ]{0,127}$/.test(value) && !value.endsWith(" ");
const alias = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value);
const qualified = value => typeof value === "string" && value.split(".").length === 3 &&
  value.split(".").every(part => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(part));
const text = value => typeof value === "string" && value.trim() !== "" && !/[\x00\ud800-\udfff]/u.test(value);
const utc = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function shape(value, required, optional = []) {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
    required.every(k => Object.hasOwn(value, k)) && Object.keys(value).every(k => required.includes(k) || optional.includes(k));
}

class Rejection extends Error {
  constructor(status, reason) {
    super(reason);
    this.status = status;
  }
}

function requireInput(ok, reason, status = "unsupported") {
  if (!ok) throw new Rejection(status, reason);
}

function read(path, expected, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireInput(stat.isFile() && stat.size <= limit, "size-or-type");
    const bytes = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const count = readSync(fd, bytes, n, bytes.length - n, null);
      if (!count) break;
      n += count;
    }
    const content = bytes.subarray(0, n);
    requireInput(n === stat.size && sha(content) === expected, "digest", "conflict");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
  } finally { closeSync(fd); }
}

function registry(raw) {
  // Reject duplicate keys before JSON.parse loses the earlier binding.
  const stack = [];
  function enter(keys) {
    requireInput(stack.length < 3, "registry");
    stack.push(keys);
  }
  visit(raw, {
    onObjectBegin() { enter(new Set()); },
    onObjectProperty(k) {
      const keys = stack.at(-1);
      requireInput(keys && !keys.has(k), "registry");
      keys.add(k);
    },
    onObjectEnd() { stack.pop(); },
    onArrayBegin() { enter(null); },
    onArrayEnd() { stack.pop(); },
    onError() { throw new Rejection("unsupported", "registry"); },
  }, { disallowComments: true, allowTrailingComma: false });
  const r = JSON.parse(raw);
  requireInput(shape(r, ["format", "tenantId", "instance", "metastoreId", "binding", "measure", "captures"],
    ["previousReportSha256"]) && (!Object.hasOwn(r, "previousReportSha256") || pin(r.previousReportSha256)) &&
    r.format === "unity-modeled-views-1" && [r.tenantId, r.instance, r.metastoreId, r.binding].every(alias) &&
    name(r.measure) && Array.isArray(r.captures) && r.captures.length >= 1 && r.captures.length <= 64, "registry");
  for (const c of r.captures) {
    requireInput(shape(c, ["tableId", "fullName", "capturedAt", "sourceRevision", "viewSha256",
      "mappingSha256", "certificationSha256"]) && alias(c.tableId) && qualified(c.fullName) &&
      alias(c.sourceRevision) && utc(c.capturedAt) &&
      [c.viewSha256, c.mappingSha256, c.certificationSha256].every(pin), "capture");
  }
  return r;
}

function selectMeasure(raw, measure) {
  requireInput(!raw.startsWith("\ufeff"), "encoding");
  // Preserve the format lexeme: 1.10 must not coerce to 1.1.
  const view = load(raw, {
    schema: FAILSAFE_SCHEMA, maxDepth: 8,
    onWarning() { throw new Rejection("unsupported", "yaml"); },
    listener(event, state) {
      if (event === "close") {
        requireInput(state.anchor === null && (state.tag === null || state.tag === "?"), "yaml-properties");
      }
    },
  });
  const optional = ["comment", "filter", "fields", "dimensions"];
  requireInput(shape(view, ["version", "source", "measures"], optional) && view.version === "1.1" &&
    qualified(view.source) && !("fields" in view && "dimensions" in view) &&
    ["comment", "filter"].every(k => !(k in view) || text(view[k])), "view");
  const fields = view.fields ?? view.dimensions;
  const names = new Set();
  for (const list of [view.measures, ...("fields" in view || "dimensions" in view ? [fields] : [])]) {
    requireInput(Array.isArray(list) && list.length > 0 && list.length <= 256, "members");
    for (const item of list) {
      requireInput(shape(item, ["name", "expr"], ["comment"]) && name(item.name) && text(item.expr) &&
        (!("comment" in item) || text(item.comment)), "member");
      const folded = item.name.toLowerCase();
      requireInput(!names.has(folded), "ambiguous-member", "conflict");
      names.add(folded);
    }
  }
  requireInput(view.measures.some(item => item.name === measure), "missing-measure", "conflict");
}

const render = report => JSON.stringify({ ...report, sourceAuthenticated: false, authorizationGranted: false, published: false }) + "\n";

function capture(stream, c) {
  const object = key(stream, c.tableId);
  const source = key(object, c.sourceRevision);
  const revision = key(source, c.fullName, c.viewSha256, c.mappingSha256, c.certificationSha256);
  return { at: c.capturedAt, object, source, revision, definition: c.viewSha256 };
}

// Apply exactly the same ordering and retirement rules to retained and new
// observations. Never use a saved decision or current head as the starting state.
function timeline(stream) {
  const definitions = new Map(), retired = new Set(), batches = [];
  let last, count = 0;
  const append = (batch, checkpoint, project = item => item) => {
    const { registrySha256, previousReportSha256, captures } = batch;
    requireInput(pin(registrySha256) && Array.isArray(captures) && captures.length >= 1 && captures.length <= 64, "batch");
    requireInput(batches.length < 64 && count + captures.length <= 1024, "history-limit");
    const observations = [];
    const entries = captures.map((input, index) => {
      const item = project(input, index);
      requireInput(shape(item, ["at", "object", "source", "revision", "definition"]) && utc(item.at) &&
        [item.object, item.source, item.revision, item.definition].every(pin), "observation");
      const { at, object, source, revision, definition } = item;
      const repeat = last?.revision === revision;
      if (last) {
        requireInput(at >= last.at, "older-capture", "conflict");
        requireInput(at !== last.at || repeat, "ambiguous-order", "conflict");
        if (repeat) {
          requireInput(last.object === object && last.source === source && last.definition === definition,
            "inconsistent-repeat", "conflict");
        } else retired.add(last.revision);
      }
      requireInput(!retired.has(revision), "retired", "conflict");
      requireInput(!definitions.has(source) || definitions.get(source) === definition, "source-revision", "conflict");
      definitions.set(source, definition);
      observations.push({ at, object, source, revision, definition });
      const reason = !last ? "initial" : repeat ? "same-input" : last.object !== object ? "replacement" : "changed";
      last = item;
      return { index, revision, decision: repeat ? "repeat" : "review", reason };
    });
    count += captures.length;
    batches.push({ registrySha256, previousReportSha256, captures: observations });
    const report = { status: "checked", entries, reviews: entries.filter(e => e.decision === "review").length };
    if (checkpoint) report.history = { format: "unity-review-history-1", stream, batches };
    return report;
  };

  return append;
}

function restore(raw, expectedStream) {
  const history = JSON.parse(raw)?.history;
  requireInput(history?.format === "unity-review-history-1" && pin(history.stream) &&
    Array.isArray(history.batches) && history.batches.length > 0 && history.batches.length <= 64, "history");
  if (expectedStream !== undefined) requireInput(history.stream === expectedStream, "scope", "conflict");
  const append = timeline(history.stream);
  let prior = null, reviews = 0;
  for (const batch of history.batches) {
    requireInput(batch?.previousReportSha256 === (prior === null ? null : sha(prior)), "predecessor", "conflict");
    const report = append(batch, true);
    reviews += report.reviews;
    prior = render(report);
  }
  // Exact generated bytes also exclude duplicate keys, unknown assertions,
  // partial reports and serialization changes (including the final newline).
  requireInput(prior === raw, "history-report", "conflict");
  return { append, history, reviews };
}

function compare(args) {
  const [access, referencePath, referencePin, candidatePath, candidatePin] = args;
  requireInput(args.length === 5 && access === "--authorized" && referencePath && candidatePath &&
    pin(referencePin) && pin(candidatePin), "access-or-pin", "insufficient");
  const reference = restore(read(referencePath, referencePin, 512 * 1024));
  const candidate = restore(read(candidatePath, candidatePin, 512 * 1024), reference.history.stream);
  // Only the delivery boundaries may move. A repeat is still an observation,
  // even if it changes neither the review count nor the last revision.
  const left = reference.history.batches, right = candidate.history.batches;
  const observations = left.flatMap(batch => batch.captures);
  requireInput(isDeepStrictEqual(observations, right.flatMap(batch => batch.captures)), "observation-mismatch", "conflict");
  return { status: "checked", comparison: {
    observations: observations.length, reviews: reference.reviews,
    referenceBatches: left.length, candidateBatches: right.length,
    sameBatchBoundaries: left.length === right.length && left.every((b, i) => b.captures.length === right[i].captures.length),
    sameReport: referencePin === candidatePin,
  } };
}

function review(args) {
  if (args[0] === "--compare") return compare(args.slice(1));
  const start = args[0] === "--start", resume = args[0] === "--resume";
  const [access, file, expected, ...paths] = args.slice(resume ? 3 : start ? 1 : 0);
  requireInput(access === "--authorized" && file && pin(expected), "access-or-pin", "insufficient");
  const priorPin = resume ? args[2] : null;
  requireInput(!resume || (args[1] && pin(priorPin)), "history-pin", "insufficient");
  const r = registry(read(file, expected, 128 * 1024));
  requireInput(paths.length === r.captures.length, "file-count", "insufficient");
  requireInput(resume === Object.hasOwn(r, "previousReportSha256"), "history-required", "insufficient");
  if (resume) requireInput(r.previousReportSha256 === priorPin, "predecessor", "conflict");
  const stream = key(r.format, r.tenantId, r.instance, r.metastoreId, r.binding, r.measure);
  const append = resume ? restore(read(args[1], priorPin, 512 * 1024), stream).append : timeline(stream);
  const batch = { registrySha256: expected, previousReportSha256: priorPin, captures: r.captures };
  return append(batch, start || resume, (c, i) => {
    selectMeasure(read(paths[i], c.viewSha256, 64 * 1024), r.measure);
    return capture(stream, c);
  });
}

let report;
try {
  report = review(process.argv.slice(2));
} catch (error) {
  // Parser diagnostics can include the original YAML and local file names.
  report = error instanceof Rejection ? { status: error.status, reason: error.message } :
    { status: "unsupported", reason: "unreadable-input" };
  process.exitCode = { conflict: 1, insufficient: 2, unsupported: 3 }[report.status];
}
process.stdout.write(render(report));
