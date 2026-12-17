import { expect, it } from "vitest";
import type { D1Database } from "../../lib/d1";
import { exportPostgresEvidence } from "../../lib/postgresql-evidence-export";
import { verifyPostgresEvidence } from "../../lib/postgresql-evidence";
import { cancelPostgresRead, claimPostgresRead, observePostgresRead, postgresControlCommand, preparePostgresDispatch } from "../../lib/postgresql-control";
import { recordPostgresFailure } from "../../lib/postgresql-terminal";
import { approvePostgresFixture, pgAccess, pgRun, publishPostgresFixture } from "./postgresql-control";

export function postgresEvidenceCases(database: () => D1Database) {
  const scope = { tenantId: "tenant-a", requestId: "request", intentId: "intent" };
  const terminal = () => postgresControlCommand(pgAccess(database(), "owner"), "terminal-claims", {});
  const empty = { claims: [], nextAfterRequestId: null };
  const claimed = async () => {
    const db = database(); await publishPostgresFixture(db); await approvePostgresFixture(db);
    const access = pgAccess(db), { row } = await preparePostgresDispatch(access, "request");
    expect(await claimPostgresRead(access, row, "intent")).toBe(true); return { db, access, row };
  };
  const exported = async () => {
    const bundle = await exportPostgresEvidence(pgAccess(database(), "owner"), "request");
    return { ...bundle, verification: await verifyPostgresEvidence(bundle.json, scope, bundle.digest) };
  };
  it("exports the original pending claim without releasing resources", async () => {
    await claimed(); const bundle = await exported();
    expect(bundle.verification).toMatchObject({ state: "observation-required", monetaryCost: "unpriced", providerVerified: false });
    expect(JSON.parse(bundle.json).receipts).toHaveLength(1);
    const evidence = JSON.parse(bundle.json);
    expect(evidence.receipts[0].recordedAt).toBe(evidence.claim.claimedAt);
    expect(await database().prepare("SELECT unresolved_claims AS n FROM postgresql_resource_usage").first("n")).toBe(1);
  });
  it.each(["succeeded", "observation-required"] as const)("exports the %s observation and original pending history", async outcome => {
    const { access } = await claimed(); expect(await observePostgresRead(access, "request", "intent", outcome)).toBe(true);
    const bundle = await exported(); expect(bundle.verification.state).toBe(outcome);
    expect(await terminal()).toEqual(outcome === "succeeded" ? { claims: [
      { requestId: "request", intentId: "intent", state: outcome, recordedAt: JSON.parse(bundle.json).observation.recordedAt },
    ], nextAfterRequestId: null } : empty);
    expect(JSON.parse(bundle.json).receipts).toHaveLength(2);
  });
  it.each(["57014", "42501"] as const)("exports acknowledged failure %s without a cancellation or billing claim", async code => {
    const { access, row } = await claimed();
    expect(await recordPostgresFailure(access, "request", "intent", row.statement_digest, code)).toBe(true);
    expect((await exported()).verification).toMatchObject({ state: "failed", cancellationConfirmed: false, monetaryCost: "unpriced" });
  });
  it("keeps cancellation, uncertainty and subsequent failure as separate evidence", async () => {
    const { access, row } = await claimed();
    await cancelPostgresRead(access, "request"); await observePostgresRead(access, "request", "intent", "observation-required");
    expect((await exported()).verification.state).toBe("observation-required");
    expect(await terminal()).toEqual(empty);
    await recordPostgresFailure(access, "request", "intent", row.statement_digest, "57014");
    const result = await exported(); expect(result.verification.state).toBe("failed");
    expect(await terminal()).toEqual({ claims: [
      { requestId: "request", intentId: "intent", state: "failed", recordedAt: JSON.parse(result.json).failure.recordedAt },
    ], nextAfterRequestId: null });
    expect(JSON.parse(result.json).receipts).toHaveLength(4);
  });
  it("permits historical export after source retirement without reauthorizing execution", async () => {
    const { db } = await claimed(); await pgRun(db, "UPDATE postgresql_source_heads SET active=0 WHERE tenant_id='tenant-a'");
    expect((await exported()).verification.authorizationGranted).toBe(false);
  });
  it("refuses requests with no persisted claim", async () => {
    await publishPostgresFixture(database()); await approvePostgresFixture(database());
    await expect(exported()).rejects.toThrow();
  });
  it.each(["reader", "reviewer", "other-owner", "cross-tenant", "inactive-owner", "downgraded-owner"])("refuses %s export", async mode => {
    const { db } = await claimed();
    if (mode === "inactive-owner") await pgRun(db, "UPDATE control_memberships SET active=0 WHERE tenant_id='tenant-a' AND principal_id='google:owner'");
    if (mode === "downgraded-owner") await pgRun(db, "UPDATE control_memberships SET role='reader' WHERE tenant_id='tenant-a' AND principal_id='google:owner'");
    const principal = ["reader", "reviewer", "other-owner"].includes(mode) ? mode : "owner";
    await expect(exportPostgresEvidence(pgAccess(db, principal, mode === "cross-tenant" ? "tenant-b" : "tenant-a"), "request")).rejects.toThrow();
  });
  it("rejects duplicate receipt creation events and preserves verifiable history", async () => {
    const { db } = await claimed();
    await expect(pgRun(db, `INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor)
      VALUES('tenant-a','receipt','pg-pending-intent','google:owner')`)).rejects.toThrow();
    expect((await exported()).verification.consistent).toBe(true);
  });
  it("refuses a restored claim whose time no longer matches its atomic pending receipt", async () => {
    const { db } = await claimed();
    const before = JSON.parse((await exported()).json);
    // Only this disposable fixture bypasses immutability to simulate a damaged restore.
    await pgRun(db, "DROP TRIGGER postgresql_claim_no_update");
    const changed = new Date(Date.parse(before.claim.claimedAt) - 1).toISOString();
    await pgRun(db, "UPDATE postgresql_read_claims SET claimed_at=? WHERE tenant_id='tenant-a' AND request_id='request'", [changed]);
    await expect(exported()).rejects.toThrow("Invalid PostgreSQL evidence");
  });
  it("reads exactly one snapshot with no writes or provider resolution", async () => {
    const { db } = await claimed(); const queries: string[] = [];
    const snapshot = { prepare(sql: string) { queries.push(sql); expect(sql.trim().startsWith("SELECT ")).toBe(true); return db.prepare(sql); } } as D1Database;
    const result = await exportPostgresEvidence(pgAccess(snapshot, "owner"), "request");
    expect(queries).toHaveLength(1); expect(result.digest).toMatch(/^sha256:/);
  });
  it.each(["requester_id", "statement_digest", "action_digest"])("rejects restored request drift in %s", async column => {
    const { db, access } = await claimed();
    expect(await observePostgresRead(access, "request", "intent", "succeeded")).toBe(true);
    expect((await exported()).verification.state).toBe("succeeded");
    // Simulate an inconsistent restore in the disposable fixture only.
    await pgRun(db, "DROP TRIGGER postgresql_request_no_update");
    const replacement = column === "requester_id" ? "google:other-reader" : "sha256:" + "b".repeat(64);
    await pgRun(db, `UPDATE postgresql_read_requests SET ${column}=? WHERE tenant_id='tenant-a' AND id='request'`, [replacement]);
    await expect(exported()).rejects.toThrow("PostgreSQL evidence unavailable");
  });
  it("refuses restored requester attribution that collapses into the approving owner", async () => {
    const { db } = await claimed();
    const before = JSON.parse((await exported()).json);
    expect(before.claim.principalId).not.toBe(before.source.ownerId);
    // Only this disposable fixture bypasses immutability to simulate a damaged restore.
    await pgRun(db, "DROP TRIGGER postgresql_claim_no_update");
    await pgRun(db, "DROP TRIGGER contract_immutable_update");
    await pgRun(db, "UPDATE postgresql_read_claims SET claimed_by=? WHERE tenant_id='tenant-a' AND request_id='request'", [before.source.ownerId]);
    await pgRun(db, "UPDATE approval_contracts SET payload=json_set(payload,'$.principalId',?) WHERE tenant_id='tenant-a' AND id=?",
      [before.source.ownerId, before.contract.id]);
    await expect(exported()).rejects.toThrow("PostgreSQL evidence unavailable");
  });
  it.each(["pending", "observed", "failed", "cancel"])("refuses coordinated %s receipt and creation-event actor replacement", async kind => {
    const { db, access, row } = await claimed();
    if (kind === "observed") await observePostgresRead(access, "request", "intent", "succeeded");
    if (kind === "failed") await recordPostgresFailure(access, "request", "intent", row.statement_digest, "42501");
    if (kind === "cancel") await cancelPostgresRead(pgAccess(db, "owner"), "request");
    expect((await exported()).verification.consistent).toBe(true);
    // Simulate a damaged restore only in this disposable database.
    await pgRun(db, "DROP TRIGGER receipt_immutable_update");
    await pgRun(db, "DROP TRIGGER control_event_no_update");
    const id = "pg-" + kind + "-intent", replacement = kind === "cancel" ? "google:reader" : "google:owner";
    await pgRun(db, "UPDATE evidence_receipts SET created_by=? WHERE tenant_id='tenant-a' AND id=?", [replacement, id]);
    await pgRun(db, "UPDATE control_object_events SET actor=? WHERE tenant_id='tenant-a' AND object_kind='receipt' AND object_id=?", [replacement, id]);
    await expect(exported()).rejects.toThrow();
  });
  it("refuses an orphan cancellation receipt rather than filtering it out", async () => {
    const { db } = await claimed();
    await cancelPostgresRead(pgAccess(db, "owner"), "request");
    expect((await exported()).verification.consistent).toBe(true);
    await pgRun(db, "DROP TRIGGER postgresql_cancel_no_delete");
    await pgRun(db, "DELETE FROM postgresql_cancellation_requests WHERE tenant_id='tenant-a' AND request_id='request'");
    await expect(exported()).rejects.toThrow();
  });
  it.each(["reader", "owner"])("preserves historical %s cancellation attribution after requester deactivation", async principal => {
    const { db } = await claimed();
    await cancelPostgresRead(pgAccess(db, principal), "request");
    const before = await exported();
    expect(JSON.parse(before.json).cancellation.requestedBy).toBe("google:" + principal);
    await pgRun(db, "UPDATE control_memberships SET active=0 WHERE tenant_id='tenant-a' AND principal_id='google:reader'");
    expect(await exported()).toEqual(before);
  });
  const eventCases = [
    { kind: "pending", orphan: false }, { kind: "observed", orphan: false },
    { kind: "failed", orphan: false }, { kind: "cancel", orphan: false },
    { kind: "observed", orphan: true }, { kind: "failed", orphan: true },
  ].flatMap(history => ["missing", "duplicate", "actor", "time"].map(event => ({ ...history, event })));
  it.each(eventCases)("refuses $kind receipt with $event creation event (orphan=$orphan)", async ({ kind, orphan, event }) => {
    const { db, access, row } = await claimed();
    if (kind === "observed") await observePostgresRead(access, "request", "intent", "succeeded");
    if (kind === "failed") await recordPostgresFailure(access, "request", "intent", row.statement_digest, "42501");
    if (kind === "cancel") await cancelPostgresRead(pgAccess(db, "owner"), "request");
    expect((await exported()).verification.consistent).toBe(true);
    // Damage only this disposable restore, retaining the original receipt.
    if (orphan) {
      const table = kind === "observed" ? "postgresql_read_observations" : "postgresql_terminal_failures";
      const trigger = kind === "observed" ? "postgresql_observation_no_delete" : "postgresql_terminal_no_delete";
      await pgRun(db, `DROP TRIGGER ${trigger}`);
      await pgRun(db, `DELETE FROM ${table} WHERE tenant_id='tenant-a' AND request_id='request'`);
    }
    const id = "pg-" + kind + "-intent";
    if (event === "missing") {
      await pgRun(db, "DROP TRIGGER control_event_no_delete");
      await pgRun(db, "DELETE FROM control_object_events WHERE tenant_id='tenant-a' AND object_kind='receipt' AND object_id=?", [id]);
    } else if (event === "duplicate") {
      await pgRun(db, "DROP TRIGGER control_event_append_guard");
      await pgRun(db, `INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
        SELECT tenant_id,object_kind,object_id,actor,recorded_at FROM control_object_events
        WHERE tenant_id='tenant-a' AND object_kind='receipt' AND object_id=?`, [id]);
    } else {
      await pgRun(db, "DROP TRIGGER control_event_no_update");
      const column = event === "actor" ? "actor" : "recorded_at";
      const value = event === "actor" ? "google:other-owner" : "2000-01-01T00:00:00.000Z";
      await pgRun(db, `UPDATE control_object_events SET ${column}=? WHERE tenant_id='tenant-a' AND object_kind='receipt' AND object_id=?`, [value, id]);
    }
    await expect(exported()).rejects.toThrow();
    if (kind === "observed" || kind === "failed") expect(await terminal()).toEqual(empty);
  });
  const timeCases = ["pending", "observed", "failed", "cancel"].flatMap(kind =>
    ["earlier", "later", "invalid"].map(change => ({ kind, change })));
  it.each(timeCases)("refuses coordinated $kind receipt/event time replacement ($change)", async ({ kind, change }) => {
    const { db, access, row } = await claimed();
    if (kind === "observed") await observePostgresRead(access, "request", "intent", "succeeded");
    if (kind === "failed") await recordPostgresFailure(access, "request", "intent", row.statement_digest, "42501");
    if (kind === "cancel") await cancelPostgresRead(pgAccess(db, "owner"), "request");
    const before = await exported(), id = "pg-" + kind + "-intent";
    expect(before.verification.consistent).toBe(true);
    const original = JSON.parse(before.json).receipts.find((receipt: { id: string }) => receipt.id === id).recordedAt;
    const replacement = change === "invalid" ? "not-a-timestamp" :
      new Date(Date.parse(original) + (change === "earlier" ? -1 : 1)).toISOString();
    // Only this disposable restore bypasses immutable storage; payload history stays intact.
    await pgRun(db, "DROP TRIGGER receipt_immutable_update");
    await pgRun(db, "DROP TRIGGER control_event_no_update");
    await pgRun(db, "UPDATE evidence_receipts SET created_at=? WHERE tenant_id='tenant-a' AND id=?", [replacement, id]);
    await pgRun(db, "UPDATE control_object_events SET recorded_at=? WHERE tenant_id='tenant-a' AND object_kind='receipt' AND object_id=?", [replacement, id]);
    expect(await db.prepare("SELECT created_at FROM evidence_receipts WHERE tenant_id='tenant-a' AND id=?")
      .bind(id).first("created_at")).toBe(replacement);
    await expect(exported()).rejects.toThrow();
    if (kind === "observed" || kind === "failed") expect(await terminal()).toEqual(empty);
  });
}
