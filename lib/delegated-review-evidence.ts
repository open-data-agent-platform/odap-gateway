import { canonicalControlJson, sha256Text } from "./control-objects";
import { compileDelegatedReadScope } from "./delegated-read-scope";
import { settledEvidenceMaxBytes, verifySettledEvidence } from "./settled-evidence";

type Records = { scopeJson: string; evidenceJson: string; canonicalAction: string; definitionJson: string };
type Pins = { expectedScopeDigest: string; expectedEvidenceDigest: string };

// Compare two independently retained checkpoints. Never send a job, consult
// live authority, or return the definition, parameters or compiled job.
export async function verifyReviewedDelegatedRead(
  { scopeJson, evidenceJson, canonicalAction, definitionJson }: Records,
  { expectedScopeDigest, expectedEvidenceDigest }: Pins,
) {
  if (![expectedScopeDigest, expectedEvidenceDigest].every(pin => typeof pin === "string" && /^sha256:[0-9a-f]{64}$/.test(pin)))
    throw new Error("Both review and settlement digests required");
  if (typeof scopeJson !== "string" || scopeJson.length > settledEvidenceMaxBytes ||
      await sha256Text(scopeJson) !== expectedScopeDigest) throw new Error("Review checksum mismatch");
  const scope = JSON.parse(scopeJson);
  if (typeof scope?.audience !== "string" || !scope.audience.trim()) throw new Error("Delegated scope required");
  const { tenantId, intentId, audience, reservedMicroUsd, microUsdPerTiB, maxJobBytes } = scope;
  const verified = await verifySettledEvidence(evidenceJson, { tenantId, intentId, audience }, expectedEvidenceDigest);
  const { contract, release, job } = JSON.parse(evidenceJson);
  if (typeof canonicalAction !== "string" || canonicalAction.length > settledEvidenceMaxBytes ||
      await sha256Text(canonicalAction) !== contract.actionDigest ||
      canonicalControlJson(JSON.parse(canonicalAction)) !== canonicalAction) throw new Error("Reviewed action mismatch");

  // The funding inputs exist only in the review. Recompute the cap rather
  // than inferring a rate or a reservation from the billed bytes.
  const { reviewScope, digest } = await compileDelegatedReadScope({
    contract, release, intentId, operatorId: job.claimedBy, audience, definitionJson, canonicalAction,
    projectId: job.projectId, location: job.location, reservedMicroUsd, microUsdPerTiB, maxJobBytes,
  });
  if (digest !== verified.delegation?.claimDigest || job.maximumBytesBilled !== reviewScope.maximumBytesBilled ||
      canonicalControlJson(reviewScope) !== scopeJson) throw new Error("Settlement does not match reviewed scope");
  return {
    scopeMatched: true as const, scopeDigest: expectedScopeDigest, evidenceDigest: verified.digest,
    receiptId: verified.receiptId, outcome: verified.outcome, actualMicroUsd: verified.actualMicroUsd,
    reservedMicroUsd: reviewScope.reservedMicroUsd, overrunMicroUsd: Math.max(0, verified.actualMicroUsd - reviewScope.reservedMicroUsd),
    issuerAuthenticated: verified.issuerAuthenticated, warehouseResultVerified: false as const,
  };
}
