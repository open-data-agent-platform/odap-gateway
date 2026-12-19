import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalControlJson } from "../lib/control-objects";
import { at, attempt, delivery, event, listener, pair, sha, snowflakePin, trinoPin, trinoScope } from "./fixtures/observations";

const dir = mkdtempSync(join(tmpdir(), "observation-coverage-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
for (const file of ["observations/compare.py", "snowflake/reconcile.py", "trino/observe.py"]) {
  mkdirSync(join(dir, "integrations", file.split("/")[0]), { recursive: true });
  copyFileSync("integrations/" + file, join(dir, "integrations", file));
}

function cohort() {
  const sf = pair();
  const attempts = [attempt(2), attempt(1)];
  const map = {
    format: "paired-observations-1", tenantId: trinoScope.tenantId,
    accountId: sf.expected.accountId, clusterId: trinoScope.clusterId,
    cases: sf.expected.requests.map((row, i) => {
      const { intentId, traceToken, user } = attempts[1 - i];
      return { snowflake: { ...row }, trino: { intentId, traceToken, user }, expected: i ? "failed" : "succeeded" };
    }),
  };
  const late = { ...sf.observed.queries.pop()!, observedAt: at(45), outcome: "fail" };
  const failure = event(2, { name: "OTHER", code: 4 });
  // The two old matches cover different requests. Neither pair is complete yet.
  return { sf, map, attempts, late, failure, extras: [listener(), listener(event(1))] };
}

type Cohort = ReturnType<typeof cohort>;
function command(c: Cohort) {
  const save = (name: string, data: string) => { writeFileSync(join(dir, name), data); return name; };
  const plan = JSON.stringify(c.map);
  const client = JSON.stringify({ ...trinoScope, attempts: c.attempts });
  const series = [listener(c.failure), ...c.extras];
  const extra = JSON.stringify(delivery(45, { queries: [c.late] }));
  return [
    "--mapping", save("map.json", plan), sha(plan),
    "--snowflake", save("requests.json", JSON.stringify(c.sf.expected)),
    save("observed.json", JSON.stringify(c.sf.observed)), save("more.json", extra),
    "--snowflake-pins", "1", snowflakePin(c.sf, []), snowflakePin(c.sf, [extra]),
    "--trino", save("client.json", client), ...series.map((raw, i) => save("listener" + i + ".json", raw)),
    "--trino-pins", "2", trinoPin(client, series.slice(0, 2)), trinoPin(client, series),
  ];
}

function run(args: string[], exit: number) {
  const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const result = spawnSync(python, ["-I", "-S", "-B", "integrations/observations/compare.py", ...args],
    { cwd: dir, encoding: "utf8", timeout: 10000, windowsHide: true });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(exit);
  expect(result.stdout).not.toMatch(/private-|[a-f0-9]{64}|\.json|202[456]|revenue|orders|metric-read/);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ status: ["matched", "conflict", "insufficient", "unsupported"][exit],
    sourceVerified: false, executionVerified: false, sameWorkloadVerified: false, authorizationGranted: false });
  if (exit === 1) {
    expect(report).not.toHaveProperty("cases");
    expect(report).not.toHaveProperty("coverage");
    expect(report).not.toHaveProperty("platforms");
  }
  return report;
}

it("joins complementary old matches by registered identity, not position or count", () => {
  const c = cohort();
  c.map.cases.reverse();
  const report = run(command(c), 0);
  expect(report.coverage).toEqual({ retained: [0, 2], current: [2, 2], recovered: [2, 2] });
  expect(report.cases).toEqual([
    { index: 0, snowflake: "new", trino: "retained", status: "new" },
    { index: 1, snowflake: "retained", trino: "new", status: "new" },
  ]);
  for (const key of ["snowflake", "trino"]) {
    expect(report.platforms[key].coverage).toEqual({ retained: [1, 2], current: [2, 2], recovered: [1, 1] });
  }
});

it("does not invent a recovery rate for an already complete retained pair", () => {
  const args = command(cohort());
  for (const [key, count] of [["snowflake", "2"], ["trino", "3"]]) {
    const i = args.indexOf("--" + key + "-pins");
    args[i + 1] = count;
    args[i + 2] = args[i + 3];
  }
  expect(run(args, 0).coverage).toEqual({ retained: [2, 2], current: [2, 2], recovered: null });
});

