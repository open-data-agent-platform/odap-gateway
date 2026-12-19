import { canonicalControlJson, isApprovalContract, isControlTimestamp, isSemanticRelease, sha256Text } from "./control-objects";
import { compileDelegatedReadScope } from "./delegated-read-scope";
import { bindMetricRead, type MetricRead } from "./dispatch-authority";

type AgreedRead = Omit<Parameters<typeof compileDelegatedReadScope>[0], "canonicalAction" | "definitionJson"> & {
  definition: unknown; action: MetricRead; reviewedAt: string;
};

// Rebuild from separately agreed terms, never from the preview under review.
// The issued payload is historical; only the live handoff can decide eligibility.
export async function compareDelegatedReadPreview(scopeJson: string, agreed: AgreedRead) {
  const { contract, release, action, definition, reviewedAt, ...terms } = agreed;
  if (!isApprovalContract(contract) || !isSemanticRelease(release) ||
      contract.state !== "authorized" || contract.authority.mode !== "human" || release.state !== "released" ||
      contract.tenantId !== release.tenantId || contract.semanticReleaseId !== release.id ||
      contract.sourceRevision !== release.sourceRevision || !isControlTimestamp(reviewedAt) ||
      Date.parse(reviewedAt) >= Date.parse(contract.expiresAt) ||
      ![terms.operatorId, terms.audience].every(value => typeof value === "string" && value.trim()))
    throw new Error("Invalid delegated review terms");

  // Capture control inputs before hashing, including the values used after compilation.
  const binding = { ...terms, contract: { ...contract }, release: { ...release },
    definitionJson: canonicalControlJson(definition) };
  const { canonicalAction, actionDigest } = await bindMetricRead(action);
  if (actionDigest !== binding.contract.actionDigest) throw new Error("Agreed action mismatch");
  const { reviewScope } = await compileDelegatedReadScope({ ...binding, canonicalAction });
  const expected = canonicalControlJson(reviewScope);
  if (scopeJson !== expected) throw new Error("Preview does not match agreed read");
  return { scopeMatched: true, scopeDigest: await sha256Text(expected), executionAuthorized: false } as const;
}
