import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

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

function run({ expected, observed }: ReturnType<typeof pair>, exit: number,
  options: { raw?: string; stale?: "requests" | "observations" } = {}) {
  const left = JSON.stringify(expected);
  const right = options.raw ?? JSON.stringify(observed);
  writeFileSync(join(dir, "requests.json"), left);
  writeFileSync(join(dir, "observations.json"), right);
  const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const result = spawnSync(python, [
    "-I", "-B", "-S", "reconcile.py", "requests.json", "observations.json",
    "--requests-sha256", options.stale === "requests" ? sha("old") : sha(left),
    "--observations-sha256", options.stale === "observations" ? sha("old") : sha(right),
  ], { cwd: dir, encoding: "utf8", timeout: 10000, windowsHide: true });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(exit);
  expect(result.stdout).not.toContain("private-");
  expect(result.stdout).not.toContain(expected.requests[0]?.definitionDigest ?? "no-digest");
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
