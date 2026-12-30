import { catalogReviewFindings, exportCatalogReview, incomplete, inputLimit, packetLimit,
  replayCatalogReview } from "../integrations/semantic-metadata/monthly-catalog-review";
import { readEvidenceText } from "./evidence-input";

const usage = "Usage: review-monthly-catalog --authorized <export|replay|findings> input.json dbt.pin catalog.pin [handoff.json handoff.pin]";

async function pin(path: string) {
  const text = await readEvidenceText(path, 128, true).catch(() => "");
  const value = text.replace(/\r?\n$/, "");
  return /^sha256:[a-f0-9]{64}$/.test(value) ? value : null;
}

async function review(args: string[]) {
  const [authorization, mode, input, left, right, handoff, expected] = args;
  if (authorization !== "--authorized") return incomplete("AUTHORIZATION_REQUIRED");
  if (!((mode === "export" && args.length === 5) || ((mode === "replay" || mode === "findings") && args.length === 7))) {
    return incomplete("arguments");
  }
  const dbt = await pin(left), catalog = await pin(right);
  if (!dbt) return incomplete("registry.dbt");
  if (!catalog) return incomplete("registry.catalog");
  const pins = [dbt, catalog] as const;
  const raw = await readEvidenceText(input, inputLimit, true).catch(() => null);
  if (raw === null) return incomplete("input");
  if (mode === "export") return exportCatalogReview(raw, pins);
  const digest = await pin(expected);
  if (!digest) return incomplete("registry.digest");
  const text = await readEvidenceText(handoff, packetLimit, true).catch(() => null);
  if (text === null) return incomplete("handoff");
  if (mode === "findings") return catalogReviewFindings(raw, pins, text, digest);
  return replayCatalogReview(raw, pins, text, digest);
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--help") {
  console.log(usage);
} else {
  review(args).then(report => {
    if ("consistent" in report && !report.consistent) {
      process.exitCode = 2;
      console.error(JSON.stringify(report));
    } else console.log(JSON.stringify(report));
  }).catch(() => {
    process.exitCode = 1;
    console.error("Catalog review unavailable");
  });
}
