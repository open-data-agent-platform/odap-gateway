import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { canonicalControlJson } from "../lib/control-objects";
import { exportPostgresDenialEvidence } from "../lib/postgresql-denial-evidence-export";
import { recordPostgresMissingRelease } from "../lib/postgresql-preapproval-denial";
import { pgAccess, pgAction, pgRun, seedPostgresControl } from "./fixtures/postgresql-control";
import { postgresDenialScope, syntheticPostgresDenial } from "./fixtures/postgresql-denial-evidence";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";
import { captureResponses } from "./fixtures/receipt-clients";

const exec = promisify(execFile);
const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
const script = "verify-postgresql-denial.py";
const tenant = postgresDenialScope.tenantId;
const attempt = postgresDenialScope.attemptId;
const checksum = (raw: string | Buffer) => "sha256:" + createHash("sha256").update(raw).digest("hex");
const invalid = "Unreadable or invalid evidence input";
let root: string;
const tools: { cwd: string; command: string; args: string[] }[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "odap denial recipients "));
  const { stdout } = await exec(python, ["-I", "-S", "-c", "import sys; print(sys.executable)"]);
  await exec(process.execPath, [resolve("scripts/build-evidence-verifier.mjs")], { cwd: root });
  const node = "odap-evidence.cjs";
  for (const file of [node, script]) {
    const cwd = join(root, file + "-only");
    await mkdir(cwd);
    await copyFile(join(root, "dist/evidence-verifier", file), join(cwd, file));
    tools.push(file === node
      ? { cwd, command: process.execPath, args: [file, "verify-postgresql-denial"] }
      : { cwd, command: stdout.trim(), args: ["-I", "-S", "-B", file] });
  }
}, 30000);

afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

async function compare(raw: string | Buffer, options: {
  error?: string; pin?: string; tenant?: string; attempt?: string; omitPin?: boolean;
} = {}) {
  expect(tools).toHaveLength(2);
  for (const { command, args, cwd } of tools) {
    await writeFile(join(cwd, "private.json"), raw);
    await writeFile(join(cwd, "private.sha256"), options.pin ?? checksum(raw));
    const run = exec(command, [...args, "private.json", options.tenant ?? tenant, options.attempt ?? attempt,
      ...(options.omitPin ? [] : ["private.sha256"])], {
      cwd, env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot, PATH: "" }, timeout: 10000,
    });
    if (options.omitPin) {
      await expect(run).rejects.toMatchObject({ code: 2, signal: null, stdout: "", stderr: expect.stringMatching(/^Usage:/) });
    } else if (options.error) {
      await expect(run).rejects.toMatchObject({
        code: 1, signal: null, stdout: "", stderr: expect.stringMatching(new RegExp("^" + options.error + "\\r?\\n$")),
      });
    } else {
      const { stdout, stderr } = await run;
      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toEqual({
        consistent: true, recordedDecision: "denied", digest: checksum(raw),
        issuerAuthenticated: false, executionVerified: false, actionValuesVerified: false, authorizationGranted: false,
      });
    }
  }
}

async function exportDenial() {
  const dbFile = join(root, "synthetic.db");
  initializePostgresLocalFixture(dbFile);
  const store = openPostgresSqliteControl(dbFile);
  const principal = "reader-\u6d4b\u8bd5-\u{1f310}";
  try {
    await seedPostgresControl(store.db);
    await pgRun(store.db, "INSERT INTO control_memberships VALUES('tenant-a',?,'reader',1)", ["google:" + principal]);
    const receipt = await recordPostgresMissingRelease(pgAccess(store.db, principal), "missing",
      { ...pgAction, parameters: { filter: "private-filter" } });
    const result = await exportPostgresDenialEvidence(pgAccess(store.db, "owner"), receipt.intentId);
    const pair = await captureResponses(root, store.db, {
      kind: "denial", tenant, resource: receipt.intentId, id: "47",
    });
    expect(pair.status).toBe(200);
    return { ...result, attempt: receipt.intentId, pair };
  } finally { store.close(); }
}

it("checks the same owner export after closing SQLite and detects substitution against its pin", async () => {
  const exported = await exportDenial();
  expect(exported.json).not.toContain("private-filter");
  const scope = { attempt: exported.attempt, pin: exported.digest + "\r\n" };
  await compare(exported.json, scope);
  await comparePair({ ...exported.pair, id: JSON.stringify(exported.pair.id), ...scope, explain: true });
  const data = JSON.parse(exported.json);
  data.denial.requestedRelease = "other";
  await compare(canonicalControlJson(data), { ...scope, error: "Evidence checksum mismatch" });
}, 30000);

const original = canonicalControlJson(syntheticPostgresDenial());

type Pair = { rest: string; mcp: string; id: string; pin: string; attempt?: string; explain?: boolean };

function wrap(json = original, digest = checksum(json), id: unknown = 47): Pair {
  const result = { json, digest };
  const content = [{ type: "text", text: JSON.stringify(result) }];
  return { rest: JSON.stringify({ ok: true, result }), pin: digest, id: JSON.stringify(id),
    mcp: JSON.stringify({ jsonrpc: "2.0", id, result: { isError: false, content } }) };
}

