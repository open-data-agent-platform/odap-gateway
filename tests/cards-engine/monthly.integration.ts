import { join } from "node:path";
import { Client } from "pg";
import { expect, it } from "vitest";
import { executeGovernedPostgresRead, postgresConnectionDigest } from "../../integrations/postgresql/control";
import { openPostgresSqliteControl } from "../../integrations/postgresql/sqlite-control";
import { inspectPostgresRead } from "../../lib/postgresql-control";
import { revokePostgresDelegation } from "../../lib/postgresql-agent";
import { activityRows, cardWorkspace, issuedCards, reportMonth, reportZone } from "../fixtures/monthly-cards";
import { pgAgentOrigin } from "../fixtures/postgresql-agent";
import { initializePostgresLocalFixture } from "../fixtures/postgresql-local-store";
import { withCardCluster } from "./disposable";
import { budgetCases, semanticCases } from "./semantic-cases";
import { deploymentCases } from "./deployment-cases";
import { disclosureCases } from "./disclosure-cases";
import { recoveryCases } from "./recovery-cases";
import { sdkCases } from "./sdk-cases";
import { difyCases } from "./dify-cases";
import { unityCases } from "./unity-cases";

it("previews Unity tool calls offline without claiming grants or authorizing later execution", async () => {
  await withCardCluster(async (admin, config, counts, directory) => {
    await seed(admin);
    await unityCases(admin, config, counts, directory);
  });
});

it("binds HTTP MCP to a distinct service, withholds revoked results and inspects lost replies", async () => {
  await withCardCluster(async (admin, config, counts, directory) => {
    await seed(admin);
    await difyCases(admin, config, counts, directory);
  });
});

it("checks OpenAI Agents SDK approvals against fresh decisions and independent LangGraph grants", async () => {
  await withCardCluster(async (admin, config, counts, directory) => {
    await seed(admin);
    await sdkCases(admin, config, counts, directory);
  });
}, 240000);

it("reconciles lost acknowledgements by the original request and intent without redispatch or redelivery", async () => {
  await withCardCluster(async (admin, config, counts, directory) => {
    await seed(admin);
    await recoveryCases(admin, config, counts, directory);
  });
});

it("checks recipient consent after execution and before direct, cached or retried delivery", async () => {
  await withCardCluster(async (admin, config, counts, directory) => {
    await seed(admin);
    await disclosureCases(admin, config, counts, directory);
  });
});

it("stops old grants at a live deployment, reapproves only activity and never revives grants on rollback", async () => {
  await withCardCluster(async (admin, config, counts, directory) => {
    await seed(admin);
    await deploymentCases(admin, config, counts, directory);
  });
});

it("counts only the last available attempt when independent grants compete for it", async () => {
  await withCardCluster(async (admin, config, counts, directory) => {
    await seed(admin);
    await budgetCases(admin, config, counts, directory);
  });
});

it("checks semantic approvals at preflight and again at claim against server logs", async () => {
  await withCardCluster(async (admin, config, counts, directory) => {
    await seed(admin);
    await semanticCases(admin, config, counts, directory);
  });
});

async function seed(admin: Client) {
  await admin.query("SELECT set_config('TimeZone', $1, false)", [reportZone]);
  expect((await admin.query("SELECT current_setting('TimeZone') AS zone")).rows[0].zone).toBe(reportZone);
  await admin.query(`CREATE SCHEMA metrics;
    CREATE TABLE metrics.card_month (tenant_id text, report_month date, card_id text,
      successful_txn_count integer NOT NULL CHECK (successful_txn_count >= 0), is_active boolean NOT NULL,
      PRIMARY KEY (tenant_id, report_month, card_id));
    CREATE TABLE metrics.issuance_events (tenant_id text, report_month date, card_id text,
      is_success boolean NOT NULL, PRIMARY KEY (tenant_id, report_month, card_id));
    GRANT USAGE ON SCHEMA metrics TO cards_reader`);
  for (const table of ["card_month", "issuance_events"]) {
    await admin.query(`ALTER TABLE metrics.${table} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE metrics.${table} FORCE ROW LEVEL SECURITY;
      CREATE POLICY t1 ON metrics.${table} TO cards_reader USING (tenant_id = 'T1');
      GRANT SELECT ON metrics.${table} TO cards_reader`);
  }
  for (const row of activityRows(1)) await admin.query("INSERT INTO metrics.card_month VALUES ($1,$2,$3,$4,$5)", [...row]);
  for (const card of issuedCards) await admin.query("INSERT INTO metrics.issuance_events VALUES ('T1',$1,$2,true)", [reportMonth, card]);
  await admin.query(`INSERT INTO metrics.card_month VALUES ('T2','2026-11-01','K01',5,true),('T1','2026-12-01','K01',5,true);
    INSERT INTO metrics.issuance_events VALUES ('T2','2026-11-01','K01',true),('T1','2026-12-01','K01',true)`);
  expect((await admin.query(`SELECT 1 FROM metrics.card_month
    WHERE is_active IS DISTINCT FROM (successful_txn_count >= 1)`)).rowCount).toBe(0);
  for (const table of ["card_month", "issuance_events"]) {
    await expect(admin.query(`INSERT INTO metrics.${table} SELECT * FROM metrics.${table} LIMIT 1`)).rejects.toMatchObject({ code: "23505" });
  }
}

