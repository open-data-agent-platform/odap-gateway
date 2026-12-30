import { canonicalControlJson } from "../../lib/control-objects";
import type { D1Database } from "../../lib/d1";
import { delegatePostgresRead, postgresAgentChallenges, verifyPostgresAgent } from "../../lib/postgresql-agent";
import { approvePostgresAgentRead, approvePostgresRevision, promotePostgresRevision, proposePostgresRevision,
  requestPostgresRead, validatePostgresRevision } from "../../lib/postgresql-control";
import { enrollPostgresAgent, pgAgentOrigin } from "./postgresql-agent";
import { pgAccess, pgRun } from "./postgresql-control";

export const reportMonth = "2026-11-01";
export const reportZone = "Asia/Shanghai";
export const transactions = [0, 1, 2, 3, 5] as const;
export const issuedCards = ["K01", "K02", "K03", "K04", "K05"] as const;
export const activityRows = (minimum: 1 | 3) => transactions.map((count, i) =>
  ["T1", reportMonth, "K0" + (i + 1), count, count >= minimum] as const);

// Only the upstream snapshot builder sees the transaction threshold.
export function cardMetric(line: "active" | "issued", version: 1 | 2 = 1) {
  if (line === "issued" && version !== 1) throw new Error("Issuance has no activity revision");
  const active = line === "active";
  const source = { database: "odap_pg_fixture", schema: "metrics",
    table: active ? "card_month" : "issuance_events", tenantColumn: "tenant_id" };
  const target = source.table, metricId = active ? "monthly_active_cards" : "monthly_issued_cards";
  const flag = active ? "is_active" : "is_success";
  const sourceId = line + "-source-v" + version;
  const definition = { profile: "odap.postgresql-metric.v1", tenantId: "T1", sourceRevision: sourceId, target, metricId,
    table: { database: source.database, schema: source.schema, name: target, tenantColumn: source.tenantColumn },
    measure: { aggregate: "COUNT_ROWS" },
    filters: { month: { column: "report_month", type: "DATE" }, flag: { column: flag, type: "BOOL" } } };
  const action = { profile: "odap.metric-read.v1", target, metricId, parameters: { month: reportMonth, flag: true } };
  return { line, source, sourceId, definition, action, releaseId: line + "-release-v" + version };
}

// Synthetic control store only. Each line has its own owner, reader, agent and quota.
export async function cardWorkspace(db: D1Database, limit = 4, connectionDigest = "sha256:" + "a".repeat(64)) {
  await pgRun(db, "INSERT INTO control_tenants VALUES('T1','Synthetic cards'),('T2','Other tenant')");
  await pgRun(db, "INSERT INTO control_memberships VALUES('T1','google:reviewer','reviewer',1)");
  async function publish(line: "active" | "issued") {
    const metric = cardMetric(line);
    const { sourceId, releaseId, definition, source } = metric;
    const owner = pgAccess(db, line + "-owner", "T1");
    await pgRun(db, "INSERT INTO control_memberships VALUES('T1',?,'owner',1)", [owner.principalId]);
    await pgRun(db, "INSERT INTO postgresql_read_budgets VALUES('T1',?,?)", [line, limit]);
    await pgRun(db, "INSERT INTO postgresql_concurrency_limits VALUES('T1',?,4)", [line]);
    await pgRun(db, `INSERT INTO postgresql_source_versions VALUES
      ('T1',?,?,?,'cards-fixture',?,?,'cards_reader',?,'2099-01-01T00:00:00.000Z')`,
    [sourceId, source.table, owner.principalId, connectionDigest, canonicalControlJson(source), line]);
    await pgRun(db, "INSERT INTO postgresql_source_heads VALUES('T1',?,?,1)", [source.table, sourceId]);
    const revisionId = line + "-revision", approvalId = line + "-approval";
    const { definitionDigest } = await proposePostgresRevision(pgAccess(db, "reviewer", "T1"),
      { revisionId, definition, provenanceRef: "synthetic:" + sourceId });
    const review = { revisionId, reviewedDigest: definitionDigest, evidenceRef: "synthetic:internal-only:" + line };
    await validatePostgresRevision(owner, review);
    await approvePostgresRevision(owner, { ...review, approvalId });
    await promotePostgresRevision(owner, { revisionId, approvalId, releaseId });
    return { ...metric, owner, ...await cardReader(owner, line, line) };
  }
  return { active: await publish("active"), issued: await publish("issued") };
}

export async function cardReader(owner: ReturnType<typeof pgAccess>, line: "active" | "issued", name: string) {
  const { db } = owner;
  const reader = pgAccess(db, name + "-reader", "T1");
  await pgRun(db, "INSERT INTO control_memberships VALUES('T1',?,'reader',1)", [reader.principalId]);
  const agent = { agentId: name + "-agent", keyId: name + "-key" };
  const { sign } = await enrollPostgresAgent(db, agent.agentId, agent.keyId, "T1");
  async function grant(requestId: string, version: 1 | 2 = 1) {
    const { releaseId, sourceId, action } = cardMetric(line, version);
    await requestPostgresRead(reader, { requestId, releaseId, action });
    const { delegationId } = await delegatePostgresRead(reader, pgAgentOrigin, { requestId, ...agent });
    const { contractId } = await approvePostgresAgentRead(owner, pgAgentOrigin, { requestId, releaseId, sourceId,
      requesterId: reader.principalId, reviewedAction: action, delegationId, ...agent });
    const challenge = await postgresAgentChallenges(reader, pgAgentOrigin, delegationId);
    const signature = await sign(challenge.execute), inspection = await sign(challenge.inspect);
    const verify = (tenantId = "T1") => verifyPostgresAgent(db, pgAgentOrigin, tenantId, delegationId, signature, "execute");
    const inspect = (ledger = db) => verifyPostgresAgent(ledger, pgAgentOrigin, "T1", delegationId, inspection, "inspect");
    const signed = (operation: "execute" | "inspect") => operation === "execute" ? signature : inspection;
    return { verify, inspect, signed, contractId, delegationId, requestId };
  }
  return { reader, grant, agentId: agent.agentId };
}
