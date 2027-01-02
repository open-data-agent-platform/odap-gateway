// Offline only. Never execute an input or dispatch a query.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { decode, reviewer, schemaHash } from "./reader.mjs";

const cases = Array.from({ length: 8 }, (_, index) => "F" + (index + 1));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const actors = ["callerId", "principalId", "agentId", "delegationRef", "audienceId", "recipientId"];

function requireInput(ok) {
  if (!ok) throw Error("invalid exercise material");
}

function read(path, pin) {
  const info = lstatSync(path);
  requireInput(info.isFile() && info.nlink === 1 && info.size <= 1048576);
  const bytes = readFileSync(path);
  requireInput(bytes.length === info.size && (pin === undefined || digest(bytes) === pin));
  return bytes;
}

function fields(record, names) {
  requireInput(record && typeof record === "object" && !Array.isArray(record) &&
    equal(Object.keys(record).sort(), [...names].sort()));
}

function checkScope(scope) {
  fields(scope, ["tenantId", "requestId", "intentId", "actors"]);
  fields(scope.actors, actors);
  for (const id of [scope.tenantId, scope.requestId, scope.intentId, ...Object.values(scope.actors)]) {
    requireInput(typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id));
  }
}

export function receive(packet, control, schema, direction, run, batch, controlHash, output) {
  requireInput(arguments.length === 8 && ["a-to-b", "b-to-a"].includes(direction) &&
    /^[0-9a-f]{32}$/.test(run) && /^[0-9a-f]{64}$/.test(batch) && /^[0-9a-f]{64}$/.test(controlHash));
  requireInput(lstatSync(packet).isDirectory() && realpathSync(dirname(output)) === realpathSync(dirname(packet)));
  requireInput(equal(readdirSync(packet).sort(), ["manifest.json", ...cases.map(id => id + ".json")].sort()));
  const manifest = decode(read(join(packet, "manifest.json"), batch))?.file;
  const context = decode(read(control, controlHash))?.file;
  const scopes = context?.scopes;
  fields(scopes, cases);
  requireInput(equal(context, { run, direction, batch, schemaSha256: schemaHash, scopes }));
  cases.forEach(id => checkScope(scopes[id]));

  // Read fixed filenames, never paths from the manifest. Check the complete
  // inventory before passing these exact bytes to the trace parser.
  const files = new Map(cases.map(id => [id, read(join(packet, id + ".json"))]));
  const inputs = cases.map(id => ({ id, sha256: digest(files.get(id)), prior: id === "F8" ? "F1" : null }));
  requireInput(equal(manifest, {
    format: "odap-file-exercise:0.1-draft.1", run, direction, inputs,
    coreVersion: "1.0-draft.1", profileVersion: "governed-read:0.1-draft.1", bindingVersion: "json-file:0.1-draft.1",
  }));
  requireInput(equal(scopes.F1, scopes.F8) && files.get("F1").equals(files.get("F8")));

  const review = reviewer(read(schema, schemaHash));
  const accepted = new Map();
  const rows = [];
  for (const entry of inputs) {
    if (entry.prior && !accepted.has(entry.prior)) continue;
    const bytes = files.get(entry.id);
    const result = review(bytes, scopes[entry.id], accepted.get(entry.prior));
    rows.push({ ...entry, result });
    if (result.status === "LINKED" && result.structure === "VERIFIED" && result.localLinks === "VERIFIED") {
      accepted.set(entry.id, bytes);
    }
  }
  const reply = JSON.stringify({ batch, rows, ambiguity: null }) + "\n";
  writeFileSync(output, reply, { flag: "wx", mode: 0o600 });
  return { status: rows.length === cases.length ? "WRITTEN" : "INCOMPLETE",
    count: rows.length, replySha256: digest(reply) };
}

if (import.meta.main) {
  try {
    const result = receive(...process.argv.slice(2));
    console.log(JSON.stringify(result));
    process.exitCode = result.status === "WRITTEN" ? 0 : 1;
  } catch {
    console.log(JSON.stringify({ status: "REJECTED" }));
    process.exitCode = 2;
  }
}
