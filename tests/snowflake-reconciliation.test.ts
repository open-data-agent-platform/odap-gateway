import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { retainedSeriesChecks } from "./fixtures/retained-series";

const dir = mkdtempSync(join(tmpdir(), "snowflake-offline-"));
copyFileSync("integrations/snowflake/reconcile.py", join(dir, "reconcile.py"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const at = (second: number) => "2026-12-17T12:00:" + String(second).padStart(2, "0") + ".000Z";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function pair() {
  const scope = {
    profile: "odap-snowflake-correlation/v1", tenantId: "private-tenant",
    accountId: "private-account", cutoffAt: at(40),
  };
  const view = { viewId: "private-view", definitionDigest: sha("private-revision") };
  const turns = [1, 2].map(n => ({
    requestId: "private-request-" + n, traceId: "private-trace-" + n,
    agentId: "private-agent", threadId: "private-thread",
  }));
  const identities = [1, 2].map(n => ({ principalId: "private-user", roleId: "private-role-" + n }));
  const requests = turns.map((turn, i) => ({
    ...turn, ...identities[i], ...view, intentId: "private-intent-" + i,
    issuedAt: at(5 + i), dueAt: at(20),
  }));
  const spans = turns.map((turn, i) => ({
    ...turn, ...view, queryId: "private-query-" + i, spanId: "private-span-" + i,
    observedAt: at(11),
  }));
  const queries = identities.map((identity, i) => ({
    ...identity, queryId: spans[i].queryId, outcome: "success", endedAt: at(12), observedAt: at(20),
  }));
  return {
    expected: { ...scope, requests },
    observed: { ...scope, views: [{ ...view, observedAt: at(1) }], spans, queries },
  };
}

type Export = ReturnType<typeof pair>["observed"];
function delivery(second: number, rows: Partial<Pick<Export, "spans" | "queries" | "views">> = {}): Export {
  return { ...pair().observed, cutoffAt: at(second), spans: [], queries: [], views: [], ...rows };
}

function seriesPin(input: ReturnType<typeof pair>, extras: string[]) {
  return sha(JSON.stringify(["odap-snowflake-exports/v1", sha(JSON.stringify(input.expected)),
    [sha(JSON.stringify(input.observed)), ...extras.map(sha)]]));
}

function run(input: ReturnType<typeof pair>, exit: number,
  options: { raw?: string; stale?: "requests" | "observations"; extras?: string[]; series?: string | null; flags?: string[] } = {}) {
  const { expected, observed } = input;
  const left = JSON.stringify(expected);
  const right = options.raw ?? JSON.stringify(observed);
  writeFileSync(join(dir, "requests.json"), left);
  writeFileSync(join(dir, "observations.json"), right);
  const extras = options.extras ?? [];
  const args = extras.flatMap((raw, index) => {
    const file = "supplement-" + index + ".json";
    writeFileSync(join(dir, file), raw);
    return ["--supplement", file];
  });
  const pin = options.series === undefined && extras.length ? seriesPin(input, extras) : options.series;
  if (pin != null) args.push("--series-sha256", pin);
  const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const result = spawnSync(python, [
    "-I", "-B", "-S", "reconcile.py", "requests.json", "observations.json",
    "--requests-sha256", options.stale === "requests" ? sha("old") : sha(left),
    "--observations-sha256", options.stale === "observations" ? sha("old") : sha(right),
    ...args, ...(options.flags ?? []),
  ], { cwd: dir, encoding: "utf8", timeout: 10000, windowsHide: true });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(exit);
  expect(result.stdout).not.toContain("private-");
  expect(result.stdout).not.toContain(expected.requests[0]?.definitionDigest ?? "no-digest");
  expect(result.stdout).not.toContain("supplement-");
  expect(result.stdout).not.toMatch(/[0-9a-f]{64}/);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    profile: "odap-snowflake-correlation/v1",
    status: ["matched", "conflict", "insufficient", "unsupported"][exit],
    sourceVerified: false, approvalVerified: false, costVerified: false,
  });
  return report;
}

