import type { Client } from "pg";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import type { ControlAccess } from "../../lib/control-storage";
import { PostgresControlDenied, readPostgresSource } from "../../lib/postgresql-control";
import type { PostgresSource } from "../../lib/postgresql-metric-compiler";

// PostgreSQL 17: exact table shape and stored generation expressions, not an
// assertion about arbitrary external ETL. No values or SQL leave the host.
export async function readDeploymentRef(db: Client, source: PostgresSource) {
  try {
    const result = await db.query(`SELECT a.attname AS name, a.atttypid AS oid, a.attnotnull AS required,
        a.attgenerated AS generated, pg_catalog.array_position(k.conkey, a.attnum) AS key,
        CASE WHEN a.attgenerated='s' THEN pg_catalog.pg_get_expr(d.adbin,d.adrelid) END AS expression
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
      JOIN pg_catalog.pg_constraint k ON k.conrelid=c.oid AND k.contype='p' AND k.convalidated
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE pg_catalog.current_database()=$1 AND n.nspname=$2 AND c.relname=$3
        AND c.relkind='r' AND NOT c.relispartition AND a.attnum>0 AND NOT a.attisdropped
      ORDER BY a.attnum`, [source.database, source.schema, source.table]);
    if (!result.rows.length || result.rows.some(r => r.generated && (r.generated !== "s" || !r.expression))) return null;
    return await sha256Text(canonicalControlJson({ source, columns: result.rows }));
  } catch { return null; }
}

// Owner-only observation on a trusted catalog connection. Missing metadata is
// itself an observation: it must replace the last good observation for preflight.
export async function observeDeployment(access: ControlAccess, sourceId: string, connection: Client) {
  const source = await readPostgresSource(access, sourceId);
  if (source.owner_id !== access.principalId) throw new PostgresControlDenied();
  const deployment = await readDeploymentRef(connection, JSON.parse(source.source_json));
  const row = await access.db.prepare(`INSERT INTO pg_semantic_deployments(tenant_id,target,source_id,deployment_ref)
    SELECT tenant_id,target,id,? FROM postgresql_current_sources WHERE tenant_id=? AND id=? AND owner_id=?
    RETURNING id,observed_at`).bind(deployment, access.tenantId, sourceId, access.principalId)
    .first<{ id: number; observed_at: string }>();
  if (!row) throw new PostgresControlDenied();
  return { deployment, observedAt: row.observed_at, observationId: row.id };
}

export function deploymentAdvice(reason: unknown) {
  if (reason === "DEPLOYMENT_UNVERIFIED") return { decision: reason, missing: ["currentDeploymentRef"] };
  if (reason === "REAPPROVAL_REQUIRED") return { decision: reason, missing: ["newReview", "newApproval"] };
  return {};
}

// Deployment evidence only. Unspent pins are not a count of executable grants:
// delegation, expiration and budget checks still belong to the claim.
export async function deploymentImpact(access: ControlAccess, releaseId: string) {
  const row = await access.db.prepare(`SELECT s.status, COUNT(p.request_id)-COUNT(c.intent_id) AS unspentPins
    FROM pg_semantic_bindings b
    JOIN control_memberships m ON m.tenant_id=b.tenant_id AND m.principal_id=b.owner_id
      AND m.active=1 AND m.role='owner'
    JOIN pg_semantic_deployment_status s ON s.generation=b.generation
    LEFT JOIN pg_semantic_pins p ON p.tenant_id=b.tenant_id AND p.generation=b.generation
    LEFT JOIN postgresql_read_claims c ON c.tenant_id=p.tenant_id AND c.request_id=p.request_id
    WHERE b.tenant_id=? AND b.release_id=? AND b.owner_id=? GROUP BY b.generation,s.status`)
    .bind(access.tenantId, releaseId, access.principalId).first<{ status: string; unspentPins: number }>();
  if (!row) throw new PostgresControlDenied();
  return { phase: "deployment" as const, ...row, ...deploymentAdvice(row.status) };
}
