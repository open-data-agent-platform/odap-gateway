import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, cp, link, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalControlJson } from "../lib/control-objects";
import { compileDelegatedReadScope } from "../lib/delegated-read-scope";
import { delegatedSettledEvidenceProfile } from "../lib/settled-evidence";
import metric from "./fixtures/revenue-metric.json";
import { auxiliaryEvidence } from "./fixtures/auxiliary-evidence";
import { syntheticCancellationEvidence } from "./fixtures/cancellation-evidence";
import { settlement } from "./fixtures/settled-history";
import { postgresDenialScope, syntheticPostgresDenialJson } from "./fixtures/postgresql-denial-evidence";
import { syntheticPostgresEvidenceJson } from "./fixtures/postgresql-evidence";

const exec = promisify(execFile);
const script = resolve("scripts/build-evidence-verifier.mjs");
const name = "odap-evidence.cjs";
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
let builder: string, recipient: string;

function detached(...args: string[]) {
  // Only the recipient directory is readable. Also remove the built-in network clients.
  return exec(process.execPath, [
    process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission",
    "--no-global-search-paths", "--allow-fs-read=" + recipient,
    "--import=data:text/javascript,delete%20globalThis.fetch%3Bdelete%20globalThis.WebSocket",
    ...args,
  ], { cwd: recipient, env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot }, timeout: 10000 });
}