it("counts only previously incomplete pairs in the recovery denominator", () => {
  const args = command(cohort());
  const i = args.indexOf("--trino-pins");
  args[i + 1] = "3";
  args[i + 2] = args[i + 3];
  expect(run(args, 0).coverage).toEqual({ retained: [1, 2], current: [2, 2], recovered: [1, 1] });
});

it("returns no coverage without all independently retained pins", () => {
  const args = command(cohort());
  args[args.indexOf("--trino-pins") + 2] = "-";
  const report = run(args, 2);
  expect(report.reason).toBe("missing_pin");
  expect(report).not.toHaveProperty("coverage");
});

it("rejects a rewritten replay even if the entire current delivery is re-pinned", () => {
  const c = cohort();
  const old = command(c);
  c.extras[0] += "\n";
  const changed = command(c);
  const prior = old.indexOf("--trino-pins") + 2;
  changed[prior] = old[prior];
  expect(run(changed, 1).platform).toBe("trino");
});

it("keeps filenames out of diagnostics on unreadable input and parser errors", () => {
  const args = command(cohort());
  args[1] = "private-missing.json";
  expect(run(args, 3)).not.toHaveProperty("cases");
  expect(run(["--private-unrecognized"], 3)).not.toHaveProperty("coverage");
});

it("keeps a missing completion and incomplete usage in the registered denominator", () => {
  const c = cohort();
  c.extras.pop();
  expect(run(command(c), 2).coverage).toEqual({ retained: [0, 2], current: [1, 2], recovered: [1, 2] });
  c.failure.statistics.complete = false;
  const report = run(command(c), 2);
  expect(report.coverage.current).toEqual([0, 2]);
  expect(report.cases.map((r: {status: string}) => r.status)).toEqual(["pending", "pending"]);
});

it("preserves batch insufficiency even when all mapped requests match", () => {
  const c = cohort();
  c.sf.observed.queries.push({ ...c.sf.observed.queries[0], queryId: "orphan" });
  const report = run(command(c), 2);
  expect(report.coverage.current).toEqual([2, 2]);
  expect(report.platforms.snowflake.currentStatus).toBe("insufficient");
});

it.each(["incident", "cancelled", "denied"])("does not count %s as a common outcome", kind => {
  const c = cohort();
  if (kind === "incident") c.late.outcome = "incident";
  if (kind === "cancelled") c.failure = event(2, { name: "USER_CANCELED", code: 3 });
  if (kind === "denied") {
    Object.assign(c.attempts[1], { decision: "denied", calls: 0, queryId: null });
    c.extras.pop();
  }
  const report = run(command(c), 3);
  expect(report.coverage.current).toEqual([1, 2]);
  expect(report.cases[kind === "denied" ? 0 : 1].status).toBe("unsupported");
});

it("rejects a common wrong outcome and a wrong terminal even with incomplete usage", () => {
  const c = cohort();
  c.late.outcome = "success";
  c.failure = event(2);
  expect(run(command(c), 1).reason).toBe("outcome");
  c.late.outcome = "fail";
  c.failure.statistics.complete = false;
  expect(run(command(c), 1).reason).toBe("outcome");
});

it.each(["tenantId", "accountId", "clusterId"] as const)("pins %s independently", key => {
  const c = cohort();
  c.map[key] = "private-peer";
  expect(run(command(c), 1).reason).toBe("scope");
});

it.each(["omit", "repeat", "role", "user", "deadline"])("rejects a re-pinned %s binding", change => {
  const c = cohort();
  const [a, b] = c.map.cases;
  if (change === "omit") c.map.cases.pop();
  if (change === "repeat") b.trino = a.trino;
  if (change === "role") a.snowflake.roleId = "private-other";
  if (change === "user") b.trino.user = "private-other";
  if (change === "deadline") a.snowflake.dueAt = at(21);
  expect(run(command(c), 1).reason).toBe("binding");
});

it.each(["--mapping", "--snowflake-pins", "--trino-pins"])("requires independent %s pins", flag => {
  const args = command(cohort());
  const i = args.indexOf(flag);
  for (const k of flag === "--mapping" ? [2] : [2, 3]) {
    const changed = [...args];
    changed[i + k] = sha("different");
    run(changed, 1);
  }
});

it("does not let an unsupported adapter obscure a conflict on the other side", () => {
  const c = cohort();
  c.extras.push("{");
  c.sf.observed.queries[0].roleId = "private-other";
  run(command(c), 1);
});

