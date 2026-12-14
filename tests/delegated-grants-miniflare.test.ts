import { Miniflare } from "miniflare";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { sha256Text } from "../lib/control-objects";
import type { D1Database } from "../lib/d1";
import { handoffDelegatedRead } from "../lib/delegated-handoff";
import { prepareDelegatedJob } from "../lib/delegated-job-preparation";
import { stopBeforeDispatch } from "../lib/pre-dispatch-stop";
import { installedDelegationFixture } from "./fixtures/delegation";
import { jobSqlite } from "./fixtures/job-sqlite";

let mf: Miniflare | undefined, statements: string[], boundary: number;
const subject = { principalId: "google:reader", agentId: "reporter", audience: "test-gateway" };
const action = { target: "orders", metricId: "revenue", parameters: { year: 2026 } };

beforeAll(async () => {
  statements = await jobSqlite(":memory:", "migration-statements");
  boundary = statements.findIndex(sql => sql.includes("DROP VIEW current_delegable_grants;"));
  expect(boundary).toBeGreaterThan(0);
  expect(statements[boundary + 1]).toContain("CREATE VIEW current_delegable_grants AS");
}, 30_000);
afterEach(async () => { await mf?.dispose(); });

it.each(["concurrent", "revoke", "source", "policy", "stop", "policy at claim"])(
  "keeps a prepared job bound to live authority after 0040: %s", async scenario => {
    mf = new Miniflare({ host: "127.0.0.1", port: 0, modules: true,
      script: "export default {fetch(){return new Response('Local grant migration')}}",
      d1Databases: { DB: "local-grant-" + scenario }, d1Persist: false });
    const db = await mf.getD1Database("DB") as unknown as D1Database;
    await db.batch!(statements.slice(0, boundary).map(q => db.prepare(q)));
    const fixture = await installedDelegationFixture(db);
    const { intentId, delegationId } = await fixture.seedAdmittedDelegation();
    const owner = { db, tenantId: "t", principalId: "google:operator" };
    const prepare = () => prepareDelegatedJob(owner, subject.audience, intentId);
    const initial = await prepare();
    expect(initial?.replay).toBe(false);
    const grants = () => db.prepare("SELECT * FROM current_delegable_grants").all();
    const before = await grants();
    expect(before.results).toHaveLength(1);
    await db.batch!(statements.slice(boundary, boundary + 2).map(q => db.prepare(q)));
    expect((await grants()).results).toEqual(before.results);
    expect(await prepare()).toEqual({ ...initial, replay: true });

    if (scenario === "revoke") expect((await fixture.revoke(delegationId)).status).toBe(200);
    if (scenario === "source") await fixture.sql("UPDATE semantic_source_heads SET source_revision='s2'");
    if (scenario === "policy") await fixture.sql("UPDATE dispatch_targets SET policy_revision='p2'");
    if (scenario === "stop") expect((await stopBeforeDispatch(owner, intentId)).state).toBe("stopped");
    const send = vi.fn<(body: string) => Promise<void>>().mockResolvedValue(undefined);
    const handoff = () => handoffDelegatedRead(owner, intentId, subject, action, send);
    if (scenario === "concurrent") {
      const attempts = await Promise.allSettled([handoff(), handoff(), handoff()]);
      expect(attempts.filter(r => r.status === "fulfilled")).toEqual([{ status: "fulfilled", value: {
        state: "handed-off", jobReference: initial?.preparation.jobReference, receiptId: initial?.preparation.receiptId
      } }]);
      for (const attempt of attempts) {
        if (attempt.status === "rejected") expect(attempt.reason.message).toMatch(/^Delegated handoff (unavailable|not confirmed)$/);
      }
      expect(send).toHaveBeenCalledTimes(1);
      expect(await fixture.first("SELECT compiled_body_digest AS digest FROM dispatch_claims"))
        .toEqual({ digest: await sha256Text(send.mock.calls[0][0]) });
    } else if (scenario === "policy at claim") {
      let writes = 0;
      const changing: D1Database = { prepare(q) {
        const statement = db.prepare(q);
        if (!q.startsWith("INSERT INTO dispatch_claims")) return statement;
        return { ...statement, bind(...values) {
          const bound = statement.bind(...values);
          return { ...bound, async first<T>() {
            writes++;
            await fixture.sql("UPDATE dispatch_targets SET policy_revision='p2'");
            return bound.first<T>();
          } };
        } };
      } };
      await expect(handoffDelegatedRead({ ...owner, db: changing }, intentId, subject, action, send))
        .rejects.toThrow("Delegated handoff not confirmed");
      expect(writes).toBe(1);
      expect(send).not.toHaveBeenCalled();
    } else {
      expect(await prepare()).toBeNull();
      await expect(handoff()).rejects.toThrow("Delegated handoff unavailable");
      expect(send).not.toHaveBeenCalled();
    }
    expect(await fixture.first(`SELECT (SELECT count(*) FROM dispatch_claims) claims,
      (SELECT count(*) FROM evidence_receipts) receipts, (SELECT count(*) FROM cost_settlements) settled,
      reserved_units FROM control_budgets`)).toEqual({
      claims: Number(scenario === "concurrent"), receipts: 1, settled: 0, reserved_units: 80
    });
  }, 60_000);