const invoke = (...args: string[]) => detached(name, ...args);
const checker = "check-evidence-package.mjs";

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
    await copyFile(join("scripts", checker), join(recipient, checker));
  }, 30000);
  afterAll(async () => {
    for (const dir of [builder, recipient]) if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("rebuilds identical bytes and supplies the tool checksum separately", async () => {
    const dir = join(builder, "dist/evidence-verifier");
    const original = await readFile(join(recipient, name));
    const manifest = await readFile(join(dir, "build.json"));
    const { stdout } = await exec(process.execPath, [script], { cwd: builder });
    expect(await readFile(join(dir, "build.json"))).toEqual(manifest);
    expect(JSON.parse(stdout).manifest).toEqual({ file: "build.json", bytes: manifest.length, sha256: sha256(manifest) });
    const scripts = ["verify-auxiliary-cost-evidence.py", "verify-postgresql-denial.py"];
    expect((await readdir(dir)).sort()).toEqual(["LICENSE", "build.json", ...[name, ...scripts].flatMap(file => [file, file + ".sha256"])]);
    for (const python of scripts) {
      const source = (await readFile(join("scripts", python), "utf8")).replaceAll("\r\n", "\n");
      expect(await readFile(join(dir, python), "utf8")).toBe(source);
      expect(await readFile(join(dir, python + ".sha256"), "utf8")).toBe(sha256(source) + "  " + python + "\n");
    }
    expect(await readFile(join(dir, "LICENSE"), "utf8")).toBe((await readFile("LICENSE", "utf8")).replaceAll("\r\n", "\n"));
    expect(sha256(await readFile(join(dir, name)))).toBe(sha256(original));
    expect(await readFile(join(dir, name + ".sha256"), "utf8")).toBe(sha256(original) + "  " + name + "\n");
  }, 30000);

  describe("pinned distribution", () => {
    const rejected = { code: 1, signal: null, stdout: "", stderr: "Unreadable or mismatched evidence package\n" };
    async function unpack() {
      const dir = await mkdtemp(join(recipient, "unpacked "));
      await cp(join(builder, "dist/evidence-verifier"), dir, { recursive: true });
      const manifest = await readFile(join(dir, "build.json"));
      const pin = sha256(manifest);
      return { dir, pin, manifest, check: () => detached(checker, dir, pin) };
    }

    it("checks only the unpacked directory and reports the locked builder", async () => {
      const { pin, check } = await unpack();
      const lock = (await readFile("package-lock.json", "utf8")).replaceAll("\r\n", "\n");
      const { stdout, stderr } = await check();
      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toEqual({ matched: true, manifestSha256: pin, filesChecked: 7,
        builder: { node: process.version, esbuild: JSON.parse(lock).packages["node_modules/esbuild"].version,
          lockSha256: sha256(lock) }, issuerAuthenticated: false });
    });

    it("requires a separate tool-package digest, not an evidence pin", async () => {
      const { dir, pin } = await unpack();
      for (const args of [[], ["sha256:" + pin]]) {
        await expect(detached(checker, dir, ...args)).rejects.toMatchObject({ code: 2, signal: null, stdout: "" });
      }
      await expect(detached(checker, dir, "0".repeat(64))).rejects.toMatchObject(rejected);
    });

    it("rejects a changed tool and matching sidecar even if the list is also replaced", async () => {
      const { dir, manifest, check } = await unpack();
      const replacements = new Map([[name, "other build\n"], [name + ".sha256", sha256("other build\n") + "  " + name + "\n"]]);
      const data = JSON.parse(manifest.toString());
      for (const [file, content] of replacements) {
        await writeFile(join(dir, file), content);
        const entry = data.files.find((item: { file: string }) => item.file === file);
        Object.assign(entry, { bytes: Buffer.byteLength(content), sha256: sha256(content) });
      }
      await expect(check()).rejects.toMatchObject(rejected);
      await writeFile(join(dir, "build.json"), JSON.stringify(data, null, 2) + "\n");
      await expect(check()).rejects.toMatchObject(rejected);
    });

    it("does not accept a pinned manifest with a different file list or an inconsistent sidecar", async () => {
      const { dir, manifest } = await unpack();
      const data = JSON.parse(manifest.toString());
      const verify = async () => {
        const bytes = JSON.stringify(data, null, 2) + "\n";
        await writeFile(join(dir, "build.json"), bytes);
        await expect(detached(checker, dir, sha256(bytes))).rejects.toMatchObject(rejected);
      };
      data.files[0].file = "../LICENSE";
      await verify();
      data.files[0].file = "LICENSE";
      const sidecar = data.files.find((item: { file: string }) => item.file === name + ".sha256");
      const changed = "0".repeat(64) + "  " + name + "\n";
      await writeFile(join(dir, sidecar.file), changed);
      sidecar.sha256 = sha256(changed);
      await verify();
    });

    it.each(["missing", "extra", "linked", "changed"] as const)("refuses %s package content", async fault => {
      const { dir, check } = await unpack();
      if (fault === "missing") await rm(join(dir, "LICENSE"));
      if (fault === "extra") await writeFile(join(dir, "unlisted.txt"), "unlisted");
      if (fault === "linked") await link(join(dir, name), join(recipient, "alias.cjs"));
      if (fault === "changed") await writeFile(join(dir, "verify-postgresql-denial.py"), "different\n");
      await expect(check()).rejects.toMatchObject(rejected);
    });
  });

  it("lists only supported commands and forwards per-command help", async () => {
    const { stdout } = await invoke("--help");
    expect(stdout).toContain("--explain");
    expect(stdout.trim().split("\n").slice(2)).toEqual(scenarios.map(s => s.command));
    for (const { command } of scenarios) {
      expect((await invoke(command, "--help")).stdout).toContain("Usage: " + command + " ");
    }
  });

  describe("reviewed delegated settlement", () => {
    const command = "verify-settled-evidence";
    const args = ["--reviewed-read", "private-bill", "t", "private-intent", "private-audience",
      "private-bill.pin", "private-scope", "private-scope.pin", "private-definition", "private-action"];
    const approved = ["--agreed-read", ...args.slice(1, 8), "private-agreed", "private-agreed.pin"];
    const handover = ["--read-handover", ...approved.slice(1), "private-pending", "private-pending.pin"];
    const pin = (text: string) => "sha256:" + sha256(text);
    const write = (name: string, value: string) => writeFile(join(recipient, name), value);
    beforeAll(async () => {
      const [, , , intentId, audience] = args;
      const sql = await settlement(intentId);
      const { contract, release, job } = sql;
      const definitionJson = canonicalControlJson(metric);
      const canonicalAction = canonicalControlJson({ profile: "odap.metric-read.v1", target: metric.target,
        metricId: metric.metricId, parameters: { year: 2026 } });
      release.definitionDigest = pin(definitionJson);
      sql.intent.actionDigest = contract.actionDigest = pin(canonicalAction);
      const terms = {
        contract, release, intentId, operatorId: job.claimedBy, audience,
        projectId: job.projectId, location: job.location, reservedMicroUsd: 80, microUsdPerTiB: 5000000, maxJobBytes: 100000000,
      };
      const { reviewScope, labels, digest } = await compileDelegatedReadScope({ ...terms, definitionJson, canonicalAction });
      job.actionTag = labels.odap_action;
      job.maximumBytesBilled = reviewScope.maximumBytesBilled;
      sql.bill.actualMicroUsd = sql.settlement.actualMicroUsd = 125;
      const scope = canonicalControlJson(reviewScope);
      const bill = canonicalControlJson({ ...sql, profile: delegatedSettledEvidenceProfile, delegation: {
        admissionAudience: audience, claimAudience: audience, observedAudience: audience, billedAudience: audience,
        claimDigest: digest, observedDigest: digest, billedDigest: digest, billedProject: job.projectId, billedLocation: job.location,
      } });
      await write(args[1], bill);
      await write(args[5], pin(bill) + "\r\n");
      await write(args[6], scope);
      await write(args[7], pin(scope));
      await write(args[8], definitionJson);
      await write(args[9], canonicalAction);
      const agreed = canonicalControlJson({ ...terms, reviewedAt: sql.pending.recordedAt, definition: metric,
        action: { target: metric.target, metricId: metric.metricId, parameters: { year: 2026 } } });
      const pending = canonicalControlJson({ scopeDigest: pin(scope), pendingReceiptId: sql.pending.id, claimedAt: job.claimedAt,
        state: "pending-bill", outcome: sql.observation.outcome, observedAt: sql.observation.observedAt, billedBytes: 0,
        reservedMicroUsd: 80, maximumBytesBilled: job.maximumBytesBilled, actualMicroUsd: null,
        executionAuthorized: false, warehouseResultVerified: false });
      await write(approved[8], agreed);
      await write(approved[9], pin(agreed));
      await write(handover[10], pending);
      await write(handover[11], pin(pending));
    });

    it("matches the pinned original approval without claiming a handover or granting execution", async () => {
      const { stdout, stderr } = await invoke(command, "--explain", ...approved);
      const report = JSON.parse(stdout);
      expect(report).toMatchObject({ issuedObjectsMatched: true, reviewTimeInRange: true, scopeMatched: true,
        agreementDigest: await readFile(join(recipient, approved[9]), "utf8"), executionAuthorized: false,
        outcome: "cancelled", actualMicroUsd: 125, overrunMicroUsd: 45, issuerAuthenticated: false });
      expect(report).not.toHaveProperty("pendingState");
      expect(stderr).toContain("Issued objects match");
      expect(stderr).not.toMatch(/private-|sha256:|demo-project|2026|final_|Handover/);
    });

    it("keeps a one-sided zero byte observation separate from a final overrun", async () => {
      const { stdout, stderr } = await invoke(command, "--explain", ...handover);
      expect(JSON.parse(stdout)).toMatchObject({ issuedObjectsMatched: true, pendingState: "pending-bill",
        pendingDigest: await readFile(join(recipient, handover[11]), "utf8"), billedBytesComparison: "pending-only",
        actualMicroUsd: 125, overrunMicroUsd: 45, executionAuthorized: false, warehouseResultVerified: false });
      expect(stderr).toContain("Billed bytes: pending-only");
      expect(stderr).not.toMatch(/private-|sha256:|demo-project|2026|final_/);
    });

    it("does not downgrade incomplete handovers or silently accept swapped pins or another scope", async () => {
      for (const input of [handover.slice(0, -2), handover.slice(0, -1), [...approved, ...handover.slice(-2)]])
        await expect(invoke(command, ...input)).rejects.toMatchObject({ code: 2, signal: null, stdout: "" });
      for (const [index, value] of [[3, "other"], [5, args[7]], [7, args[5]], [9, handover[11]], [11, approved[9]]] as const) {
        const changed = [...handover];
        changed[index] = value;
        await expect(invoke(command, ...changed)).rejects.toMatchObject({ code: 1, signal: null, stdout: "" });
      }
    }, 20000);

    it("rejects conflicting or ambiguous records even with new pins and never echoes them", async () => {
      const agreed = await readFile(join(recipient, approved[8]), "utf8");
      const pending = await readFile(join(recipient, handover[10]), "utf8");
      const changedTerms = { ...JSON.parse(agreed), reviewedAt: "2026-01-01T00:00:02.000Z" };
      for (const [index, value] of [[8, agreed.replace('"reference":"review"', '"reference":"private-other"')],
        [8, canonicalControlJson(changedTerms)], [8, canonicalControlJson({ ...JSON.parse(agreed), extra: true })],
        [8, '{"intentId":"private-other",' + agreed.slice(1)], [8, agreed + "\n"],
        [10, pending.replace('"actualMicroUsd":null', '"actualMicroUsd":0')],
        [10, pending.replace('"cancelled"', '"succeeded"')]] as const) {
        const changed = [...handover];
        await write("private-record", value);
        await write("private-record.pin", pin(value));
        changed.splice(index, 2, "private-record", "private-record.pin");
        await expect(invoke(command, "--explain", ...changed)).rejects.toMatchObject({
          code: 1, signal: null, stdout: "", stderr: "Unreadable or invalid evidence input\n",
        });
      }
    }, 20000);

    it("distinguishes a matched review from successful execution or an in-budget charge", async () => {
      expect((await invoke(command, "--help")).stdout).toContain("--reviewed-read");
      const plain = await invoke(command, ...args);
      expect(plain.stderr).toBe("");
      expect(JSON.parse(plain.stdout)).toMatchObject({ scopeMatched: true, outcome: "cancelled",
        actualMicroUsd: 125, reservedMicroUsd: 80, overrunMicroUsd: 45, issuerAuthenticated: false, warehouseResultVerified: false });
      const explained = await invoke(command, "--explain", ...args);
      expect(explained.stdout).toBe(plain.stdout);
      expect(explained.stderr).toContain("Retained review and settlement match");
      expect(explained.stderr).toContain("Overrun: 45 micro-USD");
      expect(explained.stderr).not.toMatch(/private-|sha256:|demo-project|2026|final_/);
    });

    it("requires both pins and the expected tenant, intent and audience", async () => {
      for (const [index, value] of [[2, "peer"], [3, "other"], [4, "gateway"], [5, args[7]], [7, args[5]]] as const) {
        const changed = [...args];
        changed[index] = value;
        await expect(invoke(command, ...changed)).rejects.toMatchObject({ code: 1, signal: null, stdout: "" });
      }
      await expect(invoke(command, ...args.slice(0, -1))).rejects.toMatchObject({ code: 2, signal: null, stdout: "" });
    }, 20000);

    it("refuses changed parameters and ambiguous definitions without disclosing their contents", async () => {
      const action = await readFile(join(recipient, args[9]), "utf8");
      const definition = await readFile(join(recipient, args[8]), "utf8");
      for (const [index, value] of [[9, action.replace("2026", "2025")], [8, '{"target":"private-change",' + definition.slice(1)],
        [8, definition + " ".repeat(32768)], [9, "private-input"]] as const) {
        await write("private-changed", value);
        const changed = [...args];
        changed[index] = "private-changed";
        await expect(invoke(command, "--explain", ...changed)).rejects.toMatchObject({
          code: 1, signal: null, stdout: "", stderr: "Unreadable or invalid evidence input\n",
        });
      }
    }, 20000);
  });

  it("checks retained request inventories without Gateway or historical bundle paths", async () => {
    const data = canonicalControlJson(await syntheticCancellationEvidence());
    const row = JSON.stringify(["i", "sha256:" + sha256(data), "fixture"]);
    await writeFile(join(recipient, "request.json"), data);
    for (const [file, bytes] of [["old", row + "\r\n"], ["current", row + "\n"]]) {
      await writeFile(join(recipient, file), bytes);
      await writeFile(join(recipient, file + ".pin"), "sha256:" + sha256(bytes));
    }
    const args = ["verify-cancellation-evidence", "--request-history", "current.pin", "current", "old.pin", "old", "t", "request.json"];
    const result = await invoke(...args);
    expect(JSON.parse(result.stdout)).toMatchObject({ settlements: null, cancellationConfirmed: false,
      requestContinuity: { retained: 1, addedRequestLines: [], previousInventoryDigest: "sha256:" + sha256(row + "\r\n") } });
    await writeFile(join(recipient, "old"), row + "\n");
    await expect(invoke(...args)).rejects.toMatchObject({ code: 1, signal: null, stdout: "" });
  });

  it("checks paired checkpoints from pinned lists and only the final exports offline", async () => {
    const request = canonicalControlJson(await syntheticCancellationEvidence());
    const sql = canonicalControlJson(await settlement("unrelated"));
    for (const [name, id, bytes, audience] of [["req", "i", request, "fixture"], ["sql", "unrelated", sql, null]] as const) {
      const row = JSON.stringify([id, "sha256:" + sha256(bytes), audience]);
      await writeFile(join(recipient, name + ".json"), bytes);
      for (const suffix of ["0", "1", "2"]) {
        const list = row + ["", "\r\n", "\n"][Number(suffix)];
        await writeFile(join(recipient, name + suffix), list);
        await writeFile(join(recipient, name + suffix + ".pin"), "sha256:" + sha256(list));
      }
    }
    const args = ["verify-cancellation-evidence", "--request-history", "req2.pin", "req2", "req0.pin", "req0", "t", "req.json",
      "--sql-history", "sql2.pin", "sql2", "sql0.pin", "sql0", "sql.json",
      "--checkpoint", "req1.pin", "req1", "--bills", "sql1.pin", "sql1"];
    const report = JSON.parse((await invoke(...args)).stdout);
    expect(report.checkpoints).toHaveLength(3);
    expect(report.checkpoints[1]).toMatchObject({unmatchedRequestLines:[1], firstMatched:{totalMicroUsd:null}});
    await writeFile(join(recipient, "sql1"), sql);
    await expect(invoke(...args)).rejects.toMatchObject({ code: 1, signal: null, stdout: "" });
  });

  it("verifies registered checkpoint order without reading outside the recipient directory", async () => {
    const req = canonicalControlJson(await syntheticCancellationEvidence());
    const sql = canonicalControlJson(await settlement("separate"));
    const files = { "r.json": req, "s.json": sql,
      requests: JSON.stringify(["i", "sha256:" + sha256(req), "fixture"]),
      bills: JSON.stringify(["separate", "sha256:" + sha256(sql), null]) };
    for (const [file, bytes] of Object.entries(files)) await writeFile(join(recipient,file), bytes);
    const requestPin = "sha256:" + sha256(files.requests), billPin = "sha256:" + sha256(files.bills);
    await writeFile(join(recipient,"requests.pin"), requestPin);
    await writeFile(join(recipient,"bills.pin"), billPin);
    const row = JSON.stringify(["t", requestPin, billPin]) + "\n";
    await writeFile(join(recipient,"order"), row.repeat(3));
    await writeFile(join(recipient,"order.pin"), "sha256:" + sha256(row.repeat(3)));
    const endpoints = ["verify-cancellation-evidence","--request-history","requests.pin","requests","requests.pin","requests","t","r.json",
      "--sql-history","bills.pin","bills","bills.pin","bills","s.json"];
    const tail = ["--checkpoint-order","order.pin","order","--require-settled"];
    const gap = await invoke(...endpoints,...tail).catch(e=>e);
    expect(gap).toMatchObject({code:1, signal:null, stdout:"", stderr:"Evidence history mismatch\n"});
    const pending = await invoke(...endpoints,"--checkpoint","requests.pin","requests","--bills","bills.pin","bills",...tail).catch(e=>e);
    expect(pending).toMatchObject({code:1, signal:null, stderr:""});
    expect(JSON.parse(pending.stdout)).toMatchObject({requiresReview:true, checkpointOrder:{listed:3,captureOrderVerified:false}});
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
