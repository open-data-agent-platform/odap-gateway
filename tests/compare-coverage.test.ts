import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { historyRow, writePairedArchive } from "./fixtures/settled-history";
import { canonicalControlJson } from "../lib/control-objects";
import bundle from "./fixtures/settled-job.json";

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
  async function timed(capture: string, rows: unknown[][], baseline: boolean | string = false, ...flags: string[]) {
    const end = join(directory, "end.json"), start = join(directory, "start.json");
    const path = join(directory, "timed.jsonl");
    const opening = typeof baseline === "string" ? baseline : body();
    await writeFile(start, opening);
    await writeFile(end, capture);
    const pins = baseline ? [opening, opening, capture, capture] : [capture, capture];
    await writeFile(path, [JSON.stringify(pins.map(digest)), ...rows.map((fields, i) =>
      JSON.stringify([i.toString(16).padStart(64, "0"), ...fields]))].join("\n"));
    return invoke(end, end, ...(baseline ? ["--baseline", start, start] : []), "--timed-traffic", path, ...flags);
  }

  const sql = canonicalControlJson(bundle);
  const line = JSON.stringify(["i", digest(sql), null]);
  async function archive(list = line + "\r\n") {
    const pin = join(directory, "private-pin"), manifest = join(directory, "private-list");
    const file = join(directory, "private-sql");
    await writeFile(pin, digest(list) + "\n");
    await writeFile(manifest, list);
    await writeFile(file, sql);
    return ["--pinned-inventory", pin, manifest, "t", file];
  }
  async function compare(a: string, b: string, ...flags: string[]) {
    const left = join(directory, "left"), right = join(directory, "right");
    await writeFile(left, a);
    await writeFile(right, b);
    return invoke(left, right, ...flags);
  }
  const one = body({ recordedAttempts: 1, admitted: 1, attributedSettlements: 1 });
  async function history(start: string, end: string, traffic?: string, previous = line) {
    const [, pin, manifest, tenant, file] = await archive();
    await writeFile(join(directory, "initial"), start);
    await writeFile(join(directory, "prior"), previous);
    await writeFile(join(directory, "prior-pin"), digest(previous));
    if (traffic) await writeFile(join(directory, "observed"), traffic);
    return compare(end, end, "--baseline", "initial", "initial", ...(traffic ? ["--traffic", "observed"] : []),
      "--sql-history", pin, manifest, "prior-pin", "prior", tenant, file, "--require-attribution");
  }
  async function pairs(start = one) {
    await writeFile(join(directory, "opening"), start);
    const earlier = await writePairedArchive(directory, "private-earlier", await historyRow("retained", 1, null));
    const retained = await historyRow("retained", 1, 0, 4);
    const same = await writePairedArchive(directory, "private-same", retained);
    const current = await writePairedArchive(directory, "private-current", await historyRow("added", 2, null), retained);
    const baseline = ["--baseline", "opening", "opening"];
    const single = ["--paired-inventory", current.pin, current.list, "t", ...current.paths.flatMap(p => [p.sql, p.aux])];
    const strict = ["--paired-history", same.pin, same.list, earlier.pin, earlier.list, "t",
      same.paths[0].sql, same.paths[0].aux, earlier.paths[0].aux];
    const growth = ["--paired-growth", current.pin, current.list, earlier.pin, earlier.list, "t",
      current.paths[0].sql, current.paths[0].aux, "-", current.paths[1].sql, current.paths[1].aux, earlier.paths[0].aux];
    return { earlier, current, baseline, single, strict, growth };
  }

  it("compares paired coverage without treating a pending component as missing SQL attribution", async () => {
    const { single, current } = await pairs();
    const result = await compare(two, two, ...single, "--require-attribution");
    expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: false, inventory: {
      verified: 2, inventoryDigest: current.digest, restDelta: 0, mcpDelta: 0,
      auxiliary: { recordedComponents: 2, settledComponents: 1, pendingComponents: 1, intentsWithPendingComponents: 1 } } });
    expect(result.stdout).not.toMatch(/private-|MicroUsd|tenantId|intentId|billingRef|operationRef|budgetId|model-/);
    const mismatch = await timed(two, [["admitted", "failed", 1, 2, 1], ["admitted", "cancelled", 1, 2, 1]],
      false, ...single).catch(e => e);
    expect(mismatch.code).toBe(1);
    expect(JSON.parse(mismatch.stdout).inventory.timedOutcomeDifferences).toEqual(["failed", "cancelled"]);
  });

  it("shows paired history changes as counts and retains the strict intent set", async () => {
    const { baseline, strict, growth } = await pairs();
    const result = await compare(one, one, ...baseline, ...strict);
    expect(JSON.parse(result.stdout).inventory.continuity).toMatchObject({ retained: 1, added: { count: 0 },
      openingDelta: 0, auxiliary: { history: "extended", extendedIntents: 1, lateSettlements: 1,
        addedComponents: 0, addedSettled: 0, earlier: { recordedComponents: 1, pendingComponents: 1 } } });
    expect(result.stdout).not.toMatch(/MicroUsd|model-|operationRef|billingRef/);
    await expect(compare(two, two, ...baseline, "--paired-history", ...growth.slice(1))).rejects.toMatchObject({ code: 2, stdout: "" });
  });

  it("checks paired growth with a late zero charge without confusing admissions and settlements", async () => {
    const start = body({ recordedAttempts: 2, admitted: 2, attributedSettlements: 1, pendingBilling: 1 });
    const { baseline, growth, earlier } = await pairs(start);
    const end = body({ recordedAttempts: 3, admitted: 2, missingReleaseRefusals: 1, attributedSettlements: 2 });
    const lines = [JSON.stringify([start, start, end, end].map(digest)), row("missingReleaseRefusals")];
    const check = async () => {
      await writeFile(join(directory, "recent"), lines.join("\n"));
      return compare(end, end, ...baseline, "--traffic", "recent", ...growth, "--require-attribution");
    };
    const result = await check();
    expect(result.stdout).not.toMatch(/MicroUsd|private-|tenantId|principalId|budgetId|intentId|billingRef/);
    expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: false, traffic: { counts: { admitted: 0 } },
      inventory: { verified: 2, continuity: { previousInventoryDigest: earlier.digest, retained: 1,
        added: { count: 1, outcomes: { cancelled: 1 } }, openingDelta: 0,
        auxiliary: { lateSettlements: 1, addedComponents: 1, addedSettled: 0 } } } });
    lines.push(row("unclassified", "b"));
    const review = await check().catch(e => e);
    expect(review.code).toBe(1);
    expect(JSON.parse(review.stdout)).toMatchObject({ requiresReview: true, traffic: { requiresReview: true },
      inventory: { requiresReview: false } });
  });

  it("reconciles paired indexes with a new first row and only one earlier file", async () => {
    const { earlier, current, baseline } = await pairs();
    const writeIndex = async (name: string, hash: string) => {
      await writeFile(join(directory, name), hash + "\n");
      await writeFile(join(directory, name + ".pin"), digest(hash + "\n"));
      return [name + ".pin", name];
    };
    for (const [i, pair] of current.paths.entries()) {
      await copyFile(pair.sql, join(directory, i + 1 + ".sql.json"));
      await copyFile(pair.aux, join(directory, i + 1 + ".aux.json"));
    }
    await copyFile(earlier.paths[0].aux, join(directory, "2.previous.json"));
    const result = await compare(two, two, ...baseline, "--paired-growth",
      ...await writeIndex("end-set", current.digest), ...await writeIndex("prior-set", earlier.digest), "t",
      "--batches", current.list, "--earlier-batches", earlier.list, "--bundles", ".");
    expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: false, inventory: { verified: 2,
      batches: [{ listed: 2 }], earlierBatches: [{ listed: 1 }], continuity: { retained: 1, added: { count: 1 } } } });
  });

  it("reports both paired coverage deltas even when transport counts match", async () => {
    for (const [start, end, openingDelta, delta] of [[two, two, -1, 0], [one, one, 0, 1]] as const) {
      const { baseline, growth } = await pairs(start);
      const result = await compare(end, end, ...baseline, ...growth).catch(e => e);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ countsMatch: true, requiresReview: true, inventory: {
        requiresReview: true, restDelta: delta, mcpDelta: delta, continuity: { openingDelta } } });
    }
  });

  it.each(["opening", "closing", "placeholder", "baseline"])("rejects invalid paired coverage %s without partial counts", async field => {
    const { baseline, growth, earlier, current } = await pairs();
    if (field === "opening") await writeFile(earlier.paths[0].aux, "invalid");
    if (field === "closing") await writeFile(current.paths[0].aux, "invalid");
    if (field === "placeholder") growth[growth.indexOf("-")] = earlier.paths[0].aux;
    await expect(compare(two, two, ...(field === "baseline" ? [] : baseline), ...growth))
      .rejects.toMatchObject({ code: 2, stdout: "", stderr: field === "baseline" ? expect.stringContaining("Usage:")
        : "Unreadable or invalid coverage input\n" });
  });

  it("reconciles indexed SQL captures and preserves opening and closing review decisions", async () => {
    const [, , list] = await archive();
    const index = digest(line + "\r\n") + "\n";
    await writeFile(join(directory, "set"), index);
    await writeFile(join(directory, "pin"), digest(index));
    await writeFile(join(directory, "1.sql.json"), sql);
    await writeFile(join(directory, "start"), one);
    const tail = ["--batches", list, "--bundles", ".", "--require-attribution"];
    const result = await compare(one, one, "--baseline", "start", "start", "--sql-history", "pin", "set",
      "pin", "set", "t", "--batches", list, "--earlier-batches", list, ...tail.slice(2));
    expect(result.stdout).not.toMatch(/private-|MicroUsd/);
    expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: false, inventory: {
      inventoryDigest: digest(index), verified: 1, continuity: { previousInventoryDigest: digest(index), openingDelta: 0 } } });
    const short = await compare(two, two, "--pinned-inventory", "pin", "set", "t", ...tail).catch(e => e);
    expect(short.code).toBe(1);
    expect(JSON.parse(short.stdout)).toMatchObject({ requiresReview: true, inventory: { restDelta: -1, mcpDelta: -1 } });
  });
  it("compares both SQL history boundaries without requiring traffic or disclosing charges", async () => {
    const result = await history(one, one);
    expect(result.stdout).not.toMatch(/private-|intentId|MicroUsd/);
    expect(JSON.parse(result.stdout)).toMatchObject({ scope: "windowed-settlements", requiresReview: false,
      bypassAttempts: null, inventory: { verified: 1, restDelta: 0, mcpDelta: 0, timedOutcomeDifferences: null,
        continuity: { previousInventoryDigest: digest(line), retained: 1, openingDelta: 0,
          opening: { restDigest: digest(one), mcpDigest: digest(one), attributedSettlements: 1 },
          added: { count: 0, outcomes: { succeeded: 0, failed: 0, cancelled: 0 } } } } });
  });
  it("requires review for an opening settlement mismatch even if the closing inventory agrees", async () => {
    const opening = body({ recordedAttempts: 2, admitted: 2, attributedSettlements: 2 });
    const closing = body({ recordedAttempts: 2, admitted: 2, attributedSettlements: 1, pendingBilling: 1 });
    const [, pin, manifest, tenant, file] = await archive();
    await writeFile(join(directory, "initial"), opening);
    const result = await compare(closing, closing, "--baseline", "initial", "initial",
      "--sql-history", pin, manifest, pin, manifest, tenant, file).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ countsMatch: true, requiresReview: true, inventory: {
      restDelta: 0, mcpDelta: 0, requiresReview: true, continuity: { openingDelta: -1 } } });
  });
  it("preserves observed window findings alongside verified SQL history", async () => {
    const traffic = [JSON.stringify([one, one, settled, settled].map(digest)), row("missingReleaseRefusals")].join("\n");
    expect(JSON.parse((await history(one, settled, traffic)).stdout)).toMatchObject({
      scope: "windowed-traffic", inventory: { continuity: { openingDelta: 0 } }, traffic: { requiresReview: false } });
    const result = await history(one, settled, traffic + "\n" + row("unclassified", "b")).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: true, inventory: { requiresReview: false } });
  });
  it("rejects missing or inconsistent SQL history baselines and substituted records", async () => {
    const [, pin, manifest, tenant, file] = await archive();
    const flags = ["--sql-history", pin, manifest, pin, manifest, tenant, file];
    const invalid = { code: 2, stdout: "" };
    await expect(compare(one, one, ...flags)).rejects.toMatchObject(invalid);
    await expect(history(two, one)).rejects.toMatchObject(invalid);
    await expect(history(settled, one)).rejects.toMatchObject(invalid);
    await expect(history(one, one, undefined, JSON.stringify(["changed", digest(sql), null]))).rejects.toMatchObject(invalid);
    await writeFile(join(directory, "different"), admitted);
    await expect(compare(one, one, "--baseline", "initial", "different", ...flags)).rejects.toMatchObject(invalid);
    await expect(compare(one, one, "--baseline", "initial", "initial", ...flags, ...flags)).rejects.toMatchObject(invalid);
  });

  it("compares pinned settlements only to attributed counts, retaining exclusions and strict mode", async () => {
    const capture = body({ recordedAttempts: 6, admitted: 5, missingReleaseRefusals: 1,
      attributedSettlements: 1, pendingBilling: 1, pendingOutcome: 1, missingEvidence: 1, unattributedSettlements: 1 });
    const flags = await archive();
    const result = await compare(capture, capture + "\n", ...flags);
    expect(result.stdout).not.toMatch(/private-|principalId|tenantId|intentId|actualMicroUsd|totalMicroUsd|billingRef/);
    expect(JSON.parse(result.stdout)).toMatchObject({ countsMatch: true, requiresReview: false, tenantVerified: false, pilotAcceptance: false,
      rest: { pending: 2, attributedShareOfAdmissions: { numerator: 1, denominator: 5 } },
      inventory: { scope: "closing-attributed-settlements", inventoryDigest: digest(line + "\r\n"), verified: 1,
        outcomes: { succeeded: 0, failed: 0, cancelled: 1 }, restDelta: 0, mcpDelta: 0,
        timedOutcomeDifferences: null, requiresReview: false, archiveCompletenessVerified: false, issuerAuthenticated: false } });
    const strict = await compare(capture, capture, ...flags, "--require-attribution").catch(e => e);
    expect(strict.code).toBe(1);
    expect(JSON.parse(strict.stdout)).toMatchObject({ requiresReview: true, inventory: { requiresReview: false } });
    expect(JSON.parse(strict.stdout).attributionGaps.rest).toContain("pendingBilling");
  });
  it("flags an incomplete archive even when both closing counts agree", async () => {
    const result = await compare(two, two, ...await archive(), "--require-attribution").catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ countsMatch: true, requiresReview: true,
      inventory: { requiresReview: true, restDelta: -1, mcpDelta: -1 } });
  });
  it("keeps excess exports and per-side differences visible", async () => {
    const flags = await archive();
    for (const [a, b, restDelta, mcpDelta] of [[admitted, one, 1, 0], [one, two, 0, -1], [body(), body(), 1, 1]] as const) {
      const result = await compare(a, b, ...flags).catch(e => e);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).inventory).toMatchObject({ requiresReview: true, restDelta, mcpDelta });
    }
  });
  it("compares only new paired outcomes in a closed timing window", async () => {
    const { growth } = await pairs();
    const match = await timed(two, [["admitted", "cancelled", 1, 2, 1]], one, ...growth);
    expect(JSON.parse(match.stdout)).toMatchObject({ requiresReview: false, inventory: {
      outcomes: { cancelled: 2 }, continuity: { added: { outcomes: { cancelled: 1 } } },
      timedOutcomeScope: "window-additions", timedOutcomeDifferences: [] } });
    for (const outcome of ["failed", "pending"]) {
      const result = await timed(two, [["admitted", outcome, 1, outcome === "pending" ? null : 2, 1]],
        one, ...growth).catch(e => e);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ countsMatch: true, requiresReview: true,
        traffic: { requiresReview: false }, inventory: { requiresReview: true,
          timedOutcomeScope: "window-additions", timedOutcomeDifferences:
            outcome === "failed" ? ["failed", "cancelled"] : ["cancelled", "pending"] } });
    }
  });

  it("uses the SQL history addition for timed client comparisons despite unrelated traffic findings", async () => {
    const { earlier, current } = await pairs();
    async function pins(group: typeof current) {
      const list = group.list + ".sql-only";
      const rows = await Promise.all(group.paths.map(async p =>
        JSON.stringify([p.id, digest(await readFile(p.sql, "utf8")), null])));
      const text = rows.join("\n") + "\n";
      await writeFile(list, text);
      await writeFile(list + ".pin", digest(text));
      return [list + ".pin", list];
    }
    const args = ["--sql-history", ...await pins(current), ...await pins(earlier), "t", ...current.paths.map(p => p.sql)];
    const result = await byClient(two, [measured("a", "clientA", "admitted", "succeeded", 10, 22, 1),
      measured("b", "clientB", "otherRefusals", "notAdmitted", 1, null, 1)], one, ...args).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: true, traffic: { requiresReview: true,
      clients: { withoutAdmissions: ["clientB"] } }, inventory: { requiresReview: true,
      timedOutcomeScope: "window-additions", timedOutcomeDifferences: ["succeeded", "cancelled"] } });
    expect(result.stdout).not.toMatch(/private-|MicroUsd|intentId|tenantId/);
  });

  it("withholds outcome comparison across carryover, incomplete coverage and unmatched admissions", async () => {
    const { growth, strict } = await pairs();
    const pending = body({ recordedAttempts: 2, admitted: 2, attributedSettlements: 1, pendingBilling: 1 });
    const partial = body({ recordedAttempts: 3, admitted: 3, attributedSettlements: 2, missingEvidence: 1 });
    const failure = ["admitted", "failed", 0, 1, 2], refusal = ["otherRefusals", "notAdmitted", 1, null, 1];
    for (const [start, end, rows, files, code] of [
      [pending, two, [refusal], growth, 0], [pending, partial, [failure], growth, 0],
      [one, partial, [failure, failure], growth, 0], [one, two, [failure, failure], growth, 1],
      [body(), two, [failure, failure], growth, 1], [admitted, two, [failure], growth, 1],
      [pending, two, [failure], growth, 1], [one, one, [refusal], strict, 0]
    ] as const) {
      const result = await timed(end, [...rows], start, ...files).catch(e => e);
      expect(result.code ?? 0).toBe(code);
      expect(JSON.parse(result.stdout).inventory).toMatchObject({ timedOutcomeScope: null, timedOutcomeDifferences: null });
    }
  });

  it("requires both closing captures to agree with the full admission count for window outcomes", async () => {
    const { baseline, growth } = await pairs();
    const partial = body({ recordedAttempts: 3, admitted: 3, attributedSettlements: 2, pendingOutcome: 1 });
    for (const [rest, mcp] of [[two, partial], [partial, two]]) {
      const pins = JSON.stringify([one, one, rest, mcp].map(digest));
      const observation = JSON.stringify(["b".repeat(64), "admitted", "failed", 9, 10, 1]);
      await writeFile(join(directory, "recent"), [pins, observation].join("\n"));
      const result = await compare(rest, mcp, ...baseline, "--timed-traffic", "recent", ...growth).catch(e => e);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ countsMatch: false, requiresReview: true,
        inventory: { restDelta: 0, mcpDelta: 0, timedOutcomeScope: null, timedOutcomeDifferences: null } });
    }
  });
  it("checks timed outcomes for fully attributed cumulative admissions only", async () => {
    const flags = await archive();
    const rows = [["admitted", "succeeded", 5, 9, 1]];
    const drift = await timed(one, rows, false, ...flags).catch(e => e);
    expect(drift.code).toBe(1);
    expect(JSON.parse(drift.stdout)).toMatchObject({ traffic: { requiresReview: false }, inventory: {
      timedOutcomeDifferences: ["succeeded", "cancelled"], requiresReview: true } });
    const match = await timed(settled, [["admitted", "cancelled", 0, 0, 1],
      ["missingReleaseRefusals", "notAdmitted", 1, null, 1]], false, ...flags);
    expect(JSON.parse(match.stdout).inventory).toMatchObject({ timedOutcomeScope: "cumulative", timedOutcomeDifferences: [] });
    const pending = await timed(one, [["admitted", "pending", 1, null, 1]], false, ...flags).catch(e => e);
    expect(pending.code).toBe(1);
    expect(JSON.parse(pending.stdout).inventory.timedOutcomeDifferences).toContain("pending");
    const mixed = body({ recordedAttempts: 2, admitted: 2, pendingBilling: 1, attributedSettlements: 1 });
    for (const result of [await timed(one, rows, true, ...flags), await timed(mixed, [...rows, ...rows], false, ...flags)]) {
      expect(JSON.parse(result.stdout).inventory.timedOutcomeDifferences).toBeNull();
    }
  });
  it("checks the entire closing inventory even when a window adds no admissions", async () => {
    await writeFile(join(directory, "opening"), admitted);
    const traffic = [JSON.stringify([admitted, admitted, settled, settled].map(digest)), row("missingReleaseRefusals")];
    await writeFile(join(directory, "recent"), traffic.join("\n"));
    const result = await compare(settled, settled, "--baseline", "opening", "opening", "--traffic", "recent",
      ...await archive(), "--require-attribution");
    expect(JSON.parse(result.stdout)).toMatchObject({ scope: "windowed-traffic",
      inventory: { verified: 1, restDelta: 0, mcpDelta: 0 }, traffic: { counts: { admitted: 0 } } });
  });
  it("does not suppress traffic findings when the settlement inventory matches", async () => {
    await writeFile(join(directory, "observed"), [header(one, one), row("admitted"), row("unclassified", "b")].join("\n"));
    const result = await compare(one, one, "--traffic", "observed", ...await archive()).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: true,
      inventory: { requiresReview: false }, traffic: { requiresReview: true } });
  });
  it("keeps timed comparisons out of scope when the traffic denominator differs", async () => {
    const rows = [["admitted", "failed", 1, 1, 1], ["admitted", "cancelled", 1, 2, 1]];
    const result = await timed(one, rows, false, ...await archive()).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ requiresReview: true, traffic: { restDelta: { admitted: 1 } },
      inventory: { requiresReview: false, timedOutcomeDifferences: null } });
  });
  it("rejects wrong tenant, audience, repeated rows and changed pins without partial counts", async () => {
    const invalid = { code: 2, stdout: "", stderr: "Unreadable or invalid coverage input\n" };
    const flags = await archive();
    await expect(compare(one, one, ...flags.map(v => v === "t" ? "peer" : v))).rejects.toMatchObject(invalid);
    await expect(compare(one, one, ...await archive(JSON.stringify(["i", digest(sql), "private"])))).rejects.toMatchObject(invalid);
    await expect(compare(one, one, ...await archive(line + "\n" + line), flags[4])).rejects.toMatchObject(invalid);
    for (const index of [1, 2, 4]) {
      await archive();
      await writeFile(flags[index], index === 2 ? line + "\n" : "private");
      await expect(compare(one, one, ...flags)).rejects.toMatchObject(invalid);
    }
  });
  it("bounds the SQL inventory and rejects ambiguous flags", async () => {
    const flags = await archive();
    for (const bad of [flags.slice(0, 4), [...flags, ...flags], [...flags, ""], [...flags, "--traffic", "later"],
      [...flags, ...Array(100).fill(flags[4])], ["--require-attribution", ...flags]]) {
      await expect(compare(one, one, ...bad)).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("Usage:") });
    }
  });

  function measured(id: string, client: string, ...fields: unknown[]) {
    const [kind, ...timings] = fields;
    return JSON.stringify([id.padStart(64, "0"), kind, client, ...timings]);
  }
  async function byClient(capture: string, observations: string[], start?: string, ...options: string[]) {
    const pins = start ? [start, start, capture, capture] : [capture, capture];
    if (start) await writeFile(join(directory, "begin"), start);
    await writeFile(join(directory, "private-times"), [JSON.stringify(pins.map(digest)), ...observations].join("\r\n"));
    return compare(capture, capture, ...(start ? ["--baseline", "begin", "begin"] : []),
      "--timed-client-traffic", "private-times", ...options);
  }
  it("computes client percentiles independently when the aggregate hides a slow cohort", async () => {
    const capture = body({ recordedAttempts: 20, admitted: 20, attributedSettlements: 20 });
    const samples = Array.from({ length: 19 }, (_, i) => measured(i.toString(16), "clientA", "admitted", "succeeded", 299, 5000, 2));
    samples.unshift(measured("ab", "clientB", "admitted", "failed", 300, 5001, 8));
    const result = await byClient(capture, samples, undefined, "--require-attribution");
    expect(result.stdout).not.toMatch(/private-times|0{62}ab/);
    expect(JSON.parse(result.stdout)).toMatchObject({ pilotAcceptance: false, policyParityVerified: false, traffic: {
      observed: 20, requiresReview: false,
      timings: { controlMs: { samples: 20, p95: 299, atLeast300: 1 }, receiptMs: { p95: 5000, over5000: 1 } },
      clients: { independenceVerified: false, withoutAdmissions: [], clientA: { admitted: 19 }, clientB: { admitted: 1 },
        timings: {
          clientA: { controlMs: { samples: 19, p95: 299, atLeast300: 0 }, receiptMs: { p95: 5000, over5000: 0 },
            outcomes: { succeeded: 19 }, maxObservedConcurrency: 2 },
          clientB: { controlMs: { samples: 1, p95: 300, atLeast300: 1 }, receiptMs: { p95: 5001, over5000: 1 },
            outcomes: { failed: 1 }, maxObservedConcurrency: 8, measurementsVerified: false },
          unknown: { controlMs: { samples: 0, missing: 0, p95: null }, maxObservedConcurrency: null }
        } } } });
  });
  it("isolates missing client samples from ineligible receipts and measured zeros", async () => {
    const capture = body({ recordedAttempts: 3, admitted: 3, attributedSettlements: 2, pendingOutcome: 1 });
    const result = await byClient(capture, [
      measured("a", "clientA", "admitted", "cancelled", null, 0, 1),
      measured("b", "clientB", "admitted", "failed", 0, null, 1),
      measured("c", "clientA", "admitted", "pending", 7, null, 2),
      measured("d", "clientB", "otherRefusals", "notAdmitted", 11, null, 3)
    ]).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).traffic).toMatchObject({ requiresReview: true,
      timings: { controlMs: { samples: 3, missing: 1 }, receiptMs: { samples: 1, missing: 1 } },
      clients: { timings: {
        clientA: { controlMs: { samples: 1, missing: 1, p95: 7 }, receiptMs: { samples: 1, missing: 0, p95: 0 },
          outcomes: { pending: 1, cancelled: 1 } },
        clientB: { controlMs: { samples: 2, missing: 0, p95: 11 }, receiptMs: { samples: 0, missing: 1, p95: null },
          outcomes: { notAdmitted: 1, failed: 1 } }
      } } });
  });
  it("keeps unassigned timed observations in aggregate and flags clients with no new admissions", async () => {
    const result = await byClient(two, [
      measured("a", "clientA", "admitted", "succeeded", 1, 2, 3),
      measured("b", "clientB", "otherRefusals", "notAdmitted", 0, null, 1),
      measured("c", "unknown", "unclassified", "notAdmitted", 900, null, 5)
    ], one).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).traffic).toMatchObject({ requiresReview: true, restDelta: { admitted: 0 },
      timings: { controlMs: { samples: 3, p95: 900 } }, clients: { withoutAdmissions: ["clientB"],
        unknown: { unclassified: 1 }, timings: { unknown: { controlMs: { p95: 900 }, maxObservedConcurrency: 5 },
          clientB: { receiptMs: { samples: 0, missing: 0 } } } } });
  });
  it("compares timed client outcomes to paired receipts only for a cumulative closed cohort", async () => {
    const { single } = await pairs();
    const rows = [measured("a", "clientA", "admitted", "cancelled", 1, 1, 2),
      measured("b", "clientB", "admitted", "failed", 1, 1, 2)];
    const mismatch = await byClient(two, rows, undefined, ...single).catch(e => e);
    expect(mismatch.code).toBe(1);
    expect(JSON.parse(mismatch.stdout)).toMatchObject({ requiresReview: true, traffic: { requiresReview: false },
      inventory: { timedOutcomeDifferences: ["failed", "cancelled"] } });
    const interval = JSON.parse((await byClient(two, rows, body(), ...single)).stdout);
    expect(interval).toMatchObject({ requiresReview: false, inventory: { timedOutcomeDifferences: null } });
    expect(interval.traffic.clients.timings.clientB.outcomes.failed).toBe(1);
  });
  it.each([
    ["duplicate", measured("a", "clientB", "admitted", "succeeded", 2, 3, 1)],
    ["label", measured("b", "private", "admitted", "succeeded", 2, 3, 1)],
    ["mixed", clientRow("b", "admitted", "clientB")],
    ["receipt", measured("b", "clientB", "admitted", "pending", 2, 3, 1)],
    ["duration", measured("b", "clientB", "admitted", "failed", -1, 0, 1)],
    ["canonical", measured("b", "clientB", "admitted", "failed", 2, 3, 1) + " "]
  ])("rejects invalid combined timing rows without partial data: %s", async (_, bad) => {
    const first = measured("a", "clientA", "admitted", "succeeded", 1, 1, 1);
    await expect(byClient(two, [first, bad])).rejects.toMatchObject({
      code: 2, stdout: "", stderr: "Unreadable or invalid coverage input\n" });
  });

  it("separates terminal latency tails, missing durations and non-terminal observations", async () => {
    const capture = body({ recordedAttempts: 23, admitted: 23, attributedSettlements: 22, pendingOutcome: 1 });
    const rows = Array.from({ length: 20 }, (_, i) => ["admitted", "succeeded", i, i + 1, 2]);
    const result = await timed(capture, [...rows, ["admitted", "failed", 300, 5001, 8],
      ["admitted", "cancelled", null, 0, 3], ["admitted", "pending", 32, null, 2],
      ["otherRefusals", "notAdmitted", 1, null, 5]]).catch(e => e);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).traffic.timings).toMatchObject({ controlMs: { p95: 32, missing: 1 },
      receiptMs: { p95: 20, missing: 0 }, byOutcome: {
        succeeded: { controlMs: { samples: 20, p95: 18 }, receiptMs: { p95: 19 }, maxObservedConcurrency: 2 },
        failed: { controlMs: { p95: 300, atLeast300: 1 }, receiptMs: { p95: 5001, over5000: 1 }, maxObservedConcurrency: 8 },
        cancelled: { controlMs: { samples: 0, missing: 1, p95: null }, receiptMs: { samples: 1, missing: 0, p95: 0 } },
        pending: { controlMs: { p95: 32 }, receiptMs: { samples: 0, missing: 0, p95: null } },
        notAdmitted: { controlMs: { p95: 1 }, receiptMs: { samples: 0, missing: 0, p95: null } }
      } });
  });
  it("keeps outcome samples separate within each timed client including unknown labels", async () => {
    const end = body({ recordedAttempts: 4, admitted: 4, attributedSettlements: 4 });
    const result = await byClient(end, [measured("a", "clientA", "admitted", "failed", 2, 3, 2),
      measured("b", "clientB", "admitted", "failed", 7, null, 3),
      measured("c", "unknown", "admitted", "cancelled", 1, 5, 1)], one).catch(e => e);
    expect(result.code).toBe(1);
    const traffic = JSON.parse(result.stdout).traffic;
    expect(traffic.timings.byOutcome.failed.receiptMs).toEqual({ samples: 1, missing: 1, p95: 3, over5000: 0 });
    expect(traffic.clients.timings).toMatchObject({
      clientA: { byOutcome: { failed: { receiptMs: { p95: 3, missing: 0 } }, cancelled: { maxObservedConcurrency: null } } },
      clientB: { byOutcome: { failed: { receiptMs: { p95: null, missing: 1 } } } },
      unknown: { byOutcome: { cancelled: { receiptMs: { p95: 5 } }, failed: { controlMs: { samples: 0, p95: null } } } }
    });
  });
  it("reports timed traffic with inclusive receipt and exclusive control thresholds", async () => {
    const capture = body({ recordedAttempts: 20, admitted: 20, attributedSettlements: 20 });
    const rows = Array.from({ length: 19 }, () => ["admitted", "succeeded", 299, 5000, 2]);
    const result = await timed(capture, [...rows, ["admitted", "failed", 300, 5001, 3]], true);
    expect(result.stdout).not.toContain("0".repeat(64));
    expect(JSON.parse(result.stdout).traffic.timings).toEqual({
      controlMs: { samples: 20, missing: 0, p95: 299, atLeast300: 1 },
      receiptMs: { samples: 20, missing: 0, p95: 5000, over5000: 1 },
      outcomes: { succeeded: 19, failed: 1, cancelled: 0, pending: 0, notAdmitted: 0 },
      byOutcome: expect.objectContaining({ failed: expect.objectContaining({ maxObservedConcurrency: 3 }) }),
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
    expect(report).not.toHaveProperty("inventory");
    expect(report).not.toHaveProperty("requiresReview");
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
