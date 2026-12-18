import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { syntheticPostgresEvidenceJson } from "./fixtures/postgresql-evidence";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { postgresEvidenceMaxBytes } from "../lib/postgresql-evidence";

let directory: string, file: string, pin: string, json: string, invoke: Awaited<ReturnType<typeof buildDetachedVerifier>>;
describe("standalone PostgreSQL evidence verifier", () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "odap-pg-verifier-")); file = join(directory, "bundle.json"); pin = join(directory, "pin.sha256");
    json = await syntheticPostgresEvidenceJson(); await writeFile(file, json); await writeFile(pin, await sha256Text(json));
    invoke = await buildDetachedVerifier(directory, "verify-postgresql-evidence");
  }, 30000);
  afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });
  it("compares pinned histories without treating receipt order as chronology", async () => {
    const data = JSON.parse(json);
    const save = async (name: string) => {
      const path = join(directory, name + ".json"), body = canonicalControlJson(data);
      await writeFile(path, body);
      await writeFile(path + ".sha256", await sha256Text(body));
      return [path, path + ".sha256"] as const;
    };
    type Pair = readonly [string, string];
    const compare = (current: Pair, previous: Pair) =>
      invoke(current[0], "tenant-a", "request", "intent", current[1], "--previous", ...previous);
    const mismatch = { code: 1, stdout: "", stderr: expect.stringMatching(/^Evidence history mismatch\r?\n$/) };
    const initial: Pair = [file, pin];
    data.source.roleName = "reader_b";
    const changed = await save("other-role");
    await expect(compare(changed, initial)).rejects.toMatchObject(mismatch);
    data.source.roleName = "reader_a";
    const recordedAt = "2026-01-01T00:00:01.000Z";
    data.observation = { outcome: "succeeded", recordedAt };
    data.receipts.push({ ...data.receipts[0], id: "pg-observed-intent", recordedAt,
      outcome: "succeeded", reason: "postgresql_read_acknowledged" });
    const success = await save("success");
    expect(JSON.parse((await compare(success, initial)).stdout)).toMatchObject({
      history: "extended", previousDigest: await sha256Text(json), authorizationGranted: false });
    data.receipts.reverse();
    expect(JSON.parse((await compare(await save("reordered"), success)).stdout).history).toBe("unchanged");
    await expect(compare(initial, success)).rejects.toMatchObject(mismatch);
    await expect(compare(success, [file, success[1]])).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("checksum mismatch") });
    data.cancellation = { requestedBy: data.claim.principalId, recordedAt };
    data.receipts.push({ ...data.receipts[1], id: "pg-cancel-intent", recordedAt, reason: "postgresql_cancellation_requested" });
    await expect(compare(await save("after-terminal"), success)).rejects.toMatchObject(mismatch);
    data.observation.outcome = "observation-required";
    data.receipts[0].outcome = "pending";
    data.receipts[0].reason = "postgresql_execution_unconfirmed";
    const cancel = data.receipts.pop();
    data.cancellation = null;
    const uncertain = await save("uncertain");
    cancel.recordedAt = data.claim.claimedAt;
    data.cancellation = { requestedBy: data.claim.principalId, recordedAt: cancel.recordedAt };
    data.receipts.push(cancel);
    await expect(compare(await save("backdated"), uncertain)).rejects.toMatchObject(mismatch);
  }, 30000);
  it("requires an explicit capture order and complete pin pair without mixing history modes", async () => {
    const args = ["--response-history", "rest-then-mcp", "rest", pin, "mcp", pin, "47", "tenant-a", "request", "intent"];
    for (const input of [args.slice(0, 1).concat("auto", args.slice(2)), args.filter((_, i) => i !== 5),
      args.map((value, i) => i === 3 ? "" : value), [...args, "--previous", file, pin]]) {
      await expect(invoke(...input)).rejects.toMatchObject({ code: 2, signal: null, stdout: "", stderr: expect.stringMatching(/^Usage:/) });
    }
  });
  it("runs detached with an independently retained checksum", async () => {
    const result = await invoke(file, "tenant-a", "request", "intent", pin);
    expect(result.stderr).toBe(""); expect(JSON.parse(result.stdout)).toMatchObject({ consistent: true,
      issuerAuthenticated: false, providerVerified: false, authorizationGranted: false, monetaryCost: "unpriced" });
  });
  it.each([["peer", "request", "intent"], ["tenant-a", "other", "intent"], ["tenant-a", "request", "other"]])("rejects scope %s/%s/%s", async (...scope) => {
    await expect(invoke(file, ...scope, pin)).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("scope mismatch") });
  });
  it("requires the pin instead of trusting an embedded checksum", async () => {
    await expect(invoke(file, "tenant-a", "request", "intent")).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("rejects changed consistent records against the retained checksum", async () => {
    const data = JSON.parse(json); data.source.connectionDigest = "sha256:" + "b".repeat(64);
    const changed = join(directory, "changed.json"); await writeFile(changed, canonicalControlJson(data));
    await expect(invoke(changed, "tenant-a", "request", "intent", pin)).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("checksum mismatch") });
  });
  it("does not echo malformed data, invalid UTF-8, BOM or oversized files", async () => {
    const bad = join(directory, "private-name.json");
    for (const bytes of [Buffer.from("private-value"), Buffer.from([0xff]), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)]), Buffer.alloc(postgresEvidenceMaxBytes + 1)]) {
      await writeFile(bad, bytes);
      await expect(invoke(bad, "tenant-a", "request", "intent", pin)).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/) });
    }
  });
  it("rejects contradictory content even with its matching checksum", async () => {
    const data = JSON.parse(json); data.receipts[0].outcome = "succeeded";
    const bad = join(directory, "contradiction.json"), text = canonicalControlJson(data);
    await writeFile(bad, text); await writeFile(bad + ".sha256", await sha256Text(text));
    await expect(invoke(bad, "tenant-a", "request", "intent", bad + ".sha256")).rejects.toMatchObject({ code: 1, stdout: "" });
  });
  it("rejects a delayed initial receipt with a matching pin and sanitized diagnostics", async () => {
    const data = JSON.parse(json);
    data.receipts[0].recordedAt = new Date(Date.parse(data.claim.claimedAt) + 1).toISOString();
    const bad = join(directory, "delayed.json"), text = canonicalControlJson(data);
    await writeFile(bad, text); await writeFile(bad + ".sha256", await sha256Text(text));
    await expect(invoke(bad, "tenant-a", "request", "intent", bad + ".sha256")).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/) });
  });
  it("rejects self-approval with a matching pin and sanitized diagnostics", async () => {
    const data = JSON.parse(json);
    data.contract.principalId = data.claim.principalId = data.source.ownerId;
    const bad = join(directory, "self-approved.json"), text = canonicalControlJson(data);
    await writeFile(bad, text); await writeFile(bad + ".sha256", await sha256Text(text));
    await expect(invoke(bad, "tenant-a", "request", "intent", bad + ".sha256")).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/) });
  });
});
