import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { auxiliaryEvidence } from "./fixtures/auxiliary-evidence";
import { bill, reservation } from "./fixtures/auxiliary-cost-cases";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";
import { reserveAuxiliaryCost, settleAuxiliaryCost } from "../lib/auxiliary-costs";
import { exportAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence-export";

let dir: string, bundle: string, pin: string, json: string;
const exec = promisify(execFile);
const script = "verify-auxiliary-cost-evidence.py";
let node: Awaited<ReturnType<typeof buildDetachedVerifier>>;
let python: string;

// Exercise both detached tools on exactly the same files, including SQLite exports.
async function invoke(...args: string[]) {
  const normalize = (s: string) => s.replaceAll("\r\n", "\n");
  const outcome = (run: Promise<{ stdout: string; stderr: string }>) => run.then(
    ({ stdout, stderr }) => ({ code: 0, stdout: normalize(stdout), stderr: normalize(stderr) }),
    ({ code, signal, stdout, stderr }) => {
      expect(signal).toBeNull();
      expect([1, 2]).toContain(code);
      if (code === 2) expect(stderr).toMatch(/^Usage: verify-auxiliary-cost-evidence/);
      return { code, stdout: normalize(stdout), stderr: code === 2 ? "usage" : normalize(stderr) };
    },
  );
  const expected = await outcome(node(...args));
  const actual = await outcome(exec(python, ["-I", "-S", "-B", script, ...args], {
    cwd: join(dir, "python only"), env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot, PATH: "" }, timeout: 10000,
  }));
  expect(actual).toEqual(expected);
  if (expected.code !== 0) throw Object.assign(new Error("Verifier rejected input"), expected);
  return expected;
}

async function retain(name: string, text: string) {
  const file = join(dir, name + ".json"), digest = await sha256Text(text);
  await writeFile(file, text);
  await writeFile(file + ".sha256", digest + "\r\n");
  return { file, pin: file + ".sha256", digest };
}

function component(id: string, sequence: number, amount: number | null) {
  const c = auxiliaryEvidence().components[0];
  c.id = c.reservationEvents[0].objectId = c.settlementEvents[0].objectId = id;
  c.operationRef = c.settlement.operationRef = "operation:" + id;
  c.settlement.billingRef = "bill:" + id;
  c.reservationEvents[0].sequence = sequence;
  c.settlementEvents[0].sequence = sequence + 1;
  if (amount === null) return { ...c, settlement: null, settlementEvents: [] };
  c.settlement.actualMicroUsd = amount;
  return c;
}

function capture(name: string, ...components: ReturnType<typeof component>[]) {
  return retain(name, canonicalControlJson({ ...auxiliaryEvidence(), components }));
}

type Input = { file: string; pin: string };
const compare = (before: Input, after: Input) =>
  invoke(after.file, "t", "i", after.pin, "--previous", before.file, before.pin);
const mismatch = { code: 1, stdout: "", stderr: "Evidence history mismatch\n" };

