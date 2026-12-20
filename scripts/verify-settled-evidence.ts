import { evidenceOutput } from "./evidence-output";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { verifyAgreedDelegatedSettlement, verifyDelegatedReadHandover } from "../lib/delegated-preview-check";
import { verifyReviewedDelegatedRead } from "../lib/delegated-review-evidence";
import { settledEvidenceMaxBytes, verifySettledEvidence } from "../lib/settled-evidence";
import { batchUsage, diagnoseTransfers, loadInventory, parseInventoryFiles, readPin, verifyInventory } from "./settled-inventory";
import { readEvidenceText as readText } from "./evidence-input";
import { matchingResponses, readMatchingResponses } from "./evidence-responses";

const { args: input, print } = evidenceOutput(process.argv.slice(2));
const usage = "Usage: verify-settled-evidence <bundle.json> <tenant> <intent> <expected.sha256> [--audience <expected-audience>]\n" +
  "   or: verify-settled-evidence --reviewed-read <bundle.json> <tenant> <intent> <audience> <evidence.sha256> <scope.json> <scope.sha256> <definition.json> <action.json>\n" +
  "   or: verify-settled-evidence --agreed-read <bundle.json> <tenant> <intent> <audience> <evidence.sha256> <scope.json> <scope.sha256> <agreed.json> <agreed.sha256>\n" +
  "   or: verify-settled-evidence --read-handover <bundle.json> <tenant> <intent> <audience> <evidence.sha256> <scope.json> <scope.sha256> <agreed.json> <agreed.sha256> <pending.json> <pending.sha256>\n" +
  "   or: verify-settled-evidence --compare-responses <rest.json> <mcp.json> <rpc-id-json> <tenant> <intent> <audience> <expected.sha256>\n" +
  "   or: verify-settled-evidence --inventory <pins.jsonl> <tenant> <bundle.json> ...\n" +
  "   or: verify-settled-evidence [--diagnose-transfers] --pinned-inventory <expected.sha256> <pins.jsonl> <tenant> <bundle.json> ...\n" +
  "   or: verify-settled-evidence --sql-history <current.sha256> <current.jsonl> <previous.sha256> <previous.jsonl> <tenant> <bundle.json> ...\n" +
  "   or: verify-settled-evidence [--diagnose-transfers] --paired-inventory <expected.sha256> <pins.jsonl> <tenant> <sql.json> <aux.json> ...\n" +
  "   or: verify-settled-evidence (--paired-history | --paired-growth) <current.sha256> <current.jsonl> <previous.sha256> <previous.jsonl> <tenant> <sql.json> <current-aux.json> <previous-aux.json> ...\n" +
  batchUsage;

