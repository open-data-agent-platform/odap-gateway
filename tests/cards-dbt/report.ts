import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { summarizeImpact } from "../../integrations/dbt/postgres-impact";
import { sha256Text } from "../../lib/control-objects";
import { cardReviews, impactContext, withStore } from "./fixture";

type Summary = ReturnType<typeof summarizeImpact>;
const missing = { status: "unknown", owner: "data-platform", reason: "FIELD_REVIEW_REQUIRED",
  phase: "prediction", deployment: "unverified", counts: null } as const;

export function formatForecast(rows: readonly [Summary, Summary]) {
  const body = rows.map(({ status, reason, counts, owner }, i) => {
    const totals = counts ? [counts.unclaimed, counts.tasks, counts.caches] : ["?", "?", "?"];
    return ["", i + 1, status, reason, ...totals, owner, ""].join(" | ").trim();
  });
  return { blocked: rows.some(row => row.status === "unknown"), markdown: [
    "## Synthetic impact prediction", "",
    "Deployment unverified. No change to permissions. Counts refer to each reviewed scope; ? means unknown.", "",
    "| Scope | Impact | Reason | Unclaimed grants | Tasks | Caches | Review owner |",
    "| --- | --- | --- | ---: | ---: | ---: | --- |", ...body, "",
  ].join("\n") };
}

export async function syntheticForecast(before: string, proposed: string, baseline: string) {
  const { activity, issuance } = cardReviews(baseline);
  const rows: [Summary, Summary] = [missing, missing];
  await withStore(async ({ active, issued }) => {
    for (const [i, line, field] of [[0, active, activity], [1, issued, issuance]] as const) {
      await line.grant("pending-" + i);
      const snapshot = await impactContext(line, field, before, proposed);
      rows[i] = summarizeImpact(await snapshot.report());
    }
  });
  return formatForecast(rows);
}

export async function forecastFromPair(input: string) {
  const { selected, directory, project, v1, v2 } = JSON.parse(input);
  if (selected === "unknown") return formatForecast([missing, missing]);
  if ((selected !== "v1" && selected !== "v2") || project !== "odap_cards" ||
      typeof directory !== "string" || !/^cards-dbt-[a-z0-9_-]+$/.test(directory))
    throw new Error("Invalid synthetic input");
  const read = (version: string) => readFile(join(".tmp", directory, version, "target", "manifest.json"), "utf8");
  const before = await read("v1"), proposed = selected === "v1" ? before : await read("v2");
  if (await sha256Text(before) !== "sha256:" + v1 || await sha256Text(proposed) !== "sha256:" + (selected === "v1" ? v1 : v2))
    throw new Error("Unexpected synthetic input");
  return syntheticForecast(before, proposed, "sha256:" + v1);
}