it("rejects unknown inputs, duplicate fields and ambiguous flags without publishing rows", () => {
  const c = cohort();
  const args = command(c);
  const raw = '{"cases":[],' + JSON.stringify(c.map).slice(1);
  writeFileSync(join(dir, "map.json"), raw);
  args[2] = sha(raw);
  expect(run(args, 3)).not.toHaveProperty("cases");
  c.map.cases[0].expected = "approved";
  expect(run(command(c), 3)).not.toHaveProperty("cases");
  const valid = command(cohort());
  expect(run([...valid, ...valid.slice(0, 3)], 3)).not.toHaveProperty("cases");
});

describe("paired client actions", () => {
  const metric = (year: number) => canonicalControlJson({
    profile: "odap.metric-read.v1", target: "orders", metricId: "revenue", parameters: { year },
  });

  function captures(c = cohort(), actions = [metric(2026), metric(2025)]) {
    const args = command(c);
    const mapping = { ...c.map, format: "paired-observations-actions-1",
      cases: c.map.cases.map((row, i) => ({ ...row, actionDigest: "sha256:" + sha(actions[i]) })) };
    const raw = JSON.stringify(mapping);
    writeFileSync(join(dir, "map.json"), raw);
    args[2] = sha(raw);
    const rows = (side: "snowflake" | "trino") => mapping.cases.map((row, i) =>
      ({ mappingSha256: args[2], binding: row[side], actionUtf8: actions[i] }));
    return { args, snowflake: rows("snowflake"), trino: rows("trino") };
  }

  function journals(data: ReturnType<typeof captures>) {
    const args = [...data.args];
    for (const side of ["snowflake", "trino"] as const) {
      const file = side + ".jsonl";
      const raw = data[side].map(row => JSON.stringify(row) + "\n").join("");
      writeFileSync(join(dir, file), raw);
      args.push("--" + side + "-actions", file, sha(raw));
    }
    return args;
  }

  function blocked(args: string[], exit: number) {
    const result = run(args, exit);
    for (const key of ["cases", "coverage", "platforms", "clientActionsMatched"]) {
      expect(result).not.toHaveProperty(key);
    }
    return result;
  }

  it("checks the recorded bytes without trusting row order or promoting source authenticity", () => {
    const baseline = run(command(cohort()), 0);
    expect(baseline).not.toHaveProperty("clientActionsMatched");
    const data = captures();
    data.trino.reverse();
    expect(run(journals(data), 0)).toEqual({ ...baseline, clientActionsMatched: { snowflake: 2, trino: 2 } });
  });

  it("can bind the same action to two different intents without merging them", () => {
    const raw = canonicalControlJson({ profile: "odap.metric-read.v1", target: "orders", metricId: "net",
      parameters: { active: false, group: "west", amount: -Number.MAX_SAFE_INTEGER } });
    expect(run(journals(captures(cohort(), [raw, raw])), 0).coverage.current).toEqual([2, 2]);
  });

  it("does not accept a common wrong year or a swap between valid registered actions", () => {
    const data = captures();
    for (const side of ["snowflake", "trino"] as const) data[side][0].actionUtf8 = metric(2024);
    expect(blocked(journals(data), 1).reason).toBe("action_digest");
    const swapped = captures();
    swapped.trino[1].actionUtf8 = metric(2026);
    swapped.trino[0].actionUtf8 = metric(2025);
    expect(blocked(journals(swapped), 1).platform).toBe("trino");
  });

  it.each(["snowflake", "trino"] as const)("does not normalize edited %s request bytes", side => {
    const data = captures();
    data[side][0].actionUtf8 += " ";
    expect(blocked(journals(data), 1)).toMatchObject({ platform: side, reason: "action_digest" });
  });

  it.each(["snowflake", "trino"] as const)("rejects re-pinned %s substitutions and duplicates", side => {
    const data = captures();
    const row = data[side][0];
    row.mappingSha256 = sha("another mapping");
    expect(blocked(journals(data), 1).reason).toBe("action_mapping");
    row.mappingSha256 = data.args[2];
    data[side].push(row);
    expect(blocked(journals(data), 1).reason).toBe("action_roster");
    data[side].pop();
    row.binding.intentId = "private-foreign";
    expect(blocked(journals(data), 1).reason).toBe("action_roster");
  });

  it("binds both the original Snowflake deadline and the Trino user", () => {
    for (const side of ["snowflake", "trino"] as const) {
      const data = captures();
      Object.assign(data[side][0].binding, side === "snowflake" ? { dueAt: at(21) } : { user: "private-other" });
      expect(blocked(journals(data), 1).reason).toBe("action_binding");
    }
  });

  it("requires independent file pins, even for identical parsed journal rows", () => {
    const args = journals(captures());
    for (const side of ["snowflake", "trino"]) {
      const changed = [...args];
      changed[args.indexOf("--" + side + "-actions") + 2] = sha("different");
      expect(blocked(changed, 1).reason).toBe("action_pin");
    }
  });

  it("never falls back silently when one or both client journals are missing", () => {
    const data = captures();
    const args = journals(data);
    blocked(data.args, 2);
    blocked(args.slice(0, -3), 2);
    blocked([...args.slice(0, -1), "-"], 2);
    blocked([...args.slice(0, -2), "private-missing.jsonl", args.at(-1)!], 2);
    data.snowflake.pop();
    blocked(journals(data), 2);
  });

  it("surfaces conflicts despite a missing or unreadable peer capture", () => {
    const data = captures();
    data.trino[0].actionUtf8 = metric(2024);
    data.snowflake.pop();
    expect(blocked(journals(data), 1).platform).toBe("trino");
    const args = journals(data);
    args[args.indexOf("--snowflake-actions") + 2] = "-";
    expect(blocked(args, 1).platform).toBe("trino");
  });

  it("does not accept journals for a legacy mapping or repeated flags", () => {
    const args = journals(captures());
    blocked([...command(cohort()), ...args.slice(-6)], 3);
    const valid = journals(captures());
    blocked([...valid, ...valid.slice(-3)], 3);
  });

  it("keeps missing observations and unsupported outcomes separate from matched actions", () => {
    const c = cohort();
    c.extras.pop();
    expect(run(journals(captures(c)), 2)).toMatchObject({ clientActionsMatched: { snowflake: 2, trino: 2 },
      coverage: { current: [1, 2] } });
    c.late.outcome = "incident";
    expect(run(journals(captures(c)), 3).coverage.current).toEqual([0, 2]);
  });

  it.each(["noncanonical", "duplicate", "unsafe", "unknown", "null", "float"])(
    "rejects even a pre-registered %s action outside the supported subset", kind => {
      const raw = metric(2026);
      const changes: Record<string, string> = {
        noncanonical: raw + "\n", duplicate: raw.replace('"year":', '"year":2025,"year":'),
        unsafe: raw.replace("2026", "9007199254740992"), unknown: raw.replace("metric-read", "other"),
        null: raw.replace("2026", "null"), float: raw.replace("2026", "1.5"),
      };
      blocked(journals(captures(cohort(), [changes[kind], raw])), 3);
    });

  it("requires one well-formed action digest per registered request", () => {
    const c = cohort();
    const args = journals(captures(c));
    for (const digest of [undefined, sha("no prefix"), "sha256:bad", 42]) {
      const raw = JSON.stringify({ ...c.map, format: "paired-observations-actions-1",
        cases: c.map.cases.map((row, i) => ({ ...row, actionDigest: i ? digest : "sha256:" + sha(metric(2026)) })) });
      writeFileSync(join(dir, "map.json"), raw);
      args[2] = sha(raw);
      blocked(args, 3);
    }
  });

  it("rejects a peer journal even with the correct digest of that file", () => {
    const args = journals(captures());
    const i = args.indexOf("--snowflake-actions");
    blocked([...args.slice(0, -2), args[i + 1], args[i + 2]], 1);
  });

  it("keeps an observation conflict visible when the client journal is unavailable", () => {
    const c = cohort();
    c.late.outcome = "success";
    expect(blocked(captures(c).args, 1).reason).toBe("outcome");
  });

  it("rejects truncated, oversized, duplicate-key and digest-only journals", () => {
    const data = captures();
    const args = journals(data);
    const line = JSON.stringify(data.trino[0]);
    for (const raw of [line, line.padEnd(65536) + "\n", " ".repeat(4 * 1024 * 1024) + "\n",
      '{"binding":{},' + line.slice(1) + "\n", line.replace("actionUtf8", "actionDigest") + "\n"]) {
      writeFileSync(join(dir, "trino.jsonl"), raw);
      blocked([...args.slice(0, -1), sha(raw)], 3);
    }
  });
});