async function readAgreement(file: string, pin: string) {
  const expected = await readPin(pin);
  const json = await readText(file, settledEvidenceMaxBytes);
  if (await sha256Text(json) !== expected) throw new Error("Agreement checksum mismatch");
  const agreed = JSON.parse(json);
  const fields = ["contract", "release", "definition", "action", "intentId", "operatorId", "audience",
    "projectId", "location", "reservedMicroUsd", "microUsdPerTiB", "maxJobBytes", "reviewedAt"];
  if (canonicalControlJson(agreed) !== json || Object.keys(agreed).length !== fields.length ||
      !fields.every(key => Object.hasOwn(agreed, key)) || Buffer.byteLength(canonicalControlJson(agreed.definition)) > 32_768)
    throw new Error("Invalid agreement");
  return { agreed, agreementDigest: expected };
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const handover = args[0] === "--read-handover";
  if (args[0] === "--reviewed-read" || args[0] === "--agreed-read" || handover) {
    if (args.length !== (handover ? 12 : 10) || args.slice(1).some(v => !v.trim() || v.startsWith("--"))) {
      console.error(usage); process.exitCode = 2; return;
    }
    const [, bundle, tenantId, intentId, audience, evidencePin, scopeFile, scopePin] = args;
    const expectedEvidenceDigest = await readPin(evidencePin);
    const expectedScopeDigest = await readPin(scopePin);
    const scopeJson = await readText(scopeFile, settledEvidenceMaxBytes);
    const scope = JSON.parse(scopeJson);
    if (scope?.tenantId !== tenantId || scope.intentId !== intentId || scope.audience !== audience)
      throw new Error("Evidence scope mismatch");
    const evidenceJson = await readText(bundle, settledEvidenceMaxBytes);
    if (args[0] !== "--reviewed-read") {
      const [agreement, agreementPin, pending, pendingPin] = args.slice(8);
      const { agreed, agreementDigest } = await readAgreement(agreement, agreementPin);
      const records = { scopeJson, evidenceJson }, pins = { expectedScopeDigest, expectedEvidenceDigest };
      const report = handover
        ? await verifyDelegatedReadHandover({ ...records, pendingJson: await readText(pending, 4096) },
          { ...pins, expectedPendingDigest: await readPin(pendingPin) }, agreed)
        : await verifyAgreedDelegatedSettlement(records, pins, agreed);
      print({ ...report, agreementDigest });
      return;
    }
    const [definition, action] = args.slice(8);
    const definitionJson = await readText(definition, 32_768);
    if (canonicalControlJson(JSON.parse(definitionJson)) !== definitionJson) throw new Error("Noncanonical definition");
    const canonicalAction = await readText(action, settledEvidenceMaxBytes);
    const report = await verifyReviewedDelegatedRead({ scopeJson, definitionJson, canonicalAction, evidenceJson },
      { expectedScopeDigest, expectedEvidenceDigest });
    print(report);
    return;
  }
  if (args[0] === "--compare-responses") {
    if (args.length !== 8 || args.some(v => !v.trim())) { console.error(usage); process.exitCode = 2; return; }
    const [, rest, mcp, id, tenantId, intentId, audience, pinFile] = args;
    const scope = { tenantId, intentId, audience }, pin = await readPin(pinFile);
    const json = await readMatchingResponses(rest, mcp, id, pin, settledEvidenceMaxBytes, { ...scope, kind: "settled" });
    const verified = await verifySettledEvidence(json, scope, pin);
    print({ ...verified, ...matchingResponses });
    return;
  }
  const diagnose = args[0] === "--diagnose-transfers";
  if (diagnose) args = args.slice(1);
  const growth = args[0] === "--paired-growth";
  const paired = growth || args[0] === "--paired-history" || args[0] === "--paired-inventory";
  const compare = growth || args[0] === "--paired-history" || args[0] === "--sql-history";
  const pinned = paired || compare || args[0] === "--pinned-inventory";
  if (diagnose && (!pinned || compare)) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  if (args[0] === "--inventory" || pinned) {
    const list = args[pinned ? 2 : 1];
    const tenantIndex = compare ? 5 : pinned ? 3 : 2;
    const tenant = args[tenantIndex];
    const files = parseInventoryFiles(args.slice(tenantIndex + 1), { paired, history: compare, pinned });
    if (!files || args.slice(1, tenantIndex + 1).some(v => !v.trim() || v.startsWith("--"))) {
      console.error(usage);
      process.exitCode = 2;
      return;
    }
    const inventory = await loadInventory(list, files, paired, pinned ? args[1] : undefined,
      compare ? { pin: args[3], list: args[4], growth } : undefined);
    if (diagnose) {
      const mismatch = await diagnoseTransfers(inventory.entries);
      if (mismatch) {
        console.error(JSON.stringify(mismatch));
        process.exitCode = 1;
        return;
      }
    }
    // A clean transfer scan never substitutes for verification of the bytes read here.
    print(await verifyInventory(inventory, tenant));
    return;
  }
  if (!(args.length === 4 || (args.length === 6 && args[4] === "--audience")) || args.some(v => !v.trim())) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const [bundle, tenantId, intentId, pinFile, , audience] = args;
  const pin = await readPin(pinFile);
  const json = await readText(bundle, settledEvidenceMaxBytes);
  const report = await verifySettledEvidence(json, { tenantId, intentId, audience }, pin);
  print(report);
}

main(input).catch((error: unknown) => {
  // File and parser errors can contain private paths or excerpts from evidence.
  const message = error instanceof Error && ["Invalid pin", "Inventory checksum mismatch", "Evidence checksum mismatch", "Evidence scope mismatch", "Evidence history mismatch"].includes(error.message)
    ? error.message : "Unreadable or invalid evidence input";
  console.error(message);
  process.exitCode = 1;
});
