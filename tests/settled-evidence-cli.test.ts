import { copyFile, link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

async function historyRow(id: string, sequence: number, amount: number | null, finalSequence = sequence + 1) {
  const sql = await settlement(id), aux = auxiliaryEvidence();
  Object.assign(aux.intent, sql.intent);
  const c = aux.components[0];
  c.id = c.reservationEvents[0].objectId = c.settlementEvents[0].objectId = "model-" + id;
  c.operationRef = c.settlement.operationRef = "operation:" + id;
  c.settlement.billingRef = "charge:" + id;
  c.reservationEvents[0].sequence = sequence;
  c.settlementEvents[0].sequence = finalSequence;
  c.settlement.actualMicroUsd = amount ?? 0;
  const item = amount === null ? { ...c, settlement: null, settlementEvents: [] } : c;
  return { id, sql, aux: { ...aux, components: [item] } };
}

async function pairedArchive(name: string, ...rows: Awaited<ReturnType<typeof historyRow>>[]) {
  const list = join(dir, name + ".jsonl"), lines = [], paths = [];
  for (const [index, row] of rows.entries()) {
    const sql = canonicalControlJson(row.sql), aux = canonicalControlJson(row.aux);
    const file = list + "." + index;
    await writeFile(file, sql);
    await writeFile(file + ".aux", aux);
    paths.push({ id: row.id, sql: file, aux: file + ".aux" });
    lines.push(JSON.stringify([row.id, await sha256Text(sql), null, await sha256Text(aux)]));
  }
  const text = lines.join("\r\n") + "\r\n", digest = await sha256Text(text);
  await writeFile(list, text);
  await writeFile(list + ".sha256", digest + "\n");
  return { list, pin: list + ".sha256", digest, paths };
}

type Archive = Awaited<ReturnType<typeof pairedArchive>>;
const paired = (a: Archive) => invoke("--paired-inventory", a.pin, a.list, "t", ...a.paths.flatMap(p => [p.sql, p.aux]));
const historyArgs = (before: Archive, after: Archive) => ["--paired-history", after.pin, after.list,
  before.pin, before.list, "t", ...after.paths.flatMap(p => [p.sql, p.aux, before.paths.find(old => old.id === p.id)?.aux ?? p.aux])];
const growthArgs = (before: Archive, after: Archive) => ["--paired-growth", after.pin, after.list,
  before.pin, before.list, "t", ...after.paths.flatMap(p => [p.sql, p.aux, before.paths.find(old => old.id === p.id)?.aux ?? "-"])];
const mismatch = { code: 1, stdout: "", stderr: "Evidence history mismatch\n" };

async function sqlArchive(name: string, ...rows: Awaited<ReturnType<typeof settlement>>[]) {
  const list = join(dir, name + ".jsonl"), pin = list + ".sha256";
  const files: string[] = [], lines: string[] = [];
  for (const row of rows) {
    const text = canonicalControlJson(row), path = list + "." + files.length;
    await writeFile(path, text);
    files.push(path);
    lines.push(JSON.stringify([row.intent.intentId, await sha256Text(text), null]));
  }
  const manifest = lines.join("\r\n") + "\r\n", digest = await sha256Text(manifest);
  await writeFile(list, manifest);
  await writeFile(pin, digest + "\n");
  return { list, pin, digest, files };
}

type SqlArchive = Awaited<ReturnType<typeof sqlArchive>>;
const sqlHistory = (before: SqlArchive, after: SqlArchive) =>
  invoke("--sql-history", after.pin, after.list, before.pin, before.list, "t", ...after.files);

async function batchIndex(name: string, ...parts: (SqlArchive | Archive)[]) {
  const index = join(dir, name + ".index");
  const bytes = parts.map(p => p.digest).join("\r\n") + "\r\n";
  const digest = await sha256Text(bytes);
  await writeFile(index, bytes);
  await writeFile(index + ".pin", digest);
  return { digest, args: [index + ".pin", index], lists: parts.map(p => p.list) };
}

async function stage(parts: (SqlArchive | Archive)[], previous: Archive[] = []) {
  const folder = await mkdtemp(join(dir, "private-"));
  const prior = previous.flatMap(p => p.paths);
  let n = 0;
  for (const part of parts) {
    if ("files" in part) {
      for (const file of part.files) await copyFile(file, join(folder, ++n + ".sql.json"));
    } else {
      for (const row of part.paths) {
        await copyFile(row.sql, join(folder, ++n + ".sql.json"));
        await copyFile(row.aux, join(folder, n + ".aux.json"));
        const old = prior.find(p => p.id === row.id);
        if (old) await copyFile(old.aux, join(folder, n + ".previous.json"));
      }
    }
  }
  return folder;
}

describe("detached file verifier", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "odap-detached-"));
    invoke = await buildDetachedVerifier(dir);
  }, 30_000);
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  it("separates newly listed SQL from late charges in a reordered paired history", async () => {
    const before = await pairedArchive("growth-old", await historyRow("old", 1, null));
    const after = await pairedArchive("growth-new", await historyRow("new", 2, 5), await historyRow("pending", 4, null),
      await historyRow("old", 1, 0, 5));
    await expect(invoke(...historyArgs(before, after))).rejects.toMatchObject(mismatch);
    const args = growthArgs(before, after);
    const result = await invoke(...args);
    expect(JSON.parse(result.stdout)).toMatchObject({ verified: 3, history: "extended", extendedIntents: 1,
      growth: { retained: 1, added: { count: 2, outcomes: { cancelled: 2 }, totalMicroUsd: "0" } },
      lateSettlements: { components: 1, actualMicroUsd: "0" },
      addedComponents: { recorded: 2, settled: 1, settledActualMicroUsd: "5" },
      auxiliary: { pendingComponents: 1, pendingReservedMicroUsd: "30" }, archiveCompletenessVerified: false });
    for (const index of [8, 14]) {
      const wrong = [...args];
      wrong[index] = index === 8 ? before.paths[0].aux : "-";
      await expect(invoke(...wrong)).rejects.toMatchObject(mismatch);
    }
    await expect(invoke("--diagnose-transfers", ...args)).rejects.toMatchObject({ code: 2, stdout: "" });
  });

  it("accepts indexed growth with no new auxiliary events and no previous file for additions", async () => {
    const a = await historyRow("a", 1, 0), b = await historyRow("b", 3, 0);
    b.aux.components = [];
    const before = await pairedArchive("one-old", a);
    const parts = [await pairedArchive("new-empty", b), await pairedArchive("retained", a)];
    const index = await batchIndex("growth-index", ...parts), folder = await stage(parts, [before]);
    const result = await invoke("--paired-growth", ...index.args, before.pin, before.list, "t",
      "--batches", ...index.lists, "--bundles", folder);
    expect(JSON.parse(result.stdout)).toMatchObject({ verified: 2, history: "extended", extendedIntents: 0,
      growth: { retained: 1, added: { count: 1 } }, addedComponents: { recorded: 0 } });
  });

  it.each(["time", "sequence", "bill", "dropped", "repinned"])("rejects paired growth with a %s conflict", async field => {
    const a = await historyRow("a", 10, 0), b = await historyRow("b", field === "sequence" ? 8 : 12, 1);
    const old = a.aux.components[0];
    if (field === "time") old.settlement!.recordedAt = old.settlementEvents[0].recordedAt = "2026-11-08T00:00:00.000Z";
    if (field === "bill") b.aux.components[0].settlement!.billingRef = old.settlement!.billingRef;
    const before = await pairedArchive("conflict-old", a);
    if (field === "repinned") a.sql.bill.reference = "changed";
    const after = await pairedArchive("conflict-new", b, ...(field === "dropped" ? [] : [a]));
    if (field !== "bill") await paired(after);
    await expect(invoke(...growthArgs(before, after))).rejects.toMatchObject(field === "bill" ? { code: 1, stdout: "" } : mismatch);
  });

  it("verifies 101 detached receipts and locates a missing transfer across the batch boundary", async () => {
    const rows = await Promise.all(Array.from({ length: 101 }, (_, i) => settlement("row" + i)));
    const parts = [await sqlArchive("hundred", ...rows.slice(0, 100)), await sqlArchive("last", rows[100])];
    const index = await batchIndex("all", ...parts), folder = await stage(parts);
    const args = ["--pinned-inventory", ...index.args, "t", "--batches", ...index.lists, "--bundles", folder];
    const result = await invoke(...args);
    expect(result.stdout).not.toMatch(/private-|row100/);
    expect(JSON.parse(result.stdout)).toMatchObject({ verified: 101, inventoryDigest: index.digest,
      batches: [{ firstLine: 1, listed: 100 }, { firstLine: 101, listed: 1 }], archiveCompletenessVerified: false });
    await rm(join(folder, "101.sql.json"));
    await expect(invoke("--diagnose-transfers", ...args)).rejects.toMatchObject({ code: 1, stdout: "",
      stderr: JSON.stringify({ error: "transfer_mismatch", sqlLines: [101], auxiliaryLines: [] }) + "\n" });
  }, 30000);

  it("checks a flat SQL baseline against reordered indexed additions and the reverse layout", async () => {
    const a = await settlement("first"), b = await settlement("second");
    const parts = [await sqlArchive("second", b), await sqlArchive("first", a)];
    const index = await batchIndex("closing", ...parts), old = parts[1], folder = await stage(parts);
    const flat = await sqlArchive("flat", b, a), earlier = await batchIndex("opening", old);
    for (const [args, digest] of [
      [[...index.args, old.pin, old.list, "t", "--batches", ...index.lists], old.digest],
      [[flat.pin, flat.list, ...earlier.args, "t", "--earlier-batches", ...earlier.lists], earlier.digest]
    ] as const) {
      const result = await invoke("--sql-history", ...args, "--bundles", folder);
      expect(JSON.parse(result.stdout)).toMatchObject({ verified: 2,
        continuity: { previousInventoryDigest: digest, retained: 1, added: { count: 1 } } });
    }
  });

  it("matches indexed paired history by intent across reordered batches and checks earlier bytes", async () => {
    const a = await historyRow("a", 1, null), b = await historyRow("b", 2, 5);
    const before = [await pairedArchive("before1", a), await pairedArchive("before2", b)];
    const after = [await pairedArchive("after1", b), await pairedArchive("after2", await historyRow("a", 1, 8, 4))];
    const old = await batchIndex("before", ...before), now = await batchIndex("after", ...after);
    const folder = await stage(after, before);
    const args = ["--paired-history", ...now.args, ...old.args, "t", "--batches", ...now.lists,
      "--earlier-batches", ...old.lists, "--bundles", folder];
    expect(JSON.parse((await invoke(...args)).stdout)).toMatchObject({ verified: 2, extendedIntents: 1,
      previousInventoryDigest: old.digest, inventoryDigest: now.digest, lateSettlements: { components: 1, actualMicroUsd: "8" } });
    await copyFile(after[1].paths[0].aux, join(folder, "2.previous.json"));
    await expect(invoke(...args)).rejects.toMatchObject({ code: 1, stdout: "" });
    await writeFile(join(folder, "2.aux.json"), "truncated");
    await expect(invoke("--diagnose-transfers", "--paired-inventory", ...now.args, "t", "--batches", ...now.lists,
      "--bundles", folder)).rejects.toMatchObject({ code: 1, stdout: "",
      stderr: JSON.stringify({ error: "transfer_mismatch", sqlLines: [], auxiliaryLines: [2] }) + "\n" });
  });

  it("checks the whole pinned index before diagnosing transfers and rejects linked numbered files", async () => {
    const a = await sqlArchive("a", await settlement("a")), b = await sqlArchive("b", await settlement("b"));
    const index = await batchIndex("ab", a, b), folder = await stage([a]);
    const scan = (...lists: string[]) => invoke("--diagnose-transfers", "--pinned-inventory", ...index.args,
      "t", "--batches", ...lists, "--bundles", folder);
    await link(b.files[0], join(folder, "2.sql.json"));
    await expect(scan(a.list, b.list)).rejects.toMatchObject({ code: 1, stdout: "",
      stderr: JSON.stringify({ error: "transfer_mismatch", sqlLines: [2], auxiliaryLines: [] }) + "\n" });
    for (const paths of [[a.list], [b.list, a.list], [a.list, a.list]]) {
      await expect(scan(...paths)).rejects.toMatchObject({ code: 1, stdout: "",
        stderr: expect.not.stringMatching(/transfer_mismatch|private-/) });
    }
  });

  it.each(["bill", "sequence"])("rejects cross-batch %s reuse after clean transfers", async field => {
    const a = await historyRow("a", 1, 0), b = await historyRow("b", field === "sequence" ? 1 : 3, 0);
    if (field === "bill") b.sql.bill.reference = a.sql.bill.reference;
    const parts = [await pairedArchive("pair1", a), await pairedArchive("pair2", b)];
    for (const part of parts) expect(JSON.parse((await paired(part)).stdout).verified).toBe(1);
    const index = await batchIndex("pairs", ...parts);
    await expect(invoke("--diagnose-transfers", "--paired-inventory", ...index.args, "t", "--batches",
      ...index.lists, "--bundles", await stage(parts))).rejects.toMatchObject({ code: 1, stdout: "",
      stderr: "Unreadable or invalid evidence input\n" });
  });

  it("requires pinned batches and a single explicit bundle directory", async () => {
    const tail = ["--batches", "list", "--bundles", "folder"];
    const usage = { code: 2, stdout: "", stderr: expect.stringContaining("Usage:") };
    await expect(invoke("--inventory", "index", "t", ...tail)).rejects.toMatchObject(usage);
    for (const args of [tail.slice(0, 2), tail.slice(2), ["--batches", ...tail.slice(2)], [...tail, "extra"],
      ["--earlier-batches", "old", ...tail.slice(2)], ["--batches", ...Array(11).fill("part"), ...tail.slice(2)]]) {
      await expect(invoke("--pinned-inventory", "pin", "index", "t", ...args)).rejects.toMatchObject(usage);
    }
  });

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

  it("retains reordered SQL records and counts additions with exact costs", async () => {
    const a = await settlement("private-a"), b = await settlement("private-b");
    const c = await settlement("private-c"), d = await settlement("private-d");
    a.bill.actualMicroUsd = a.settlement.actualMicroUsd = 5;
    c.bill.actualMicroUsd = c.settlement.actualMicroUsd = Number.MAX_SAFE_INTEGER;
    c.final.outcome = c.observation.outcome = "failed";
    d.bill.actualMicroUsd = d.settlement.actualMicroUsd = 2;
    d.final.outcome = d.observation.outcome = "succeeded";
    const before = await sqlArchive("original", a, b), reorder = await sqlArchive("swapped", b, a);
    const after = await sqlArchive("larger", d, b, c, a);
    const result = await sqlHistory(before, after);
    expect(result.stdout).not.toMatch(/private-|bill:|contract:|reservation:|intentId/);
    expect(JSON.parse(result.stdout)).toMatchObject({ inventoryDigest: after.digest, verified: 4,
      totalMicroUsd: "9007199254740998", issuerAuthenticated: false, archiveCompletenessVerified: false,
      outcomes: { succeeded: 1, failed: 1, cancelled: 2 }, continuity: { previousInventoryDigest: before.digest,
        retained: 2, added: { count: 2, totalMicroUsd: "9007199254740993", outcomes: { succeeded: 1, failed: 1, cancelled: 0 } } } });
    expect(JSON.parse((await sqlHistory(before, reorder)).stdout).continuity).toMatchObject({
      retained: 2, added: { count: 0, totalMicroUsd: "0", outcomes: { succeeded: 0, failed: 0, cancelled: 0 } } });
    await expect(sqlHistory(after, before)).rejects.toMatchObject(mismatch);
  });

  it.each(["replaced", "omitted", "repinned"])("rejects %s SQL records even in a growing history", async change => {
    const a = await settlement("old-a"), b = await settlement("old-b");
    const before = await sqlArchive("old", a, b);
    if (change === "repinned") b.bill.reference = "changed-reference";
    const rows = change === "omitted" ? [a] : [a, change === "replaced" ? await settlement("replacement") : b];
    const after = await sqlArchive("new", ...rows, await settlement("new-c"), await settlement("new-d"));
    for (const batch of [before, after]) {
      const result = await invoke("--pinned-inventory", batch.pin, batch.list, "t", ...batch.files);
      expect(JSON.parse(result.stdout).verified).toBe(batch.files.length);
    }
    await expect(sqlHistory(before, after)).rejects.toMatchObject(mismatch);
  });

  it("checks both SQL manifests, unchanged audiences and duplicate rows before accepting growth", async () => {
    const a = await settlement("first"), before = await sqlArchive("begin", a);
    const after = await sqlArchive("end", a, await settlement("last"));
    const line = (await readFile(before.list, "utf8")).trimEnd();
    for (const batch of [before, after]) {
      await writeFile(batch.pin, await sha256Text("other"));
      await expect(sqlHistory(before, after)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Inventory checksum mismatch\n" });
      await writeFile(batch.pin, batch.digest);
    }
    const row = JSON.parse(line);
    row[2] = "other-audience";
    for (const text of [JSON.stringify(row), line + "\n" + line]) {
      await writeFile(before.list, text);
      await writeFile(before.pin, await sha256Text(text));
      await expect(sqlHistory(before, after)).rejects.toMatchObject({ code: 1, stdout: "" });
    }
  });

  it("verifies all current SQL files and rejects reuse across old and new rows", async () => {
    const a = await settlement("first"), b = await settlement("last");
    const before = await sqlArchive("start", a), after = await sqlArchive("finish", a, b);
    const invalid = { code: 1, stdout: "" };
    await expect(sqlHistory(before, { ...after, files: [...after.files].reverse() })).rejects.toMatchObject(invalid);
    await expect(sqlHistory(before, { ...after, files: [after.files[0]] })).rejects.toMatchObject(invalid);
    await expect(invoke("--sql-history", after.pin, after.list, before.pin, before.list, "peer", ...after.files))
      .rejects.toMatchObject(invalid);
    await writeFile(after.files[1], "private");
    await expect(sqlHistory(before, after)).rejects.toMatchObject(invalid);
    b.bill.reference = a.bill.reference;
    await expect(sqlHistory(before, await sqlArchive("reuse", a, b))).rejects.toMatchObject(invalid);
  });

  it("bounds SQL history inputs separately from paired histories", async () => {
    const start = ["--sql-history", "now-pin", "now", "old-pin", "old", "t"];
    for (const files of [[], Array(101).fill("file"), [""]]) {
      await expect(invoke(...start, ...files)).rejects.toMatchObject({ code: 2, stdout: "" });
    }
    await expect(invoke("--diagnose-transfers", ...start, "file")).rejects.toMatchObject({ code: 2, stdout: "" });
  });

  it("matches reordered paired histories by intent and separates late bills from new components", async () => {
    const a = await historyRow("alpha", 1, null), b = await historyRow("beta", 2, null);
    const c = await historyRow("gamma", 3, 5), empty = await historyRow("delta", 5, 7);
    empty.aux.components = [];
    const before = await pairedArchive("older", a, b, c, empty);
    const reordered = await pairedArchive("reordered", empty, c, b, a);
    expect(JSON.parse((await invoke(...historyArgs(before, reordered))).stdout)).toMatchObject({
      history: "unchanged", extendedIntents: 0, previousInventoryDigest: before.digest, inventoryDigest: reordered.digest
    });
    const after = await pairedArchive("newer", await historyRow("beta", 2, 2, 9), c,
      await historyRow("delta", 5, 7), await historyRow("alpha", 1, Number.MAX_SAFE_INTEGER, 8));
    const current = JSON.parse((await paired(after)).stdout);
    const result = await invoke(...historyArgs(before, after));
    expect(JSON.parse(result.stdout)).toEqual({ ...current, previousInventoryDigest: before.digest,
      history: "extended", extendedIntents: 3,
      lateSettlements: { components: 2, actualMicroUsd: "9007199254740993" },
      addedComponents: { recorded: 1, settled: 1, settledActualMicroUsd: "7" } });
    expect(current.auxiliary.settledActualMicroUsd).toBe("9007199254741005");
    expect(result.stdout).not.toMatch(/alpha|beta|gamma|delta|charge:|operation:/);
    await expect(invoke(...historyArgs(after, before))).rejects.toMatchObject(mismatch);
  });

  it.each(["SQL", "auxiliary", "budget", "substitution", "missing", "extra"])(
    "rejects a paired history %s change between independently valid sets", async change => {
      const a = await historyRow("a", 1, 4), b = await historyRow("b", 3, 5);
      a.sql.bill.actualMicroUsd = a.sql.settlement.actualMicroUsd = 6;
      const prior = await pairedArchive("earlier", a, b);
      if (change === "SQL") {
        a.sql.bill.actualMicroUsd = a.sql.settlement.actualMicroUsd = 0;
        b.sql.bill.actualMicroUsd = b.sql.settlement.actualMicroUsd = 6;
      }
      if (change === "auxiliary") {
        a.aux.components[0].settlement!.actualMicroUsd = 5;
        b.aux.components[0].settlement!.actualMicroUsd = 4;
      }
      if (change === "budget") b.aux.intent.budgetId = "other";
      const extra = await historyRow("c", 5, 1);
      const rows = change === "missing" ? [a] : change === "extra" ? [a, b, extra] :
        change === "substitution" ? [a, extra] : [a, b];
      const current = await pairedArchive("later", ...rows);
      for (const file of [prior, current]) expect(JSON.parse((await paired(file)).stdout).verified).toBe(file.paths.length);
      await expect(invoke(...historyArgs(prior, current))).rejects.toMatchObject(mismatch);
    });

  it.each(["sequence", "time"])("rejects backfills below another intent's previous %s", async field => {
    const b = await historyRow("b", 10, 0);
    if (field === "time") {
      const component = b.aux.components[0];
      component.settlement!.recordedAt = component.settlementEvents[0].recordedAt = "2026-11-08T00:00:00.000Z";
    }
    const prior = await pairedArchive("prior", await historyRow("a", 1, null), b);
    const late = await historyRow("a", 1, 0, field === "sequence" ? 9 : 20);
    for (const rows of [[late, b], [b, late]]) {
      const current = await pairedArchive("backfill", ...rows);
      expect(JSON.parse((await paired(current)).stdout).verified).toBe(2);
      await expect(invoke(...historyArgs(prior, current))).rejects.toMatchObject(mismatch);
    }
  });

  it("checks both inventory pins and every historical file before printing totals", async () => {
    const a = await historyRow("private-a", 1, 2), b = await historyRow("private-b", 3, null);
    const before = await pairedArchive("prior-pins", a, b);
    const after = await pairedArchive("later-pins", a, await historyRow("private-b", 3, 1));
    const args = historyArgs(before, after);
    for (const index of [1, 3]) {
      const wrong = [...args];
      wrong[index] = index === 1 ? before.pin : after.pin;
      await expect(invoke(...wrong)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Inventory checksum mismatch\n" });
    }
    await expect(invoke(...args.slice(0, -1), before.paths[0].aux))
      .rejects.toMatchObject({ code: 1, stdout: "", stderr: "Evidence scope mismatch\n" });
    await expect(invoke(...args.slice(0, -1), after.paths[1].aux))
      .rejects.toMatchObject({ code: 1, stdout: "", stderr: "Evidence checksum mismatch\n" });
    await rm(before.paths[1].aux);
    await expect(invoke(...args)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Unreadable or invalid evidence input\n" });
  });

  it("rejects changed audiences and duplicate earlier rows even with matching inventory pins", async () => {
    const a = await historyRow("a", 1, 1), b = await historyRow("b", 3, 2);
    const before = await pairedArchive("old-audience", a, b);
    const after = await pairedArchive("new-audience", b, a);
    const [first, second] = (await readFile(before.list, "utf8")).trimEnd().split("\r\n");
    const row = JSON.parse(first);
    row[2] = "private-audience";
    for (const [line, stderr] of [[JSON.stringify(row), "Evidence history mismatch\n"],
      [second, "Unreadable or invalid evidence input\n"]]) {
      const text = line + "\n" + second;
      await writeFile(before.list, text);
      await writeFile(before.pin, await sha256Text(text));
      await expect(invoke(...historyArgs(before, after))).rejects.toMatchObject({ code: 1, stdout: "", stderr });
    }
  });

  it("requires complete triples for a bounded paired history", async () => {
    const start = ["--paired-history", "p", "c", "q", "b", "t"];
    for (const n of [0, 1, 2, 4, 303])
      await expect(invoke(...start, ...Array(n).fill("f"))).rejects.toMatchObject({ code: 2, stdout: "" });
    await expect(invoke("--diagnose-transfers", ...start, "f", "g", "h")).rejects.toMatchObject({ code: 2, stdout: "" });
  });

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
    const old = list + ".previous", oldPin = retained + ".previous", oldAux = auxPath + ".previous";
    for (const [src, dest] of [[list, old], [retained, oldPin], [auxPath, oldAux]]) await writeFile(dest, await readFile(src));
    await settleAuxiliaryCost(owner, reservation.id, bill);
    const late = await capture();
    await expect(invoke("--diagnose-transfers", "--paired-inventory", retained, list, "t", sqlPath, auxPath))
      .rejects.toMatchObject({ code: 1, stdout: "",
        stderr: '{"error":"transfer_mismatch","sqlLines":[],"auxiliaryLines":[1]}\n' });
    await expect(run()).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Evidence checksum mismatch\n" });
    await pinList(["i", sql.digest, null, late]);
    const compared = await invoke("--paired-history", retained, list, oldPin, old, "t", sqlPath, auxPath, oldAux);
    expect(JSON.parse(compared.stdout)).toMatchObject({ history: "extended", extendedIntents: 1,
      lateSettlements: { components: 1, actualMicroUsd: "12" }, sqlActualMicroUsd: "0" });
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
