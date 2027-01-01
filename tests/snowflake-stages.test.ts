import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { at, delivery, pair, sha, snowflakePin } from "./fixtures/observations";

const dir = mkdtempSync(join(tmpdir(), "snowflake-stages-"));
copyFileSync("integrations/snowflake/reconcile.py", join(dir, "reconcile.py"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function sample() {
  const { expected, observed } = pair();
  const { tenantId, accountId, cutoffAt, requests } = expected;
  const generations = requests.map(({ requestId, intentId, agentId, threadId, traceId, viewId, definitionDigest }, i) => ({
    requestId, intentId, agentId, threadId, traceId, viewId, definitionDigest,
    statementDigest: sha("private-statement-" + i), generatedAt: at(7),
  }));
  const admissions = requests.map(({ requestId, intentId, principalId, roleId }, i) => ({
    requestId, intentId, principalId, roleId, queryId: observed.spans[i].queryId,
    statementDigest: generations[i].statementDigest, acceptedAt: at(10),
  }));
  const returns = admissions.map(({ requestId, intentId, principalId, queryId }) => ({
    requestId, intentId, principalId, queryId, returnedAt: at(13),
  }));
  const stages = {
    profile: "odap-snowflake-stages/v1", tenantId, accountId, cutoffAt,
    requestsSha256: sha(JSON.stringify(expected)), observationsSha256: sha(JSON.stringify(observed)),
    generations, admissions, returns,
  };
  return { expected, observed, stages };
}

type Sample = ReturnType<typeof sample>;
function run({ expected, observed, stages }: Sample, exit: number, flags?: string[]) {
  const left = JSON.stringify(expected);
  const right = JSON.stringify(observed);
  const events = JSON.stringify(stages);
  writeFileSync(join(dir, "requests"), left);
  writeFileSync(join(dir, "observations"), right);
  writeFileSync(join(dir, "events"), events);
  const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const result = spawnSync(python, [
    "-I", "-B", "-S", "reconcile.py", "requests", "observations",
    "--requests-sha256", sha(left), "--observations-sha256", sha(right),
    ...(flags ?? ["--stages", "events", "--stages-sha256", sha(events)]),
  ], { cwd: dir, encoding: "utf8", windowsHide: true });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.stderr).toBe("");
  expect(result.status, result.stdout).toBe(exit);
  expect(result.stdout).not.toMatch(/private-|[0-9a-f]{64}|2026-12-17/);
  const report = JSON.parse(result.stdout);
  if (exit === 3 && !report.stageProfile) {
    expect(report).toMatchObject({ status: "unsupported", reason: "input" });
  } else expect(report).toMatchObject({
    stageProfile: "odap-snowflake-stages/v1", status: ["matched", "conflict", "insufficient", "unsupported"][exit],
    deliveryVerified: false, approvalVerified: false, costVerified: false, sourceVerified: false,
  });
  if (exit === 1 || exit === 3) expect(report).not.toHaveProperty("results");
  return report;
}

function pinExport(input: Sample) {
  input.stages.observationsSha256 = sha(JSON.stringify(input.observed));
  return input;
}

function delayedHistory() {
  const input = sample();
  const [query] = input.observed.queries.splice(0, 1);
  const late = delivery(50, { queries: [{ ...query, observedAt: at(49) }] });
  return { input: pinExport(input), late };
}

function follow(input: Sample, batches: Sample["observed"][], retained = 1) {
  const raw = batches.map(batch => JSON.stringify(batch));
  const files = raw.flatMap((text, index) => {
    const path = "late-" + index;
    writeFileSync(join(dir, path), text);
    return ["--supplement", path];
  });
  return ["--follow-stages", "events", "--stages-sha256", sha(JSON.stringify(input.stages)), ...files,
    "--series-sha256", snowflakePin(input, raw),
    "--retain-series", String(retained), snowflakePin(input, raw.slice(0, retained - 1))];
}

describe("late history with the original stage evidence", () => {
  it("correlates a new match without modifying the initial pair or client receipt", () => {
    const { input, late } = delayedHistory();
    expect(run(input, 2).results[0]).toMatchObject({
      missing: ["query"], clientReturnRecorded: true, resultReturnCorrelated: false,
    });
    const result = run(input, 0, follow(input, [late]));
    expect(result.results[0]).toMatchObject({ recordedOutcome: "success", resultReturnCorrelated: true });
    expect(result.observationBatches).toBe(2);
    expect(result.seriesContinuity).toEqual({
      retainedBatches: 1, appendedBatches: 1, previousStatus: "insufficient",
      retainedMatches: [1], newMatches: [0], unresolved: [], denied: [],
    });
  });

  it("does not count a successful query without a client return as a stage match in either window", () => {
    const { input, late } = delayedHistory();
    input.stages.returns.shift();
    const result = run(input, 2, follow(input, [late, delivery(55)], 2));
    expect(result.results[0]).toMatchObject({
      missing: ["client_return"], recordedOutcome: "success", resultReturnCorrelated: false,
    });
    expect(result.seriesContinuity).toMatchObject({
      previousStatus: "insufficient", retainedMatches: [1], newMatches: [], unresolved: [0],
    });
  });

  it("distinguishes late failure from delivery and rejects a contradictory receipt", () => {
    const { input, late } = delayedHistory();
    late.queries[0].outcome = "fail";
    expect(run(input, 1, follow(input, [late])).reason).toBe("failed_return");
    input.stages.returns.shift();
    late.queries[0].endedAt = at(45);
    expect(run(input, 0, follow(input, [late])).results[0]).toMatchObject({
      recordedOutcome: "fail", clientReturnRecorded: false, resultReturnCorrelated: false,
    });
  });

  it("never extends the sidecar horizon or accepts return before completion", () => {
    const { input, late } = delayedHistory();
    late.queries[0].endedAt = at(43);
    expect(run(input, 1, follow(input, [late])).reason).toBe("stage_time");
    input.stages.returns[0].returnedAt = at(45);
    expect(run(input, 1, follow(input, [late])).reason).toBe("stage_time");
  });

  it("checks the original stage pin, both series pins and the first observation window", () => {
    const { input, late } = delayedHistory();
    const args = follow(input, [late]);
    for (const [flag, reason] of [["--stages-sha256", "pin"], ["--series-sha256", "series_pin"],
      ["--retain-series", "retained_series"]]) {
      const changed = [...args];
      changed[changed.indexOf(flag) + (flag === "--retain-series" ? 2 : 1)] = sha("replacement");
      expect(run(input, 1, changed).reason).toBe(reason);
    }
    late.queries[0].observedAt = at(40);
    expect(run(input, 1, follow(input, [late])).reason).toBe("backdated_observation");
  });

  it("requires an explicit follow-up, new observations and a retained prefix", () => {
    const { input, late } = delayedHistory();
    const args = follow(input, [late]);
    run(input, 3, [...args, "--stages", "events"]);
    run(input, 3, [...args, "--follow-stages", "events"]);
    run(input, 3, args.slice(0, -3));
    run(input, 3, args.filter((_, i) => i !== 2 && i !== 3));
    run(input, 3, args.filter((_, i) => i !== 6 && i !== 7));
    run(input, 3, follow(input, []));
    run(input, 3, follow(input, [late], 2));
  });
});

describe("offline Snowflake stage correlation", () => {
  it("links out-of-order records by receiver, including a return captured before the history export", () => {
    const input = sample();
    input.stages.admissions.reverse();
    input.stages.returns.reverse();
    expect(run(input, 0).results).toEqual([0, 1].map(index => ({
      index, status: "matched", missing: [], generationRecorded: true, admissionRecorded: true,
      recordedOutcome: "success", clientReturnRecorded: true, resultReturnCorrelated: true,
    })));
  });

  it("requires no invented job for generation and never infers acceptance, execution or return", () => {
    const input = sample();
    input.observed.spans.shift();
    input.observed.queries = [];
    input.stages.admissions.shift();
    input.stages.returns = [];
    expect(run(pinExport(input), 2).results).toMatchObject([
      { generationRecorded: true, admissionRecorded: false, recordedOutcome: "unknown",
        clientReturnRecorded: false, resultReturnCorrelated: false, missing: ["span", "admission", "client_return"] },
      { admissionRecorded: true, recordedOutcome: "unknown", resultReturnCorrelated: false,
        missing: ["query", "client_return"] },
    ]);
  });

  it("distinguishes a missing client receipt from a missing admission even after query success", () => {
    const input = sample();
    input.stages.returns.shift();
    input.stages.admissions.pop();
    expect(run(input, 2).results).toMatchObject([
      { recordedOutcome: "success", clientReturnRecorded: false, missing: ["client_return"], resultReturnCorrelated: false },
      { recordedOutcome: "success", clientReturnRecorded: true, missing: ["admission"], resultReturnCorrelated: false },
    ]);
  });

  it("never infers the generation record from the submitted statement digest", () => {
    const input = sample();
    input.stages.generations.shift();
    expect(run(input, 2).results[0]).toMatchObject({
      generationRecorded: false, admissionRecorded: true, recordedOutcome: "success",
      clientReturnRecorded: true, missing: ["generation"], resultReturnCorrelated: false,
    });
  });

  it.each(["fail", "incident"])("can correlate %s but rejects a successful return for it", outcome => {
    const input = sample();
    input.observed.queries[0].outcome = outcome;
    expect(run(pinExport(input), 1).reason).toBe("failed_return");
    input.stages.returns.shift();
    expect(run(input, 0).results[0]).toMatchObject({
      recordedOutcome: outcome, clientReturnRecorded: false, resultReturnCorrelated: false,
    });
  });

  it("does not let the sidecar replace the pinned view, span, or history", () => {
    const input = sample();
    input.observed.spans.shift();
    input.observed.views = [];
    const report = run(pinExport(input), 2);
    expect(report.unlinkedQueries).toBe(1);
    expect(report.results[0]).toMatchObject({ recordedOutcome: "unknown", missing: ["view", "span"], resultReturnCorrelated: false });
    expect(report.results[1]).toMatchObject({ missing: ["view"], resultReturnCorrelated: false });
    input.observed.queries[0].roleId = "other";
    expect(run(pinExport(input), 1).reason).toBe("query_identity");
  });

  const conflicts: Record<string, (input: Sample) => void> = {
    tenant: ({ stages }) => { stages.tenantId = "other"; },
    account: ({ stages }) => { stages.accountId = "other"; },
    cutoff: ({ stages }) => { stages.cutoffAt = at(41); },
    requests: ({ expected }) => { expected.requests[0].dueAt = at(21); },
    observations: ({ observed }) => { observed.queries.reverse(); },
    view: ({ stages }) => { stages.generations[0].definitionDigest = sha("other"); },
    trace: ({ stages, expected }) => { stages.generations[0].traceId = expected.requests[1].traceId; },
    intent: ({ stages }) => { stages.admissions[0].intentId = stages.admissions[1].intentId; },
    role: ({ stages }) => { stages.admissions[0].roleId = stages.admissions[1].roleId; },
    principal: ({ stages }) => { stages.returns[0].principalId = "other"; },
    digest: ({ stages }) => { stages.admissions[0].statementDigest = sha("other"); },
    job: ({ stages }) => { stages.returns[0].queryId = "other"; },
    extra: ({ stages }) => { stages.returns[0].requestId = "other"; },
    repeated: ({ stages }) => { stages.returns.push(stages.returns[0]); },
    early: ({ stages }) => { stages.generations[0].generatedAt = at(4); },
    beforeGeneration: input => {
      input.observed.spans[0].observedAt = at(6);
      pinExport(input);
    },
    inverted: ({ stages }) => { stages.admissions[0].acceptedAt = at(6); },
    afterExecution: ({ stages }) => { stages.admissions[0].acceptedAt = at(13); },
    beforeExecution: ({ stages }) => { stages.returns[0].returnedAt = at(11); },
    future: ({ stages }) => { stages.returns[0].returnedAt = at(41); },
    history: input => {
      input.observed.queries[0].principalId = "other";
      pinExport(input);
    },
    timeWithoutSpan: input => {
      input.observed.spans.shift();
      input.observed.queries[0].observedAt = at(9);
      pinExport(input);
    },
    reuseWithoutSpans: input => {
      input.observed.spans = [];
      input.observed.queries = [];
      input.stages.returns = [];
      input.stages.admissions[0].queryId = input.stages.admissions[1].queryId;
      pinExport(input);
    },
    timeAcrossGap: input => {
      input.stages.admissions = [];
      input.observed.queries = [];
      input.stages.returns[0].returnedAt = at(6);
      pinExport(input);
    },
  };
  it.each(Object.keys(conflicts))("prioritizes %s conflict over missing evidence", name => {
    const input = sample();
    input.stages.generations.pop();
    conflicts[name](input);
    run(input, 1);
  });

  it("requires exactly one pinned file, never downgrades to pair or series validation", () => {
    const input = sample();
    const file = ["--stages", "events"];
    const pin = ["--stages-sha256", sha(JSON.stringify(input.stages))];
    run(input, 1, [...file, "--stages-sha256", sha("stale")]);
    run(input, 3, file);
    run(input, 3, pin);
    for (const extra of [file, pin, ["--requests-sha256", sha("other")], ["--observations-sha256", sha("other")],
      ["--private-path", "private-directory"], ["--series-sha256", sha("other")], ["--supplement", "events"],
      ["--retain-series", "1", sha("prior")]]) {
      run(input, 3, [...file, ...pin, ...extra]);
    }
  });

  it("rejects unrecognized fields, unsupported profiles and malformed digests without echoing data", () => {
    const input = sample();
    input.stages.profile = "other";
    run(input, 3);
    const malformed = sample();
    malformed.stages.generations[0].statementDigest = "private-statement";
    run(malformed, 3);
    const extra = sample();
    Object.assign(extra.stages.returns[0], { rows: "private-rows" });
    run(extra, 3);
  });
});
