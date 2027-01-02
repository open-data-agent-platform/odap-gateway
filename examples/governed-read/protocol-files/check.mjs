// Local regression only. Run against a fresh, synthetic a-to-b packet.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { receive } from "./receive.mjs";
import { decode } from "./reader.mjs";

const [packet, control, schema, direction, run, batch, pin] = process.argv.slice(2);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function exercise(t) {
  const dir = mkdtempDisposableSync(join(tmpdir(), "odap-exercise-"));
  t.after(() => dir.remove());
  const input = join(dir.path, "input");
  mkdirSync(input);
  for (const name of ["manifest", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8"]) {
    const file = name + ".json";
    copyFileSync(join(packet, file), join(input, file));
  }
  const scopes = join(dir.path, "control.json");
  copyFileSync(control, scopes);
  return [input, scopes, schema, direction, run, batch, pin, join(dir.path, "reply.json")];
}

test("actual findings and external evidence limits; never overwrite", t => {
  const args = exercise(t);
  const output = args.at(-1);
  const result = receive(...args);
  const raw = readFileSync(output);
  assert.deepEqual(result, { status: "WRITTEN", count: 8, replySha256: digest(raw) });
  const reply = JSON.parse(raw);
  assert.equal(reply.batch, batch);
  assert.deepEqual(reply.rows.map(row => row.result.status), [
    "LINKED", "LINKED", "INVALID_MESSAGE", "UNSUPPORTED",
    "REFERENCE_CONFLICT", "HISTORY_GAP", "INVALID_TRANSITION", "DUPLICATE",
  ]);
  for (const { result } of reply.rows) {
    for (const key of ["origin", "execution", "delivery"]) assert.equal(result[key], "INSUFFICIENT_EVIDENCE");
  }
  assert.throws(() => receive(...args), { code: "EEXIST" });
  assert.deepEqual(readFileSync(output), raw);
});

test("reject switched controls, changed last file and unpinned schema before writing", t => {
  const args = exercise(t);
  const flip = s => (s[0] === "a" ? "b" : "a") + s.slice(1);
  for (const [n, value] of [[2, control], [3, "b-to-a"], [4, flip(run)], [5, flip(batch)], [6, flip(pin)]]) {
    assert.throws(() => receive(...args.with(n, value)));
    assert.equal(existsSync(args.at(-1)), false);
  }
  writeFileSync(join(args[0], "F8.json"), "changed");
  assert.throws(() => receive(...args));
  assert.equal(existsSync(args.at(-1)), false);
});

test("no accepted prior after a tenant mismatch", t => {
  const args = exercise(t);
  const data = JSON.parse(readFileSync(args[1]));
  data.scopes.F1.tenantId = data.scopes.F8.tenantId = "other-tenant";
  const raw = JSON.stringify(data);
  writeFileSync(args[1], raw);
  args[6] = digest(raw);
  assert.equal(receive(...args).status, "INCOMPLETE");
  const { rows } = JSON.parse(readFileSync(args.at(-1)));
  assert.equal(rows[0].result.status, "ACCESS_DENIED");
  assert.equal(rows.length, 7);
  assert.equal(rows.some(row => row.id === "F8"), false);
});

test("reject duplicate decoded keys, malformed UTF-8 and a byte-order mark", () => {
  assert.equal(decode(Buffer.from('{"a":1,"\\u0061":2}')), undefined);
  assert.equal(decode(Buffer.from([34, 255, 34])), undefined);
  assert.equal(decode(Buffer.from("\uFEFF{}")), undefined);
});