async function comparePair(pair: Pair, error?: string) {
  const outputs = [];
  for (const { command, args, cwd } of tools) {
    await writeFile(join(cwd, "rest.json"), pair.rest);
    await writeFile(join(cwd, "mcp.json"), pair.mcp);
    await writeFile(join(cwd, "expected.sha256"), pair.pin);
    const run = exec(command, [...args, ...(pair.explain ? ["--explain"] : []),
      "--compare-responses", "rest.json", "mcp.json", pair.id, tenant, pair.attempt ?? attempt, "expected.sha256"],
    { cwd, env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot, PATH: "" }, timeout: 10000 });
    if (error) {
      await expect(run).rejects.toMatchObject({ code: 1, signal: null, stdout: "",
        stderr: expect.stringMatching(new RegExp("^" + error + "\\r?\\n$")) });
    } else {
      const { stdout, stderr } = await run;
      outputs.push({ report: JSON.parse(stdout), explanation: stderr.replaceAll("\r\n", "\n") });
    }
  }
  expect(tools).toHaveLength(2);
  if (error) return;
  expect(outputs[1]).toEqual(outputs[0]);
  expect(outputs[0].report).toEqual({
    consistent: true, recordedDecision: "denied", digest: pair.pin.trim(),
    matchingExportBytes: true, transportAuthenticated: false, issuerAuthenticated: false,
    executionVerified: false, actionValuesVerified: false, authorizationGranted: false,
  });
  if (pair.explain) {
    expect(outputs[0].explanation).toContain("Non-execution not proven.");
    expect(outputs[0].explanation).toContain("Transport not authenticated.");
    expect(outputs[0].explanation).not.toMatch(/reader|private|pg-missing-|sha256:/);
  } else expect(outputs[0].explanation).toBe("");
}

it("compares compact responses with optional line endings and a numeric RPC ID", async () => {
  const pair = wrap();
  await comparePair({ ...pair, rest: pair.rest + "\r\n", mcp: pair.mcp + "\n" });
});

it("explains single-file denials and rejects incomplete response arguments without a report", async () => {
  for (const { command, args, cwd } of tools) {
    await writeFile(join(cwd, "denial.json"), original);
    await writeFile(join(cwd, "pin"), checksum(original));
    const opts = { cwd, env: { NODE_ENV: "test" as const, SystemRoot: process.env.SystemRoot, PATH: "" }, timeout: 10000 };
    const result = await exec(command, [...args, "--explain", "denial.json", tenant, attempt, "pin"], opts);
    expect(JSON.parse(result.stdout)).not.toHaveProperty("matchingExportBytes");
    expect(result.stderr).toContain("Non-execution not proven.");
    expect(result.stderr).not.toMatch(/REST|MCP|sha256:|pg-missing-/);
    await expect(exec(command, [...args, "--explain", "--compare-responses", "private.json"], opts))
      .rejects.toMatchObject({ code: 2, signal: null, stdout: "", stderr: expect.stringMatching(/^Usage:/) });
  }
});

it("rejects duplicate properties inside a correctly encoded MCP text block", async () => {
  const pair = wrap(), rpc = JSON.parse(pair.mcp);
  rpc.result.content[0].text = '{"digest":"private",' + rpc.result.content[0].text.slice(1);
  await comparePair({ ...pair, mcp: JSON.stringify(rpc) }, invalid);
});

it.each([
  ["wrong ID type", { ...wrap(), id: '"47"' }],
  ["boolean ID vs numeric one", { ...wrap(original, checksum(original), true), id: "1" }],
  ["unsafe integer ID", wrap(original, checksum(original), 2 ** 53)],
  ["blank ID", wrap(original, checksum(original), "\ufeff")],
  ["duplicate REST key", { ...wrap(), rest: '{"ok":false,' + wrap().rest.slice(1) }],
  ["numeric ok", { ...wrap(), rest: wrap().rest.replace('"ok":true', '"ok":1') }],
  ["extra newline", { ...wrap(), rest: wrap().rest + "\n\n" }],
  ["oversized response", { ...wrap(), rest: "x".repeat(37000) }],
  ["tool error", { ...wrap(), mcp: wrap().mcp.replace('"isError":false', '"isError":true') }],
  ["numeric isError", { ...wrap(), mcp: wrap().mcp.replace('"isError":false', '"isError":0') }],
  ["second block", { ...wrap(), mcp: wrap().mcp.replace('"content":[', '"content":[{},') }],
  ["different export", { ...wrap(), mcp: wrap(original + " ", checksum(original)).mcp }],
  ["different digest", { ...wrap(), mcp: wrap(original, checksum("other")).mcp }],
  ["unlinked but pinned", wrap(original.replace("no approval issued", "granted"))],
] as const)("rejects paired responses: %s", async (_, pair) => {
  await comparePair({ ...pair, explain: true }, invalid);
});