describe("detached auxiliary evidence CLI",() => {
  beforeAll(async () => {
    dir=await mkdtemp(join(tmpdir(),"odap-aux-cli-"));bundle=join(dir,"bundle.json");pin=join(dir,"pin.sha256");
    json=canonicalControlJson(auxiliaryEvidence()); await writeFile(bundle,json);await writeFile(pin,await sha256Text(json));
    node = await buildDetachedVerifier(dir, "verify-auxiliary-cost-evidence");
    const runtime = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
    python = (await exec(runtime, ["-I", "-S", "-c", "import sys; print(sys.executable)"])).stdout.trim();
    await exec(process.execPath, [resolve("scripts/build-evidence-verifier.mjs")], { cwd: dir });
    await mkdir(join(dir, "python only"));
    await copyFile(join(dir, "dist/evidence-verifier", script), join(dir, "python only", script));
  },30000);
  afterAll(async () => {await rm(dir,{recursive:true,force:true});});
  it("runs outside the checkout with an explicit pin and limited claims",async () => {
    const result=await invoke(bundle,"t","i",pin);expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({consistent:true,issuerAuthenticated:false,completeWorkflowCost:false,settledActualMicroUsd:"12"});
    expect(JSON.parse(result.stdout)).not.toHaveProperty("history");
  });
  it("explains unknown holds without disclosing identifiers or changing the report", async () => {
    const held = await capture("reserved", component("private-tool", 1, null));
    const args = [held.file, "t", "i", held.pin, "--previous", held.file, held.pin];
    const result = await invoke("--explain", ...args);
    expect(result.stdout).toEqual((await invoke(...args)).stdout);
    expect(result.stderr).toContain("0 settled, 1 pending.");
    expect(result.stderr).toContain("History: unchanged.");
    expect(result.stderr).not.toMatch(/private-tool|owner|sha256|reserved.json/);
  });
  it("accepts year zero and enforces the UTF-16 identity limit", async () => {
    const data = auxiliaryEvidence(), c = data.components[0];
    c.reservedAt = c.reservationEvents[0].recordedAt = "0000-02-29T00:00:00.000Z";
    data.intent.principalId = "\u{1f4bb}".repeat(512);
    const valid = await retain("boundary", canonicalControlJson(data));
    expect(JSON.parse((await invoke(valid.file, "t", "i", valid.pin)).stdout).consistent).toBe(true);
    data.intent.principalId += "x";
    const invalid = await retain("overflow", canonicalControlJson(data));
    await expect(invoke(invalid.file, "t", "i", invalid.pin)).rejects.toMatchObject({ code: 1, stdout: "" });
  });
  it.each([
    ["duplicate key", json => json.replace('"kind":"model"', '"kind":"model","kind":"model"')],
    ["amount as boolean", json => json.replace('"actualMicroUsd":12', '"actualMicroUsd":true')],
    ["unsafe integer", json => json.replace('"actualMicroUsd":12', '"actualMicroUsd":9007199254740992')],
    ["negative zero", json => json.replace('"actualMicroUsd":12', '"actualMicroUsd":-0')],
    ["extra field", json => json.replace('"sequence":1', '"sequence":1,"unknown":1')],
    ["reused sequence", json => json.replace('"sequence":2', '"sequence":1')],
    ["orphan audit", json => json.replace('"objectId":"model-1"', '"objectId":"tool-1"')],
    ["invalid UTC", json => json.replaceAll("00:00:00.000Z", "24:00:00.000Z")],
    ["trailing newline", json => json + "\n"],
  ] satisfies [string, (json: string) => string][])("rejects pinned %s", async (_name, mutate) => {
    const raw = mutate(json);
    expect(raw).not.toBe(json);
    const invalid = await retain("invalid", raw);
    await expect(invoke("--explain", invalid.file, "t", "i", invalid.pin)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: "Unreadable or invalid evidence input\n",
    });
  });
  it("reconciles late zero charges and newly recorded tools across real SQLite exports", async () => {
    const file = join(dir, "cost.db");
    await jobSqlite(file, "setup");
    const owner = { db: jobTransactionalDatabase(() => file), tenantId: "t", principalId: "owner" };
    const save = async (name: string) => {
      const result = await exportAuxiliaryCostEvidence(owner, "i");
      if (!result) throw new Error("Missing test export");
      return retain(name, result.json);
    };
    const empty = await save("empty");
    await reserveAuxiliaryCost(owner, reservation);
    const held = await save("held");
    expect(JSON.parse((await compare(empty, held)).stdout)).toMatchObject({ history: "extended",
      addedComponents: { recorded: 1, settled: 0, settledActualMicroUsd: "0" }, pendingReservedMicroUsd: "30" });
    const before = await readFile(held.file);
    const tool = { ...reservation, id: "a-tool", kind: "tool" as const, operationRef: "fixture:tool" };
    await reserveAuxiliaryCost(owner, tool);
    await settleAuxiliaryCost(owner, tool.id, { ...bill, operationRef: tool.operationRef, reference: "fixture:tool-bill" });
    await settleAuxiliaryCost(owner, reservation.id, { ...bill, actualMicroUsd: 0 });
    const complete = await save("complete");
    const result = await compare(held, complete);
    expect(JSON.parse(result.stdout)).toMatchObject({ history: "extended", previousDigest: held.digest,
      digest: complete.digest, settledActualMicroUsd: "12", pendingComponents: 0, completeWorkflowCost: false,
      issuerAuthenticated: false, lateSettlements: { components: 1, actualMicroUsd: "0" },
      addedComponents: { recorded: 1, settled: 1, settledActualMicroUsd: "12" } });
    expect(result.stdout).not.toMatch(/fixture:|model-1|a-tool|owner/);
    expect(await readFile(held.file)).toEqual(before);
    await expect(compare(complete, held)).rejects.toMatchObject(mismatch);
    const repeated = await save("unchanged");
    expect(JSON.parse((await compare(complete, repeated)).stdout)).toMatchObject({ history: "unchanged",
      lateSettlements: { components: 0, actualMicroUsd: "0" }, addedComponents: { recorded: 0, settled: 0 } });
  }, 30000);
  it("sums late charges exactly across audit gaps without recounting earlier bills", async () => {
    const old = component("old", 10, 5);
    const prior = await capture("pending", component("a", 1, null), component("b", 2, null), old);
    const a = component("a", 1, Number.MAX_SAFE_INTEGER), b = component("b", 2, 2);
    a.settlementEvents[0].sequence = 150;
    b.settlementEvents[0].sequence = 50;
    const later = await capture("charged", a, b, component("new", 60, null), old);
    expect(JSON.parse((await compare(prior, later)).stdout)).toMatchObject({ history: "extended",
      lateSettlements: { components: 2, actualMicroUsd: "9007199254740993" },
      addedComponents: { recorded: 1, settled: 0 }, settledActualMicroUsd: "9007199254740998",
      pendingComponents: 1, pendingReservedMicroUsd: "30" });
  });
  it.each(["budget", "operation", "reservation", "bill", "audit", "reopened", "dropped"])(
    "rejects a separately pinned rewrite of %s even when both exports verify", async change => {
      const next = auxiliaryEvidence(), c = next.components[0];
      if (change === "budget") next.intent.budgetId = "other";
      if (change === "operation") c.operationDigest = "sha256:" + "c".repeat(64);
      if (change === "reservation") c.upperBoundMicroUsd++;
      if (change === "bill") c.settlement.billingRef = "fixture:rewritten";
      if (change === "audit") c.settlementEvents[0].sequence++;
      if (change === "dropped") next.components = [];
      const data = change === "reopened" ? { ...next, components: [{ ...c, settlement: null, settlementEvents: [] }] } : next;
      const current = await retain(change, canonicalControlJson(data));
      expect(JSON.parse((await invoke(current.file, "t", "i", current.pin)).stdout).consistent).toBe(true);
      await expect(compare({ file: bundle, pin }, current)).rejects.toMatchObject(mismatch);
    });
  it("rejects backfilled events and changed pending holds even when a valid bill appears", async () => {
    const old = component("b", 10, 3);
    const prior = await capture("earlier", component("a", 1, null), old);
    const late = component("a", 1, 20);
    const changed = component("a", 1, 20);
    changed.upperBoundMicroUsd++;
    changed.settlementEvents[0].sequence = 12;
    const backdated = component("c", 13, null);
    backdated.reservedAt = backdated.reservationEvents[0].recordedAt = "2026-11-06T23:59:59.999Z";
    for (const entries of [[late, old], [changed, old], [component("a", 1, null), old, component("c", 5, 0)],
      [component("a", 1, null), old, backdated]]) {
      const current = await capture("backfill", ...entries);
      expect(JSON.parse((await invoke(current.file, "t", "i", current.pin)).stdout).consistent).toBe(true);
      await expect(compare(prior, current)).rejects.toMatchObject(mismatch);
    }
  });
  it("requires both scoped snapshots and pins before reporting history", async () => {
    const other = auxiliaryEvidence();
    other.intent.intentId = "private-intent";
    const foreign = await retain("private-foreign", canonicalControlJson(other));
    const invalid = await retain("private-invalid", "{");
    const current = { file: bundle, pin };
    await expect(compare(foreign, current)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Evidence scope mismatch\n" });
    for (const [before, after] of [[invalid, current], [current, invalid]]) {
      await expect(compare(before, after)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Unreadable or invalid evidence input\n" });
      await expect(compare({ ...current, pin: before.pin }, { ...current, pin: after.pin }))
        .rejects.toMatchObject({ code: 1, stdout: "", stderr: "Evidence checksum mismatch\n" });
    }
    for (const args of [["--previous", bundle], ["--other", bundle, pin], ["--previous", bundle, " "]])
      await expect(invoke(bundle, "t", "i", pin, ...args)).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it.each([["other","i"],["t","other"]])("rejects scope %s/%s",async (tenant,intent) => {
    await expect(invoke(bundle,tenant,intent,pin)).rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringContaining("scope mismatch")});
  });
  it("does not invent the expected pin or permit extra arguments",async () => {
    for(const args of [[bundle,"t","i"],[bundle,"t","i",pin,"--force"]])
      await expect(invoke(...args)).rejects.toMatchObject({code:2,stdout:""});
  });
  it("rejects consistent tampering against the retained pin",async () => {
    const changed=auxiliaryEvidence();changed.components[0].settlement.actualMicroUsd=13;
    const file=join(dir,"changed.json");await writeFile(file,canonicalControlJson(changed));
    await expect(invoke(file,"t","i",pin)).rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringContaining("checksum mismatch")});
  });
  it.each([Buffer.from([0xff]),Buffer.from("private-fixture-text"),Buffer.from("\ufeff{}"),Buffer.alloc(4*1024*1024+1)])
    ("rejects malformed or oversized input without disclosing its content",async bytes => {
      const file=join(dir,"private-input.json");await writeFile(file,bytes);
      await expect(invoke(file,"t","i",pin)).rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/)});
    });
  it("rejects malformed pins and unreadable paths without echoing private paths",async () => {
    const bad=join(dir,"bad.sha256");await writeFile(bad,"sha256:bad");
    await expect(invoke(bundle,"t","i",bad)).rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringContaining("Invalid pin")});
    await expect(invoke(join(dir,"absent-private.json"),"t","i",pin)).rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/)});
  });
  it.each(["", "\n", "\r\n"])("accepts only an optional single final newline: %j",async suffix => {
    const file=join(dir,"newline.sha256");await writeFile(file,(await sha256Text(json))+suffix);
    expect(JSON.parse((await invoke(bundle,"t","i",file)).stdout)).toMatchObject({consistent:true});
  });
  it.each(["\n\n", "\r\n\r\n", "\t", " ", "\r"])("rejects trailing pin content: %j",async suffix => {
    const file=join(dir,"bad-newline.sha256");await writeFile(file,(await sha256Text(json))+suffix);
    await expect(invoke(bundle,"t","i",file)).rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringContaining("Invalid pin")});
  });
});