it("checks two independent card reads, racing claims and a revoked request against server logs", async () => {
  await withCardCluster(async (admin, config, counts, directory) => {
    await seed(admin);
    const reader = new Client({ host: config.host, port: config.port, user: config.user, password: config.password,
      database: config.database, ssl: false });
    await reader.connect();
    try {
      for (const table of ["card_month", "issuance_events"]) {
        expect((await reader.query(`SELECT 1 FROM metrics.${table} WHERE tenant_id='T2'`)).rowCount).toBe(0);
        await expect(reader.query(`DELETE FROM metrics.${table} WHERE false`)).rejects.toMatchObject({ code: "42501" });
      }
    } finally { await reader.end(); }
    const path = join(directory, "control.db");
    initializePostgresLocalFixture(path);
    const store = openPostgresSqliteControl(path);
    try {
      const { active, issued } = await cardWorkspace(store.db, 4, await postgresConnectionDigest("T1", config));
      const resolve = async (tenant: string, ref: string) => {
        if (tenant !== "T1" || ref !== "cards-fixture") throw new Error("Unbound test connection");
        return config;
      };
      const execute = async (grant: Awaited<ReturnType<typeof active.grant>>) => {
        const { access, requestId, proof } = await grant.verify();
        return executeGovernedPostgresRead(access, requestId, resolve, undefined, proof);
      };
      const checkpoints: { step: string; claims: number; aggregates: number }[] = [];
      async function checkpoint(step: string, expected: number) {
        const claims = await store.db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first<number>("n");
        expect(claims).toBe(expected);
        await expect.poll(counts, { timeout: 3000 }).toBe(expected);
        const aggregates = await counts();
        expect(aggregates).toBe(expected);
        checkpoints.push({ step, claims: claims!, aggregates });
      }
      await checkpoint("before", 0);
      const first = await active.grant("report");
      expect(await execute(first)).toMatchObject({ outcome: "succeeded", claim: "confirmed", value: "4" });
      await checkpoint("active-v1", 1);
      expect(await inspectPostgresRead(active.reader, first.requestId)).toMatchObject({ used_attempts: 1, state: "succeeded" });
      const pending = await active.grant("pending");
      const race = await active.grant("race");
      const results = await Promise.all([execute(race), execute(race)]);
      expect(results.filter(r => r.outcome === "succeeded")).toHaveLength(1);
      expect(results.filter(r => r.outcome === "not-submitted" && r.claim === "denied")).toHaveLength(1);
      await checkpoint("concurrent", 2);
      expect(await inspectPostgresRead(active.reader, race.requestId)).toMatchObject({ used_attempts: 2, state: "succeeded" });
      const revoked = await active.grant("revoked");
      await revokePostgresDelegation(active.reader, pgAgentOrigin, revoked.delegationId);
      await expect(execute(revoked)).rejects.toThrow("PostgreSQL agent operation unavailable");
      expect(await inspectPostgresRead(active.reader, revoked.requestId)).toMatchObject({ used_attempts: 2, intent_id: null });
      await checkpoint("revoked", 2);
      expect(await execute(await issued.grant("control"))).toMatchObject({ outcome: "succeeded", claim: "confirmed", value: "5" });
      await checkpoint("issuance", 3);
      expect(await inspectPostgresRead(issued.reader, "control")).toMatchObject({ used_attempts: 1 });
      expect(await inspectPostgresRead(active.reader, pending.requestId)).toMatchObject({ intent_id: null });
      console.info(JSON.stringify({ node: process.versions.node, postgres: "17.12", checkpoints }));
    } finally { store.close(); }
  });
});
