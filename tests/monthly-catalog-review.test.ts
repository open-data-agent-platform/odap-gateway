import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { catalogReviewFindings, exportCatalogReview, replayCatalogReview } from "../integrations/semantic-metadata/monthly-catalog-review";
import { sha256Text } from "../lib/control-objects";

const exec = promisify(execFile);

it("does not compare or report evidence for invalid, unpinned or incomplete input", async () => {
  const pin = await sha256Text("synthetic");
  const pins = [pin, pin] as const;
  const raw = JSON.stringify({ dbt: { review: {}, capture: "private", dependency: "" }, catalog: {} });
  const result = await exportCatalogReview(raw, pins);
  expect(result).toMatchObject({ consistent: false, authority: "none", issuerAuthenticated: false, gaps: [
    "input.dbt.dependency", "input.dbt.field", "input.catalog.capture", "input.catalog.dependency", "input.catalog.review",
  ] });
  expect(result).not.toHaveProperty("packet");
  expect(await replayCatalogReview(raw, pins, "{}", pin)).toEqual(result);
  expect(await catalogReviewFindings(raw, pins, "{}", pin)).toEqual(result);
  expect(await catalogReviewFindings(raw, pins, "{}", "private")).toMatchObject({ gaps: ["registry.digest"] });
  expect(await replayCatalogReview(raw, pins, "{}", "")).toMatchObject({ gaps: ["registry.digest"] });
  expect(await exportCatalogReview(raw, [pin, ""])).toMatchObject({ gaps: ["registry.pins"] });
  for (const malformed of ['{"dbt":1,"dbt":2}', '{"dbt":null,}', "not-json", "[]"]) {
    expect(await exportCatalogReview(malformed, pins)).toMatchObject({ consistent: false, gaps: ["input"] });
  }
});

it("builds a detached catalog reviewer that fails closed without disclosing paths or parser diagnostics", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "odap-review-"));
  try {
    const options = { cwd, timeout: 15000, windowsHide: true, encoding: "utf8" as const,
      env: { NODE_ENV: "test" as const, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP } };
    const built = await exec(process.execPath, [resolve("scripts/build-catalog-review.mjs")], options);
    const tool = join(cwd, "dist/catalog-review/review-monthly-catalog.cjs");
    const source = await readFile(tool, "utf8");
    expect(await sha256Text(source)).toBe("sha256:" + JSON.parse(built.stdout).sha256);
    expect(source).toContain("js-yaml");
    expect(source).toContain("jsonc-parser");
    const run = (...args: string[]) => exec(process.execPath, [tool, ...args], options);
    expect((await run("--help")).stdout).toContain("--authorized");
    const reject = async (args: string[], gap: string) => {
      const outcome = await run(...args).then(() => null, error => error);
      expect(outcome).toMatchObject({ code: 2, signal: null, stdout: "" });
      expect(outcome.stderr).not.toMatch(/private|sqlite|\.json|\.pin|node_modules/i);
      expect(JSON.parse(outcome.stderr)).toMatchObject({ consistent: false, authority: "none", gaps: [gap] });
    };
    const input = "private-input.json", digest = await sha256Text("fixture");
    const args = ["--authorized", "export", input, "dbt.pin", "catalog.pin"];
    await reject(args.slice(1), "AUTHORIZATION_REQUIRED");
    await reject([...args, "extra"], "arguments");
    await reject(args, "registry.dbt");
    await writeFile(join(cwd, "dbt.pin"), digest);
    await writeFile(join(cwd, "catalog.pin"), digest + "\nprivate");
    await reject(args, "registry.catalog");
    await writeFile(join(cwd, "catalog.pin"), digest + "\r\n");
    await reject(args, "input");
    for (const bad of [Buffer.from([0xff]), '{"private":', '\ufeff{}']) {
      await writeFile(join(cwd, input), bad);
      await reject(args, "input");
    }
    const replay = ["--authorized", "replay", ...args.slice(2), "private-report.json", "packet.pin"];
    const findings = ["--authorized", "findings", ...replay.slice(2)];
    await reject(findings.slice(1), "AUTHORIZATION_REQUIRED");
    await reject(findings.slice(0, -1), "arguments");
    await writeFile(join(cwd, input), "{}");
    await reject(replay, "registry.digest");
    await reject(findings, "registry.digest");
    await writeFile(join(cwd, "packet.pin"), digest);
    await reject(replay, "handoff");
    await writeFile(join(cwd, "private-report.json"), Buffer.alloc(8193));
    await reject(replay, "handoff");
    await reject(findings, "handoff");
  } finally { await rm(cwd, { recursive: true, force: true }); }
}, 60000);
