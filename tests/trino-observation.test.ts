import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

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
