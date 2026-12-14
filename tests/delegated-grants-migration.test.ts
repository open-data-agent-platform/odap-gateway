import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { reconcileDelegatedBill } from "../lib/delegated-billing";
import { observeDelegatedClaim } from "../lib/delegated-job-recovery";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import { installedDelegationFixture } from "./fixtures/delegation";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
let dir: string, path: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "odap-grant-upgrade-"));
  path = join(dir, "control.sqlite");
});
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

it.each([39, 40])("accepts the exact schema through %i but not a drifted grant view", version => {
  initializePostgresLocalFixture(path, version);
  openPostgresSqliteControl(path).close();
  const native = new DatabaseSync(path);
  try {
    native.exec("DROP VIEW current_delegable_grants; CREATE VIEW current_delegable_grants AS SELECT 1 AS changed");
  } finally { native.close(); }
  expect(() => openPostgresSqliteControl(path)).toThrow("operation unavailable");
});

it("preserves live grant rows and settled evidence across rollback and upgrade from 0039", async () => {
  initializePostgresLocalFixture(path, 39);
  const old = openPostgresSqliteControl(path);
  const tenantId = "t", principalId = "google:operator", audience = "test-gateway";
  let intentId: string, original: string;
  try {
    const fixture = await installedDelegationFixture(old.db);
    const job = await fixture.seedAmbiguousDelegation(async () => {});
    intentId = job.intentId;
    const access = { db: old.db, tenantId, principalId };
    await observeDelegatedClaim(access, audience, intentId, async () => Response.json({
      jobReference: job.ref, configuration: { jobType: "QUERY", labels: { odap_action: job.tag },
        query: { maximumBytesBilled: job.cap } }, status: { state: "DONE" }
    }));
    await reconcileDelegatedBill(access, audience, intentId, async key => ({
      ...key, reference: "fixture:upgrade", status: "final", unit: "micro-USD", amount: 12
    }));
    const bundle = await exportSettledEvidence(access, intentId, audience);
    if (!bundle) throw new Error("Missing pre-upgrade evidence");
    original = bundle.json;
    await fixture.sql("INSERT INTO control_tenants VALUES('peer','Peer')");
    await fixture.setupGrant("peer");
    await fixture.sql(`INSERT INTO contract_requests(tenant_id,principal_id,id,release_id,requested_agent_id,action_digest)
      SELECT tenant_id,principal_id,'expired',release_id,requested_agent_id,action_digest
      FROM contract_requests WHERE tenant_id='t' AND id='req'`);
    await fixture.sql(`INSERT INTO contract_human_grants
      (tenant_id,id,requester_id,request_id,granted_by,policy_revision,project_id,location,granted_at,expires_at)
      VALUES('t','old','google:reader','expired','google:owner','p1','demo-project','US',
        '2000-01-01T00:00:00.000Z','2000-01-01T00:10:00.000Z')`);
  } finally { old.close(); }

  const migration = await readFile("db/migrations/0040_scoped_delegable_grants.sql", "utf8");
  const db = new DatabaseSync(path);
  try {
    const grants = () => db.prepare("SELECT * FROM current_delegable_grants ORDER BY tenant_id,grant_id").all();
    const before = grants();
    expect(before.map(row => [row.tenant_id, row.grant_id])).toEqual([["peer", "grant"], ["t", "grant"]]);
    const changes = [
      "UPDATE control_memberships SET active=0 WHERE tenant_id='t' AND principal_id='google:reader'",
      "UPDATE control_memberships SET role='reader' WHERE tenant_id='t' AND principal_id='google:owner'",
      "UPDATE semantic_source_heads SET source_revision='s2' WHERE tenant_id='t'",
      "UPDATE dispatch_targets SET policy_revision='p2' WHERE tenant_id='t'",
      "UPDATE dispatch_targets SET project_id='other-project' WHERE tenant_id='t'",
      "UPDATE dispatch_targets SET location='EU' WHERE tenant_id='t'",
      "DELETE FROM dispatch_read_grants WHERE tenant_id='t'",
      `INSERT INTO dispatch_retired_releases VALUES('t','released','retired','google:owner',
        strftime('%Y-%m-%dT%H:%M:%fZ','now'))`
    ];
    function verify() {
      expect(grants()).toEqual(before);
      for (const sql of changes) {
        db.exec("SAVEPOINT change");
        try {
          expect(db.prepare(sql).run().changes).toBe(1);
          expect(grants(), sql).toEqual([before[0]]);
        } finally { db.exec("ROLLBACK TO change; RELEASE change"); }
      }
    }
    verify();
    const definition = () => db.prepare("SELECT sql FROM sqlite_schema WHERE name='current_delegable_grants'").get()?.sql;
    const previous = definition();
    db.exec("BEGIN IMMEDIATE");
    db.exec(migration);
    expect(definition()).not.toEqual(previous);
    db.exec("ROLLBACK");
    expect(definition()).toEqual(previous);
    const writes = () => db.prepare("SELECT total_changes() AS n").get()?.n;
    const count = writes();
    db.exec("BEGIN IMMEDIATE");
    db.exec(migration);
    db.exec("COMMIT");
    expect(writes()).toBe(count);
    verify();
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { db.close(); }

  const upgraded = openPostgresSqliteControl(path);
  try {
    const access = { db: upgraded.db, tenantId, principalId };
    expect((await exportSettledEvidence(access, intentId, audience))?.json).toEqual(original);
  } finally { upgraded.close(); }
}, 30_000);
