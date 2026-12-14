import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";

describe("detached REST and MCP coverage counts", () => {
  let directory: string, invoke: Awaited<ReturnType<typeof buildDetachedVerifier>>;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "odap-coverage-"));
    invoke = await buildDetachedVerifier(directory, "compare-coverage");
  }, 30000);
  afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });
  const empty = { recordedAttempts: 0, admitted: 0, missingReleaseRefusals: 0, pendingOutcome: 0,
    pendingBilling: 0, attributedSettlements: 0, unattributedSettlements: 0, missingEvidence: 0 };
  const body = (values = {}) => JSON.stringify({ ok: true, coverage: { ...empty, ...values } });
  async function run(rest: string, mcp: string, traffic?: string, strict = false, clients = false) {
    const flags = strict ? ["--require-attribution"] : [];
    const a = join(directory, "rest.json"), b = join(directory, "mcp.json");
    await writeFile(a, rest);
    await writeFile(b, mcp);
    if (traffic !== undefined) {
      const path = join(directory, "traffic.jsonl");
      await writeFile(path, traffic);
      return invoke(a, b, clients ? "--client-traffic" : "--traffic", path, ...flags);
    }
    return invoke(a, b, ...flags);
  }
  const admitted = body({ recordedAttempts: 1, admitted: 1, pendingBilling: 1 });
  const refused = body({ recordedAttempts: 1, missingReleaseRefusals: 1 });
  const digest = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex");
  const header = (a = admitted, b = admitted) => JSON.stringify([digest(a), digest(b)]);
  const row = (kind: string, id = "a") => JSON.stringify([id.repeat(64), kind]);
  const settled = body({ recordedAttempts: 2, admitted: 1, missingReleaseRefusals: 1, attributedSettlements: 1 });
  async function windowCheck(start: string[], end: string[], rows: string[], pins = [...start, ...end], clients = false) {
    const files = await Promise.all([...start, ...end].map(async (text, index) => {
      const path = join(directory, index + ".json");
      await writeFile(path, text);
      return path;
    }));
    const path = join(directory, "window.jsonl");
    await writeFile(path, [JSON.stringify(pins.map(digest)), ...rows].join("\n"));
    return invoke(files[2], files[3], "--baseline", files[0], files[1], clients ? "--client-traffic" : "--traffic", path);
  }
  const clientRow = (id: string, kind: string, client: string) => JSON.stringify([id.repeat(64), kind, client]);
  const two = body({ recordedAttempts: 2, admitted: 2, attributedSettlements: 2 });
  const pair = [clientRow("a", "admitted", "clientA"), clientRow("b", "admitted", "clientB")];
  async function timed(capture: string, rows: unknown[][], baseline = false) {
    const end = join(directory, "end.json"), start = join(directory, "start.json");
    const path = join(directory, "timed.jsonl");
    await writeFile(start, body());
    await writeFile(end, capture);
    const pins = baseline ? [body(), body(), capture, capture] : [capture, capture];
    await writeFile(path, [JSON.stringify(pins.map(digest)), ...rows.map((fields, i) =>
      JSON.stringify([i.toString(16).padStart(64, "0"), ...fields]))].join("\n"));
    return invoke(end, end, ...(baseline ? ["--baseline", start, start] : []), "--timed-traffic", path);
  }
  it("reports timed traffic with inclusive receipt and exclusive control thresholds", async () => {
    const capture = body({ recordedAttempts: 20, admitted: 20, attributedSettlements: 20 });
    const rows = Array.from({ length: 19 }, () => ["admitted", "succeeded", 299, 5000, 2]);
    const result = await timed(capture, [...rows, ["admitted", "failed", 300, 5001, 3]], true);
    expect(result.stdout).not.toContain("0".repeat(64));
    expect(JSON.parse(result.stdout).traffic.timings).toEqual({
      controlMs: { samples: 20, missing: 0, p95: 299, atLeast300: 1 },
      receiptMs: { samples: 20, missing: 0, p95: 5000, over5000: 1 },
      outcomes: { succeeded: 19, failed: 1, cancelled: 0, pending: 0, notAdmitted: 0 },
      maxObservedConcurrency: 3, measurementsVerified: false
    });
  });
  it("keeps missing timings separate from pending and refused traffic", async () => {
    const result = await timed(two, [["admitted", "cancelled", null, null, 1],
      ["admitted", "pending", 0, null, 1], ["otherRefusals", "notAdmitted", 1, null, 1]]).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).traffic).toMatchObject({ requiresReview: true, timings: {
      controlMs: { samples: 2, missing: 1, p95: 1 }, receiptMs: { samples: 0, missing: 1, p95: null },
      outcomes: { cancelled: 1, pending: 1, notAdmitted: 1 }
    } });
  });
  it("rejects inconsistent or invalid timed traffic without a partial report", async () => {
    for (const fields of [["admitted", "pending", 1, 2, 1], ["admitted", "notAdmitted", 1, null, 1],
      ["otherRefusals", "failed", 1, 2, 1], ["admitted", "failed", -1, 0, 1],
      ["admitted", "failed", 1, 0.1, 1], ["admitted", "failed", 1, 0, 0]]) {
      await expect(timed(admitted, [fields])).rejects.toMatchObject({ code: 2, stdout: "" });
    }
  });

  it("separates two client cohorts without treating their labels as proof of independence", async () => {
    const result = await run(two, two, [header(two, two), ...pair].join("\n"), true, true);
    expect(result.stdout).not.toContain("a".repeat(64));
    expect(JSON.parse(result.stdout)).toMatchObject({ policyParityVerified: false, pilotAcceptance: false,
      traffic: { counts: { admitted: 2 }, requiresReview: false, clients: { independenceVerified: false,
        withoutAdmissions: [], clientA: { admitted: 1 }, clientB: { admitted: 1 } } } });
  });
  it("flags a refusal-only client and unassigned observations despite matching totals", async () => {
    const traffic = [header(settled, settled), pair[0], clientRow("b", "missingReleaseRefusals", "clientB"),
      clientRow("c", "otherRefusals", "unknown")].join("\n");
    const result = await run(settled, settled, traffic, true, true).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).traffic).toMatchObject({ requiresReview: true, clients: {
      withoutAdmissions: ["clientB"], clientB: { missingReleaseRefusals: 1 }, unknown: { otherRefusals: 1 } } });
  });
  it("requires review for unknown client traffic even with both clients admitted", async () => {
    const traffic = [header(two, two), ...pair, clientRow("c", "otherRefusals", "unknown")].join("\n");
    const result = await run(two, two, traffic, false, true).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).traffic).toMatchObject({ requiresReview: true, counts: { otherRefusals: 1 },
      clients: { withoutAdmissions: [], unknown: { otherRefusals: 1 } } });
  });
  it("does not credit existing admissions to clients in a later window", async () => {
    const start = [admitted, admitted], end = [two, two];
    const result = await windowCheck(start, end, [pair[0]], undefined, true).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).traffic).toMatchObject({ restDelta: { admitted: 0 },
      clients: { withoutAdmissions: ["clientB"] } });
  });
  it("rejects mixed formats, arbitrary client names and cross-client duplicate observations", async () => {
    for (const bad of [row("admitted", "b"), clientRow("b", "admitted", "private"),
      clientRow("a", "admitted", "clientB"), clientRow("b", "admitted", "constructor")])
      await expect(run(two, two, [header(two, two), pair[0], bad].join("\n"), false, true))
        .rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("counts new attempts, not settlements of existing admissions", async () => {
    const start = [admitted, admitted + "\n"], end = [settled, settled];
    const rows = [row("missingReleaseRefusals")];
    const result = await windowCheck(start, end, rows);
    expect(JSON.parse(result.stdout)).toMatchObject({ scope: "windowed-traffic", countsMatch: true,
      traffic: { baseline: { restDigest: digest(start[0]), mcpDigest: digest(start[1]) },
        restDelta: { admitted: 0, missingReleaseRefusals: 0 }, requiresReview: false } });
    for (const pins of [end, [start[1], start[0], ...end]])
      await expect(windowCheck([admitted, admitted + "\n"], end, rows, pins)).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("requires agreement at opening and rejects counter regressions even with equal totals", async () => {
    for (const start of [[admitted, refused], [refused, refused]])
      await expect(windowCheck(start, [admitted, admitted], [row("admitted")])).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("keeps closing client discrepancies and traffic review visible in a window", async () => {
    const result = await windowCheck([admitted, admitted], [settled, admitted],
      [row("missingReleaseRefusals"), row("unclassified", "b")]).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ countsMatch: false, traffic: { requiresReview: true,
      restDelta: { missingReleaseRefusals: 0 }, mcpDelta: { missingReleaseRefusals: 1 } } });
  });
  it("distinguishes matching counts from complete attribution", async () => {
    const gaps = ["pendingOutcome", "pendingBilling", "unattributedSettlements", "missingEvidence"];
    const data = body({ recordedAttempts: 5, admitted: 5, pendingOutcome: 1, pendingBilling: 1,
      attributedSettlements: 1, unattributedSettlements: 1, missingEvidence: 1 });
    expect(JSON.parse((await run(data, data)).stdout)).not.toHaveProperty("attributionGaps");
    const result = await run(data, data, undefined, true).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ countsMatch: true,
      attributionGaps: { rest: gaps, mcp: gaps }, pilotAcceptance: false });
  });
  it("requires admissions and reports gaps independently for each capture", async () => {
    for (const data of [body(), refused]) {
      const result = await run(settled, data, undefined, true).catch(e => e);
      expect(JSON.parse(result.stdout).attributionGaps).toEqual({ rest: [], mcp: ["noAdmissions"] });
      await expect(run(data, data, undefined, true)).rejects.toMatchObject({ code: 1 });
    }
  });
  it("keeps traffic findings actionable even with every admission attributed", async () => {
    const traffic = [header(settled, settled), row("admitted"), row("missingReleaseRefusals", "b")].join("\n");
    const ok = await run(settled, settled, traffic, true);
    expect(JSON.parse(ok.stdout)).toMatchObject({ attributionGaps: { rest: [], mcp: [] }, pilotAcceptance: false });
    await expect(run(settled, settled, traffic + "\n" + row("unclassified", "c"), true))
      .rejects.toMatchObject({ code: 1 });
    await expect(run(settled, settled, "bad", true)).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("keeps other refusals outside durable counts and pins exact captures", async () => {
    const traffic = [header(admitted, admitted + "\n"), row("admitted"), row("otherRefusals", "b"), ""].join("\r\n");
    const report = JSON.parse((await run(admitted, admitted + "\n", traffic)).stdout);
    expect(report).toMatchObject({ countsMatch: true, bypassAttempts: 0, pilotAcceptance: false,
      traffic: { inputDigest: digest(traffic), observed: 2, counts: { admitted: 1, otherRefusals: 1 },
        requiresReview: false, classificationsVerified: false, completenessVerified: false } });
    await expect(run(admitted, admitted, traffic)).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it.each(["bypassAttempts", "unclassified"])("flags %s even when both inventories agree", async kind => {
    const traffic = [header(), row("admitted"), row(kind, "b")].join("\n");
    const result = await run(admitted, admitted, traffic).catch(error => error);
    expect(result).toMatchObject({ code: 1, stderr: "" });
    expect(result.stdout).not.toContain("b".repeat(64));
    expect(JSON.parse(result.stdout)).toMatchObject({ countsMatch: true, bypassAttempts: kind === "bypassAttempts" ? 1 : 0,
      traffic: { counts: { [kind]: 1 }, requiresReview: true } });
  });
  it("does not net out opposite classification discrepancies", async () => {
    const traffic = [header(), row("missingReleaseRefusals")].join("\n");
    const result = await run(admitted, admitted, traffic).catch(error => error);
    expect(result.code).toBe(1);
    const delta = { admitted: -1, missingReleaseRefusals: 1 };
    expect(JSON.parse(result.stdout).traffic).toMatchObject({ restDelta: delta, mcpDelta: delta, requiresReview: true });
    const mixed = await run(admitted, refused, header(admitted, refused) + "\n" + row("admitted")).catch(error => error);
    expect(JSON.parse(mixed.stdout).traffic).toMatchObject({ restDelta: { admitted: 0 }, mcpDelta: { admitted: 1 } });
  });
  it.each(["", row("admitted") + "\n" + row("otherRefusals"), row("constructor"), row("unknown"),
    '["private","admitted"]', "x".repeat(1024 * 1024)])("rejects ambiguous or invalid traffic %#", async rows => {
    await expect(run(admitted, admitted, header() + "\n" + rows)).rejects.toMatchObject({
      code: 2, stdout: "", stderr: expect.stringMatching(/^Unreadable or invalid coverage input\r?\n$/) });
  });
  it("keeps zero admissions separate from refusals and unknown bypasses", async () => {
    const data = body({ recordedAttempts: 3, missingReleaseRefusals: 3 });
    const report = JSON.parse((await run(data, data + "\r\n")).stdout);
    expect(report).toMatchObject({ countsMatch: true, differences: [], bypassAttempts: null,
      tenantVerified: false, policyParityVerified: false, pilotAcceptance: false,
      rest: { attributedShareOfAdmissions: null } });
    expect(report.rest.inputDigest).not.toBe(report.mcp.inputDigest);
  });
  it("reports bucket drift even at equal admission and attempt counts", async () => {
    const values = { recordedAttempts: 8, admitted: 7, missingReleaseRefusals: 1,
      pendingOutcome: 1, pendingBilling: 2, attributedSettlements: 2, unattributedSettlements: 1, missingEvidence: 1 };
    const result = await run(body(values), body({ ...values, pendingBilling: 1, missingEvidence: 2 }))
      .then(() => { throw new Error("Expected mismatch"); }, error => error);
    expect(result).toMatchObject({ code: 1, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({ countsMatch: false, differences: ["pendingBilling", "missingEvidence"],
      rest: { pending: 3, attributedShareOfAdmissions: { numerator: 2, denominator: 7 } }, mcp: { pending: 2 } });
  });
  it.each([body({ admitted: 1 }), body({ missingEvidence: -1 }), body({ extra: "private" }),
    '{"ok":false}', body().replace('"ok":true', '"ok":false,"ok":true'), "x".repeat(16385)])(
    "rejects unusable input without a partial report %#", async bad => {
      await expect(run(body(), bad)).rejects.toMatchObject({ code: 2, stdout: "",
        stderr: expect.stringMatching(/^Unreadable or invalid coverage input\r?\n$/) });
    });
});
