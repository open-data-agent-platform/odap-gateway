import { visit } from "jsonc-parser";

export function parseMetadataJson(text: string, limit: number, maxDepth = 64): unknown {
  if (typeof text !== "string" || new TextEncoder().encode(text).length > limit) throw new Error("Invalid import input");
  const stack: Array<Set<string> | null> = [];
  const enter = (keys: Set<string> | null) => {
    if (stack.length >= maxDepth) throw new Error("Import nesting too deep");
    stack.push(keys);
  };
  // Validate decoded property names before JSON.parse can discard duplicate keys.
  visit(text, {
    onObjectBegin() { enter(new Set()); },
    onObjectProperty(key) {
      const keys = stack.at(-1);
      if (!keys || keys.has(key)) throw new Error("Duplicate import property");
      keys.add(key);
    },
    onObjectEnd() { stack.pop(); },
    onArrayBegin() { enter(null); },
    onArrayEnd() { stack.pop(); },
    onLiteralValue(value: unknown) {
      if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Invalid import number");
    },
    onError() { throw new Error("Invalid import JSON"); },
  }, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
  if (stack.length) throw new Error("Invalid import JSON");
  return JSON.parse(text);
}
