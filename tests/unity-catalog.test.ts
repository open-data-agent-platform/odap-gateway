import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const tool = resolve("integrations/unity-catalog/review.mjs");
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const view = `version: 1.1
source: demo.sales.orders
dimensions:
  - name: Year
    expr: order_year
measures:
  - name: Net Amount
    expr: SUM(net_amount)
  - name: Units
    expr: COUNT(*)
`;
const scope = {
  format: "unity-modeled-views-1", tenantId: "tenant-a", instance: "warehouse-a",
  metastoreId: "store-a", binding: "report-a", measure: "Net Amount",
};
const capture = {
  tableId: "table-a", fullName: "demo.sales.metric", sourceRevision: "rev-a",
  capturedAt: "2026-11-01T00:00:00.000Z", viewSha256: digest(view),
  mappingSha256: digest("mapping"), certificationSha256: digest("certification"),
};
const later = { ...capture, capturedAt: "2026-11-02T00:00:00.000Z" };
const latest = { ...capture, capturedAt: "2026-11-03T00:00:00.000Z" };
const changed = view.replace("SUM(net_amount)", "SUM(net_amount - discount)");
const revised = { ...later, sourceRevision: "rev-b", viewSha256: digest(changed) };
let dir: string;

function command(code: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [tool, ...args], {
    cwd: dir, encoding: "utf8", timeout: 10000, windowsHide: true,
    env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot },
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(code);
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  expect(result.stdout).not.toMatch(/demo|tenant-a|Net Amount|net_amount|report-a|table-a|warehouse|private|SUM|store-a/);
  const report = JSON.parse(result.stdout);
  expect(result.stdout).toBe(JSON.stringify(report) + "\n");
  expect(report).toMatchObject({ status: ["checked", "conflict", "insufficient", "unsupported"][code],
    authorizationGranted: false, sourceAuthenticated: false, published: false });
  if (code) {
    expect(Object.keys(report).sort()).toEqual(["authorizationGranted", "published", "reason", "sourceAuthenticated", "status"]);
  }
  return report;
}

function run(code: number, captures: unknown[], views: (string | Buffer)[], change: Record<string, unknown> = {}) {
  const raw = JSON.stringify({ ...scope, ...change, captures });
  writeFileSync(join(dir, "private.json"), raw);
  const paths = views.map((data, i) => {
    const file = "private-" + i + ".yaml";
    writeFileSync(join(dir, file), data);
    return file;
  });
  return command(code, "--authorized", "private.json", digest(raw), ...paths);
}

