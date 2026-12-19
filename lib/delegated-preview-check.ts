import { canonicalControlJson, isApprovalContract, isControlTimestamp, isSemanticRelease, sha256Text } from "./control-objects";
import { compileDelegatedReadScope } from "./delegated-read-scope";
import { verifyReviewedDelegatedRead } from "./delegated-review-evidence";
import { bindMetricRead, type MetricRead } from "./dispatch-authority";

type AgreedRead = Omit<Parameters<typeof compileDelegatedReadScope>[0], "canonicalAction" | "definitionJson"> & {
  definition: unknown; action: MetricRead; reviewedAt: string;
};

// Rebuild from separately agreed terms, never from the preview under review.
// The issued payload is historical; only the live handoff can decide eligibility.
async function checkedPreview(scopeJson: string, agreed: AgreedRead) {
  const { contract, release, action, definition, reviewedAt, ...terms } = agreed;
  if (!isApprovalContract(contract) || !isSemanticRelease(release) ||
      contract.state !== "authorized" || contract.authority.mode !== "human" || release.state !== "released" ||
      contract.tenantId !== release.tenantId || contract.semanticReleaseId !== release.id ||
      contract.sourceRevision !== release.sourceRevision || !isControlTimestamp(reviewedAt) ||
      Date.parse(reviewedAt) >= Date.parse(contract.expiresAt) ||
      ![terms.operatorId, terms.audience].every(value => typeof value === "string" && value.trim()))
    throw new Error("Invalid delegated review terms");

  // Capture control inputs before hashing, including the values used after compilation.
  const binding = { ...terms, contract: { ...contract, authority: { ...contract.authority } }, release: { ...release },
    definitionJson: canonicalControlJson(definition) };
  const { canonicalAction, actionDigest } = await bindMetricRead(action);
  if (actionDigest !== binding.contract.actionDigest) throw new Error("Agreed action mismatch");
  const { reviewScope } = await compileDelegatedReadScope({ ...binding, canonicalAction });
  const expected = canonicalControlJson(reviewScope);
  if (scopeJson !== expected) throw new Error("Preview does not match agreed read");
  return { contract: binding.contract, release: binding.release, reviewedAt, canonicalAction, definitionJson: binding.definitionJson };
}

export async function compareDelegatedReadPreview(scopeJson: string, agreed: AgreedRead) {
  await checkedPreview(scopeJson, agreed);
  return { scopeMatched: true, scopeDigest: await sha256Text(scopeJson), executionAuthorized: false } as const;
}

// The preview does not project the grant reference, release owner or review time.
// Check the original issued objects against the pinned export, not just the job.
export async function verifyAgreedDelegatedSettlement(
  { scopeJson, evidenceJson }: { scopeJson: string; evidenceJson: string },
  { expectedScopeDigest, expectedEvidenceDigest }: Parameters<typeof verifyReviewedDelegatedRead>[1],
  agreed: AgreedRead,
) {
  const { contract, release, reviewedAt, canonicalAction, definitionJson } = await checkedPreview(scopeJson, agreed);
  const report = await verifyReviewedDelegatedRead({ scopeJson, evidenceJson, canonicalAction, definitionJson },
    { expectedScopeDigest, expectedEvidenceDigest });
  const settled = JSON.parse(evidenceJson);
  if (canonicalControlJson(contract) !== canonicalControlJson(settled.contract) ||
      canonicalControlJson(release) !== canonicalControlJson(settled.release))
    throw new Error("Settlement does not match issued objects");
  if (reviewedAt < settled.pending.recordedAt || reviewedAt > settled.job.claimedAt)
    throw new Error("Review outside preparation and claim interval");
  return { ...report, issuedObjectsMatched: true, reviewTimeInRange: true, executionAuthorized: false } as const;
}
