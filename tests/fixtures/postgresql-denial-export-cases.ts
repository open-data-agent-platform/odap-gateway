import { expect, it } from "vitest";
import type { D1Database } from "../../lib/d1";
import { exportPostgresDenialEvidence } from "../../lib/postgresql-denial-evidence-export";
import { verifyPostgresDenialEvidence } from "../../lib/postgresql-denial-evidence";
import { postgresControlCommand, requestPostgresRead } from "../../lib/postgresql-control";
import { recordMissingReleaseDenial } from "../../lib/preapproval-denial";
import { pgAccess, pgAction, pgRun, publishPostgresFixture } from "./postgresql-control";

export function postgresDenialExportCases(database: () => D1Database) {
  const denied = async (releaseId = "missing") => {
    await expect(requestPostgresRead(pgAccess(database()), { requestId: "request", releaseId,
      action: { ...pgAction, parameters: { private: "synthetic-secret-filter" } } })).rejects.toThrow();
    return (await database().prepare("SELECT attempt_id FROM missing_release_denials").first<{ attempt_id: string }>())!.attempt_id;
  };
  const exported = async (attemptId: string) => exportPostgresDenialEvidence(pgAccess(database(), "owner"), attemptId);
  const history = (input: unknown = {}, principal = "owner", tenant = "tenant-a") =>
    postgresControlCommand(pgAccess(database(), principal, tenant), "denial-history", input);
  const attempt = (n: number) => "pg-missing-12345678-1234-4234-8234-" + String(n).padStart(12, "0");
  const record = (id: string, agent = "postgresql-session", tenant = "tenant-a") => {
    const { target, metricId, parameters } = pgAction;
    return recordMissingReleaseDenial(pgAccess(database(), "reader", tenant), id, agent, "missing", { target, metricId, parameters });
  };

  it("pages denial history by newest receipt event despite interleaved writes and unordered IDs", async () => {
    const ids = Array.from({ length: 26 }, (_, i) => attempt((i * 7) % 26));
    for (const id of ids.slice(0, 25)) await record(id);
    const item = (attemptId: string) => ({ attemptId, recordedAt: expect.any(String) });
    expect(await history()).toEqual({ denials: ids.slice(0, 25).reverse().map(item), nextBeforeAttemptId: null });
    await record(ids[25]);
    const first = { denials: ids.slice(1).reverse().map(item), nextBeforeAttemptId: ids[1] };
    expect(await history()).toEqual(first);
    await record(attempt(99));
    expect(await history({ beforeAttemptId: ids[1] })).toEqual({ denials: [item(ids[0])], nextBeforeAttemptId: null });
    expect(await history({ beforeAttemptId: ids[0] })).toEqual({ denials: [], nextBeforeAttemptId: null });
    expect(await database().prepare("SELECT count(*) AS n FROM control_object_events").first("n")).toBe(27);
  });

  it("isolates PostgreSQL denial history and cursors by engine, tenant and active owner", async () => {
    await record(attempt(1), "other-agent");
    await record("pg-missing-unrelated");
    await record(attempt(5).replace("-4234-", "-1234-"));
    await record(attempt(6).replace("-8234-", "-c234-"));
    await record(attempt(7).replace("12345678", "1234567G"));
    await record(attempt(8).replace("12345678", "1234-678"));
    await record(attempt(2), "postgresql-session", "tenant-b");
    expect(await history()).toEqual({ denials: [], nextBeforeAttemptId: null });
    for (const id of [attempt(1), attempt(2), attempt(3), "pg-missing-unrelated"]) {
      await expect(history({ beforeAttemptId: id })).rejects.toThrow();
    }
    const valid = attempt(4).replace("-8234-", "-b234-");
    await record(valid);
    for (const principal of ["reader", "reviewer", "unknown"]) await expect(history({}, principal)).rejects.toThrow();
    await pgRun(database(), "UPDATE control_memberships SET active=0 WHERE principal_id='google:owner'");
    await expect(history({ beforeAttemptId: valid })).rejects.toThrow();
    expect(await history({}, "other-owner")).toEqual({
      denials: [{ attemptId: valid, recordedAt: expect.any(String) }], nextBeforeAttemptId: null,
    });
  });

  it("keeps denial history discoverable after publication and requester deactivation", async () => {
    const attemptId = await denied("release");
    const before = await history();
    expect(before).toEqual({ denials: [{ attemptId, recordedAt: expect.any(String) }], nextBeforeAttemptId: null });
    await publishPostgresFixture(database());
    await pgRun(database(), "UPDATE control_memberships SET active=0 WHERE principal_id='google:reader'");
    expect(await history()).toEqual(before);
    expect(JSON.parse((await exported(attemptId)).json).attemptId).toBe(attemptId);
  });

  it("exports an attributed denial and creation event with no action values or new writes", async () => {
    const attemptId = await denied(), bundle = await exported(attemptId);
    expect(await verifyPostgresDenialEvidence(bundle.json, { tenantId: "tenant-a", attemptId }, bundle.digest))
      .toMatchObject({ recordedDecision: "denied", authorizationGranted: false, executionVerified: false });
    expect(bundle.json).not.toContain("synthetic-secret-filter");
    expect(JSON.parse(bundle.json).denial.principalId).toBe("google:reader");
    expect(await database().prepare("SELECT count(*) AS n FROM control_object_events").first("n")).toBe(1);
    for (const table of ["postgresql_read_requests", "postgresql_read_claims", "execution_intents", "approval_contracts"])
      expect(await database().prepare(`SELECT count(*) AS n FROM ${table}`).first("n")).toBe(0);
    expect(await exported(attemptId)).toEqual(bundle);
  });
  it("allows any current tenant owner because a missing release has no source owner", async () => {
    const attemptId = await denied();
    expect(await exportPostgresDenialEvidence(pgAccess(database(), "other-owner"), attemptId)).toEqual(await exported(attemptId));
  });
  it.each(["reader", "reviewer", "unknown", "cross-tenant", "inactive-owner", "downgraded-owner"])("refuses %s denial export", async mode => {
    const attemptId = await denied(), db = database();
    if (mode === "inactive-owner") await pgRun(db, "UPDATE control_memberships SET active=0 WHERE tenant_id='tenant-a' AND principal_id='google:owner'");
    if (mode === "downgraded-owner") await pgRun(db, "UPDATE control_memberships SET role='reader' WHERE tenant_id='tenant-a' AND principal_id='google:owner'");
    const principal = ["reader", "reviewer", "unknown"].includes(mode) ? mode : "owner";
    await expect(exportPostgresDenialEvidence(pgAccess(db, principal, mode === "cross-tenant" ? "tenant-b" : "tenant-a"), attemptId)).rejects.toThrow();
  });
  it("retains the historical denial after later publication and original actor deactivation", async () => {
    const attemptId = await denied("release"), before = await exported(attemptId);
    await publishPostgresFixture(database());
    await pgRun(database(), "UPDATE control_memberships SET active=0 WHERE tenant_id='tenant-a' AND principal_id='google:reader'");
    expect(await exported(attemptId)).toEqual(before);
  });
  it("rejects other-engine attribution even with a PostgreSQL-looking attempt ID", async () => {
    const attemptId = "pg-missing-12345678-1234-4234-8234-123456789abc";
    const { target, metricId, parameters } = pgAction;
    await recordMissingReleaseDenial(pgAccess(database()), attemptId, "other-agent", "missing", { target, metricId, parameters });
    await expect(exported(attemptId)).rejects.toThrow();
  });
  it("rejects absent attempts and malformed identifiers", async () => {
    for (const id of ["pg-missing-12345678-1234-4234-8234-123456789abc", "request", "' OR 1=1--", "", "x".repeat(200)])
      await expect(exported(id)).rejects.toThrow();
  });
  it("uses one read-only snapshot and rechecks owner status within that query", async () => {
    const attemptId = await denied(), queries: string[] = [], db = database();
    const wrapped = { prepare(sql: string) { queries.push(sql); expect(sql.trim().startsWith("SELECT ")).toBe(true); return db.prepare(sql); } } as D1Database;
    await pgRun(db, "UPDATE control_memberships SET role='reader' WHERE tenant_id='tenant-a' AND principal_id='google:owner'");
    await expect(exportPostgresDenialEvidence(pgAccess(wrapped, "owner"), attemptId)).rejects.toThrow();
    expect(queries).toHaveLength(1);
  });
  it("refuses a restored snapshot with a missing creation event", async () => {
    const attemptId = await denied(), db = database();
    await pgRun(db, "DROP TRIGGER control_event_no_delete");
    await pgRun(db, "DELETE FROM control_object_events WHERE object_kind='receipt'");
    expect(await history()).toEqual({ denials: [], nextBeforeAttemptId: null });
    await expect(exported(attemptId)).rejects.toThrow();
  });
  it("refuses a restored snapshot with duplicate creation events", async () => {
    const attemptId = await denied(), db = database();
    await pgRun(db, "DROP TRIGGER control_event_append_guard");
    await pgRun(db, `INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
      SELECT tenant_id,object_kind,object_id,actor,recorded_at FROM control_object_events WHERE object_kind='receipt'`);
    expect(await history()).toEqual({ denials: [], nextBeforeAttemptId: null });
    await expect(history({ beforeAttemptId: attemptId })).rejects.toThrow();
    await expect(exported(attemptId)).rejects.toThrow();
  });
  it("refuses a restored snapshot with changed creation attribution", async () => {
    const attemptId = await denied(), db = database();
    await pgRun(db, "DROP TRIGGER control_event_no_update");
    await pgRun(db, "UPDATE control_object_events SET actor='google:owner' WHERE object_kind='receipt'");
    expect(await history()).toEqual({ denials: [], nextBeforeAttemptId: null });
    await expect(exported(attemptId)).rejects.toThrow();
  });
  it.each(["creation", "denial"].flatMap(changed => [1, 600000].map(offset => ({ changed, offset }))))(
    "refuses coordinated $changed time replacement by $offset ms in a restore", async ({ changed, offset }) => {
      const attemptId = await denied(), before = await exported(attemptId), db = database();
      expect(await verifyPostgresDenialEvidence(before.json, { tenantId: "tenant-a", attemptId }, before.digest))
        .toMatchObject({ consistent: true, authorizationGranted: false });
      const data = JSON.parse(before.json), receiptId = data.receipt.id;
      const at = new Date(Date.parse(data.denial.recordedAt) + (changed === "creation" ? offset : -offset)).toISOString();
      // Only this disposable restore bypasses immutable storage.
      await pgRun(db, "DROP TRIGGER receipt_immutable_update");
      if (changed === "creation") {
        await pgRun(db, "DROP TRIGGER control_event_no_update");
        await pgRun(db, "UPDATE evidence_receipts SET created_at=? WHERE tenant_id='tenant-a' AND id=?", [at, receiptId]);
        await pgRun(db, "UPDATE control_object_events SET recorded_at=? WHERE tenant_id='tenant-a' AND object_kind='receipt' AND object_id=?", [at, receiptId]);
      } else {
        await pgRun(db, "DROP TRIGGER missing_release_denial_no_update");
        await pgRun(db, "UPDATE missing_release_denials SET recorded_at=? WHERE tenant_id='tenant-a' AND attempt_id=?", [at, attemptId]);
        await pgRun(db, "UPDATE evidence_receipts SET payload=json_set(payload,'$.recordedAt',?) WHERE tenant_id='tenant-a' AND id=?", [at, receiptId]);
      }
      await expect(exported(attemptId)).rejects.toThrow("Invalid PostgreSQL denial evidence");
    });
}
