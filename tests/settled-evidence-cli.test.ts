import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { intentJobIdentity } from "../lib/bigquery-job-identity";

const bundle = resolve("tests/fixtures/settled-job.json");
const pin = resolve("tests/pins/settled-job.sha256");
let dir: string;

let invoke: Awaited<ReturnType<typeof buildDetachedVerifier>>;

describe("detached file verifier", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "odap-detached-"));
    invoke = await buildDetachedVerifier(dir);
  }, 30_000);
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  it("checks an ordered inventory with exact totals and no partial success", async () => {
    const list = join(dir, "inventory.jsonl"), paths: string[] = [], lines: string[] = [];
    for (const intentId of ["one", "two"]) {
      const data = JSON.parse(await readFile(bundle, "utf8"));
      for (const row of [data.intent, data.job, data.pending, data.observation, data.final, data.bill, data.settlement])
        row.intentId = intentId;
      const identity = await intentJobIdentity({ tenantId: "t", intentId, projectId: data.job.projectId,
        location: data.job.location, actionDigest: data.contract.actionDigest });
      data.job.jobId = identity.jobReference.jobId;
      data.job.actionTag = identity.labels.odap_action;
      data.pending.id = data.job.pendingReceiptId = "pending_" + data.job.jobId;
      data.final.id = data.bill.receiptId = data.settlement.receiptId = "final_" + data.job.jobId;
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
