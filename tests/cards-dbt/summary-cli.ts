import { readFileSync } from "node:fs";
import { forecastFromPair } from "./report";

// Do not echo a runner error, artifact, control reference or PR-supplied label.
async function main() {
  const result = await forecastFromPair(readFileSync(0, "utf8"));
  process.stdout.write(result.markdown);
  if (result.blocked) process.exitCode = 1;
}
main().catch(() => {
  process.stdout.write("Synthetic prediction unavailable. Review owner: data-platform. Counts unknown.\n");
  process.exitCode = 1;
});
