import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { intentJobIdentity } from "../lib/bigquery-job-identity";
import { auxiliaryEvidence } from "./fixtures/auxiliary-evidence";
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";
import { bill, reservation } from "./fixtures/auxiliary-cost-cases";
import { reserveAuxiliaryCost, settleAuxiliaryCost } from "../lib/auxiliary-costs";
import { exportAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence-export";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import { prepareIntentJob } from "../lib/bigquery-job-storage";
import { reconcileBigQueryBill } from "../lib/bigquery-billing";

const bundle = resolve("tests/fixtures/settled-job.json");
const pin = resolve("tests/pins/settled-job.sha256");
let dir: string;

let invoke: Awaited<ReturnType<typeof buildDetachedVerifier>>;

async function settlement(intentId: string) {
  const data = JSON.parse(await readFile(bundle, "utf8"));
  for (const row of [data.intent, data.job, data.pending, data.observation, data.final, data.bill, data.settlement])
    row.intentId = intentId;
  data.contract.id = data.intent.contractId = data.pending.contractId = data.final.contractId = "contract:" + intentId;
  data.contract.reservationId = data.intent.reservationId = "reservation:" + intentId;
  data.bill.reference = "bill:" + intentId;
  const identity = await intentJobIdentity({ tenantId: "t", intentId, projectId: data.job.projectId,
    location: data.job.location, actionDigest: data.contract.actionDigest });
  data.job.jobId = identity.jobReference.jobId;
  data.job.actionTag = identity.labels.odap_action;
  data.pending.id = data.job.pendingReceiptId = "pending_" + data.job.jobId;
  data.final.id = data.bill.receiptId = data.settlement.receiptId = "final_" + data.job.jobId;
  return data;
}

describe("detached file verifier", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "odap-detached-"));
    invoke = await buildDetachedVerifier(dir);
  }, 30_000);
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  it("checks an ordered inventory with exact totals and no partial success", async () => {
    const list = join(dir, "inventory.jsonl"), paths: string[] = [], lines: string[] = [];
    for (const intentId of ["one", "two"]) {
      const data = await settlement(intentId);
      data.bill.actualMicroUsd = data.settlement.actualMicroUsd = intentId === "one" ? Number.MAX_SAFE_INTEGER : 2;
      const json = canonicalControlJson(data), path = join(dir, intentId + ".json");
      await writeFile(path, json);
      paths.push(path);
      lines.push(JSON.stringify([intentId, await sha256Text(json), null]));
    }
    await writeFile(list, lines.join("\r\n") + "\r\n");
    const check = (...files: string[]) => invoke("--inventory", list, "t", ...files);
    const result = await check(...paths);
    expect(JSON.parse(result.stdout)).toEqual({ scope: "listed-settlements-only", verified: 2,
      outcomes: { cancelled: 2, failed: 0, succeeded: 0 }, totalMicroUsd: "9007199254740993",
      issuerAuthenticated: false, archiveCompletenessVerified: false });
    for (const files of [[paths[0]], [...paths, bundle], [paths[0], paths[0]], [...paths].reverse()])
      await expect(check(...files)).rejects.toMatchObject({ code: 1, stdout: "" });
    const retained = join(dir, "inventory.sha256");
    const inventoryDigest = await sha256Text(await readFile(list, "utf8"));
    await writeFile(retained, inventoryDigest + "\n");
    const restore = (...files: string[]) => invoke("--pinned-inventory", retained, list, "t", ...files);
    expect(JSON.parse((await restore(...paths)).stdout)).toEqual({ ...JSON.parse(result.stdout), inventoryDigest });
    await expect(restore(...[...paths].reverse())).rejects.toMatchObject({ code: 1, stdout: "" });
    for (const [text, files] of [[lines.join("\n") + "\n", paths], [lines[0] + "\r\n", [paths[0]]]] as const) {
      await writeFile(list, text);
      expect(JSON.parse((await check(...files)).stdout).verified).toBe(files.length);
      await expect(restore(...files)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Inventory checksum mismatch\n" });
    }
    await writeFile(retained, "invalid");
    await expect(restore(paths[0])).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Invalid pin\n" });
    await expect(restore()).rejects.toMatchObject({ code: 2, stdout: "" });
    await writeFile(list, [lines[0], lines[0]].join("\n"));
    await expect(check(paths[0], paths[0])).rejects.toMatchObject({ code: 1, stdout: "" });
  });

  it("locates interrupted SQL transfers by line and verifies the entire recovered set", async () => {
    const list = join(dir, "recover.jsonl"), retained = list + ".sha256";
    const paths: string[] = [], lines: string[] = [], originals: string[] = [];
    for (const id of ["private-first", "private-middle", "private-last"]) {
      const text = canonicalControlJson(await settlement(id));
      originals.push(text);
      paths.push(join(dir, id + ".json"));
      lines.push(JSON.stringify([id, await sha256Text(text), null]));
    }
    const inventory = lines.join("\r\n") + "\r\n";
    await writeFile(list, inventory);
    await writeFile(retained, await sha256Text(inventory));
    const check = (tenant = "t") => invoke("--diagnose-transfers", "--pinned-inventory", retained, list, tenant, ...paths);
    await writeFile(paths[0], originals[0].slice(0, -1));
    await writeFile(paths[1], originals[1]);
    const mismatch = (sqlLines: number[]) => ({ code: 1, stdout: "",
      stderr: JSON.stringify({ error: "transfer_mismatch", sqlLines, auxiliaryLines: [] }) + "\n" });
    await expect(check()).rejects.toMatchObject(mismatch([1, 3]));
    expect(await readFile(paths[0], "utf8")).toBe(originals[0].slice(0, -1));
    await writeFile(paths[0], originals[0]);
    await writeFile(paths[2], originals[1]);
    await expect(check()).rejects.toMatchObject(mismatch([3]));
    await writeFile(paths[2], originals[2]);
    const normal = await invoke("--pinned-inventory", retained, list, "t", ...paths);
    expect(await check()).toMatchObject({ stdout: normal.stdout, stderr: "" });
    expect(JSON.parse(normal.stdout).verified).toBe(3);
    await expect(check("other")).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Evidence scope mismatch\n" });
  });

  it("requires a complete pinned manifest before reporting transfer positions", async () => {
    const list = join(dir, "preflight.jsonl"), retained = list + ".sha256";
    const absent = join(dir, "not-downloaded.json");
    const row = JSON.stringify(["one", (await readFile(pin, "utf8")).trim(), null]);
    const check = (...files: string[]) => invoke("--diagnose-transfers", "--pinned-inventory", retained, list, "t", ...files);
    await writeFile(list, row);
    await writeFile(retained, await sha256Text(row + "\n"));
    await expect(check(absent)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Inventory checksum mismatch\n" });
    for (const text of [row, row + "\n" + row, row + "\n[", row + '\n["two","bad",null]']) {
      await writeFile(list, text);
      await writeFile(retained, await sha256Text(text));
      await expect(check(absent, absent)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Unreadable or invalid evidence input\n" });
    }
    for (const args of [["--inventory", list, "t", absent], [bundle, "t", "i", pin], []])
      await expect(invoke("--diagnose-transfers", ...args)).rejects.toMatchObject({ code: 2, stdout: "" });
    await expect(check(...Array(101).fill(absent))).rejects.toMatchObject({ code: 2, stdout: "" });
  });

  it("identifies unreadable SQL and auxiliary transfers independently within the same pair", async () => {
    const list = join(dir, "partial-pairs.jsonl"), retained = list + ".sha256";
    const files = ["sql-a", "cost-a", "sql-b", "cost-b"].map(name => join(dir, name));
    const rows = [];
    for (const id of ["a", "b"]) {
      const sql = await settlement(id), aux = auxiliaryEvidence();
      Object.assign(aux.intent, sql.intent);
      const text = canonicalControlJson(sql);
      if (id === "a") await writeFile(files[0], text);
      rows.push(JSON.stringify([id, await sha256Text(text), null, await sha256Text(canonicalControlJson(aux))]));
    }
    await writeFile(list, rows.join("\n"));
    await writeFile(retained, await sha256Text(rows.join("\n")));
    await writeFile(files[1], new Uint8Array([0xff]));
    await writeFile(files[2], Buffer.alloc(4 * 1024 * 1024 + 1));
    await expect(invoke("--diagnose-transfers", "--paired-inventory", retained, list, "t", ...files))
      .rejects.toMatchObject({ code: 1, stdout: "",
        stderr: '{"error":"transfer_mismatch","sqlLines":[2],"auxiliaryLines":[1,2]}\n' });
  });

  it.each(["bill", "contract", "reservation"])("rejects reused %s across individually pinned settlements", async field => {
    const one = await settlement("one"), two = await settlement("two");
    if (field === "bill") two.bill.reference = one.bill.reference;
    if (field === "contract") two.contract.id = two.intent.contractId = two.pending.contractId = two.final.contractId = one.contract.id;
    if (field === "reservation") two.contract.reservationId = two.intent.reservationId = one.contract.reservationId;
    const list = join(dir, "duplicate.jsonl"), paths = [], lines = [];
    for (const data of [one, two]) {
      const json = canonicalControlJson(data), path = join(dir, data.intent.intentId + ".json");
      await writeFile(path, json);
      paths.push(path);
      lines.push(JSON.stringify([data.intent.intentId, await sha256Text(json), null]));
    }
    await writeFile(list, lines.join("\n"));
    await expect(invoke("--inventory", list, "t", ...paths)).rejects.toMatchObject({ code: 1, stdout: "" });
    await writeFile(list + ".sha256", await sha256Text(lines.join("\n")));
    await expect(invoke("--diagnose-transfers", "--pinned-inventory", list + ".sha256", list, "t", ...paths))
      .rejects.toMatchObject({ code: 1, stdout: "", stderr: "Unreadable or invalid evidence input\n" });
  });

  it("checks paired SQL and auxiliary inventories without merging charge domains", async () => {
    const list = join(dir, "paired.jsonl"), retained = list + ".sha256";
    const sql = await settlement("first"), other = await settlement("next");
    sql.bill.actualMicroUsd = sql.settlement.actualMicroUsd = 17;
    const first = auxiliaryEvidence(), next = auxiliaryEvidence();
    Object.assign(first.intent, sql.intent);
    Object.assign(next.intent, other.intent);
    const component = next.components[0];
    component.kind = "tool";
    component.id = component.reservationEvents[0].objectId = component.settlementEvents[0].objectId = "tool-2";
    component.operationRef = component.settlement.operationRef = "fixture:tool";
    component.settlement.billingRef = "fixture:other";
    component.reservationEvents[0].sequence = 3;
    component.settlementEvents[0].sequence = 4;
    component.settlement.actualMicroUsd = Number.MAX_SAFE_INTEGER;
    const files = ["first", "aux1", "next", "aux2"].map(name => join(dir, name + ".json"));
    const save = async (second: unknown) => {
      const contents = [sql, first, other, second].map(canonicalControlJson);
      const hashes = [];
      for (const [index, json] of contents.entries()) {
        await writeFile(files[index], json);
        hashes.push(await sha256Text(json));
      }
      const text = [["first", hashes[0], null, hashes[1]], ["next", hashes[2], null, hashes[3]]]
        .map(row => JSON.stringify(row)).join("\n");
      await writeFile(list, text);
      await writeFile(retained, await sha256Text(text));
      return await sha256Text(text);
    };
    const run = (...paths: string[]) => invoke("--paired-inventory", retained, list, "t", ...paths);
    const inventoryDigest = await save(next);
    const diagnose = () => invoke("--diagnose-transfers", "--paired-inventory", retained, list, "t", ...files);
    expect((await diagnose()).stdout).toBe((await run(...files)).stdout);
    expect(JSON.parse((await run(...files)).stdout)).toEqual({
      scope: "listed-settlements-and-recorded-components-only", verified: 2, inventoryDigest,
      outcomes: { cancelled: 2, failed: 0, succeeded: 0 }, sqlActualMicroUsd: "17",
      auxiliary: { recordedComponents: 2, settledComponents: 2, pendingComponents: 0,
        intentsWithPendingComponents: 0, settledActualMicroUsd: "9007199254741003", pendingReservedMicroUsd: "0" },
      completeWorkflowCost: false, issuerAuthenticated: false, archiveCompletenessVerified: false
    });
    const pending = { ...next, components: [{ ...component, settlement: null, settlementEvents: [] }] };
    await save(pending);
    expect(JSON.parse((await run(...files)).stdout).auxiliary).toMatchObject({
      settledActualMicroUsd: "12", pendingReservedMicroUsd: "30", intentsWithPendingComponents: 1, pendingComponents: 1
    });
    await expect(run(...files.slice(0, 3))).rejects.toMatchObject({ code: 2, stdout: "" });
    await expect(run(...files.slice(0, 2))).rejects.toMatchObject({ code: 1, stdout: "" });
    await expect(run(files[0], files[3], files[2], files[1])).rejects.toMatchObject({ code: 1, stdout: "" });
    await writeFile(files[3], canonicalControlJson(next));
    await expect(run(...files)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Evidence checksum mismatch\n" });
    await writeFile(retained, inventoryDigest);
    await expect(run(...files)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Inventory checksum mismatch\n" });
    for (const change of [{ contractId: "other" }, { principalId: "different" },
      { actionDigest: "sha256:" + "0".repeat(64) }, { reservationId: "other" }]) {
      await save({ ...next, intent: { ...next.intent, ...change } });
      await expect(run(...files)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Evidence scope mismatch\n" });
    }
    for (const change of [
      { settlement: { ...component.settlement, billingRef: "fixture:bill" } },
      { operationRef: "fixture:model", settlement: { ...component.settlement, operationRef: "fixture:model" } },
      { reservationEvents: [{ ...component.reservationEvents[0], sequence: 1 }] },
      { id: "model-1", reservationEvents: [{ ...component.reservationEvents[0], objectId: "model-1" }],
        settlementEvents: [{ ...component.settlementEvents[0], objectId: "model-1" }] }
    ]) {
      await save({ ...next, components: [{ ...component, ...change }] });
      await expect(run(...files)).rejects.toMatchObject({ code: 1, stdout: "",
        stderr: expect.not.stringMatching(/fixture:|model-1|aux2/) });
    }
  }, 30_000);

  it("verifies paired SQLite exports before and after a late model charge", async () => {
    const db = join(dir, "paired.sqlite");
    await jobSqlite(db, "setup");
    const owner = { db: jobTransactionalDatabase(() => db), tenantId: "t", principalId: "owner" };
    await prepareIntentJob(owner, "i", { BIGQUERY_PROJECT_ID: "demo-project", BIGQUERY_LOCATION: "US" });
    await jobSqlite(db, "run", "INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t','i','owner',1024)");
    await jobSqlite(db, "run", "INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,observed_by,has_bytes) VALUES('t','i','failed','owner',0)");
    await reconcileBigQueryBill(owner, "i", async key => ({ ...key, reference: "fixture:sql",
      status: "final", unit: "micro-USD", amount: 0 }));
    const sql = await exportSettledEvidence(owner, "i");
    if (!sql) throw new Error("Missing SQL export");
    const list = join(dir, "sqlite.jsonl"), retained = list + ".sha256";
    const sqlPath = join(dir, "sql.json"), auxPath = join(dir, "auxiliary.json");
    await writeFile(sqlPath, sql.json);
    const run = () => invoke("--paired-inventory", retained, list, "t", sqlPath, auxPath);
    const pinList = async (row: unknown[]) => {
      const text = JSON.stringify(row) + "\r\n";
      await writeFile(list, text);
      await writeFile(retained, await sha256Text(text));
    };
    const capture = async () => {
      const aux = await exportAuxiliaryCostEvidence(owner, "i");
      if (!aux) throw new Error("Missing auxiliary export");
      await writeFile(auxPath, aux.json);
      return aux.digest;
    };
    const empty = await capture();
    for (const row of [["i", sql.digest, null], ["i", sql.digest, null, null], ["i", sql.digest, "gateway", empty]]) {
      await pinList(row);
      await expect(run()).rejects.toMatchObject({ code: 1, stdout: "" });
    }
    await pinList(["i", sql.digest, null, empty]);
    expect(JSON.parse((await run()).stdout)).toMatchObject({ outcomes: { failed: 1 }, sqlActualMicroUsd: "0",
      auxiliary: { recordedComponents: 0 }, completeWorkflowCost: false });
    await reserveAuxiliaryCost(owner, reservation);
    await pinList(["i", sql.digest, null, await capture()]);
    expect(JSON.parse((await run()).stdout).auxiliary).toMatchObject({ pendingComponents: 1, pendingReservedMicroUsd: "30" });
    await settleAuxiliaryCost(owner, reservation.id, bill);
    const late = await capture();
    await expect(invoke("--diagnose-transfers", "--paired-inventory", retained, list, "t", sqlPath, auxPath))
      .rejects.toMatchObject({ code: 1, stdout: "",
        stderr: '{"error":"transfer_mismatch","sqlLines":[],"auxiliaryLines":[1]}\n' });
    await expect(run()).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Evidence checksum mismatch\n" });
    await pinList(["i", sql.digest, null, late]);
    expect(JSON.parse((await run()).stdout).auxiliary).toMatchObject({
      pendingComponents: 0, pendingReservedMicroUsd: "0", settledActualMicroUsd: "12"
    });
  }, 30_000);

  it("requires an independent scope and digest for every inventory entry", async () => {
    const list = join(dir, "private-list"), digest = (await readFile(pin, "utf8")).trim();
    for (const row of [[], ["i", digest], ["i", digest, "gateway"], ["i", digest, " "],
      ["i", "sha256:" + "0".repeat(64), null], ["wrong", digest, null], ["i", digest, null, null]]) {
      await writeFile(list, JSON.stringify(row));
      await expect(invoke("--inventory", list, "t", bundle)).rejects.toMatchObject({ code: 1, stdout: "",
        stderr: expect.not.stringMatching(/private-list|sha256:/) });
    }
    await writeFile(list, JSON.stringify(["i", digest, null]));
    await expect(invoke("--inventory", list, "other", bundle)).rejects.toMatchObject({ code: 1, stdout: "" });
    for (const count of [0, 101])
      await expect(invoke("--inventory", list, "t", ...Array(count).fill(bundle))).rejects.toMatchObject({ code: 2, stdout: "" });
  });

  it("reads the synthetic file and separate pin outside the checkout", async () => {
    const { stdout, stderr } = await invoke(bundle, "t", "i", pin);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject({ consistent: true, issuerAuthenticated: false,
      outcome: "cancelled", actualMicroUsd: 0, digest: (await readFile(pin, "utf8")).trimEnd() });
  });
  it.each([["other", "i"], ["t", "other"]])("rejects unintended scope %s/%s", async (tenant, intent) => {
    await expect(invoke(bundle, tenant, intent, pin)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("scope mismatch")
    });
  });
  it("rejects consistent changes to both monetary records against the retained pin", async () => {
    const data = JSON.parse(await readFile(bundle, "utf8"));
    data.bill.actualMicroUsd = data.settlement.actualMicroUsd = 12;
    const modified = join(dir, "modified.json");
    await writeFile(modified, JSON.stringify(data));
    await expect(invoke(modified, "t", "i", pin)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("checksum mismatch")
    });
  });
  it.each(["reversed observation", "expired claim"])("rejects %s with a matching pin outside the checkout", async scenario => {
    const data = JSON.parse(await readFile(bundle, "utf8"));
    if (scenario === "reversed observation") data.observation.observedAt = data.pending.recordedAt;
    else data.contract.expiresAt = data.job.claimedAt;
    const json = canonicalControlJson(data), modified = join(dir, scenario + ".json"), matchingPin = modified + ".sha256";
    await writeFile(modified, json);
    await writeFile(matchingPin, await sha256Text(json));
    await expect(invoke(modified, "t", "i", matchingPin)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/)
    });
  });
  it("accepts a historical eligible claim after its contract has expired", async () => {
    const data = JSON.parse(await readFile(bundle, "utf8"));
    data.contract.expiresAt = "2026-01-01T00:00:01.001Z";
    const json = canonicalControlJson(data), modified = join(dir, "historical.json"), matchingPin = modified + ".sha256";
    await writeFile(modified, json);
    await writeFile(matchingPin, await sha256Text(json));
    const result = await invoke(modified, "t", "i", matchingPin);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({ consistent: true, issuerAuthenticated: false });
  });
  it("requires an explicit pin and never supplies its own expected checksum", async () => {
    await expect(invoke(bundle, "t", "i")).rejects.toMatchObject({ code: 2, stdout: "" });
    for (const [label, value, error] of [
      ["malformed", "sha256:short", "Invalid pin"], ["wrong", "sha256:" + "0".repeat(64), "checksum mismatch"]
    ]) {
      const file = join(dir, label);
      await writeFile(file, value);
      await expect(invoke(bundle, "t", "i", file)).rejects.toMatchObject({
        code: 1, stdout: "", stderr: expect.stringContaining(error)
      });
    }
    await expect(invoke(bundle, "t", "i", join(dir, "absent.sha256"))).rejects.toMatchObject({ code: 1, stdout: "" });
  });
  it("never treats a nondelegated bundle as evidence for a named audience", async () => {
    await expect(invoke(bundle, "t", "i", pin, "--audience", "gateway")).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("scope mismatch")
    });
    for (const args of [["--audience"], ["--unknown", "gateway"], ["--audience", " "]]) {
      await expect(invoke(bundle, "t", "i", pin, ...args)).rejects.toMatchObject({ code: 2, stdout: "" });
    }
  });
  it("rejects BOM, invalid UTF-8, oversized and malformed files without echoing private input", async () => {
    const valid = await readFile(bundle);
    const file = join(dir, "private-filename.json");
    for (const bytes of [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid]),
      Buffer.from([0xff]), Buffer.alloc(4 * 1024 * 1024 + 1), Buffer.from('private-fixture-text')]) {
      await writeFile(file, bytes);
      await expect(invoke(file, "t", "i", pin)).rejects.toMatchObject({
        code: 1, stdout: "", stderr: expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/)
      });
    }
  });
});