describe("Unity Catalog offline metric view review", () => {
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "unity-review-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("replays the documented example with the exact published pin", () => {
    const guide = readFileSync("integrations/unity-catalog/README.md", "utf8").replaceAll("\r\n", "\n");
    const block = (lang: string) => guide.split("```" + lang + "\n")[1].split("```")[0];
    writeFileSync(join(dir, "metric.yaml"), block("yaml"));
    writeFileSync(join(dir, "registry.json"), block("json"));
    const args = block("sh").trim().split(" ");
    expect(args.slice(0, 2)).toEqual(["node", "integrations/unity-catalog/review.mjs"]);
    expect(command(0, ...args.slice(2))).toMatchObject({ reviews: 1, entries: [{ reason: "initial" }] });
  });

  it("is deterministic and deduplicates exact replays and later recaptures", () => {
    const invoke = () => run(0, [capture, capture, later], [view, view, view]);
    const result = invoke();
    expect(invoke()).toEqual(result);
    expect(result.reviews).toBe(1);
    const revision = result.entries[0].revision;
    expect(revision).toMatch(/^[0-9a-f]{64}$/);
    expect(result.entries).toEqual([
      { index: 0, decision: "review", reason: "initial", revision },
      { index: 1, decision: "repeat", reason: "same-input", revision },
      { index: 2, decision: "repeat", reason: "same-input", revision },
    ]);
  });

  it.each([
    ["replacement", { tableId: "table-b" }], ["changed", { fullName: "demo.sales.renamed" }],
    ["changed", { mappingSha256: digest("different") }], ["changed", { certificationSha256: digest("different") }],
    ["changed", { sourceRevision: "rev-b" }], ["changed", revised],
  ] as const)("requires review on %s %j", (reason, edit) => {
    const next = { ...later, ...edit };
    const result = run(0, [capture, next], [view, next.viewSha256 === digest(view) ? view : changed]);
    expect(result.reviews).toBe(2);
    expect(result.entries[1]).toMatchObject({ index: 1, decision: "review", reason });
    expect(result.entries[1].revision).not.toBe(result.entries[0].revision);
  });

  it.each(["tenantId", "instance", "metastoreId", "binding", "measure"])("separates %s", field => {
    const first = run(0, [capture], [view]);
    const other = run(0, [capture], [view], { [field]: field === "measure" ? "Units" : "other" });
    expect(first.entries[0].revision).not.toBe(other.entries[0].revision);
  });

  it("blocks redefinition even across intervening revisions and does not revive retired inputs", () => {
    expect(run(1, [capture, revised, { ...latest, viewSha256: digest(changed) }], [view, changed, changed]).reason)
      .toBe("source-revision");
    expect(run(1, [capture, revised, latest], [view, changed, view]).reason).toBe("retired");
    const spaced = view + "\n";
    expect(run(1, [capture, { ...later, viewSha256: digest(spaced) }], [view, spaced]).reason).toBe("source-revision");
  });

  it("includes filters and fields in the re-review boundary", () => {
    const filtered = view.replace("dimensions:", "fields:") + "filter: order_year >= 2026\n";
    const next = { ...revised, viewSha256: digest(filtered) };
    expect(run(0, [capture, next], [view, filtered]).reviews).toBe(2);
    expect(run(1, [capture, { ...next, sourceRevision: "rev-a" }], [view, filtered]).reason).toBe("source-revision");
  });

  it("rejects stale and ambiguous history", () => {
    expect(run(1, [later, capture], [view, view]).reason).toBe("older-capture");
    expect(run(1, [later, revised], [view, changed]).reason).toBe("ambiguous-order");
  });

  it("requires permission acknowledgement and a trusted pin before opening the registry", () => {
    for (const [flag, pin] of [["--unknown", digest(view)], ["--revoked", digest(view)], ["--authorized", "-"]]) {
      expect(command(2, flag, "missing", pin).reason).toBe("access-or-pin");
    }
    writeFileSync(join(dir, "private.json"), "not JSON");
    expect(command(1, "--authorized", "private.json", digest(view)).reason).toBe("digest");
  });

  it("checks the whole registry and all exact bytes without reporting a partial result", () => {
    expect(run(2, [capture], []).reason).toBe("file-count");
    expect(run(2, [capture], [view, view]).reason).toBe("file-count");
    expect(run(1, [capture, revised], [view, view]).reason).toBe("digest");
    expect(run(1, [capture, revised], [changed, view]).reason).toBe("digest");
    expect(run(1, [capture], [view.replaceAll("\n", "\r\n")]).reason).toBe("digest");
  });

  it("rejects unavailable and oversized registries", () => {
    expect(command(3, "--authorized", "private.json", digest(view)).reason).toBe("unreadable-input");
    const raw = " ".repeat(128 * 1024 + 1);
    writeFileSync(join(dir, "private.json"), raw);
    expect(command(3, "--authorized", "private.json", digest(raw)).reason).toBe("size-or-type");
  });

  it("rejects escaped duplicate keys and extra assertions in the registry", () => {
    const raw = JSON.stringify({ ...scope, captures: [capture] }).replace('{"format"', '{"fo\\u0072mat":"other","format"');
    writeFileSync(join(dir, "private.json"), raw);
    expect(command(3, "--authorized", "private.json", digest(raw)).reason).toBe("registry");
    expect(run(3, [capture], [view], { approved: true }).reason).toBe("registry");
    expect(run(3, [capture], [view], { format: "learned" }).reason).toBe("registry");
    expect(run(3, Array(65).fill(capture), []).reason).toBe("registry");
  });

  it.each([{ sourceRevision: "" }, { tableId: null }, { fullName: "orders" }, { approved: true },
    { capturedAt: "2026-11-31T00:00:00.000Z" }, { certificationSha256: null }, { mappingSha256: "unknown" }])(
    "rejects invalid capture %j", edit => {
      expect(run(3, [{ ...capture, ...edit }], [view]).reason).toBe("capture");
    });

  it("compares exact measure names and refuses ambiguous fields", () => {
    for (const measure of ["net amount", "Year", "Missing"]) {
      expect(run(1, [capture], [view], { measure }).reason).toBe("missing-measure");
    }
    for (const name of ["Year", "Units"]) {
      const collision = view.replace(name, "NET AMOUNT");
      expect(run(1, [{ ...capture, viewSha256: digest(collision) }], [collision]).reason).toBe("ambiguous-member");
    }
  });

  it.each([
    ["different version", view.replace("1.1", "1.10")], ["duplicate key", view + "version: 1.1\n"],
    ["query source", view.replace("demo.sales.orders", "SELECT * FROM demo.sales.orders")],
    ["missing expression", view.replace("SUM(net_amount)", "")],
    ["wildcard", view.replace("name: Units", "name: 'source.*'")],
    ["unsupported join", view + "joins: []\n"], ["second document", view + "---\n" + view],
    ["anchor", view.replace("Net Amount", "&label Net Amount")],
    ["alias", view.replace("Net Amount", "&label Net Amount").replace("Units", "*label")],
    ["forbidden type", view.replace("Net Amount", "!!timestamp 2026-01-01")],
    ["explicit tag", view.replace("Net Amount", "!!str Net Amount")],
    ["two field lists", view + "fields: [{ name: Time, expr: order_time }]\n"],
    ["BOM", "\ufeff" + view], ["invalid UTF-8", Buffer.from([255])],
    ["oversize", " ".repeat(65537)], ["parser error", view + "private: [\n"],
  ] as const)("rejects %s without echoing private content", (_, data) => {
    run(3, [{ ...capture, viewSha256: digest(data) }], [data]);
  });

  const encode = (value: unknown) => JSON.stringify(value) + "\n";
  function batch(code: number, prior: string | null, captures: unknown[], views: string[],
    edit: Record<string, unknown> = {}, trusted = prior === null ? null : digest(prior)) {
    const flags = prior === null ? ["--start"] : ["--resume", "prior.json", trusted ?? ""];
    if (prior !== null) writeFileSync(join(dir, "prior.json"), prior);
    const link = prior === null ? {} : { previousReportSha256: digest(prior) };
    const raw = JSON.stringify({ ...scope, ...link, ...edit, captures });
    writeFileSync(join(dir, "private.json"), raw);
    const paths = views.map((text, i) => {
      const file = "view-" + i + ".yaml";
      writeFileSync(join(dir, file), text);
      return file;
    });
    return command(code, ...flags, "--authorized", "private.json", digest(raw), ...paths);
  }

  it("matches one-shot decisions across processes and retains only digests and capture times", () => {
    const replacement = { ...latest, tableId: "table-b" };
    const whole = run(0, [capture, revised, revised, replacement], [view, changed, changed, view]);
    expect(whole).not.toHaveProperty("history");
    const a = batch(0, null, [capture], [view]);
    const b = batch(0, encode(a), [revised], [changed]);
    const c = batch(0, encode(b), [revised, replacement], [changed, view]);
    expect(batch(0, encode(b), [revised, replacement], [changed, view])).toEqual(c);
    expect([...a.entries, ...b.entries, ...c.entries].map((e, index) => ({ ...e, index }))).toEqual(whole.entries);
    expect(c.reviews).toBe(1);
    expect(a.reviews + b.reviews + c.reviews).toBe(whole.reviews);
    expect(c.history.batches).toEqual([...b.history.batches, {
      previousReportSha256: digest(encode(b)), registrySha256: digest(JSON.stringify({
        ...scope, previousReportSha256: digest(encode(b)), captures: [revised, replacement],
      })), captures: expect.any(Array),
    }]);
    expect(c.history.batches[0].captures[0]).toEqual({ at: capture.capturedAt, definition: digest(view),
      revision: a.entries[0].revision, source: expect.stringMatching(/^[a-f0-9]{64}$/),
      object: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  function compare(code: number, reference: string, candidate: string) {
    writeFileSync(join(dir, "reference.json"), reference);
    writeFileSync(join(dir, "candidate.json"), candidate);
    return command(code, "--compare", "--authorized", "reference.json", digest(reference), "candidate.json", digest(candidate));
  }

  it("compares the entire retained sequence without reading YAML or exposing observations", () => {
    const replacement = { ...latest, tableId: "table-b" };
    const all = encode(batch(0, null, [capture, revised, revised, replacement], [view, changed, changed, view]));
    const first = encode(batch(0, null, [capture, revised], [view, changed]));
    const split = encode(batch(0, first, [revised, replacement], [changed, view]));
    for (let i = 0; i < 4; i++) rmSync(join(dir, "view-" + i + ".yaml"));
    rmSync(join(dir, "private.json"));
    expect(compare(0, all, split)).toEqual({
      status: "checked", sourceAuthenticated: false, authorizationGranted: false, published: false,
      comparison: { observations: 4, reviews: 3, referenceBatches: 1, candidateBatches: 2,
        sameBatchBoundaries: false, sameReport: false },
    });
    expect(compare(0, split, all).comparison).toMatchObject({ referenceBatches: 2, candidateBatches: 1 });
    expect(compare(0, split, split).comparison).toMatchObject({ sameBatchBoundaries: true, sameReport: true });
  });

  it("distinguishes moved boundaries from a change in registry serialization alone", () => {
    const a = encode(batch(0, null, [capture], [view]));
    const b = encode(batch(0, a, [later, latest], [view, view]));
    const c = encode(batch(0, null, [capture, later], [view, view]));
    const d = encode(batch(0, c, [latest], [view]));
    expect(compare(0, b, d).comparison).toEqual({ observations: 3, reviews: 1,
      referenceBatches: 2, candidateBatches: 2, sameBatchBoundaries: false, sameReport: false });
    const pretty = JSON.stringify({ ...scope, captures: [capture] }, null, 2);
    writeFileSync(join(dir, "pretty.json"), pretty);
    const e = encode(command(0, "--start", "--authorized", "pretty.json", digest(pretty), "view-0.yaml"));
    expect(compare(0, a, e).comparison).toMatchObject({ sameBatchBoundaries: true, sameReport: false });
  });

  it("does not collapse a missing duplicate, a moved timestamp or a stale prefix", () => {
    const all = encode(batch(0, null, [capture, capture, latest], [view, view, view]));
    for (const list of [[capture, latest], [capture, later, latest], [capture, capture]]) {
      const other = encode(batch(0, null, list, list.map(() => view)));
      expect(compare(1, all, other).reason).toBe("observation-mismatch");
    }
  });

  const middleCapture = { ...later, sourceRevision: "rev-b" };
  it.each([
    ["mapping", { ...middleCapture, mappingSha256: digest("another") }, view],
    ["certification", { ...middleCapture, certificationSha256: digest("another") }, view],
    ["definition", revised, changed],
    ["table", { ...middleCapture, tableId: "other" }, view],
    ["name", { ...middleCapture, fullName: "demo.sales.other" }, view],
  ] as const)("rejects different intermediate %s despite matching first and last revisions", (_, middle, text) => {
    const last = { ...latest, tableId: "last" };
    const all = encode(batch(0, null, [capture, middleCapture, last], [view, view, view]));
    const other = encode(batch(0, null, [capture, middle, last], [view, text, view]));
    expect(compare(1, all, other).reason).toBe("observation-mismatch");
  });

  it("requires both pins and explicit acknowledgement before opening either archive", () => {
    const flags = ["--compare", "--authorized", "missing", digest(view), "also-missing", digest(view)];
    for (const [i, value] of [[1, "--revoked"], [3, "-"], [5, "-"]] as const) {
      const args = flags.slice();
      args[i] = value;
      expect(command(2, ...args).reason).toBe("access-or-pin");
    }
    expect(command(2, ...flags.slice(0, -1)).reason).toBe("access-or-pin");
    expect(command(2, ...flags, "unused").reason).toBe("access-or-pin");
    const a = encode(batch(0, null, [capture], [view]));
    writeFileSync(join(dir, "archive"), a);
    for (const pins of [[digest(a), digest(view)], [digest(view), digest(a)]]) {
      expect(command(1, "--compare", "--authorized", "archive", pins[0], "archive", pins[1]).reason).toBe("digest");
    }
  });

  it("replays both archives even for matching pins and rejects incompatible scopes", () => {
    const a = encode(batch(0, null, [capture], [view]));
    const b = batch(0, a, [later], [view]);
    const valid = encode(b);
    b.history.batches[0].registrySha256 = digest("rewritten");
    expect(compare(1, encode(b), valid).reason).toBe("predecessor");
    expect(compare(1, valid, encode(b)).reason).toBe("predecessor");
    const wrong = encode({ ...JSON.parse(a), reviews: 0 });
    expect(compare(1, wrong, wrong).reason).toBe("history-report");
    expect(compare(1, a, encode(batch(0, null, [capture], [view], { binding: "other" }))).reason).toBe("scope");
    expect(compare(3, a, encode(run(0, [capture], [view]))).reason).toBe("history");
    expect(compare(3, " ".repeat(512 * 1024 + 1), a).reason).toBe("size-or-type");
  });

  it("blocks retired revisions and conflicting definitions even after a table replacement", () => {
    const a = batch(0, null, [capture], [view]);
    const b = batch(0, encode(a), [{ ...later, tableId: "table-b" }], [view]);
    expect(batch(1, encode(b), [latest], [view]).reason).toBe("retired");
    expect(batch(1, encode(b), [{ ...latest, viewSha256: digest(changed) }], [changed]).reason).toBe("source-revision");
    expect(batch(1, encode(b), [capture], [view]).reason).toBe("older-capture");
    expect(batch(1, encode(b), [capture, latest], [view, "wrong file"]).reason).toBe("older-capture");
    expect(batch(1, encode(b), [revised], [changed]).reason).toBe("ambiguous-order");
    expect(batch(1, encode(b), [{ ...latest, tableId: "table-b" }, latest], [view, view]).reason).toBe("ambiguous-order");
  });

  it("requires the receiver pin and the registry link and cannot restart a continuation", () => {
    const a = encode(batch(0, null, [capture], [view]));
    const b = encode(batch(0, a, [later], [view]));
    expect(batch(2, a, [later], [view], {}, "-").reason).toBe("history-pin");
    expect(batch(2, a, [later], [view], { previousReportSha256: undefined }).reason).toBe("history-required");
    expect(batch(2, null, [later], [view], { previousReportSha256: digest(a) }).reason).toBe("history-required");
    expect(run(2, [latest], [view], { previousReportSha256: digest(b) }).reason).toBe("history-required");
    expect(batch(1, a, [latest], [view], { previousReportSha256: digest(b) }).reason).toBe("predecessor");
    expect(batch(1, a, [latest], [view], { previousReportSha256: digest(b) }, digest(b)).reason).toBe("digest");
    expect(command(2, "--resume", "missing", digest(b), "--revoked", "missing", digest(view)).reason).toBe("access-or-pin");
  });

  it.each(["tenantId", "instance", "metastoreId", "binding", "measure"])("blocks a change in %s before parsing new YAML", k => {
    const a = encode(batch(0, null, [capture], [view]));
    expect(batch(1, a, [later], ["invalid YAML ["], { [k]: "Other" }).reason).toBe("scope");
  });

  it("replays retained decisions rather than trusting a re-pinned report", () => {
    const a = batch(0, null, [capture], [view]);
    for (const altered of [
      encode({ ...a, reviews: 0 }), encode({ ...a, published: true }),
      encode({ ...a, entries: [{ ...a.entries[0], decision: "repeat" }] }),
      encode(a).replace('{"status"', '{"status":"checked","status"'), encode(a).trim(),
    ]) expect(batch(1, altered, [later], [view]).reason).toBe("history-report");
    expect(batch(3, encode(run(0, [capture], [view])), [later], [view]).reason).toBe("history");
    a.history.batches[0].captures[0].raw = "private";
    expect(batch(3, encode(a), [later], [view]).reason).toBe("observation");
  });

  it("rejects removed, reordered or rewritten intermediate batches even with a new outer pin", () => {
    const a = batch(0, null, [capture], [view]);
    const b = batch(0, encode(a), [later], [view]);
    const c = batch(0, encode(b), [latest], [view]);
    const [first, middle, last] = c.history.batches;
    for (const batches of [[first, last], [first, last, middle], [first, { ...middle, registrySha256: digest("other") }, last]]) {
      const raw = encode({ ...c, history: { ...c.history, batches } });
      expect(batch(1, raw, [latest], [view]).reason).toBe("predecessor");
    }
  });

  it("continues past one registry without silently evicting older checks", () => {
    const captures = Array(64).fill(capture), views = Array(64).fill(view);
    let raw: string | null = null;
    for (let i = 0; i < 16; i++) {
      const result = batch(0, raw, captures, views);
      expect(result.reviews).toBe(i === 0 ? 1 : 0);
      raw = encode(result);
    }
    expect(batch(3, raw, [later], ["wrong file"]).reason).toBe("history-limit");
    expect(compare(0, raw!, raw!).comparison).toMatchObject({ observations: 1024, reviews: 1, sameReport: true });
  }, 30000);
});
