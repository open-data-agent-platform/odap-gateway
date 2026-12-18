import type { D1Database } from "../../lib/d1";
import { preparePostgresDispatch } from "../../lib/postgresql-control";
import { postgresDefinition } from "./postgresql";
import { approvePostgresFixture, pgAccess, publishPostgresFixture, seedPostgresControl } from "./postgresql-control";
import revenue from "./revenue-metric.json";

export const action = { target: "orders", metricId: "revenue", parameters: { year: 2026 } };
export const digest = "sha256:6bf52d94ef94d7ed93b16ba97cb4b195332fe45a46d60dec37f99b7c41997f3d";

export async function publishPostgresRevenue(db: D1Database) {
  await seedPostgresControl(db);
  await publishPostgresFixture(db, { ...postgresDefinition, metricId: action.metricId,
    measure: { ...revenue.measure, type: "DECIMAL" }, filters: revenue.filters });
}

export async function preparePostgresRevenue(db: D1Database) {
  await publishPostgresRevenue(db);
  const { contractId } = await approvePostgresFixture(db, "request", { profile: "odap.metric-read.v1", ...action });
  const { row } = await preparePostgresDispatch(pgAccess(db), "request");
  return { row, contractId };
}