it("rechecks both the expected scope and the inner digest when wrappers agree", async () => {
  await comparePair({ ...wrap(), attempt: attempt.slice(0, -1) + "d" }, "Evidence scope mismatch");
  await comparePair({ ...wrap(), pin: checksum("other") }, "Evidence checksum mismatch");
  await comparePair(wrap(original, checksum("other")), "Evidence checksum mismatch");
});

it("refuses missing files and directories without printing private paths", async () => {
  for (const { command, args, cwd } of tools) {
    await writeFile(join(cwd, "expected.sha256"), checksum(original));
    for (const input of ["missing-private.json", "."]) {
      await expect(exec(command, [...args, input, tenant, attempt, "expected.sha256"], { cwd, timeout: 10000 }))
        .rejects.toMatchObject({ code: 1, signal: null, stdout: "", stderr: expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/) });
    }
  }
});

it("rejects a coordinated attempt replacement that is not a v4 identifier", async () => {
  const d = syntheticPostgresDenial();
  const replaced = attempt.replace("-4234-", "-1234-");
  d.attemptId = d.receipt.intentId = replaced;
  d.receipt.id = "denied_preapproval_" + replaced;
  await compare(canonicalControlJson(d), { attempt: replaced, error: "Evidence scope mismatch" });
});

it("requires the external scope and a separate, well formed pin", async () => {
  await compare(original, { tenant: "other", error: "Evidence scope mismatch" });
  await compare(original, { attempt: attempt.slice(0, -1) + "d", error: "Evidence scope mismatch" });
  await compare(original, { omitPin: true });
  await compare(original, { pin: checksum(original) + "\n\n", error: "Invalid pin" });
  await compare(original, { pin: "private".repeat(20), error: invalid });
});

const mutations: Record<string, (data: ReturnType<typeof syntheticPostgresDenial>) => void> = {
  "unsupported profile": d => { d.profile += ".next"; },
  "unexpected action values": d => { Object.assign(d.denial, { parameters: "private" }); },
  "invalid release": d => { d.denial.requestedRelease = "bad name"; },
  "invalid action digest": d => { d.denial.actionDigest = "sha256:" + "F".repeat(64); },
  "wrong agent": d => { d.denial.agentId = "other"; },
  "receipt version": d => { d.receipt.schemaVersion = "0.2"; },
  "foreign receipt": d => { d.receipt.tenantId = "peer"; },
  "unlinked attempt": d => { d.receipt.intentId = "other"; },
  "invented contract": d => { Object.assign(d.receipt, { contractId: "contract" }); },
  "invented release": d => { Object.assign(d.receipt, { semanticReleaseId: "release" }); },
  "changed outcome": d => { d.receipt.outcome = "succeeded"; },
  "changed reason": d => { d.receipt.reason = "granted"; },
  "missing receipt ID": d => { Reflect.deleteProperty(d.receipt, "id"); },
  "unrelated event actor": d => { d.creationEvent.actor = "other"; },
  "coordinated time shift": d => { d.creationEvent.recordedAt = d.receiptCreatedAt = "2026-01-01T00:00:00.001Z"; },
};
it.each(Object.entries(mutations))("rejects %s even with a matching pin", async (_, mutate) => {
  const data = syntheticPostgresDenial();
  mutate(data);
  await compare(canonicalControlJson(data), { error: invalid });
});

it.each([
  ["0000-02-29T23:59:59.999Z", true], ["2024-02-29T00:00:00.000Z", true],
  ["2100-02-29T00:00:00.000Z", false], ["2024-01-01T24:00:00.000Z", false],
  ["2024-01-01T00:60:00.000Z", false], ["2024-01-01T23:59:60.000Z", false],
  ["2024-01-01T00:00:00Z", false],
] as const)("agrees on UTC time %s", async (stamp, valid) => {
  const d = syntheticPostgresDenial();
  d.receipt.recordedAt = d.denial.recordedAt = d.receiptCreatedAt = d.creationEvent.recordedAt = stamp;
  await compare(canonicalControlJson(d), valid ? {} : { error: invalid });
});

it.each([
  ["UTF-16 limit", "\u{1f310}".repeat(512), true], ["over limit", "\u{1f310}".repeat(512) + "x", false],
  ["NEL", "\u0085actor", true], ["BOM", "\ufeffactor", false], ["ASCII control", "a\u0000b", false],
  ["escaped surrogate", "a\ud800b", true],
] as const)("agrees on principal encoding: %s", async (_, actor, valid) => {
  const d = syntheticPostgresDenial();
  d.creationEvent.actor = d.denial.principalId = actor;
  await compare(canonicalControlJson(d), valid ? {} : { error: invalid });
});

it("rejects noncanonical or malformed bytes without disclosing inputs", async () => {
  for (const bad of [original + "\n", "\ufeff" + original, '{"profile":"discarded",' + original.slice(1),
    Buffer.from([0xff]), "private".repeat(2400), "[".repeat(3000) + "]".repeat(3000)]) {
    await compare(bad, { error: invalid });
  }
});
