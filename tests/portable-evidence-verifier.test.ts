import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalControlJson } from "../lib/control-objects";
import { auxiliaryEvidence } from "./fixtures/auxiliary-evidence";
import { syntheticCancellationEvidence } from "./fixtures/cancellation-evidence";
import { postgresDenialScope, syntheticPostgresDenialJson } from "./fixtures/postgresql-denial-evidence";
import { syntheticPostgresEvidenceJson } from "./fixtures/postgresql-evidence";

const exec = promisify(execFile);
const script = resolve("scripts/build-evidence-verifier.mjs");
const name = "odap-evidence.cjs";
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
let builder: string, recipient: string;

function invoke(...args: string[]) {
  // Only the recipient directory is readable. Also remove the built-in network clients.
  return exec(process.execPath, [
    process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission",
    "--no-global-search-paths", "--allow-fs-read=" + recipient,
    "--import=data:text/javascript,delete%20globalThis.fetch%3Bdelete%20globalThis.WebSocket",
    name, ...args,
  ], { cwd: recipient, env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot }, timeout: 10000 });
}

const scenarios = [
  { command: "verify-settled-evidence", scope: ["t", "i"],
    body: () => readFile("tests/fixtures/settled-job.json", "utf8"),
    claims: { outcome: "cancelled", actualMicroUsd: 0 } },
  { command: "verify-auxiliary-cost-evidence", scope: ["t", "i"],
    body: () => canonicalControlJson(auxiliaryEvidence()),
    claims: { completeWorkflowCost: false, settledActualMicroUsd: "12" } },
  { command: "verify-cancellation-evidence", scope: ["t", "i", "fixture"],
    body: async () => canonicalControlJson(await syntheticCancellationEvidence()),
    claims: { cancellationConfirmed: false, scope: "recorded-request-only" } },
  { command: "verify-postgresql-evidence", scope: ["tenant-a", "request", "intent"],
    body: syntheticPostgresEvidenceJson,
    claims: { providerVerified: false, authorizationGranted: false, monetaryCost: "unpriced" } },
  { command: "verify-postgresql-denial", scope: [postgresDenialScope.tenantId, postgresDenialScope.attemptId],
    body: syntheticPostgresDenialJson,
    claims: { recordedDecision: "denied", executionVerified: false, authorizationGranted: false } },
];

