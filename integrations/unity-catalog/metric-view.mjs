import { FAILSAFE_SCHEMA, load } from "js-yaml";

export const name = value => typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_ ]{0,127}$/.test(value) && !value.endsWith(" ");
export const qualified = value => typeof value === "string" && value.split(".").length === 3 &&
  value.split(".").every(part => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(part));
const text = value => typeof value === "string" && value.trim() !== "" && !/[\x00\ud800-\udfff]/u.test(value);

export function shape(value, required, optional = []) {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
    required.every(k => Object.hasOwn(value, k)) && Object.keys(value).every(k => required.includes(k) || optional.includes(k));
}

export class Rejection extends Error {
  constructor(status, reason) {
    super(reason);
    this.status = status;
  }
}

export function requireInput(ok, reason, status = "unsupported") {
  if (!ok) throw new Rejection(status, reason);
}

export function selectMeasure(raw, measure) {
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
  return view;
}
