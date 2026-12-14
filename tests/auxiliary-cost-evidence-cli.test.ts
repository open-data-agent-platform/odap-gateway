import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { auxiliaryEvidence } from "./fixtures/auxiliary-evidence";
import { bill, reservation } from "./fixtures/auxiliary-cost-cases";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";
import { reserveAuxiliaryCost, settleAuxiliaryCost } from "../lib/auxiliary-costs";
import { exportAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence-export";

let dir: string, bundle: string, pin: string, json: string;
let invoke: Awaited<ReturnType<typeof buildDetachedVerifier>>;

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
    invoke=await buildDetachedVerifier(dir,"verify-auxiliary-cost-evidence");
  },30000);
  afterAll(async () => {await rm(dir,{recursive:true,force:true});});
  it("runs outside the checkout with an explicit pin and limited claims",async () => {
    const result=await invoke(bundle,"t","i",pin);expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({consistent:true,issuerAuthenticated:false,completeWorkflowCost:false,settledActualMicroUsd:"12"});
    expect(JSON.parse(result.stdout)).not.toHaveProperty("history");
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
