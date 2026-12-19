// Local, read-only review of authorized, redacted metric view captures.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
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
  requireInput(shape(r, ["format", "tenantId", "instance", "metastoreId", "binding", "measure", "captures"]) &&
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

function review(args) {
  const [access, file, expected, ...paths] = args;
  requireInput(access === "--authorized" && file && pin(expected), "access-or-pin", "insufficient");
  const r = registry(read(file, expected, 128 * 1024));
  requireInput(paths.length === r.captures.length, "file-count", "insufficient");
  const stream = key(r.format, r.tenantId, r.instance, r.metastoreId, r.binding, r.measure);
  const history = new Map(), retired = new Set(), entries = [];
  let last;
  for (const [index, c] of r.captures.entries()) {
    selectMeasure(read(paths[index], c.viewSha256, 64 * 1024), r.measure);
    const object = key(stream, c.tableId);
    const source = key(object, c.sourceRevision);
    const revision = key(source, c.fullName, c.viewSha256, c.mappingSha256, c.certificationSha256);
    const repeat = last?.revision === revision;
    if (last) {
      requireInput(c.capturedAt >= last.at, "older-capture", "conflict");
      requireInput(c.capturedAt !== last.at || repeat, "ambiguous-order", "conflict");
      if (!repeat) retired.add(last.revision);
    }
    requireInput(!retired.has(revision), "retired", "conflict");
    requireInput(!history.has(source) || history.get(source) === c.viewSha256, "source-revision", "conflict");
    history.set(source, c.viewSha256);
    const reason = !last ? "initial" : repeat ? "same-input" : last.object !== object ? "replacement" : "changed";
    entries.push({ index, revision, decision: repeat ? "repeat" : "review", reason });
    last = { revision, object, at: c.capturedAt };
  }
  return { status: "checked", entries, reviews: entries.filter(e => e.decision === "review").length };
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
console.log(JSON.stringify({ ...report, sourceAuthenticated: false, authorizationGranted: false, published: false }));
