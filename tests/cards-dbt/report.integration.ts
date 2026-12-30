import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { originalManifestDigest, pair, revisedManifestDigest } from "./fixture";
import { syntheticForecast } from "./report";

const input = { project: "odap_cards", directory: pair, selected: "v2",
  v1: originalManifestDigest.slice(7), v2: revisedManifestDigest.slice(7) };

it("runs the packaged reporter on real dbt output and exits nonzero on missing or mismatched evidence", async () => {
  const directory = await mkdtemp(resolve(".tmp", "cards-cli-"));
  try {
    const outfile = join(directory, "summary.cjs");
    await build({ entryPoints: ["tests/cards-dbt/summary-cli.ts"], bundle: true, platform: "node", packages: "external", outfile });
    const report = (value: unknown, exit: number) => {
      const run = spawnSync(process.execPath, [outfile], { encoding: "utf8", input: JSON.stringify(value), timeout: 12000 });
      expect(run.error).toBeUndefined();
      expect(run.signal).toBeNull();
      expect(run.status).toBe(exit);
      expect(run.stderr + run.stdout).not.toMatch(/pending-|T1|active-|issued-|card_|sha256|google:|private-name|\.sql|SELECT /i);
      return run.stdout;
    };
    const changed = report(input, 0);
    expect(changed).toContain("Deployment unverified");
    expect(changed).toContain("| 1 | affected | UPSTREAM_RULE_CHANGED | 1 | 1 | 1 | metric-owner |");
    expect(changed).toContain("| 2 | unchanged | SAME_REVIEWED_PATH | 1 | 1 | 1 | metric-owner |");
    expect(report({ ...input, selected: "v1" }, 0).match(/SAME_REVIEWED_PATH/g)).toHaveLength(2);
    const unknown = report({ selected: "unknown", owner: "private-name" }, 1);
    expect(unknown.match(/unknown \| FIELD_REVIEW_REQUIRED \| \? \| \? \| \? \| data-platform/g)).toHaveLength(2);
    for (const invalid of [{ directory: "../private-name" }, { v1: input.v2 }, { v2: input.v1 }, { selected: "other" }]) {
      expect(report({ ...input, ...invalid }, 1)).toContain("Counts unknown");
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("keeps an independently verified control visible when only one upstream dependency is missing", async () => {
  expect(pair).toMatch(/^cards-dbt-[a-z0-9_-]+$/);
  const read = (v: string) => readFile(join(".tmp", pair, v, "target/manifest.json"), "utf8");
  const changed = JSON.parse(await read("v2"));
  delete changed.sources["source.odap_cards.synthetic.card_totals"];
  changed.metadata.privateNote = "private-name\n::warning::do not forward";
  const { markdown, blocked } = await syntheticForecast(await read("v1"), JSON.stringify(changed), originalManifestDigest);
  expect(blocked).toBe(true);
  expect(markdown).toContain("| 1 | unknown | RESOURCE_UNVERIFIED | ? | ? | ? | data-platform |");
  expect(markdown).toContain("| 2 | unchanged | SAME_REVIEWED_PATH | 1 | 1 | 1 | metric-owner |");
  expect(markdown).not.toMatch(/private-name|::|card_|T1|\.sql/i);
});
