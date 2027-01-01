import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import type { ControlAccess } from "../../lib/control-storage";
import { postgresAgentAudience } from "../../lib/postgresql-agent";
import { PostgresControlDenied, previewPostgresRead, snapshotPostgresGrants } from "../../lib/postgresql-control";
import { compareDbtField, type FieldReview } from "./field-impact";
import { postgresFieldDefinition } from "./postgres-candidate";

// Pinned by the trusted host, independently of both PR artifacts and the consumer inventory.
export type ImpactBinding = {
  tenantId: string; ownerId: string; audience: string; releaseId: string; sourceRevision: string;
  definitionDigest: string; reviewDigest: string;
  inventoryPin?: { digest: string; observedAtMs: number; expiresAtMs: number };
};
export type ConsumerInventory = {
  tenantId: string; releaseId: string; definitionDigest: string; snapshotRef: string;
  tasks: readonly string[]; caches: readonly string[];
};
const inventoryFields = new Set(["tenantId", "releaseId", "definitionDigest", "snapshotRef", "tasks", "caches"]);

function identifiers(values: readonly string[]) {
  if (!Array.isArray(values) || Object.keys(values).length !== values.length) return false;
  const unique = new Set<string>();
  for (const id of values) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(id) || unique.has(id)) return false;
    unique.add(id);
  }
  return true;
}

function inventoryCurrent(pin: NonNullable<ImpactBinding["inventoryPin"]>, now: number) {
  return Number.isSafeInteger(pin.observedAtMs) && Number.isSafeInteger(pin.expiresAtMs) &&
    pin.observedAtMs >= 0 && pin.observedAtMs <= now && now < pin.expiresAtMs;
}
const phase = { phase: "prediction", deployment: "unverified" } as const;
const gap = (reason: "RELEASE_UNVERIFIED" | "MAPPING_UNVERIFIED" | "INVENTORY_UNVERIFIED" | "GRANT_LIMIT_EXCEEDED") => ({
  ...phase, status: "unknown" as const, reason,
  owner: reason === "INVENTORY_UNVERIFIED" ? "application-owner" as const : "metric-owner" as const,
});

// Owner-private prediction, never an execution gate. Freeze host inputs before awaiting analysis.
export async function forecastPostgresImpact(caller: ControlAccess, scope: ImpactBinding, field: FieldReview,
  consumers: ConsumerInventory | null, before: string, proposed: string) {
  const access = { ...caller }, binding = { ...scope };
  const started = Date.now(), pin = binding.inventoryPin && { ...binding.inventoryPin };
  const { releaseId, tenantId, ownerId, sourceRevision, definitionDigest } = binding;
  if (access.tenantId !== tenantId || access.principalId !== ownerId) throw new PostgresControlDenied();
  const audience = postgresAgentAudience(binding.audience);
  const review = structuredClone(field), inventory = structuredClone(consumers);
  // Require owner access even for early returns that contain no grant details.
  if (!await access.db.prepare(`SELECT 1 FROM control_memberships
    WHERE tenant_id=? AND principal_id=? AND active=1 AND role='owner'`).bind(tenantId, ownerId).first())
    throw new PostgresControlDenied();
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
  if (!pin || !inventoryCurrent(pin, started) || !inventory ||
      Object.keys(inventory).some(key => !inventoryFields.has(key)) ||
      inventory.tenantId !== tenantId || inventory.releaseId !== releaseId ||
      inventory.definitionDigest !== definitionDigest || !identifiers([inventory.snapshotRef]) ||
      !identifiers(inventory.tasks) || !identifiers(inventory.caches) ||
      await sha256Text(canonicalControlJson(inventory)) !== pin.digest) return gap("INVENTORY_UNVERIFIED");

  const grants = await snapshotPostgresGrants(access, audience, { releaseId, sourceRevision, definitionDigest });
  // The grant read can outlast the application owner's inventory window.
  if (!inventoryCurrent(pin, Date.now())) return gap("INVENTORY_UNVERIFIED");
  if (!grants) return gap("GRANT_LIMIT_EXCEEDED");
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
