import { bigQueryByteCeiling } from "./bigquery-byte-ceiling";
import { intentJobIdentity } from "./bigquery-job-identity";
import { canonicalControlJson, sha256Text, type ApprovalContract, type SemanticRelease } from "./control-objects";
import { compileReleasedMetric } from "./metric-compiler";

type Binding = {
  contract: ApprovalContract; release: SemanticRelease; intentId: string; operatorId: string; audience: string;
  definitionJson: string; canonicalAction: string; projectId: string; location: string;
  reservedMicroUsd: number; microUsdPerTiB: number; maxJobBytes: number;
};

// Pure reconstruction for the handoff and the offline reviewer. Callers check
// the contract, release and action digest against their respective records.
export async function compileDelegatedReadScope(binding: Binding) {
  const { contract, release, intentId, operatorId, audience, definitionJson, canonicalAction, projectId, location,
    reservedMicroUsd, microUsdPerTiB, maxJobBytes } = binding;
  const { tenantId, principalId, agentId, actionDigest } = contract;
  const { jobReference, labels } = await intentJobIdentity({ tenantId, intentId, actionDigest, projectId, location });
  const cap = bigQueryByteCeiling(reservedMicroUsd, microUsdPerTiB, maxJobBytes);
  const compiled = await compileReleasedMetric(release, definitionJson, canonicalAction, projectId);
  const body = canonicalControlJson({ jobReference, configuration: { labels, query: { ...compiled, maximumBytesBilled: String(cap) } } });
  const digest = await sha256Text(body);
  // The compiler validated the closed definition and its binding to this action.
  const { table, metricId, target } = JSON.parse(definitionJson) as {
    table: { project: string; dataset: string; name: string }; metricId: string; target: string;
  };
  if (target !== contract.target) throw new Error("Delegated contract target mismatch");
  const reviewScope = {
    tenantId, intentId, operatorId, audience, principalId, agentId,
    contractId: contract.id, policyRevision: contract.policyRevision, expiresAt: contract.expiresAt,
    releaseId: release.id, sourceRevision: release.sourceRevision, definitionDigest: release.definitionDigest,
    target, metricId, actionDigest, table, jobReference, compiledBodyDigest: digest,
    reservationId: contract.reservationId, reservedMicroUsd, microUsdPerTiB, maxJobBytes, maximumBytesBilled: cap,
  };
  return { body, digest, labels, jobReference, reviewScope };
}
