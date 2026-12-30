import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import type { ControlAccess } from "../../lib/control-storage";
import { postgresAgentAudience } from "../../lib/postgresql-agent";
import { listUnclaimedPostgresGrants, PostgresControlDenied, previewPostgresRead } from "../../lib/postgresql-control";
import { compareDbtField, type FieldReview } from "./field-impact";
import { postgresFieldDefinition } from "./postgres-candidate";

// Pinned by the trusted host, independently of both PR artifacts and the consumer inventory.
export type ImpactBinding = {
  tenantId: string; ownerId: string; audience: string; releaseId: string; sourceRevision: string;
  definitionDigest: string; reviewDigest: string;
};
export type ConsumerInventory = {
  tenantId: string; releaseId: string; definitionDigest: string; snapshotRef: string;
  tasks: readonly string[]; caches: readonly string[];
};
function identifiers(values: readonly string[]) {
  return Array.isArray(values) && new Set(values).size === values.length &&
    values.every(v => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(v));
}
const phase = { phase: "prediction", deployment: "unverified" } as const;
const gap = (reason: "RELEASE_UNVERIFIED" | "MAPPING_UNVERIFIED" | "INVENTORY_UNVERIFIED") => ({
  ...phase, status: "unknown" as const, reason,
  owner: reason === "INVENTORY_UNVERIFIED" ? "application-owner" as const : "metric-owner" as const,
});

// Owner-private, release-wide forecast. Run on a stable control snapshot, never as an execution gate.
export async function forecastPostgresImpact(access: ControlAccess, binding: ImpactBinding, review: FieldReview,
  inventory: ConsumerInventory | null, before: string, proposed: string) {
  const { releaseId, tenantId, ownerId, sourceRevision, definitionDigest } = binding;
  if (access.tenantId !== tenantId || access.principalId !== ownerId) throw new PostgresControlDenied();
  const audience = postgresAgentAudience(binding.audience);
  let page = await listUnclaimedPostgresGrants(access, audience, {}, releaseId);
  if (await sha256Text(canonicalControlJson(review)) !== binding.reviewDigest) return gap("MAPPING_UNVERIFIED");
  const result = await compareDbtField(before, proposed, review);
  if (result.status === "unknown") return { ...phase, ...result };

  const { model: target, metric: metricId } = review;
  const expected = canonicalControlJson(postgresFieldDefinition(review, tenantId, sourceRevision));
  if (await sha256Text(expected) !== definitionDigest) return gap("MAPPING_UNVERIFIED");
  // Compile only to check the released mapping. No request, claim, connection or result is created.
  const preview = await previewPostgresRead(access, releaseId, {
    profile: "odap.metric-read.v1", target, metricId, parameters: { month: null, flag: true },
  }).catch(() => null);
  if (!preview) return gap("RELEASE_UNVERIFIED");
  const { release, row, compiled } = preview;
  if (release.owner !== ownerId || row.owner_id !== ownerId) throw new PostgresControlDenied();
  if (release.id !== releaseId || release.tenantId !== tenantId || release.sourceRevision !== sourceRevision ||
      row.id !== sourceRevision || compiled.definitionDigest !== definitionDigest ||
      row.definition_digest !== definitionDigest || row.definition_json !== expected) return gap("MAPPING_UNVERIFIED");
  if (!inventory || inventory.tenantId !== tenantId || inventory.releaseId !== releaseId ||
      inventory.definitionDigest !== definitionDigest || !identifiers([inventory.snapshotRef]) ||
      !identifiers(inventory.tasks) || !identifiers(inventory.caches)) return gap("INVENTORY_UNVERIFIED");

  const grants = [...page.grants];
  while (page.nextAfterRequestId) {
    page = await listUnclaimedPostgresGrants(access, audience, { afterRequestId: page.nextAfterRequestId }, releaseId);
    grants.push(...page.grants);
  }
  return { ...phase, ...result, owner: "metric-owner" as const, releaseId, sourceRevision, definitionDigest,
    reviewDigest: binding.reviewDigest, grants, snapshotRef: inventory.snapshotRef,
    tasks: [...inventory.tasks], caches: [...inventory.caches] };
}

// Only fixed vocabulary and counts may leave the owner context. Unknown counts are not zeros.
export function summarizeImpact(report: Awaited<ReturnType<typeof forecastPostgresImpact>>) {
  const { status, reason, owner } = report;
  const counts = report.status === "unknown" ? null :
    { unclaimed: report.grants.length, tasks: report.tasks.length, caches: report.caches.length };
  return { ...phase, status, reason, owner, counts };
}
