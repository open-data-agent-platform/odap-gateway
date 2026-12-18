import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { retainedSeriesChecks } from "./fixtures/retained-series";

const dir = mkdtempSync(join(tmpdir(), "trino-probe-"));
copyFileSync("integrations/trino/observe.py", join(dir, "observe.py"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function invoke(args: string[], exit: number) {
  const p = spawnSync(python, ["-I", "-B", "-S", ...args],
    { cwd: dir, encoding: "utf8", windowsHide: true, timeout: 10000 });
  expect(p.error).toBeUndefined();
  expect(p.signal).toBeNull();
  expect(p.stderr).toBe("");
  expect(p.status).toBe(exit);
  return p.stdout;
}

// Run the real adapter in isolation. Only the host transport is synthetic.
function probe(decision: string, response: "reply" | "timeout" | "missing" = "reply") {
  return JSON.parse(invoke(["-c", `
import json, runpy, sys
record = runpy.run_path("observe.py")["record_probe"]
calls = []
def submit(sql, headers):
    calls.append([sql, headers])
    if sys.argv[2] == "timeout":
        raise TimeoutError("private-message")
    return {"id": "private-q1", "data": [["private-result"]]} if sys.argv[2] == "reply" else {}
try:
    row = record("private-i1", "private-t1", "private-user", sys.argv[1], submit)
except ValueError:
    row = None
print(json.dumps({"row": row, "calls": calls}))
`, decision, response], 0));
}

const scope = { profile: "odap-trino-probe/v1", tenantId: "private-tenant", clusterId: "private-cluster" };
function attempt(n: number) {
  return {
    intentId: "private-i" + n, traceToken: "private-t" + n, user: "private-user",
    decision: "admitted", calls: 1, queryId: "private-q" + n as string | null,
  };
}

function event(n: number, error?: { name: string; code: number }) {
  return {
    metadata: { queryId: "private-q" + n, queryState: error ? "FAILED" : "FINISHED" },
    context: {
      serverVersion: "483", source: "odap-probe", queryType: "SELECT", user: "private-user",
      traceToken: "private-t" + n,
    },
    statistics: {
      complete: true, physicalInputBytes: 350, physicalInputRows: 11, peakUserMemoryBytes: 177,
      outputRows: 1, writtenRows: 0, writtenBytes: 0,
    },
    failureInfo: error ? { errorCode: error } : null,
  };
}

function check(attempts: ReturnType<typeof attempt>[], events: ReturnType<typeof event>[], exit: number,
  options: { change?: Record<string, string>; raw?: (s: string) => string; stale?: "client" | "listener" } = {}) {
  const client = JSON.stringify({ ...scope, attempts });
  const raw = JSON.stringify({ ...scope, ...options.change, events });
  const listener = options.raw?.(raw) ?? raw;
  writeFileSync(join(dir, "client.json"), client);
  writeFileSync(join(dir, "listener.json"), listener);
  const stdout = invoke(["observe.py", "client.json", "listener.json",
    "--client-sha256", options.stale === "client" ? sha("old") : sha(client),
    "--listener-sha256", options.stale === "listener" ? sha("old") : sha(listener)], exit);
  expect(stdout).not.toContain("private-");
  const report = JSON.parse(stdout);
  expect(report).toMatchObject({
    status: ["matched", "conflict", "insufficient", "unsupported"][exit], profile: scope.profile,
    executionVerified: false, sourceVerified: false, authorizationGranted: false, costVerified: false,
  });
  return report;
}

function listener(...events: ReturnType<typeof event>[]) {
  return JSON.stringify({ ...scope, events });
}

function seriesPin(client: string, batches: string[]) {
  return sha(JSON.stringify(["odap-trino-listeners/v1", sha(client), batches.map(sha)]));
}

function series(client: string, batches: string[], exit: number, pin: string | null = seriesPin(client, batches), flags: string[] = []) {
  const files = ["fixed.json", ...batches.map((_, i) => "batch-" + i + ".json")];
  const contents = [client, ...batches];
  files.forEach((file, i) => writeFileSync(join(dir, file), contents[i]));
  const stdout = invoke(["observe.py", files[0], files[1],
    "--client-sha256", sha(client), "--listener-sha256", sha(batches[0]),
    ...files.slice(2).flatMap(file => ["--supplement", file]),
    ...(pin === null ? [] : ["--series-sha256", pin]), ...flags], exit);
  files.forEach((file, i) => expect(readFileSync(join(dir, file), "utf8")).toBe(contents[i]));
  expect(stdout).not.toContain("private-");
  expect(stdout).not.toMatch(/[0-9a-f]{64}/);
  const report = JSON.parse(stdout);
  expect(report).toMatchObject({
    status: ["matched", "conflict", "insufficient", "unsupported"][exit], profile: scope.profile,
    executionVerified: false, sourceVerified: false, authorizationGranted: false, costVerified: false,
  });
  return report;
}

describe("pinned Trino listener supplements", () => {
  const fixed = JSON.stringify({ ...scope, attempts: [attempt(1)] });
  const success = listener(event(1));
  const cancelled = event(1, { name: "USER_CANCELED", code: 3 });

  const cohort = JSON.stringify({ ...scope, attempts: [attempt(1), attempt(2)] });
  const deliveries = (extras: string[]) => [success, ...extras];
  retainedSeriesChecks([listener(), listener(event(2, { name: "USER_CANCELED", code: 3 }))],
    files => seriesPin(cohort, deliveries(files)),
    (extras, exit, flags, pin) => series(cohort, deliveries(extras), exit, pin, flags));

  it("retained delivery series binds original client bytes and never clears a conflicting event", () => {
    const flags = ["--retain-series", "1", seriesPin(fixed, [success])];
    expect(series(fixed + "\n", [success], 1, undefined, flags).reason).toBe("retained_series");
    const result = series(fixed, [success, listener(cancelled)], 1, undefined, flags);
    expect(result.results[0].reason).toBe("ambiguous_completion");
    expect(result).not.toHaveProperty("seriesContinuity");
  });

  it("retained delivery series excludes denials and incomplete statistics from matches", () => {
    const denied = { ...attempt(3), decision: "denied", calls: 0, queryId: null };
    const client = JSON.stringify({ ...scope, attempts: [attempt(1), attempt(2), denied] });
    const partial = event(2);
    partial.statistics.complete = false;
    const flags = ["--retain-series", "1", seriesPin(client, [listener()])];
    const result = series(client, [listener(), listener(cancelled, partial)], 2, undefined, flags);
    expect(result.seriesContinuity).toEqual({ previousStatus: "insufficient", retainedBatches: 1, appendedBatches: 1,
      retainedMatches: [], newMatches: [0], unresolved: [1], denied: [2] });
  });

  it("recovers missing completions in separate deliveries without changing the client or counting replays twice", () => {
    const attempts = [attempt(1), attempt(2), attempt(3)];
    const client = JSON.stringify({ ...scope, attempts });
    const failure = event(3, { name: "SYNTAX_ERROR", code: 1 });
    const batches = [listener(), listener(event(2), failure), listener(cancelled, event(2))];
    expect(series(client, batches.slice(0, 1), 2).results.map((r: { reason: string }) => r.reason))
      .toEqual(["missing_event", "missing_event", "missing_event"]);
    expect(series(client, batches.slice(0, 2), 2).results).toMatchObject([
      { reason: "missing_event" }, { recordedOutcome: "succeeded" }, { recordedOutcome: "failed" },
    ]);
    const full = check(attempts, [cancelled, event(2), failure], 0);
    expect(series(client, batches, 0)).toEqual({ ...full, duplicateEvents: 1, listenerBatches: 3 });
    expect(series(client, [...batches, batches[2]], 0)).toEqual({ ...full, duplicateEvents: 3, listenerBatches: 4 });
  });

  it.each(["terminal", "usage", "partial"])("never replaces contradictory %s evidence, in either order", field => {
    const changed = field === "terminal" ? cancelled : event(1);
    if (field === "usage") changed.statistics.outputRows++;
    if (field === "partial") changed.statistics.complete = false;
    const other = listener(changed);
    for (const pair of [[success, other], [other, success]]) {
      expect(series(fixed, [...pair, success], 1)).toMatchObject({
        listenerBatches: 3, duplicateEvents: 1, results: [{ reason: "ambiguous_completion" }],
      });
    }
  });

  it("keeps a lost client ID unknown even with a late completion and exact replicas", () => {
    const client = JSON.stringify({ ...scope, attempts: [{ ...attempt(1), queryId: null }] });
    const large = success.replace('"physicalInputBytes":350', '"physicalInputBytes":9223372036854775807');
    expect(series(client, [listener(), large, large], 2).results[0]).toEqual({
      index: 0, status: "insufficient", reason: "client_id",
    });
    expect(series(fixed, [listener(), large], 0).results[0].usage.physicalInputBytes).toBe("9223372036854775807");
  });

  it("revisits a denial when activity appears after an initially empty capture", () => {
    const client = JSON.stringify({ ...scope, attempts: [probe("denied").row] });
    expect(series(client, [listener()], 0).results[0].recordedCalls).toBe(0);
    expect(series(client, [listener(), success], 1).results[0].reason).toBe("denied_activity");
  });

  it("invalidates both traces when a later batch reuses the first query ID", () => {
    const client = JSON.stringify({ ...scope, attempts: [attempt(1), attempt(2)] });
    const second = event(2);
    second.metadata.queryId = event(1).metadata.queryId;
    expect(series(client, [success, listener(second)], 1).results)
      .toMatchObject([{ status: "conflict" }, { status: "conflict" }]);
  });

  it.each(["tenantId", "clusterId"])("checks the %s of even an empty supplement before reporting any row", key => {
    const other = JSON.stringify({ ...scope, [key]: "private-other", events: [] });
    const report = series(fixed, [success, other], 1);
    expect(report.reason).toBe("scope");
    expect(report).not.toHaveProperty("results");
  });

  it("requires the retained series commitment, including the original client bytes and every batch position", () => {
    const conflict = listener(cancelled);
    const pin = seriesPin(fixed, [success, listener(), conflict]);
    for (const batches of [[success], [success, conflict], [success, conflict, listener()],
      [success, listener(), conflict + "\n"], [success, listener(), conflict, conflict]]) {
      const report = series(fixed, batches, 1, pin);
      expect(report.reason).toBe("series_pin");
      expect(report).not.toHaveProperty("results");
    }
    expect(series(fixed + "\n", [success, listener(), conflict], 1, pin).reason).toBe("series_pin");
    expect(series(fixed, [success, conflict], 3, null).reason).toBe("series_pin_required");
  });

  it("does not return a good prefix when a pinned supplement contains an invalid projection", () => {
    for (const bad of [success.replace('"events":', '"events":[],"events":'),
      success.replace('"483"', '"484"'), success.slice(0, -1)]) {
      expect(series(fixed, [success, bad], 3)).not.toHaveProperty("results");
    }
  });

  it("limits the entire set to 64 listener exports including the first", () => {
    const batches = [success, ...Array<string>(63).fill(listener())];
    expect(series(fixed, batches, 0).listenerBatches).toBe(64);
    expect(series(fixed, [...batches, listener()], 3)).not.toHaveProperty("results");
  });

  it("enforces the shared byte budget before deduplication", () => {
    const extra = listener().padEnd(4 * 1024 * 1024 - success.length);
    expect(series(fixed, [success, extra], 0).listenerBatches).toBe(2);
    expect(series(fixed, [success, extra + " "], 3)).not.toHaveProperty("results");
  });
});

describe("isolated Trino 483 probe", () => {
  it("does not call the host for a denial or an unknown decision", () => {
    const denied = probe("denied");
    expect(denied.calls).toEqual([]);
    expect(probe("unknown")).toEqual({ row: null, calls: [] });
    expect(check([denied.row], [], 0).results).toEqual([
      { index: 0, status: "matched", recordedOutcome: "denied", recordedCalls: 0 },
    ]);
    expect(check([denied.row], [event(1)], 1).results[0].reason).toBe("denied_activity");
    check([{ ...denied.row, calls: 1 }], [], 1);
  });

  it("binds only the returned ID and sends one fixed read with the expected trace", () => {
    const { row, calls } = probe("admitted");
    expect(row).toEqual(attempt(1));
    expect(calls).toEqual([["SELECT 1", { "X-Trino-Trace-Token": row.traceToken, "X-Trino-Source": "odap-probe" }]]);
    expect(check([row], [event(1)], 0).results[0]).toEqual({
      index: 0, status: "matched", recordedOutcome: "succeeded",
      usage: { physicalInputBytes: "350", physicalInputRows: "11", peakUserMemoryBytes: "177", outputRows: "1" },
    });
  });

  it.each(["timeout", "missing"] as const)("never resends or infers a client ID after %s", problem => {
    const { row, calls } = probe("admitted", problem);
    expect(calls).toHaveLength(1);
    expect(row).toEqual({ ...attempt(1), queryId: null });
    expect(check([row], [event(1)], 2).results[0].reason).toBe("client_id");
  });

  it("does not let a lost client ID mask a conflicting principal or write", () => {
    const row = { ...attempt(1), queryId: null };
    const wrongUser = event(1), write = event(1);
    wrongUser.context.user = "private-other";
    write.statistics.writtenRows = 1;
    expect(check([row], [wrongUser], 1).results[0].reason).toBe("binding");
    expect(check([row], [write], 1).results[0].reason).toBe("probe_scope");
    check([{ ...row, calls: 0 }], [event(1)], 1);
  });

  it("keeps failures and cancellations distinct regardless of delivery order", () => {
    const events = [event(2, { name: "USER_CANCELED", code: 3 }), event(1, { name: "SYNTAX_ERROR", code: 1 })];
    const report = check([attempt(1), attempt(2)], events, 0);
    expect(report.results.map((row: { recordedOutcome: string }) => row.recordedOutcome)).toEqual(["failed", "cancelled"]);
    expect(check([attempt(1), attempt(2)], events.reverse(), 0)).toEqual(report);
  });

  it("does not assume success, cancellation or zero usage after event loss", () => {
    expect(check([attempt(1)], [], 2).results).toEqual([
      { index: 0, status: "insufficient", reason: "missing_event" },
    ]);
    const incomplete = event(1);
    incomplete.statistics.complete = false;
    expect(check([attempt(1)], [incomplete], 2).results[0]).toEqual({
      index: 0, status: "insufficient", recordedOutcome: "succeeded", reason: "statistics",
    });
    incomplete.metadata.queryState = "FAILED";
    expect(check([attempt(1)], [incomplete], 2).results[0].reason).toBe("failure_info");
  });

  it("deduplicates identical events and rejects divergent copies in either order", () => {
    const original = event(1), changed = event(1);
    const once = check([attempt(1)], [original], 0);
    expect(check([attempt(1)], [original, changed], 0)).toEqual({ ...once, duplicateEvents: 1 });
    changed.statistics.physicalInputBytes++;
    for (const pair of [[original, changed], [changed, original]]) {
      expect(check([attempt(1)], pair, 1).results[0].reason).toBe("ambiguous_completion");
    }
  });

  it("rejects a repeated client submission and a second query under one trace", () => {
    check([{ ...attempt(1), calls: 2 }], [event(1)], 1);
    const second = event(2);
    second.context.traceToken = attempt(1).traceToken;
    check([attempt(1)], [event(1), second], 1);
    expect(check([attempt(1)], [event(1), event(2)], 1).unexpectedTraces).toBe(1);
  });

  it.each(["intentId", "traceToken", "queryId"] as const)("rejects reused client %s", key => {
    const rows = [attempt(1), { ...attempt(2), [key]: attempt(1)[key] }];
    expect(check(rows, [event(1), event(2)], 1).reason).toBe("reused_" + key);
  });

  it("cannot join swapped or duplicated query IDs by trace alone", () => {
    const a = event(1), b = event(2);
    a.metadata.queryId = b.metadata.queryId;
    const rows = [attempt(1), attempt(2)];
    for (const events of [[a, b], [b, a]]) {
      expect(check(rows, events, 1).results).toMatchObject([{ status: "conflict" }, { status: "conflict" }]);
    }
    b.metadata.queryId = "private-q1";
    check(rows, [a, b], 1);
  });

  it.each(["tenantId", "clusterId"])("refuses another %s", key => {
    expect(check([attempt(1)], [event(1)], 1, { change: { [key]: "private-other" } }).reason).toBe("scope");
  });

  it.each(["user", "source", "traceToken", "queryType"] as const)("refuses changed event %s", key => {
    const item = event(1);
    item.context[key] = "private-other";
    check([attempt(1)], [item], 1);
  });

  it.each(["writtenBytes", "writtenRows"] as const)("flags nonzero %s as inconsistent with a read", key => {
    const item = event(1);
    item.statistics[key] = 1;
    check([attempt(1)], [item], 1);
  });

  it("does not treat any failure or disputed code as confirmed cancellation", () => {
    check([attempt(1)], [event(1, { name: "USER_CANCELED", code: 1 })], 1);
    check([attempt(1)], [event(1, { name: "SYNTAX_ERROR", code: 3 })], 1);
    const item = event(1, { name: "USER_CANCELED", code: 3 });
    item.metadata.queryState = "FINISHED";
    check([attempt(1)], [item], 1);
  });

  it("preserves long counters without silently rounding or coercing values", () => {
    const raw = (value: string) => (text: string) => text.replace('"physicalInputBytes":350', '"physicalInputBytes":' + value);
    const max = "9223372036854775807";
    expect(check([attempt(1)], [event(1)], 0, { raw: raw(max) }).results[0].usage.physicalInputBytes).toBe(max);
    for (const bad of ["9223372036854775808", "1.0", "-1", "true", "null"]) {
      check([attempt(1)], [event(1)], 3, { raw: raw(bad) });
    }
  });

  it.each(["client", "listener"] as const)("rejects stale %s pin without interpreting rows", stale => {
    expect(check([attempt(1)], [event(1)], 1, { stale }).reason).toBe("pin");
  });

  it("rejects raw query data, duplicate fields, oversized payloads and unknown versions", () => {
    const item = event(1);
    for (const raw of [
      (s: string) => s.replace('"queryId":', '"query":"private-sql","queryId":'),
      (s: string) => s.replace('"queryId":', '"queryId":"private-extra","queryId":'),
      (s: string) => s + " ".repeat(4 * 1024 * 1024),
    ]) check([attempt(1)], [item], 3, { raw });
    item.context.serverVersion = "other";
    check([attempt(1)], [item], 3);
    check([], [], 3);
    check([attempt(1)], [], 3, { change: { profile: "v2" } });
  });
});
