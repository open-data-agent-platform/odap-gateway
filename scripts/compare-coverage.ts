import { createHash } from "node:crypto";
import { buckets, validReport } from "../lib/coverage-inspection";
import { readEvidenceText } from "./evidence-input";

async function inventory(path: string) {
  const text = await readEvidenceText(path, 16384);
  const body = JSON.parse(text);
  if (body?.ok !== true || Object.keys(body).length !== 2 || !validReport(body.coverage)) {
    throw new Error("Invalid coverage");
  }
  // Accept the compact Gateway wire format plus an optional file newline.
  if (text.replace(/\r?\n$/, "") !== JSON.stringify(body)) throw new Error("Ambiguous coverage");
  const counts = body.coverage;
  return {
    inputDigest: "sha256:" + createHash("sha256").update(text).digest("hex"),
    counts,
    pending: counts.pendingOutcome + counts.pendingBilling,
    attributedShareOfAdmissions: counts.admitted === 0 ? null :
      { numerator: counts.attributedSettlements, denominator: counts.admitted }
  };
}

async function main(args: string[]) {
  const usage = "Usage: compare-coverage <rest-body.json> <mcp-text.json>";
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  if (args.length !== 2) { console.error(usage); process.exitCode = 2; return; }
  const rest = await inventory(args[0]), mcp = await inventory(args[1]);
  const keys = ["recordedAttempts", "admitted", "missingReleaseRefusals", ...buckets.map(([key]) => key)] as const;
  const differences = keys.filter(key => rest.counts[key] !== mcp.counts[key]);
  console.log(JSON.stringify({
    scope: "recorded-attempt-counts-only", countsMatch: differences.length === 0,
    differences, rest, mcp, tenantVerified: false, captureTimeVerified: false,
    policyParityVerified: false, bypassAttempts: null, pilotAcceptance: false
  }));
  if (differences.length) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  console.error("Unreadable or invalid coverage input");
  process.exitCode = 2;
});