describe("portable evidence verifier", () => {
  beforeAll(async () => {
    builder = await mkdtemp(join(tmpdir(), "odap-build-"));
    recipient = await mkdtemp(join(tmpdir(), "odap recipient "));
    await exec(process.execPath, [script], { cwd: builder });
    await copyFile(join(builder, "dist/evidence-verifier", name), join(recipient, name));
  }, 30000);
  afterAll(async () => {
    for (const dir of [builder, recipient]) if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("rebuilds identical bytes and supplies the tool checksum separately", async () => {
    const dir = join(builder, "dist/evidence-verifier");
    const original = await readFile(join(recipient, name));
    await exec(process.execPath, [script], { cwd: builder });
    const scripts = ["verify-auxiliary-cost-evidence.py", "verify-postgresql-denial.py"];
    expect((await readdir(dir)).sort()).toEqual(["LICENSE", ...[name, ...scripts].flatMap(file => [file, file + ".sha256"])]);
    for (const python of scripts) {
      const source = (await readFile(join("scripts", python), "utf8")).replaceAll("\r\n", "\n");
      expect(await readFile(join(dir, python), "utf8")).toBe(source);
      expect(await readFile(join(dir, python + ".sha256"), "utf8")).toBe(sha256(source) + "  " + python + "\n");
    }
    expect(await readFile(join(dir, "LICENSE"), "utf8")).toBe(await readFile("LICENSE", "utf8"));
    expect(sha256(await readFile(join(dir, name)))).toBe(sha256(original));
    expect(await readFile(join(dir, name + ".sha256"), "utf8")).toBe(sha256(original) + "  " + name + "\n");
  }, 30000);

  it("lists only supported commands and forwards per-command help", async () => {
    const { stdout } = await invoke("--help");
    expect(stdout).toContain("--explain");
    expect(stdout.trim().split("\n").slice(2)).toEqual(scenarios.map(s => s.command));
    for (const { command } of scenarios) {
      expect((await invoke(command, "--help")).stdout).toContain("Usage: " + command + " ");
    }
  });

  it("rejects missing or unknown commands without printing the supplied path", async () => {
    for (const args of [[], ["../private-file"], ["constructor"], ["--help", "extra"]]) {
      await expect(invoke(...args)).rejects.toMatchObject({
        code: 2, signal: null, stdout: "", stderr: expect.not.stringContaining("private-file"),
      });
    }
  });

  it("distinguishes malformed bytes from a changed settlement against a retained pin", async () => {
    await copyFile("tests/pins/settled-job.sha256", join(recipient, "original.sha256"));
    const original = await readFile("tests/fixtures/settled-job.json", "utf8");
    const verify = () => invoke("verify-settled-evidence", "replaced.json", "t", "i", "original.sha256");
    const failure = { code: 1, signal: null, stdout: "" };
    await writeFile(join(recipient, "replaced.json"), original + "\n");
    await expect(verify()).rejects.toMatchObject({
      ...failure, stderr: expect.stringContaining("Unreadable or invalid evidence input"),
    });
    const changed = JSON.parse(original);
    changed.bill.actualMicroUsd = changed.settlement.actualMicroUsd = 12;
    await writeFile(join(recipient, "replaced.json"), canonicalControlJson(changed));
    await expect(verify()).rejects.toMatchObject({
      ...failure, stderr: expect.stringContaining("checksum mismatch"),
    });
  });

  const explanations: Record<string, string[]> = {
    "verify-settled-evidence": ["recorded outcome: cancelled", "SQL cost: 0 micro-USD", "precedes contract expiry"],
    "verify-auxiliary-cost-evidence": ["12 micro-USD settled", "Not the full workflow cost"],
    "verify-cancellation-evidence": ["Cancellation requested, not confirmed", "outcome and cost unknown"],
    "verify-postgresql-evidence": ["observation-required", "Do not retry", "Cost unpriced"],
    "verify-postgresql-denial": ["no approval issued", "Non-execution not proven"],
  };
  it.each(scenarios)("explains $command without changing JSON or exposing scope on stderr", async ({
    command, scope, body,
  }) => {
    const json = await body(), file = "private-record.json", pin = "private-pin.sha256";
    await writeFile(join(recipient, file), json);
    await writeFile(join(recipient, pin), "sha256:" + sha256(json));
    const args = [file, ...scope, pin];
    const original = await invoke(command, ...args);
    const explained = await invoke(command, "--explain", ...args);
    expect(explained.stdout).toBe(original.stdout);
    expect(explained.stderr).toContain("Issuer not authenticated");
    expect(explained.stderr).not.toMatch(/private-|tenant-a|fixture|pg-missing|sha256:|final_/);
    for (const fact of explanations[command]) expect(explained.stderr).toContain(fact);
    await expect(invoke(command, "--explain", file, "peer", ...scope.slice(1), pin)).rejects.toMatchObject({
      code: 1, signal: null, stdout: "", stderr: "Evidence scope mismatch\n",
    });
    await expect(invoke(command, "--explain")).rejects.toMatchObject({
      code: 2, signal: null, stdout: "", stderr: expect.stringMatching(/^Usage:/),
    });
  });

  it.each(scenarios)("checks $command without the checkout and rejects wrong tenants and pins", async ({
    command, scope, body, claims,
  }) => {
    const json = await body();
    const file = command + ".json", pin = file + ".sha256";
    await writeFile(join(recipient, file), json);
    await writeFile(join(recipient, pin), "sha256:" + sha256(json));
    const { stdout, stderr } = await invoke(command, file, ...scope, pin);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject({ consistent: true, issuerAuthenticated: false, ...claims });
    const failure = { code: 1, signal: null, stdout: "" };
    await expect(invoke(command, file, "peer", ...scope.slice(1), pin)).rejects.toMatchObject({
      ...failure, stderr: expect.stringContaining("scope mismatch"),
    });
    await expect(invoke(command, file, ...scope)).rejects.toMatchObject({ ...failure, code: 2 });
    await writeFile(join(recipient, pin), "sha256:" + "0".repeat(64));
    await expect(invoke(command, file, ...scope, pin)).rejects.toMatchObject({
      ...failure, stderr: expect.stringContaining("checksum mismatch"),
    });
  });
});