describe("standalone Snowflake metadata correlation", () => {
  it("preserves the receiver order and separates late observations from execution outcomes", () => {
    const input = pair();
    input.observed.queries[1].observedAt = at(21);
    input.observed.queries[1].outcome = "fail";
    input.observed.queries.reverse();
    input.observed.spans.reverse();
    expect(run(input, 0).results).toEqual([
      { index: 0, status: "matched", recordedOutcome: "success", late: false },
      { index: 1, status: "matched", recordedOutcome: "fail", late: true },
    ]);
  });

  it("deduplicates identical projections without dropping an incident", () => {
    const input = pair();
    const { views, spans, queries } = input.observed;
    queries[1].outcome = "incident";
    views.push(views[0]);
    spans.push({ ...spans[0] });
    queries.push({ ...queries[1] });
    expect(run(input, 0)).toMatchObject({
      duplicates: { views: 1, spans: 1, queries: 1 },
      results: [{ status: "matched" }, { recordedOutcome: "incident" }],
    });
  });

  it("does not infer another turn from a thread, time, principal or unlinked query", () => {
    const input = pair();
    input.observed.spans.pop();
    expect(run(input, 2)).toMatchObject({
      unlinkedQueries: 1,
      results: [{ status: "matched" }, { status: "insufficient", missing: ["span"], overdue: true }],
    });
    input.observed.queries.pop();
    expect(run(input, 2).unlinkedQueries).toBe(0);
  });

  it("distinguishes an incomplete observation at the deadline from a late arrival", () => {
    const input = pair();
    input.expected.cutoffAt = input.observed.cutoffAt = at(20);
    input.observed.queries.pop();
    expect(run(input, 2).results[1]).toEqual({
      index: 1, status: "insufficient", missing: ["query"], overdue: false,
    });
  });

  it("requires the snapshot even when both turn and query agree", () => {
    const input = pair();
    input.observed.views = [];
    expect(run(input, 2).results[0].missing).toEqual(["view"]);
  });

  it.each(["roleId", "principalId"] as const)("rejects the wrong query %s despite the right trace", key => {
    const input = pair();
    input.observed.queries[1][key] = "private-other";
    input.observed.queries.shift();
    expect(run(input, 1).results).toMatchObject([
      { status: "insufficient" }, { status: "conflict", errors: [key] },
    ]);
  });

  it.each(["agentId", "threadId", "traceId", "viewId", "definitionDigest"] as const)(
    "does not accept span drift in %s", key => {
      const input = pair();
      input.observed.spans[0][key] = sha("other");
      expect(run(input, 1).results[0].status).toBe("conflict");
    });

  it("flags another revision instead of accepting a view by name", () => {
    const input = pair();
    input.observed.views[0].definitionDigest = sha("other");
    expect(run(input, 1).unexpectedViews).toBe(1);
  });

  it("refuses to assign a query to two turns", () => {
    const input = pair();
    input.observed.spans[1].queryId = input.observed.spans[0].queryId;
    expect(run(input, 1).results).toMatchObject([
      { errors: ["reused_query"] }, { errors: ["reused_query", "roleId"] },
    ]);
  });

  it("rejects two different SQL spans for a single expected operation", () => {
    const input = pair();
    const { spans } = input.observed;
    spans.push({ ...spans[0], spanId: "private-second" });
    expect(run(input, 1).results[0].errors).toEqual(["ambiguous_span"]);
  });

  it("does not choose a winner between inconsistent copies of a query", () => {
    const input = pair();
    const { queries } = input.observed;
    queries.push({ ...queries[1], outcome: "fail" });
    const report = run(input, 1);
    expect(report.results[1].errors).toEqual(["ambiguous_query"]);
    queries.reverse();
    expect(run(input, 1)).toEqual(report);
  });

  it("does not silently discard rows outside the expected batch", () => {
    const input = pair();
    input.observed.spans.push({ ...input.observed.spans[0], requestId: "private-other", queryId: "private-new" });
    expect(run(input, 1).unexpectedRequests).toBe(1);
  });

  it.each(["tenantId", "accountId", "cutoffAt"] as const)("binds both files to %s", key => {
    const input = pair();
    input.observed[key] = key === "cutoffAt" ? at(41) : "private-other";
    expect(run(input, 1)).not.toHaveProperty("results");
  });

  it.each(["requests", "observations"] as const)("checks the independent %s pin", stale => {
    expect(run(pair(), 1, { stale }).reason).toBe("pin");
  });

  it("checks query end against issuance and capture", () => {
    const input = pair();
    input.observed.queries[0].endedAt = at(4);
    input.observed.queries[1].endedAt = at(21);
    expect(run(input, 1).results).toMatchObject([
      { errors: ["query_time"] }, { errors: ["query_time"] },
    ]);
  });

  it.each(["intentId", "requestId", "traceId"] as const)("rejects ambiguous receiver %s", key => {
    const input = pair();
    input.expected.requests[1][key] = input.expected.requests[0][key];
    run(input, 3);
  });

  it("rejects unknown versions, future evidence, bad dates and empty receiver sets", () => {
    const input = pair();
    input.observed.profile += ".other";
    run(input, 3);
    input.observed.profile = input.expected.profile;
    input.observed.spans[0].observedAt = at(41);
    run(input, 3);
    input.observed.spans[0].observedAt = at(65);
    run(input, 3);
    input.observed.spans[0].observedAt = at(10);
    input.expected.requests = [];
    run(input, 3);
  });

  it("rejects duplicate keys, raw SQL, oversized and malformed exports without echoing them", () => {
    const input = pair();
    const original = JSON.stringify(input.observed);
    for (const raw of [
      original.replace('"roleId":', '"roleId":"private-extra","roleId":'),
      original.replace('"outcome":', '"sql":"private-query","outcome":'),
      original + " ".repeat(4 * 1024 * 1024),
      '{"private-record":',
    ]) expect(run(input, 3, { raw })).not.toHaveProperty("results");
  });
});

