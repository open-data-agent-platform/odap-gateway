import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
const builder = resolve("integrations/dify/workflow.py");
const review = "https://owner.example.test/new";
let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "odap-dify-workflow-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function run(args: string[], code: number, input?: string) {
  const result = spawnSync(python, ["-I", "-S", "-B", ...args], {
    cwd: dir, encoding: "utf8", input, timeout: 10000,
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.status, result.stderr).toBe(code);
  return result;
}

it.each(["query", "reason"])("builds a single non-retrying %s path without identity inputs", operation => {
  const args = [builder, operation, "fixture", ...(operation === "reason" ? ["--review-url", review] : [])];
  expect(run(args, 0).stdout).toBe("");
  const path = join(dir, "odap-" + operation + ".yml");
  const raw = readFileSync(path, "utf8");
  const { workflow, version } = JSON.parse(raw);
  expect(version).toBe("0.7.0");
  expect(workflow.environment_variables).toEqual([]);
  const { nodes, edges } = workflow.graph;
  expect(nodes.map((node: { data: { type: string } }) => node.data.type)).toEqual(["start", "tool", "code", "end"]);
  expect(edges.map((edge: { source: string; target: string }) => [edge.source, edge.target]))
    .toEqual([["1", "2"], ["2", "3"], ["3", "4"]]);
  expect(nodes[0].data.variables).toEqual([expect.objectContaining({ variable: "requestId", required: true })]);
  expect(nodes[1].data).toMatchObject({ provider_type: "mcp", provider_id: "fixture", tool_name: "odap_" + operation,
    retry_config: { retry_enabled: false, max_retries: 0 } });
  expect(nodes[1].data.tool_parameters).toEqual({ requestId: { type: "variable", value: ["1", "requestId"] } });
  const fields = operation === "query" ? ["decision", "count", "next"] : ["decision", "delivery", "cost", "next", "review"];
  expect(nodes[3].data.outputs).toEqual(fields.map(variable => ({ variable, value_type: "string", value_selector: ["3", variable] })));
  expect(raw.includes(review)).toBe(operation === "reason");
  run(args, 1);
  expect(readFileSync(path, "utf8")).toBe(raw);
});

it("rejects dynamic review links, credential-bearing endpoints and ambiguous configuration", () => {
  for (const args of [["query", "https://host.example"], ["query", "fixture", "--review-url", review],
    ["reason", "fixture"], ...["http://host.example", "https://user@host.example", review + "?id=x",
      review + "#fragment", review + "/../user", review + "/{{x}}"].map(url => ["reason", "fixture", "--review-url", url])]) {
    expect(run([builder, ...args], 2).stdout).toBe("");
  }
  expect(readdirSync(dir)).toEqual([]);
});

it("never projects ambiguous replies, unauthorized counts or inspection values", () => {
  const valid = { status: "authorized", value: "4" };
  const results = JSON.parse(run(["-c", [
    "import json, runpy, sys",
    "api = runpy.run_path(sys.argv[1])",
    "print(json.dumps([[api['query'](items, text), api['reason'](items, text, 'fixed')]",
    "                  for items, text in json.load(sys.stdin)]))",
  ].join("\n"), builder], 0, JSON.stringify([
    [[valid], ""], [[{ status: "reapproval-required", next: "request-new-review" }], ""],
    [[valid, valid], ""], [[valid], "unexpected"], [[{ ...valid, extra: "private" }], ""],
    [[{ status: "denied", value: "private" }], ""], [[{ data: [] }], ""], [null, ""],
    [[{ status: "reapproval-required", next: "external" }], ""],
    [[{ status: "failed", delivery: "unconfirmed", monetaryCost: "unpriced" }], ""],
    [[{ status: "succeeded", delivery: "denied", monetaryCost: "unpriced", value: "private" }], ""],
    ...["-1", "04", 4, "4.1", "9223372036854775808"].map(value => [[{ ...valid, value }], ""]),
  ])).stdout);
  expect(results[0][0]).toEqual({ decision: "authorized", count: "4", next: "none" });
  expect(results[1][1]).toMatchObject({ decision: "reapproval-required", review: "fixed" });
  for (const [i, [query, reason]] of results.entries()) {
    if (i !== 0) expect(query).toEqual({ decision: "unavailable", count: "", next: "inspect-original-request" });
    if (i !== 1) expect(reason).toEqual({ decision: "unavailable", delivery: "unknown", cost: "unknown",
      next: "contact-owner", review: "" });
  }
});