describe("pinned Snowflake supplements", () => {
  const cohort = pair();
  const late = { ...cohort.observed.queries.pop()!, observedAt: at(44), outcome: "fail" };
  const batches = [JSON.stringify(delivery(42)), JSON.stringify(delivery(44, { queries: [late] }))];
  retainedSeriesChecks(batches, files => seriesPin(cohort, files),
    (extras, exit, flags, series = seriesPin(cohort, extras)) => run(cohort, exit, { extras, flags, series }));

  it("retained delivery series binds receiver deadlines and keeps late contradictions visible", () => {
    const input = structuredClone(cohort);
    const flags = ["--retain-series", "1", seriesPin(input, [])];
    input.expected.requests[0].dueAt = at(21);
    expect(run(input, 1, { extras: batches, flags }).reason).toBe("retained_series");
    const changed = { ...cohort.observed.queries[0], observedAt: at(45), outcome: "fail" };
    const extras = [...batches, JSON.stringify(delivery(45, { queries: [changed] }))];
    const result = run(cohort, 1, { extras, flags });
    expect(result.results[0].errors).toContain("ambiguous_query");
    expect(result).not.toHaveProperty("seriesContinuity");
  });

  it("joins late evidence in either order and counts replays without resetting the deadline", () => {
    const input = pair();
    const [first, second] = input.observed.queries.splice(0);
    const [span] = input.observed.spans.splice(0, 1);
    const [view] = input.observed.views.splice(0);
    expect(run(input, 2)).not.toHaveProperty("observationBatches");
    const extras = [
      JSON.stringify(delivery(42, { queries: [{ ...first, observedAt: at(42) }] })),
      JSON.stringify(delivery(43, { views: [{ ...view, observedAt: at(43) }],
        spans: [{ ...span, observedAt: at(43) }, input.observed.spans[0]] })),
    ];
    expect(run(input, 2, { extras })).toMatchObject({
      observationBatches: 3, unlinkedQueries: 0, duplicates: { spans: 1 },
      results: [{ index: 0, recordedOutcome: "success", late: true },
        { index: 1, status: "insufficient", missing: ["query"], overdue: true }],
    });
    extras.push(JSON.stringify(delivery(45, { queries: [{ ...second, outcome: "incident", observedAt: at(44) }] })));
    expect(run(input, 0, { extras })).toMatchObject({
      observationBatches: 4, results: [{ recordedOutcome: "success", late: true },
        { recordedOutcome: "incident", late: true }],
    });
  });

  it("advances the observation horizon without changing issuance or due times", () => {
    const input = pair();
    input.expected.cutoffAt = input.observed.cutoffAt = at(20);
    input.observed.queries.pop();
    expect(run(input, 2).results[1].overdue).toBe(false);
    const extras = [JSON.stringify(delivery(21))];
    expect(run(input, 2, { extras }).results[1].overdue).toBe(true);
    input.expected.requests[0].issuedAt = input.expected.requests[0].dueAt = at(21);
    expect(run(input, 3, { extras })).not.toHaveProperty("results");
  });

  it("binds the receiver and all exports including total omission, reordering and byte drift", () => {
    const input = pair();
    const extras = [JSON.stringify(delivery(41)), JSON.stringify(delivery(42))];
    const series = seriesPin(input, extras);
    for (const supplied of [[], extras.slice(1), [...extras].reverse(), [extras[0] + " ", extras[1]]]) {
      const report = run(input, 1, { extras: supplied, series });
      expect(report.reason).toBe("series_pin");
      expect(report).not.toHaveProperty("results");
    }
    input.expected.requests[0].dueAt = at(21);
    expect(run(input, 1, { extras, series }).reason).toBe("series_pin");
    expect(run(input, 3, { extras, series: null }).reason).toBe("series_pin_required");
    for (const stale of ["requests", "observations"] as const) {
      expect(run(input, 1, { extras, stale }).reason).toBe("pin");
    }
  });

  it.each(["tenantId", "accountId"] as const)("rejects an empty supplement from a different %s", key => {
    const extra = delivery(41);
    extra[key] = "private-other";
    const report = run(pair(), 1, { extras: [JSON.stringify(extra)] });
    expect(report.reason).toBe("scope");
    expect(report).not.toHaveProperty("results");
  });

  it("refuses equal or reversed cutoffs, including a mismatched first pair", () => {
    const input = pair();
    for (const second of [40, 42]) {
      const extras = [JSON.stringify(delivery(42)), JSON.stringify(delivery(second))];
      expect(run(input, 1, { extras }).reason).toBe("cutoff_order");
    }
    input.observed.cutoffAt = at(39);
    expect(run(input, 1, { extras: [JSON.stringify(delivery(42))] }).reason).toBe("cutoff");
  });

  it.each(["spans", "queries", "views"] as const)("distinguishes replayed %s from backdating", table => {
    const input = pair();
    const [row] = input.observed[table].slice(0, 1);
    const replay = Object.fromEntries(Object.entries(row).reverse());
    const first = JSON.stringify({ ...delivery(42), [table]: [replay] });
    expect(run(input, 0, { extras: [first] }).duplicates[table]).toBe(1);
    input.observed[table].shift();
    const later = JSON.stringify({ ...delivery(43), [table]: [{ ...row, observedAt: at(42) }] });
    const rejected = run(input, 1, { extras: [JSON.stringify(delivery(42)), later] });
    expect(rejected.reason).toBe("backdated_observation");
    expect(rejected).not.toHaveProperty("results");
  });

  it("does not supersede an earlier outcome or accept a late role mismatch", () => {
    const input = pair();
    const query = input.observed.queries[0];
    const changed = delivery(41, { queries: [{ ...query, outcome: "fail", observedAt: at(41) }] });
    expect(run(input, 1, { extras: [JSON.stringify(changed)] }).results[0].errors).toEqual(["ambiguous_query"]);
    input.observed.queries.shift();
    changed.queries[0].roleId = "private-other";
    expect(run(input, 1, { extras: [JSON.stringify(changed)] }).results[0].errors).toEqual(["roleId"]);
  });

  it("rechecks earlier matches when a later span shares the same query", () => {
    const input = pair();
    const span = input.observed.spans[1];
    input.observed.spans.pop();
    input.observed.queries.pop();
    expect(run(input, 2).results[0].status).toBe("matched");
    const extra = delivery(42, { spans: [{ ...span, queryId: input.observed.spans[0].queryId, observedAt: at(41) }] });
    const report = run(input, 1, { extras: [JSON.stringify(extra)] });
    expect(report.results).toMatchObject([{ errors: ["reused_query"] }, { errors: ["reused_query", "roleId"] }]);
  });

  it("rejects malformed and future rows at their own cutoff even with a later valid export", () => {
    const first = delivery(42, { queries: [{ ...pair().observed.queries[0], observedAt: at(43) }] });
    for (const bad of [JSON.stringify(first), '{"private-key":', JSON.stringify({ ...delivery(42), sql: "private-sql" }),
      JSON.stringify(delivery(42)).replace('"views":[]', '"views":[],"views":[]')]) {
      const extras = [bad, JSON.stringify(delivery(44))];
      expect(run(pair(), 3, { extras })).not.toHaveProperty("results");
    }
  });

  it("bounds the combined bytes and the number of deliveries before deduplication", () => {
    const input = pair();
    const limit = 4 * 1024 * 1024 - JSON.stringify(input.observed).length;
    const exact = JSON.stringify(delivery(41)).padEnd(limit);
    expect(run(input, 0, { extras: [exact] }).observationBatches).toBe(2);
    expect(run(input, 3, { extras: [exact + " "] })).not.toHaveProperty("results");
    const extras = Array.from({ length: 64 }, (_, i) =>
      JSON.stringify({ ...delivery(41), cutoffAt: at(41).replace(".000", "." + String(i + 100)) }));
    expect(run(input, 0, { extras: extras.slice(0, 63) }).observationBatches).toBe(64);
    expect(run(input, 3, { extras })).not.toHaveProperty("results");
  });
});
