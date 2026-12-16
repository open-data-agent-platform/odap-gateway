import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { revokeContract } from "../lib/contract-lifecycle";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { retireSemanticRelease, withdrawSemanticApproval } from "../lib/semantic-candidate-storage";
import { approvePostgresRead, approvePostgresRevision, cancelPostgresRead, claimPostgresRead, observePostgresRead,
  preparePostgresDispatch, promotePostgresRevision, proposePostgresRevision, requestPostgresRead, stopPostgresRead,
  validatePostgresRevision } from "../lib/postgresql-control";
import { recordPostgresFailure } from "../lib/postgresql-terminal";
import { approvePostgresAgentFixture, pgAgentOrigin } from "./fixtures/postgresql-agent";
import { revokePostgresDelegation } from "../lib/postgresql-agent";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";
import { postgresDefinition } from "./fixtures/postgresql";
import { approvePostgresFixture, approvePostgresRevisionFixture, pgAccess, pgAction, pgRun,
  publishPostgresFixture, seedPostgresControl } from "./fixtures/postgresql-control";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const exec = promisify(execFile);
const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
let dir: string;
const file = (name: string) => join(dir, name + ".sqlite");

async function compare(restored: string, reference: string, code: number, tenant = "tenant-a",
  controls = false, catalog = false, requests = false, receipts = false) {
  const result = await exec(python, ["-B", "scripts/check-restore-postgresql.py", "--tenant", tenant,
    "--restored", file(restored), "--reference", file(reference), ...(controls ? ["--include-controls"] : []),
    ...(catalog ? ["--include-catalog"] : []), ...(requests ? ["--include-requests"] : []),
    ...(receipts ? ["--include-receipts"] : [])]).then(r => ({ ...r, code: 0 }),
    (e: { code: number; stdout: string; stderr: string }) => e);
  expect(result.code, result.stderr).toBe(code);
  if (code === 2) {
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^No comparison: unusable PostgreSQL accounting snapshots or tenant\.\r?\n$/);
    return;
  }
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toMatch(/tenant-a|google:|sha256:|private-|\.sqlite|reader_a|orders|fixture|revision-1/);
  return JSON.parse(result.stdout);
}

describe("offline PostgreSQL accounting restore", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "odap-pg-restore-"));
    const path = file("live");
    initializePostgresLocalFixture(path);
    const store = openPostgresSqliteControl(path);
    const snapshot = (name: string, unresolved: number) => {
      const db = new DatabaseSync(path);
      try {
        expect(db.prepare("SELECT unresolved_claims FROM postgresql_resource_usage WHERE tenant_id='tenant-a'")
          .get()?.unresolved_claims).toBe(unresolved);
        db.prepare("VACUUM INTO ?").run(file(name));
      } finally { db.close(); }
    };
    try {
      await seedPostgresControl(store.db);
      await publishPostgresFixture(store.db);
      const access = pgAccess(store.db);
      snapshot("published", 0);
      await requestPostgresRead(access, { requestId: "request", releaseId: "release", action: pgAction });
      snapshot("pending", 0);
      await approvePostgresRead(pgAccess(store.db, "owner"), { requestId: "request", releaseId: "release",
        sourceId: "revision-1", requesterId: "google:reader", reviewedAction: pgAction });
      snapshot("before", 0);
      const { row } = await preparePostgresDispatch(access, "request");
      expect(await claimPostgresRead(access, row, "private-intent")).toBe(true);
      snapshot("claimed", 1);
      await cancelPostgresRead(access, "request");
      snapshot("cancelled-request", 1);
      expect(await observePostgresRead(access, "request", "private-intent", "observation-required")).toBe(true);
      snapshot("uncertain", 1);
      expect(await recordPostgresFailure(access, "request", "private-intent", row.statement_digest, "57014")).toBe(true);
      snapshot("failed", 0);
      await approvePostgresFixture(store.db, "second");
      const next = await preparePostgresDispatch(access, "second");
      expect(await claimPostgresRead(access, next.row, "private-second")).toBe(true);
      expect(await observePostgresRead(access, "second", "private-second", "succeeded")).toBe(true);
      snapshot("done", 0);
      await stopPostgresRead(pgAccess(store.db, "owner"), "second");
      snapshot("late-stop", 0);
      await approvePostgresFixture(store.db, "third");
      snapshot("third-approved", 0);
      await stopPostgresRead(access, "third");
      snapshot("early-stop", 0);
    } finally { store.close(); }
    await copyFile(file("claimed"), file("retiring-claim"));
    const retiring = openPostgresSqliteControl(file("retiring-claim"));
    try {
      const reader = pgAccess(retiring.db);
      const db = new DatabaseSync(file("retiring-claim"));
      try {
        await retireSemanticRelease(pgAccess(retiring.db, "owner"), "release", "private-retirement");
        db.prepare("VACUUM INTO ?").run(file("retired-open"));
        await cancelPostgresRead(reader, "request");
        db.prepare("VACUUM INTO ?").run(file("retired-cancel"));
        expect(await observePostgresRead(reader, "request", "private-intent", "succeeded")).toBe(true);
        db.prepare("VACUUM INTO ?").run(file("retired-observed"));
      } finally { db.close(); }
    } finally { retiring.close(); }
    await copyFile(file("before"), file("retiring-unclaimed"));
    const waiting = openPostgresSqliteControl(file("retiring-unclaimed"));
    try {
      await requestPostgresRead(pgAccess(waiting.db), { requestId: "pending", releaseId: "release", action: pgAction });
      await retireSemanticRelease(pgAccess(waiting.db, "owner"), "release", "private-retirement");
      const db = new DatabaseSync(file("retiring-unclaimed"));
      try { db.prepare("VACUUM INTO ?").run(file("retired-unclaimed")); } finally { db.close(); }
    } finally { waiting.close(); }
    // Simulate a backup that lost both the attempt and its receipt while
    // preserving the original creation event and the earlier approval.
    await copyFile(file("claimed"), file("event-only"));
    const damaged = new DatabaseSync(file("event-only"));
    try {
      damaged.exec(`PRAGMA foreign_keys=OFF;
        DROP TRIGGER postgresql_claim_no_delete;
        DROP TRIGGER receipt_immutable_delete;
        DELETE FROM postgresql_read_claims WHERE intent_id='private-intent';
        DELETE FROM evidence_receipts WHERE id='pg-pending-private-intent'`);
      expect(damaged.prepare("SELECT count(*) n FROM control_object_events WHERE object_id='pg-pending-private-intent'").get()?.n).toBe(1);
    } finally { damaged.close(); }
    await copyFile(file("event-only"), file("event-only-copy"));
  }, 30000);
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  describe("withdrawn PostgreSQL approvals", () => {
    beforeAll(async () => {
      const path = file("withdrawal-live");
      initializePostgresLocalFixture(path);
      const store = openPostgresSqliteControl(path);
      const native = new DatabaseSync(path);
      try {
        await seedPostgresControl(store.db);
        const ids = await approvePostgresRevisionFixture(store.db, "unpublished", "private-approval");
        native.exec("UPDATE postgresql_source_heads SET active=0");
        native.prepare("VACUUM INTO ?").run(file("approved-only"));
        await withdrawSemanticApproval(pgAccess(store.db, "owner"), { ...ids, reason: "private-reason" });
        native.prepare("VACUUM INTO ?").run(file("revision-withdrawn"));
        native.exec("UPDATE control_memberships SET active=0");
        native.prepare("VACUUM INTO ?").run(file("withdrawn-inactive"));
      } finally { native.close(); store.close(); }
    });

    async function comparison(left: string, right: string, expected: number, aggregate = false, ...flags: string[]) {
      const args = aggregate ? ["scripts/check-restore-gateway.py", "--include-audit", "--include-postgresql"]
        : ["scripts/check-restore-withdrawals.py"];
      const result = await exec(python, ["-B", ...args, "--tenant", "tenant-a", "--restored", file(left),
        "--reference", file(right), ...flags]).then(r => ({ ...r, code: 0 }), (e: { code: number; stdout: string; stderr: string }) => e);
      expect(result.code, result.stderr + result.stdout).toBe(expected);
      expect(result.stdout + result.stderr).not.toMatch(/google:|private-|unpublished|revision-1|orders|\btenant-a\b|sha256:|\.sqlite/);
      if (expected === 2 && !aggregate) {
        expect(result.stdout).toBe("");
        expect(result.stderr).toMatch(/^No comparison:/);
        return;
      }
      expect(result.stderr).toBe("");
      return JSON.parse(result.stdout);
    }
    it("detects a lost PostgreSQL withdrawal in both the ledger and semantic audit", async () => {
      expect(await comparison("approved-only", "revision-withdrawn", 1, true)).toMatchObject({
        complete: true, semanticEventsChecked: true, servingAuthorized: false,
        checks: { withdrawals: "different", audit: "different", postgresql: "equal" } });
      await copyFile(file("revision-withdrawn"), file("revision-withdrawn-copy"));
      expect(await comparison("revision-withdrawn", "revision-withdrawn-copy", 0, true)).toMatchObject({
        complete: true, checks: { withdrawals: "equal", audit: "equal" }, executionAuthorized: false });
    }, 30000);
    it("flags joint PostgreSQL withdrawal and audit loss in equal Gateway snapshots via separate pins", async () => {
      const pins = join(dir, "withdrawals.sha256");
      const exported = await exec(python, ["-B", "scripts/check-restore-withdrawals.py", "--tenant", "tenant-a",
        "--pin-snapshot", file("revision-withdrawn")]);
      expect(exported.stderr).toBe("");
      expect(exported.stdout).toMatch(/^sha256:[0-9a-f]{64}\r?\n$/);
      await writeFile(pins, exported.stdout);
      await copyFile(file("approved-only"), file("stale"));
      await copyFile(file("revision-withdrawn"), file("retained"));
      expect(await comparison("approved-only", "stale", 0, true)).not.toHaveProperty("retainedPins");
      expect(await comparison("approved-only", "stale", 1, true, "--withdrawal-pins", pins)).toMatchObject({
        complete: true, checks: { withdrawals: "equal", audit: "equal", postgresql: "equal" },
        retainedPins: { withdrawals: "missing" }, executionAuthorized: false });
      expect(await comparison("revision-withdrawn", "retained", 0, true, "--withdrawal-pins", pins)).toMatchObject({
        complete: true, retainedPins: { withdrawals: "present" }, servingAuthorized: false });
      expect(await comparison("revision-withdrawn", "retained", 1, true, "--retirement-pins", pins, "--withdrawal-pins", pins))
        .toMatchObject({ complete: true, retainedPins: { withdrawals: "present", retirements: "missing" } });
      await writeFile(pins, "private-bad");
      expect(await comparison("revision-withdrawn", "retained", 2, true, "--withdrawal-pins", pins)).toMatchObject({
        complete: false, checks: { withdrawals: "unavailable", audit: "equal" }, retainedPins: { withdrawals: "unavailable" } });
    }, 60000);
    it("compares the original source after PostgreSQL owner and head deactivation", async () => {
      expect(await comparison("revision-withdrawn", "withdrawn-inactive", 0)).toMatchObject({
        withdrawalComparison: "equal", restored: { withdrawals: 1 }, publicationAuthorized: false });
      expect(await comparison("approved-only", "withdrawn-inactive", 1)).toMatchObject({
        referenceOnly: 1, changed: 0, restoredOnly: 0 });
    });
    it.each([
      ["owner", "UPDATE postgresql_source_versions SET owner_id='google:other-owner'"],
      ["target", "UPDATE postgresql_source_versions SET target='other'"],
      ["table", "UPDATE postgresql_source_versions SET source_json=json_set(source_json,'$.table','other')"],
      ["missing", "DELETE FROM postgresql_source_versions"],
      ["view", `ALTER TABLE postgresql_source_versions RENAME TO previous;
        CREATE VIEW postgresql_source_versions AS SELECT * FROM previous`],
    ])("rejects shared PostgreSQL withdrawal source damage: %s", async (kind, mutation) => {
      const name = "withdrawal-" + kind;
      await copyFile(file("revision-withdrawn"), file(name));
      const db = new DatabaseSync(file(name));
      try {
        db.exec("PRAGMA foreign_keys=OFF; DROP TRIGGER postgresql_source_no_update; DROP TRIGGER postgresql_source_no_delete;" + mutation);
      } finally { db.close(); }
      await copyFile(file(name), file(name + "-copy"));
      await comparison(name, name + "-copy", 2);
    });
  });

  async function usage(name: string, tenant = "tenant-a", ...args: string[]) {
    const result = await exec(python, ["-B", "scripts/check-restore-postgresql.py",
      "--metrics-snapshot", file(name), "--tenant", tenant, ...args]);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toMatch(/tenant-a|google:|sha256:|private-|fixture|revision-1/);
    return JSON.parse(result.stdout);
  }
  function clock(name: string, sql: string) {
    const db = new DatabaseSync(file(name), { readOnly: true });
    try { return Date.parse(db.prepare(sql).get()?.at as string); } finally { db.close(); }
  }
  const asOf = (ms: number) => ["--as-of", new Date(ms).toISOString(), "--stale-after-minutes", "1"];
  const backlog = async (name: string, ms: number, tenant = "tenant-a") =>
    (await usage(name, tenant, ...asOf(ms))).backlog;
  const noWait = { count: 0, stale: 0, oldestMs: null };
  const emptyPressure = { attemptLimit: 0, missingConcurrencyLimit: 0, concurrencyLimit: 0, withinBothLimits: 0 };
  const captured = (name: string) => clock(name, "SELECT max(created_at) AS at FROM approval_contracts");
  const retiredAt = (name: string) => clock(name, "SELECT retired_at AS at FROM dispatch_retired_releases");
  it("removes retired pending and approved requests from backlog without double counting", async () => {
    await copyFile(file("before"), file("retiring-queue"));
    const store = openPostgresSqliteControl(file("retiring-queue"));
    try {
      const owner = pgAccess(store.db, "owner");
      await requestPostgresRead(pgAccess(store.db), { requestId: "pending", releaseId: "release", action: pgAction });
      await approvePostgresFixture(store.db, "revoked");
      await approvePostgresFixture(store.db, "stopped");
      await stopPostgresRead(owner, "stopped");
      const db = new DatabaseSync(file("retiring-queue"));
      try {
        const id = db.prepare("SELECT contract_id FROM postgresql_read_approvals WHERE request_id='revoked'").get()?.contract_id as string;
        expect(await revokeContract(owner, id, "private-revocation")).toBe(true);
        await retireSemanticRelease(owner, "release", "private-reason");
        db.prepare("VACUUM INTO ?").run(file("retired-queue"));
      } finally { db.close(); }
    } finally { store.close(); }
    const at = retiredAt("retired-queue");
    for (const end of [at, at + 3600000]) {
      expect(await usage("retired-queue", "tenant-a", ...asOf(end))).toMatchObject({
        requests: 4, unclaimed: 4, referencedReleases: 1, retiredReleases: 1,
        backlog: { awaitingApproval: noWait, awaitingClaim: { ...noWait, byCapacity: emptyPressure },
          closedUnclaimed: { stopped: 1, revoked: 1, retired: 2, expired: 0 } }
      });
    }
    expect(await usage("retired-queue", "tenant-b")).toMatchObject({ retiredReleases: 0 });
  });
  it("keeps claims open across retirement until a later outcome, including after cancellation", async () => {
    const end = clock("retired-observed", "SELECT observed_at AS at FROM postgresql_read_observations");
    expect(await backlog("retired-open", end)).toMatchObject({ awaitingOutcome: { count: 1 }, closedUnclaimed: { retired: 0 } });
    expect(await backlog("retired-cancel", end)).toMatchObject({ awaitingOutcome: noWait, cancellationRequested: { count: 1 } });
    expect(await usage("retired-observed", "tenant-a", ...asOf(end))).toMatchObject({
      retiredReleases: 1, successes: 1, unresolved: 0, backlog: { awaitingOutcome: noWait, cancellationRequested: noWait }
    });
    const report = await compare("claimed", "retired-open", 1, "tenant-a", false, false, false, true);
    expect(report).toMatchObject({ restored: { retirements: 0 }, reference: { retirements: 1 },
      differences: { retirements: { referenceOnly: 1 }, releases: { changed: 0 }, claims: { changed: 0 } } });
  });
  it("rejects a capture predating retirement even for an already claimed request", async () => {
    await copyFile(file("retired-open"), file("later-retirement"));
    const db = new DatabaseSync(file("later-retirement"));
    try {
      db.exec(`DROP TRIGGER retirement_no_update; DROP TRIGGER control_event_no_update;
        UPDATE dispatch_retired_releases SET retired_at='2090-01-01T00:00:00.000Z';
        UPDATE control_object_events SET recorded_at='2090-01-01T00:00:00.000Z' WHERE object_kind='semantic_release_retirement'`);
    } finally { db.close(); }
    const at = retiredAt("later-retirement");
    expect(await backlog("later-retirement", at)).toMatchObject({ awaitingOutcome: { count: 1 } });
    await expect(backlog("later-retirement", at - 1)).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it.each([
    ["reason", "DROP TRIGGER retirement_no_update; UPDATE dispatch_retired_releases SET reason='private-change'"],
    ["sequence", `DROP TRIGGER control_event_no_update;
      UPDATE control_object_events SET sequence=sequence+30 WHERE object_kind='semantic_release_retirement'`],
  ])("compares a changed retirement without exposing the %s", async (label, sql) => {
    const name = "changed-retirement-" + label;
    await copyFile(file("retired-open"), file(name));
    const db = new DatabaseSync(file(name));
    try { db.exec(sql); } finally { db.close(); }
    await compare("retired-open", name, 0, "tenant-a", false, false, true);
    const report = await compare("retired-open", name, 1, "tenant-a", false, false, false, true);
    expect(report.differences.retirements).toEqual({ changed: 1, restoredOnly: 0, referenceOnly: 0 });
  });
  it.each([
    ["missing marker", "DROP TRIGGER retirement_no_delete; DELETE FROM dispatch_retired_releases"],
    ["missing event", "DROP TRIGGER control_event_no_delete; DELETE FROM control_object_events WHERE object_kind='semantic_release_retirement'"],
    ["peer event", `DROP TRIGGER control_event_no_update;
      UPDATE control_object_events SET tenant_id='tenant-b' WHERE object_kind='semantic_release_retirement'`],
    ["duplicate event", `DROP TRIGGER control_event_append_guard;
      INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
      SELECT tenant_id,object_kind,object_id,actor,recorded_at FROM control_object_events WHERE object_kind='semantic_release_retirement'`],
    ["wrong actor", `DROP TRIGGER control_event_no_update;
      UPDATE control_object_events SET actor='google:other-owner' WHERE object_kind='semantic_release_retirement'`],
    ["wrong owner", `DROP TRIGGER retirement_no_update; DROP TRIGGER control_event_no_update;
      UPDATE dispatch_retired_releases SET retired_by='google:other-owner';
      UPDATE control_object_events SET actor='google:other-owner' WHERE object_kind='semantic_release_retirement'`],
    ["unknown marker", "DROP TRIGGER retirement_no_update; UPDATE dispatch_retired_releases SET retired_at=NULL,retired_by=NULL"],
    ["invalid reason", "DROP TRIGGER retirement_no_update; UPDATE dispatch_retired_releases SET reason=hex(zeroblob(513))"],
    ["event clock", "DROP TRIGGER retirement_no_update; UPDATE dispatch_retired_releases SET retired_at='2090-01-01T00:00:00.000Z'"],
    ["late request", `DROP TRIGGER postgresql_request_no_update;
      UPDATE postgresql_read_requests SET requested_at='2090-01-01T00:00:00.000Z' WHERE id='pending'`],
    ["late approval", `DROP TRIGGER control_event_no_update;
      UPDATE control_object_events SET sequence=sequence+30 WHERE object_kind='contract'`],
    ["late claim", `DROP TRIGGER control_event_no_update; DROP TRIGGER retirement_no_update;
      UPDATE dispatch_retired_releases SET retired_at=(SELECT claimed_at FROM postgresql_read_claims);
      UPDATE control_object_events SET recorded_at=(SELECT claimed_at FROM postgresql_read_claims)
        WHERE object_kind='semantic_release_retirement';
      UPDATE control_object_events SET sequence=sequence+30 WHERE object_kind='receipt'`],
  ])("rejects shared retirement damage: %s", async (label, sql) => {
    const name = "retirement-" + label;
    const source = label === "late request" || label === "late approval" ? "retired-unclaimed" : "retired-open";
    await copyFile(file(source), file(name));
    const db = new DatabaseSync(file(name));
    try {
      db.exec("PRAGMA foreign_keys=OFF");
      db.exec(sql);
      expect(db.prepare("SELECT changes() AS n").get()?.n).toBe(1);
    } finally { db.close(); }
    await copyFile(file(name), file(name + "-copy"));
    await compare(name, name + "-copy", 2, "tenant-a", false, false, false, true);
    await expect(usage(name)).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("accepts a claim and retirement in the same millisecond in append order", async () => {
    await copyFile(file("retired-open"), file("retirement-tie"));
    const db = new DatabaseSync(file("retirement-tie"));
    try {
      db.exec(`DROP TRIGGER control_event_no_update; DROP TRIGGER retirement_no_update;
        UPDATE dispatch_retired_releases SET retired_at=(SELECT claimed_at FROM postgresql_read_claims);
        UPDATE control_object_events SET recorded_at=(SELECT claimed_at FROM postgresql_read_claims)
          WHERE object_kind='semantic_release_retirement'`);
    } finally { db.close(); }
    expect(await usage("retirement-tie")).toMatchObject({ retiredReleases: 1, unresolved: 1 });
  });
  it("rejects a claim one millisecond after retirement despite valid append order", async () => {
    await copyFile(file("retired-open"), file("claim-clock"));
    const db = new DatabaseSync(file("claim-clock"));
    try {
      const issued = captured("retired-open");
      const claim = new Date(issued + 1001).toISOString();
      const retired = new Date(issued + 1000).toISOString();
      db.exec(`DROP TRIGGER control_event_no_update; DROP TRIGGER retirement_no_update;
        DROP TRIGGER postgresql_claim_no_update; DROP TRIGGER receipt_immutable_update`);
      db.prepare("UPDATE postgresql_read_claims SET claimed_at=?").run(claim);
      db.prepare("UPDATE contract_lifecycle_events SET recorded_at=? WHERE state='consumed'").run(claim);
      db.prepare("UPDATE evidence_receipts SET created_at=?,payload=json_set(payload,'$.recordedAt',?)").run(claim, claim);
      db.prepare("UPDATE control_object_events SET recorded_at=? WHERE object_kind='receipt'").run(claim);
      for (const [at, name] of [[claim, "valid-clock"], [retired, "late-clock"]]) {
        db.prepare("UPDATE dispatch_retired_releases SET retired_at=?").run(at);
        db.prepare("UPDATE control_object_events SET recorded_at=? WHERE object_kind='semantic_release_retirement'").run(at);
        db.prepare("VACUUM INTO ?").run(file(name));
      }
    } finally { db.close(); }
    expect(await usage("valid-clock")).toMatchObject({ retiredReleases: 1, unresolved: 1 });
    await expect(usage("late-clock")).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("ignores retirement of an unused publication in the PostgreSQL request inventory", async () => {
    await copyFile(file("published"), file("unused-release"));
    const store = openPostgresSqliteControl(file("unused-release"));
    try {
      await retireSemanticRelease(pgAccess(store.db, "owner"), "release", "private-unused");
      const db = new DatabaseSync(file("unused-release"));
      try { db.prepare("VACUUM INTO ?").run(file("unused-retirement")); } finally { db.close(); }
    } finally { store.close(); }
    const report = await compare("published", "unused-retirement", 0, "tenant-a", false, false, false, true);
    expect(report.reference).toMatchObject({ releases: 0, retirements: 0 });
    expect(await usage("unused-retirement")).toMatchObject({ referencedReleases: 0, retiredReleases: 0 });
  });
  it("closes a revoked contract without treating it as a claim or a pending approval", async () => {
    await copyFile(file("before"), file("withdraw"));
    const store = openPostgresSqliteControl(file("withdraw"));
    try {
      const db = new DatabaseSync(file("withdraw"));
      try {
        const contract = db.prepare("SELECT contract_id FROM postgresql_read_approvals").get()?.contract_id as string;
        expect(await revokeContract(pgAccess(store.db, "other-owner"), contract, "private-reason")).toBe(true);
        db.prepare("VACUUM INTO ?").run(file("withdrawn"));
        await stopPostgresRead(pgAccess(store.db), "request");
        db.prepare("VACUUM INTO ?").run(file("withdrawn-stopped"));
      } finally { db.close(); }
    } finally { store.close(); }
    const at = clock("withdrawn", "SELECT recorded_at AS at FROM contract_lifecycle_events WHERE state='revoked'");
    const report = await usage("withdrawn", "tenant-a", ...asOf(at));
    expect(report).toMatchObject({ unclaimed: 1, unresolved: 0, contractStates: { authorized: 0, revoked: 1, consumed: 0 },
      unclaimedByApproval: { approved: { revokedOnly: 1, noStopOrRevocation: 0 } },
      backlog: { awaitingClaim: { ...noWait, byCapacity: emptyPressure }, closedUnclaimed: { revoked: 1, expired: 0 } } });
    expect(await backlog("withdrawn-stopped", at + 3600000)).toMatchObject({
      closedUnclaimed: { stopped: 1, revoked: 0, expired: 0 } });
    await expect(backlog("withdrawn", at - 1)).rejects.toMatchObject({ code: 2, stdout: "" });
    await compare("before", "withdrawn", 0, "tenant-a", false, false, true);
    expect(await compare("before", "withdrawn", 1, "tenant-a", false, false, false, true)).toMatchObject({
      differences: { lifecycles: { changed: 1 }, approvals: { changed: 0 }, claims: { changed: 0 } }
    });
  });
  it("counts joint contract and delegation revocation once and checks the later clock", async () => {
    await copyFile(file("published"), file("dual"));
    const store = openPostgresSqliteControl(file("dual"));
    try {
      const { delegationId } = await approvePostgresAgentFixture(store.db);
      await revokePostgresDelegation(pgAccess(store.db), pgAgentOrigin, delegationId);
      const db = new DatabaseSync(file("dual"));
      try {
        const contract = db.prepare("SELECT contract_id FROM postgresql_read_approvals").get()?.contract_id as string;
        expect(await revokeContract(pgAccess(store.db, "owner"), contract, "private-withdrawal")).toBe(true);
        // Separate the clocks deterministically even on fast CI workers.
        db.exec(`UPDATE contract_lifecycle_events SET recorded_at='2090-01-01T00:00:00.000Z' WHERE state='revoked'`);
        db.prepare("VACUUM INTO ?").run(file("dual-copy"));
      } finally { db.close(); }
    } finally { store.close(); }
    const at = Date.parse("2090-01-01T00:00:00.000Z");
    await expect(backlog("dual-copy", at - 1)).rejects.toMatchObject({ code: 2, stdout: "" });
    expect(await usage("dual-copy", "tenant-a", ...asOf(at))).toMatchObject({
      unclaimed: 1, unclaimedByApproval: { approved: { revokedOnly: 1 } },
      backlog: { closedUnclaimed: { revoked: 1, expired: 0, stopped: 0 }, awaitingClaim: noWait }
    });
  });
  it("detects a consumed contract even after the claim, receipt and audit event disappear", async () => {
    await copyFile(file("event-only"), file("lifecycle-only"));
    const db = new DatabaseSync(file("lifecycle-only"));
    try {
      db.exec(`DROP TRIGGER control_event_no_delete;
        DELETE FROM control_object_events WHERE object_kind='receipt' AND object_id='pg-pending-private-intent'`);
      expect(db.prepare("SELECT changes() AS n").get()?.n).toBe(1);
    } finally { db.close(); }
    await copyFile(file("lifecycle-only"), file("lifecycle-only-copy"));
    await compare("lifecycle-only", "lifecycle-only-copy", 2, "tenant-a", false, false, false, true);
    await expect(usage("lifecycle-only")).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("compares linked contract event sequences and ignores unrelated lifecycle rows", async () => {
    await copyFile(file("claimed"), file("shift"));
    const db = new DatabaseSync(file("shift"));
    try {
      db.exec(`INSERT INTO contract_lifecycle_events(tenant_id,contract_id,state,actor,reason)
        VALUES('tenant-a','private-unrelated','consumed','other','unrelated')`);
      db.prepare("VACUUM INTO ?").run(file("unlinked"));
      db.exec("UPDATE contract_lifecycle_events SET sequence=sequence+100 WHERE state='consumed' AND actor='google:reader'");
      db.prepare("VACUUM INTO ?").run(file("shifted"));
    } finally { db.close(); }
    await compare("claimed", "unlinked", 0, "tenant-a", false, false, false, true);
    const result = await compare("claimed", "shifted", 1, "tenant-a", false, false, false, true);
    expect(result.differences.lifecycles).toEqual({ changed: 1, restoredOnly: 0, referenceOnly: 0 });
    expect((await usage("third-approved")).contractStates).toEqual({ authorized: 1, consumed: 2, revoked: 0 });
  });
  it.each([
    ["lost initial", "DELETE FROM contract_lifecycle_events WHERE state='authorized'"],
    ["lost consumption", "DELETE FROM contract_lifecycle_events WHERE state='consumed'"],
    ["reordered", "UPDATE contract_lifecycle_events SET sequence=sequence+100 WHERE state='authorized'"],
    ["extra", `INSERT INTO contract_lifecycle_events(tenant_id,contract_id,state,actor,reason)
      SELECT tenant_id,contract_id,'revoked','google:owner','private-extra' FROM contract_lifecycle`],
    ["issuer", "UPDATE contract_lifecycle_events SET actor='google:reader' WHERE state='authorized'"],
    ["claim clock", "UPDATE contract_lifecycle_events SET recorded_at='2099-01-01T00:00:00.000Z' WHERE state='consumed'"],
    ["current state", "DROP TRIGGER lifecycle_transition_guard; DROP TRIGGER lifecycle_changed; UPDATE contract_lifecycle SET state='authorized'"],
    ["shared actor", `DROP TRIGGER lifecycle_transition_guard; DROP TRIGGER lifecycle_changed;
      UPDATE contract_lifecycle SET changed_by='google:owner';
      UPDATE contract_lifecycle_events SET actor='google:owner' WHERE state='consumed'`],
    ["shared reason", `DROP TRIGGER lifecycle_transition_guard; DROP TRIGGER lifecycle_changed;
      UPDATE contract_lifecycle SET reason='private-different';
      UPDATE contract_lifecycle_events SET reason='private-different' WHERE state='consumed'`]
  ])("rejects inconsistent PostgreSQL contract history: %s", async (label, sql) => {
    const name = "contract-" + label;
    await copyFile(file("claimed"), file(name));
    const db = new DatabaseSync(file(name));
    try { db.exec(sql); } finally { db.close(); }
    await copyFile(file(name), file(name + "-copy"));
    await compare(name, name + "-copy", 2, "tenant-a", false, false, false, true);
    await expect(usage(name)).rejects.toMatchObject({ code: 2, stdout: "" });
    expect(await usage(name, "tenant-b")).toMatchObject({ requests: 0 });
  });
  it("replays overlapping claims even when both slots were released before capture", async () => {
    await copyFile(file("uncertain"), file("overlap"));
    const store = openPostgresSqliteControl(file("overlap"));
    try {
      const access = pgAccess(store.db);
      await approvePostgresFixture(store.db, "second");
      const { row } = await preparePostgresDispatch(access, "second");
      expect(await claimPostgresRead(access, row, "private-second")).toBe(true);
      expect(await observePostgresRead(access, "second", "private-second", "succeeded")).toBe(true);
      const db = new DatabaseSync(file("overlap"));
      try {
        const digest = db.prepare("SELECT statement_digest FROM postgresql_read_claims WHERE request_id='request'")
          .get()?.statement_digest as string;
        expect(await recordPostgresFailure(access, "request", "private-intent", digest, "57014")).toBe(true);
        db.prepare("VACUUM INTO ?").run(file("overlap-copy"));
        db.exec("DROP TRIGGER postgresql_concurrency_no_update; UPDATE postgresql_concurrency_limits SET limit_in_flight=1");
        db.prepare("VACUUM INTO ?").run(file("lower-limit"));
        db.exec("DROP TRIGGER postgresql_concurrency_no_delete; DELETE FROM postgresql_concurrency_limits");
        db.prepare("VACUUM INTO ?").run(file("no-limit"));
      } finally { db.close(); }
    } finally { store.close(); }
    const before = await readFile(file("overlap-copy"));
    const peak = { tenantPeak: 2, largestBudgetPeak: 2, budgetsWithOverlap: 1,
      budgetPeaks: { belowLimit: 0, atLimit: 1, overLimit: 0, missingLimit: 0 } };
    expect(await usage("overlap-copy")).toMatchObject({ unresolved: 0, concurrencyHistory: peak });
    expect(await usage("lower-limit")).toMatchObject({ capacity: { concurrency: { belowLimit: 1 } },
      concurrencyHistory: { budgetPeaks: { atLimit: 0, overLimit: 1 } } });
    expect(await usage("no-limit")).toMatchObject({ concurrencyHistory: { tenantPeak: 2, budgetPeaks: { missingLimit: 1 } } });
    const report = await compare("overlap-copy", "done", 1, "tenant-a", false, false, false, true);
    expect(report.restored.concurrencyHistory).toEqual(peak);
    expect(report.reference.concurrencyHistory).toMatchObject({ tenantPeak: 1, largestBudgetPeak: 1, budgetsWithOverlap: 0 });
    expect((await compare("overlap-copy", "done", 1)).restored).not.toHaveProperty("concurrencyHistory");
    expect((await readFile(file("overlap-copy"))).equals(before)).toBe(true);
  });
  it("uses append order for a claim and success recorded in the same millisecond", async () => {
    await copyFile(file("done"), file("tie"));
    const db = new DatabaseSync(file("tie"));
    try {
      const tick = db.prepare("SELECT claimed_at FROM postgresql_read_claims WHERE request_id='second'").get()?.claimed_at as string;
      db.exec("DROP TRIGGER postgresql_observation_no_update; DROP TRIGGER receipt_immutable_update; DROP TRIGGER control_event_no_update");
      db.prepare("UPDATE postgresql_read_observations SET observed_at=? WHERE request_id='second'").run(tick);
      db.prepare(`UPDATE evidence_receipts SET created_at=?,payload=json_set(payload,'$.recordedAt',?)
        WHERE id='pg-observed-private-second'`).run(tick, tick);
      db.prepare("UPDATE control_object_events SET recorded_at=? WHERE object_id='pg-observed-private-second'").run(tick);
      db.prepare("VACUUM INTO ?").run(file("tie-good"));
      db.exec("UPDATE control_object_events SET sequence=sequence+100 WHERE object_id='pg-pending-private-second'");
      db.prepare("VACUUM INTO ?").run(file("tie-reversed"));
    } finally { db.close(); }
    expect(await usage("tie-good")).toMatchObject({ unresolved: 0, concurrencyHistory: { tenantPeak: 1 } });
    await expect(usage("tie-reversed")).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("rejects sequence reuse across unrelated approvals and receipts in a detached copy", async () => {
    await copyFile(file("done"), file("reused-sequence"));
    const db = new DatabaseSync(file("reused-sequence"));
    try {
      db.exec(`ALTER TABLE control_object_events RENAME TO original_events;
        CREATE TABLE control_object_events AS SELECT * FROM original_events;
        UPDATE control_object_events SET sequence=(SELECT sequence FROM original_events WHERE object_id='pg-failed-private-intent')
        WHERE object_kind='contract' AND object_id=(SELECT contract_id FROM postgresql_read_approvals WHERE request_id='second')`);
      expect(db.prepare("SELECT changes() AS n").get()?.n).toBe(1);
    } finally { db.close(); }
    await expect(usage("reused-sequence")).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("separates the tenant peak from simultaneous claims on different source budgets", async () => {
    await copyFile(file("claimed"), file("rotate"));
    const store = openPostgresSqliteControl(file("rotate"));
    try {
      const db = store.db, owner = pgAccess(db, "owner"), reader = pgAccess(db);
      await pgRun(db, "INSERT INTO postgresql_read_budgets VALUES('tenant-a','private-other',1)");
      await pgRun(db, "INSERT INTO postgresql_concurrency_limits VALUES('tenant-a','private-other',1)");
      await pgRun(db, `INSERT INTO postgresql_source_versions
        SELECT tenant_id,'revision-2',target,owner_id,connection_ref,connection_digest,source_json,role_name,
          'private-other',valid_until FROM postgresql_source_versions WHERE id='revision-1'`);
      await pgRun(db, "UPDATE postgresql_source_heads SET source_id='revision-2' WHERE target='orders'");
      await retireSemanticRelease(owner, "release", "private-rotation");
      const revisionId = "revision-other", approvalId = "approval-other", releaseId = "release-other";
      const revision = await proposePostgresRevision(pgAccess(db, "reviewer"), { revisionId,
        provenanceRef: "synthetic:rotation", definition: { ...postgresDefinition, sourceRevision: "revision-2" } });
      const review = { revisionId, reviewedDigest: revision.definitionDigest, evidenceRef: "synthetic:rotation" };
      await validatePostgresRevision(owner, review);
      await approvePostgresRevision(owner, { ...review, approvalId });
      await promotePostgresRevision(owner, { revisionId, approvalId, releaseId });
      await requestPostgresRead(reader, { requestId: "other", releaseId, action: pgAction });
      await approvePostgresRead(owner, { requestId: "other", releaseId, sourceId: "revision-2",
        requesterId: "google:reader", reviewedAction: pgAction });
      const { row } = await preparePostgresDispatch(reader, "other");
      expect(await claimPostgresRead(reader, row, "private-other-intent")).toBe(true);
      const snapshot = new DatabaseSync(file("rotate"));
      try { snapshot.prepare("VACUUM INTO ?").run(file("rotated-copy")); } finally { snapshot.close(); }
    } finally { store.close(); }
    expect(await usage("rotated-copy")).toMatchObject({ unresolved: 2, referencedReleases: 2, retiredReleases: 1,
      concurrencyHistory: { tenantPeak: 2, largestBudgetPeak: 1, budgetsWithOverlap: 0, budgetPeaks: { belowLimit: 1, atLimit: 1 } } });
    expect(await usage("rotated-copy", "tenant-b")).toMatchObject({ concurrencyHistory: {
      tenantPeak: 0, largestBudgetPeak: 0, budgetsWithOverlap: 0, budgetPeaks: { belowLimit: 0, atLimit: 0 } } });
  });
  it.each([
    ["approval after claim", "object_kind='contract' AND object_id=(SELECT contract_id FROM postgresql_read_approvals WHERE request_id='request')"],
    ["claim after success", "object_id='pg-pending-private-second'"],
    ["uncertainty after failure", "object_id='pg-observed-private-intent'"],
    ["cancellation after failure", "object_id='pg-cancel-private-intent'"]
  ])("rejects contradictory receipt ordering in matching copies: %s", async (label, predicate) => {
    const name = "replay-" + label;
    await copyFile(file("done"), file(name));
    const db = new DatabaseSync(file(name));
    try {
      db.exec(`DROP TRIGGER control_event_no_update;
        UPDATE control_object_events SET sequence=sequence+100 WHERE ${predicate}`);
      expect(db.prepare("SELECT changes() AS n").get()?.n).toBe(1);
    } finally { db.close(); }
    await copyFile(file(name), file(name + "-copy"));
    await compare(name, name + "-copy", 2, "tenant-a", false, false, false, true);
    await expect(usage(name)).rejects.toMatchObject({ code: 2, stdout: "" });
    expect(await usage(name, "tenant-b")).toMatchObject({ requests: 0 });
  });
  it("does not pool exhausted attempts with a spare budget after terminal outcomes", async () => {
    await copyFile(file("third-approved"), file("spare"));
    const db = new DatabaseSync(file("spare"));
    try {
      db.exec(`INSERT INTO postgresql_read_budgets VALUES('tenant-a','private-spare',20);
        INSERT INTO postgresql_concurrency_limits VALUES('tenant-a','private-spare',10)`);
    } finally { db.close(); }
    const capacity = { budgets: 2, attempts: { belowLimit: 1, atLimit: 1 },
      concurrency: { belowLimit: 2, atLimit: 0, overLimit: 0, missingLimit: 0 },
      unresolvedWithoutLimit: 0, withinBothLimits: 1 };
    const report = await usage("spare", "tenant-a", ...asOf(captured("spare")));
    expect(report.capacity).toEqual(capacity);
    expect(report.backlog.awaitingClaim.byCapacity).toEqual({ ...emptyPressure, attemptLimit: 1 });
    expect(report).toMatchObject({ failures: 1, successes: 1, unresolved: 0, retryAuthorized: false, servingAuthorized: false });
    const comparison = await compare("spare", "third-approved", 1);
    expect(comparison.restored.capacity).toEqual(capacity);
    expect(comparison.reference.capacity.withinBothLimits).toBe(0);
    expect((await usage("spare", "tenant-b")).capacity).toEqual({ budgets: 0, attempts: { belowLimit: 0, atLimit: 0 },
      concurrency: { belowLimit: 0, atLimit: 0, overLimit: 0, missingLimit: 0 },
      unresolvedWithoutLimit: 0, withinBothLimits: 0 });
  });
  it("separates pending cancellations, missing concurrency and released slots for waiting approvals", async () => {
    await copyFile(file("uncertain"), file("working"));
    const store = openPostgresSqliteControl(file("working"));
    try {
      await approvePostgresFixture(store.db, "next");
      const db = new DatabaseSync(file("working"));
      try {
        db.exec("DROP TRIGGER postgresql_concurrency_no_update; UPDATE postgresql_concurrency_limits SET limit_in_flight=1");
        db.prepare("VACUUM INTO ?").run(file("occupied"));
        db.exec("DROP TRIGGER postgresql_concurrency_no_delete; DELETE FROM postgresql_concurrency_limits");
        db.prepare("VACUUM INTO ?").run(file("unconfigured"));
        db.exec("INSERT INTO postgresql_concurrency_limits VALUES('tenant-a','budget',1)");
        const digest = db.prepare("SELECT statement_digest FROM postgresql_read_claims").get()?.statement_digest as string;
        expect(await recordPostgresFailure(pgAccess(store.db), "request", "private-intent", digest, "57014")).toBe(true);
        db.prepare("VACUUM INTO ?").run(file("released"));
      } finally { db.close(); }
    } finally { store.close(); }
    const at = clock("released", "SELECT recorded_at AS at FROM postgresql_terminal_failures");
    const occupied = await usage("occupied", "tenant-a", ...asOf(at));
    expect(occupied.capacity).toMatchObject({ attempts: { belowLimit: 1 }, concurrency: { atLimit: 1 },
      withinBothLimits: 0, unresolvedWithoutLimit: 0 });
    expect(occupied.backlog.awaitingClaim.byCapacity).toEqual({ ...emptyPressure, concurrencyLimit: 1 });
    const missing = await usage("unconfigured", "tenant-a", ...asOf(at));
    expect(missing.capacity).toMatchObject({ concurrency: { missingLimit: 1, atLimit: 0 },
      withinBothLimits: 0, unresolvedWithoutLimit: 1 });
    expect(missing.backlog.awaitingClaim.byCapacity).toEqual({ ...emptyPressure, missingConcurrencyLimit: 1 });
    const released = await usage("released", "tenant-a", ...asOf(at));
    expect(released.capacity).toMatchObject({ concurrency: { belowLimit: 1 }, withinBothLimits: 1 });
    expect(released.backlog.awaitingClaim.byCapacity).toEqual({ ...emptyPressure, withinBothLimits: 1 });
    expect((await backlog("released", captured("released") + 600000)).awaitingClaim.byCapacity).toEqual(emptyPressure);
  });
  it("retains historical over-occupancy and counts each waiting approval only once", async () => {
    await copyFile(file("claimed"), file("full"));
    const store = openPostgresSqliteControl(file("full"));
    try {
      const access = pgAccess(store.db);
      await approvePostgresFixture(store.db, "another");
      const { row } = await preparePostgresDispatch(access, "another");
      expect(await claimPostgresRead(access, row, "private-another")).toBe(true);
      await approvePostgresFixture(store.db, "waiting");
      const db = new DatabaseSync(file("full"));
      try {
        // A newly provisioned limit can be smaller than the pre-0038 backlog.
        db.exec("DROP TRIGGER postgresql_concurrency_no_update; UPDATE postgresql_concurrency_limits SET limit_in_flight=1");
        db.prepare("VACUUM INTO ?").run(file("over"));
      } finally { db.close(); }
    } finally { store.close(); }
    const report = await usage("over", "tenant-a", ...asOf(captured("over")));
    expect(report.capacity).toMatchObject({ attempts: { atLimit: 1 }, concurrency: { overLimit: 1 }, withinBothLimits: 0 });
    expect(report.backlog.awaitingClaim.byCapacity).toEqual({ ...emptyPressure, attemptLimit: 1 });
  });
  it("rejects more claims than an immutable attempt quota even for equal snapshots", async () => {
    await copyFile(file("done"), file("overdrawn"));
    const db = new DatabaseSync(file("overdrawn"));
    try {
      db.exec(`DROP TRIGGER postgresql_budget_no_update;
        UPDATE postgresql_read_budgets SET limit_attempts=1;
        INSERT INTO postgresql_read_budgets VALUES('tenant-a','private-extra',5)`);
    } finally { db.close(); }
    await copyFile(file("overdrawn"), file("overdrawn-copy"));
    await compare("overdrawn", "overdrawn-copy", 2);
    await expect(usage("overdrawn")).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("ages requests and approvals from different clocks and closes at the exact deadline", async () => {
    const requested = clock("pending", "SELECT requested_at AS at FROM postgresql_read_requests");
    const issued = clock("before", "SELECT created_at AS at FROM approval_contracts");
    expect(await usage("before")).not.toHaveProperty("backlog");
    expect(await backlog("pending", requested + 59999)).toMatchObject({
      awaitingApproval: { count: 1, stale: 0, oldestMs: 59999 }, awaitingClaim: noWait
    });
    expect(await backlog("pending", requested + 60000)).toMatchObject({
      awaitingApproval: { count: 1, stale: 1, oldestMs: 60000 }
    });
    expect(await backlog("before", issued)).toMatchObject({
      awaitingApproval: noWait, awaitingClaim: { count: 1, stale: 0, oldestMs: 0 }
    });
    expect(await backlog("before", issued + 599999)).toMatchObject({
      awaitingClaim: { count: 1, stale: 1, oldestMs: 599999 }
    });
    expect(await backlog("before", issued + 600000)).toMatchObject({
      awaitingClaim: noWait, closedUnclaimed: { stopped: 0, revoked: 0, expired: 1 }
    });
  });
  it("keeps unresolved attempts open after expiry and ages cancellations from the first request", async () => {
    const claimed = clock("claimed", "SELECT claimed_at AS at FROM postgresql_read_claims");
    const cancelled = clock("cancelled-request", "SELECT requested_at AS at FROM postgresql_cancellation_requests");
    const end = cancelled + 3600000;
    expect(await backlog("claimed", claimed + 3600000)).toMatchObject({
      awaitingOutcome: { count: 1, stale: 1, oldestMs: 3600000 }, cancellationRequested: noWait,
      closedUnclaimed: { expired: 0 }
    });
    for (const name of ["cancelled-request", "uncertain"]) {
      expect(await backlog(name, end)).toMatchObject({
        asOf: new Date(end).toISOString(), staleAfterMinutes: 1, awaitingOutcome: noWait,
        cancellationRequested: { count: 1, stale: 1, oldestMs: 3600000 }
      });
    }
    expect(await backlog("failed", end)).toMatchObject({ awaitingOutcome: noWait, cancellationRequested: noWait });
    expect(await backlog("early-stop", end)).toMatchObject({
      awaitingApproval: noWait, awaitingClaim: noWait, awaitingOutcome: noWait, cancellationRequested: noWait,
      closedUnclaimed: { stopped: 1, revoked: 0, expired: 0 }
    });
  });
  it("does not close an unconfirmed claim on a later owner stop", async () => {
    await copyFile(file("claimed"), file("open-stop"));
    const store = openPostgresSqliteControl(file("open-stop"));
    try {
      expect(await observePostgresRead(pgAccess(store.db), "request", "private-intent", "observation-required")).toBe(true);
      await stopPostgresRead(pgAccess(store.db, "owner"), "request");
    } finally { store.close(); }
    const db = new DatabaseSync(file("open-stop"));
    try { db.prepare("VACUUM INTO ?").run(file("open-stop-copy")); } finally { db.close(); }
    const claimed = clock("open-stop-copy", "SELECT claimed_at AS at FROM postgresql_read_claims");
    const before = await readFile(file("open-stop-copy"));
    expect(await backlog("open-stop-copy", claimed + 600000)).toMatchObject({
      awaitingOutcome: { count: 1, stale: 1, oldestMs: 600000 }, cancellationRequested: noWait,
      closedUnclaimed: { stopped: 0, expired: 0, revoked: 0 }
    });
    expect((await readFile(file("open-stop-copy"))).equals(before)).toBe(true);
  });
  it.each([
    ["pending", "SELECT requested_at AS at FROM postgresql_read_requests"],
    ["before", "SELECT created_at AS at FROM approval_contracts"],
    ["claimed", "SELECT claimed_at AS at FROM postgresql_read_claims"],
    ["cancelled-request", "SELECT requested_at AS at FROM postgresql_cancellation_requests"],
    ["uncertain", "SELECT observed_at AS at FROM postgresql_read_observations"],
    ["failed", "SELECT recorded_at AS at FROM postgresql_terminal_failures"],
    ["done", "SELECT observed_at AS at FROM postgresql_read_observations WHERE outcome='succeeded'"],
    ["late-stop", "SELECT stopped_at AS at FROM postgresql_read_stops"]
  ])("rejects a capture before the retained event: %s", async (name, sql) => {
    const earlier = clock(name, sql) - 1;
    await expect(backlog(name, earlier)).rejects.toMatchObject({ code: 2, stdout: "",
      stderr: expect.stringMatching(/^No comparison: unusable PostgreSQL accounting snapshots or tenant\.\r?\n$/) });
    expect(await backlog(name, earlier, "tenant-b")).toMatchObject({ awaitingApproval: noWait, awaitingClaim: noWait,
      awaitingOutcome: noWait, cancellationRequested: noWait, closedUnclaimed: { stopped: 0, revoked: 0, expired: 0 } });
  });
  it("requires an unambiguous capture and positive whole minutes only in metrics mode", async () => {
    const pair = asOf(Date.UTC(2090, 0, 1));
    for (const args of [pair.slice(0, 2), pair.slice(2), [...pair, ...pair.slice(0, 2)], [...pair, ...pair.slice(2)],
      ["--as-of", "2090-02-30T00:00:00.000Z", ...pair.slice(2)],
      ...["0", "-1", "1.5"].map(value => [...pair.slice(0, 3), value])]) {
      await expect(usage("before", "tenant-a", ...args)).rejects.toMatchObject({ code: 2, stdout: "" });
    }
    await expect(exec(python, ["-B", "scripts/check-restore-postgresql.py", "--tenant", "tenant-a",
      "--restored", file("before"), "--reference", file("pending"), ...pair]))
      .rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it("separates recorded usage from failed, unresolved and never claimed requests", async () => {
    expect(await usage("uncertain")).toMatchObject({ successes: 0, unresolved: 1, firstSuccessMs: null,
      consecutiveWeeklyRequesters: 0, longestRequesterStreakWeeks: 0 });
    expect(await usage("failed")).toMatchObject({ failures: 1, unresolved: 0, activeWeeks: 0, firstSuccessMs: null });
    expect(await usage("early-stop")).toMatchObject({ requests: 3, unclaimed: 1, successes: 1, failures: 1,
      firstSuccessMs: expect.any(Number), activeWeeks: 1, successfulRequesters: 1, repeatWeeklyRequesters: 0,
      providerVerified: false, pilotAcceptance: false });
    expect(await usage("done", "tenant-b")).toMatchObject({ requests: 0, activeWeeks: 0, firstSuccessMs: null });
  });
  it("keeps missing approval and claim samples separate from zero elapsed time", async () => {
    const empty = { denominator: 0, excluded: 0, samples: 0, p50: null, p95: null };
    const waiting = { ...empty, denominator: 1, excluded: 1 };
    expect(await usage("done", "tenant-b")).toMatchObject({ requestToApprovalMs: empty, approvalToClaimMs: empty });
    expect(await usage("pending")).toMatchObject({ requestToApprovalMs: waiting, approvalToClaimMs: empty });
    expect(await usage("before")).toMatchObject({
      requestToApprovalMs: { denominator: 1, excluded: 0, samples: 1 }, approvalToClaimMs: waiting
    });
    expect(await usage("early-stop")).toMatchObject({
      requestToApprovalMs: { denominator: 3, excluded: 0, samples: 3 },
      approvalToClaimMs: { denominator: 3, excluded: 1, samples: 2 }
    });
  });
  it("retains zero milliseconds for same-tick request, approval and claim", async () => {
    await copyFile(file("claimed"), file("same-tick"));
    const db = new DatabaseSync(file("same-tick"));
    try {
      const issued = db.prepare("SELECT created_at FROM approval_contracts").get()?.created_at as string;
      db.exec(`DROP TRIGGER postgresql_request_no_update; DROP TRIGGER postgresql_claim_no_update;
        DROP TRIGGER receipt_immutable_update; DROP TRIGGER control_event_no_update`);
      db.prepare("UPDATE postgresql_read_requests SET requested_at=?").run(issued);
      db.prepare("UPDATE postgresql_read_claims SET claimed_at=?").run(issued);
      db.prepare("UPDATE contract_lifecycle_events SET recorded_at=? WHERE state='consumed'").run(issued);
      db.prepare("UPDATE evidence_receipts SET created_at=?,payload=json_set(payload,'$.recordedAt',?)").run(issued, issued);
      db.prepare("UPDATE control_object_events SET recorded_at=? WHERE object_kind='receipt'").run(issued);
    } finally { db.close(); }
    const zero = { denominator: 1, excluded: 0, samples: 1, p50: 0, p95: 0 };
    expect(await usage("same-tick")).toMatchObject({ requestToApprovalMs: zero, approvalToClaimMs: zero });
  });
  it("computes nearest-rank approval and claim delays from their own complete pairs", async () => {
    initializePostgresLocalFixture(file("delays"));
    const store = openPostgresSqliteControl(file("delays"));
    try {
      await seedPostgresControl(store.db, undefined, 21);
      await publishPostgresFixture(store.db);
      const reader = pgAccess(store.db);
      for (let i = 0; i <= 20; i++) {
        const key = "timing-" + i;
        await approvePostgresFixture(store.db, key);
        if (i === 20) break;
        const { row } = await preparePostgresDispatch(reader, key);
        expect(await claimPostgresRead(reader, row, "private-" + i)).toBe(true);
      }
      await requestPostgresRead(reader, { requestId: "waiting", releaseId: "release", action: pgAction });
    } finally { store.close(); }
    // Offset both endpoints around each real issuance, without relying on wall-clock sleeps.
    const db = new DatabaseSync(file("delays"));
    try {
      db.exec(`DROP TRIGGER postgresql_request_no_update; DROP TRIGGER postgresql_claim_no_update;
        DROP TRIGGER receipt_immutable_update; DROP TRIGGER control_event_no_update`);
      // Keep the publication earlier than all synthetic request offsets.
      db.exec(`DROP TRIGGER candidate_revision_no_update; DROP TRIGGER candidate_validation_no_update;
        DROP TRIGGER candidate_approval_no_update; DROP TRIGGER release_immutable_update;
        UPDATE semantic_candidate_revisions SET proposed_at='2000-01-01T00:00:00.000Z';
        UPDATE semantic_candidate_validations SET validated_at='2000-01-01T00:00:00.000Z';
        UPDATE semantic_candidate_approvals SET approved_at='2000-01-01T00:00:00.000Z';
        UPDATE semantic_releases SET created_at='2000-01-01T00:00:00.000Z';
        UPDATE control_object_events SET recorded_at='2000-01-01T00:00:00.000Z' WHERE object_kind='release'`);
      const times = db.prepare(`SELECT a.request_id,c.created_at FROM postgresql_read_approvals a
        JOIN approval_contracts c ON c.tenant_id=a.tenant_id AND c.id=a.contract_id`).all();
      expect(times).toHaveLength(21);
      for (const row of times) {
        const i = Number(String(row.request_id).slice("timing-".length));
        const issued = Date.parse(String(row.created_at));
        const start = new Date(issued - i * 1001).toISOString();
        db.prepare("UPDATE postgresql_read_requests SET requested_at=? WHERE id=?").run(start, row.request_id);
        if (i === 20) continue;
        const claim = new Date(issued + (19 - i) * 7).toISOString(), id = "pg-pending-private-" + i;
        db.prepare("UPDATE postgresql_read_claims SET claimed_at=? WHERE request_id=?").run(claim, row.request_id);
        db.prepare(`UPDATE contract_lifecycle_events SET recorded_at=? WHERE state='consumed' AND
          contract_id=(SELECT contract_id FROM postgresql_read_approvals WHERE request_id=?)`).run(claim, row.request_id);
        db.prepare("UPDATE evidence_receipts SET created_at=?,payload=json_set(payload,'$.recordedAt',?) WHERE id=?").run(claim, claim, id);
        db.prepare("UPDATE control_object_events SET recorded_at=? WHERE object_kind='receipt' AND object_id=?").run(claim, id);
      }
      db.prepare("VACUUM INTO ?").run(file("delays-copy"));
    } finally { db.close(); }
    const before = await readFile(file("delays-copy"));
    expect(await usage("delays-copy")).toMatchObject({ requests: 22, unclaimed: 2, unresolved: 20, successes: 0,
      requestToApprovalMs: { denominator: 22, excluded: 1, samples: 21, p50: 10010, p95: 19019 },
      approvalToClaimMs: { denominator: 21, excluded: 1, samples: 20, p50: 63, p95: 126 }
    });
    expect((await readFile(file("delays-copy"))).equals(before)).toBe(true);
  }, 30000);
  it("partitions unclaimed usage by approval and recorded stop actor without counting late stops", async () => {
    const empty = { noStopOrRevocation: 0, requesterStopped: 0, ownerStopped: 0, revokedOnly: 0 };
    expect((await usage("late-stop")).unclaimedByApproval).toEqual({ approved: empty, notApproved: empty });
    expect((await usage("early-stop", "tenant-b")).unclaimedByApproval).toEqual({ approved: empty, notApproved: empty });
    await copyFile(file("early-stop"), file("mixed"));
    const store = openPostgresSqliteControl(file("mixed"));
    try {
      for (const requestId of ["waiting", "withdrawn", "declined"]) {
        await requestPostgresRead(pgAccess(store.db), { requestId, releaseId: "release", action: pgAction });
      }
      await stopPostgresRead(pgAccess(store.db), "withdrawn");
      await stopPostgresRead(pgAccess(store.db, "owner"), "declined");
      await approvePostgresFixture(store.db, "unused");
    } finally { store.close(); }
    const db = new DatabaseSync(file("mixed"));
    try { db.prepare("VACUUM INTO ?").run(file("mixed-copy")); } finally { db.close(); }
    expect(await usage("mixed-copy")).toMatchObject({ requests: 7, unclaimed: 5, unclaimedByApproval: {
      approved: { ...empty, noStopOrRevocation: 1, requesterStopped: 1 },
      notApproved: { ...empty, noStopOrRevocation: 1, requesterStopped: 1, ownerStopped: 1 }
    } });
    const issued = clock("mixed-copy", "SELECT max(created_at) AS at FROM approval_contracts");
    expect(await backlog("mixed-copy", issued)).toMatchObject({
      awaitingApproval: { count: 1 }, awaitingClaim: { count: 1, stale: 0, oldestMs: 0 },
      closedUnclaimed: { stopped: 3, expired: 0, revoked: 0 }, awaitingOutcome: noWait, cancellationRequested: noWait
    });
    expect(await backlog("mixed-copy", issued + 600000)).toMatchObject({
      awaitingApproval: { count: 1, stale: 1 }, awaitingClaim: noWait,
      closedUnclaimed: { stopped: 3, expired: 1, revoked: 0 }
    });
  });

  const emptyOutcomes = { awaitingObservation: 0, observationRequired: 0, succeeded: 0, failed57014: 0, failed42501: 0 };
  it("tracks unresolved cancellation requests through uncertainty to one terminal failure", async () => {
    expect((await usage("claimed")).claimedByCancellation).toEqual({
      notRequested: { ...emptyOutcomes, awaitingObservation: 1 }, byRequester: emptyOutcomes, byOwner: emptyOutcomes
    });
    for (const [name, stage] of [["cancelled-request", "awaitingObservation"], ["uncertain", "observationRequired"],
      ["failed", "failed57014"]]) {
      const report = await usage(name);
      expect(report.claimedByCancellation).toEqual({
        notRequested: emptyOutcomes, byRequester: { ...emptyOutcomes, [stage]: 1 }, byOwner: emptyOutcomes
      });
      expect(report.unresolved).toBe(name === "failed" ? 0 : 1);
    }
  });
  it("keeps ordinary stops and unclaimed approvals out of the cancellation breakdown", async () => {
    const report = await usage("early-stop");
    expect(report.claimedByCancellation).toEqual({
      notRequested: { ...emptyOutcomes, succeeded: 1 },
      byRequester: { ...emptyOutcomes, failed57014: 1 }, byOwner: emptyOutcomes
    });
    expect((await usage("early-stop", "tenant-b")).claimedByCancellation).toEqual({
      notRequested: emptyOutcomes, byRequester: emptyOutcomes, byOwner: emptyOutcomes
    });
  });
  it("partitions mixed claims by first cancellation actor without inferring the cause of failure", async () => {
    initializePostgresLocalFixture(file("races"));
    const store = openPostgresSqliteControl(file("races"));
    try {
      await seedPostgresControl(store.db, undefined, 4);
      await publishPostgresFixture(store.db);
      const reader = pgAccess(store.db), owner = pgAccess(store.db, "owner");
      for (const key of ["late", "denied", "no-cancel", "unknown"]) {
        await approvePostgresFixture(store.db, key);
        const { row } = await preparePostgresDispatch(reader, key);
        const intent = "private-" + key;
        expect(await claimPostgresRead(reader, row, intent)).toBe(true);
        if (key === "late") {
          await cancelPostgresRead(owner, key);
          await cancelPostgresRead(reader, key);
          expect(await observePostgresRead(reader, key, intent, "succeeded")).toBe(true);
        } else if (key === "unknown") {
          expect(await observePostgresRead(reader, key, intent, "observation-required")).toBe(true);
          await cancelPostgresRead(owner, key);
        } else {
          if (key === "denied") await cancelPostgresRead(reader, key);
          expect(await recordPostgresFailure(reader, key, intent, row.statement_digest,
            key === "denied" ? "42501" : "57014")).toBe(true);
        }
      }
    } finally { store.close(); }
    const db = new DatabaseSync(file("races"));
    try { db.prepare("VACUUM INTO ?").run(file("races-copy")); } finally { db.close(); }
    const before = await readFile(file("races-copy"));
    const report = await usage("races-copy");
    expect(report).toMatchObject({ requests: 4, unclaimed: 0, successes: 1, failures: 2, unresolved: 1,
      retryAuthorized: false, servingAuthorized: false, providerVerified: false, pilotAcceptance: false });
    expect(report.claimedByCancellation).toEqual({
      notRequested: { ...emptyOutcomes, failed57014: 1 },
      byRequester: { ...emptyOutcomes, failed42501: 1 },
      byOwner: { ...emptyOutcomes, succeeded: 1, observationRequired: 1 }
    });
    expect((await readFile(file("races-copy"))).equals(before)).toBe(true);
  });
  it("counts repeat weekly usage across UTC Mondays only with matching receipts", async () => {
    initializePostgresLocalFixture(file("weeks"));
    const store = openPostgresSqliteControl(file("weeks"));
    try {
      await seedPostgresControl(store.db, undefined, 3);
      await publishPostgresFixture(store.db);
      const access = pgAccess(store.db);
      for (const key of ["one", "two", "three"]) {
        await approvePostgresFixture(store.db, key);
        const { row } = await preparePostgresDispatch(access, key);
        expect(await claimPostgresRead(access, row, "private-" + key)).toBe(true);
        expect(await observePostgresRead(access, key, "private-" + key, "succeeded")).toBe(true);
      }
    } finally { store.close(); }
    const db = new DatabaseSync(file("weeks"));
    try {
      await expect(usage("weeks")).rejects.toMatchObject({ code: 2, stdout: "" });
      const snapshot = (name: string) => {
        db.prepare("VACUUM INTO ?").run(file(name));
        return usage(name);
      };
      const first = db.prepare("SELECT min(requested_at) AS at FROM postgresql_read_requests").get()?.at as string;
      db.exec("DROP TRIGGER postgresql_observation_no_update; DROP TRIGGER receipt_immutable_update; DROP TRIGGER control_event_no_update");
      const setTime = (key: string, at: string) => {
        const id = "pg-observed-private-" + key;
        db.prepare("UPDATE postgresql_read_observations SET observed_at=? WHERE request_id=?").run(at, key);
        db.prepare("UPDATE evidence_receipts SET created_at=?,payload=json_set(payload,'$.recordedAt',?) WHERE id=?").run(at, at, id);
        db.prepare("UPDATE control_object_events SET recorded_at=? WHERE object_kind='receipt' AND object_id=?").run(at, id);
      };
      const sunday = "2090-01-01T23:59:59.999Z";
      setTime("one", sunday);
      setTime("two", sunday);
      setTime("three", sunday);
      expect(await snapshot("same-week")).toMatchObject({ successes: 3, activeWeeks: 1, repeatWeeklyRequesters: 0,
        consecutiveWeeklyRequesters: 0, longestRequesterStreakWeeks: 1 });
      setTime("two", "2090-01-09T00:00:00.000Z");
      expect(await snapshot("gap")).toMatchObject({ activeWeeks: 2, repeatWeeklyRequesters: 1,
        consecutiveWeeklyRequesters: 0, longestRequesterStreakWeeks: 1 });
      setTime("two", "2090-01-02T00:00:00.000Z");
      expect(await snapshot("next-week")).toMatchObject({ firstSuccessMs: Date.parse(sunday) - Date.parse(first),
        activeWeeks: 2, successfulRequesters: 1, repeatWeeklyRequesters: 1,
        consecutiveWeeklyRequesters: 1, longestRequesterStreakWeeks: 2 });
      setTime("three", "2089-12-25T23:59:59.999Z");
      expect(await snapshot("three-weeks")).toMatchObject({ activeWeeks: 3,
        consecutiveWeeklyRequesters: 1, longestRequesterStreakWeeks: 3 });
      db.exec("UPDATE evidence_receipts SET created_by='private-wrong' WHERE id='pg-observed-private-two'");
      await expect(snapshot("invalid-week")).rejects.toMatchObject({ code: 2, stdout: "" });
    } finally { db.close(); }
  });
  it("includes PostgreSQL in the Gateway summary without hiding incomplete recovery", async () => {
    async function summary(name: string, code: number, tenant = "tenant-a") {
      const result = await exec(python, ["-B", "scripts/check-restore-gateway.py", "--tenant", tenant,
        "--restored", file(name), "--reference", file("published"), "--include-postgresql"])
        .then(r => ({ ...r, code: 0 }), (e: { code: number; stdout: string; stderr: string }) => e);
      expect(result.code, result.stderr).toBe(code);
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toMatch(/tenant-a|google:|sha256:|private-|fixture|revision-1/);
      const report = JSON.parse(result.stdout);
      expect(report).toMatchObject({ complete: code !== 2, servingAuthorized: false,
        executionAuthorized: false, retryAuthorized: false, settlementAuthorized: false });
      expect(Object.keys(report.checks)).toHaveLength(13);
      return report.checks;
    }
    expect(await summary("pending", 1)).toMatchObject({ postgresql: "different", objects: "equal" });
    expect((await summary("pending", 0, "tenant-b")).postgresql).toBe("equal");
    await copyFile(file("done"), file("summary-gap"));
    const db = new DatabaseSync(file("summary-gap"));
    try { db.exec("DROP TABLE postgresql_source_heads"); } finally { db.close(); }
    expect(await summary("summary-gap", 2)).toMatchObject({ postgresql: "unavailable", objects: "different" });
    expect(await summary("event-only", 2)).toMatchObject({ postgresql: "unavailable", objects: "unavailable" });
  }, 60000);
  it("rejects shared claim and receipt loss when only the creation event survives", async () => {
    const before = await readFile(file("event-only"));
    await compare("event-only", "event-only-copy", 0, "tenant-a", true, true, true);
    await compare("event-only", "event-only-copy", 2, "tenant-a", false, false, false, true);
    await compare("before", "event-only", 2, "tenant-a", false, false, false, true);
    await compare("before", "event-only", 0, "tenant-b", false, false, false, true);
    expect((await readFile(file("event-only"))).equals(before)).toBe(true);
  });
  it("withholds usage metrics instead of reporting a lost attempt as an unused approval", async () => {
    await expect(usage("event-only")).rejects.toMatchObject({ code: 2, stdout: "",
      stderr: expect.stringMatching(/^No comparison: unusable PostgreSQL accounting snapshots or tenant\.\r?\n$/) });
    expect(await usage("event-only", "tenant-b")).toMatchObject({ requests: 0, successes: 0, unresolved: 0 });
  });
  it("counts a changed execution receipt sequence even when its payload and clock match", async () => {
    await copyFile(file("done"), file("resequenced"));
    const db = new DatabaseSync(file("resequenced"));
    try {
      db.exec(`DROP TRIGGER control_event_no_update;
        UPDATE control_object_events SET sequence=sequence+100 WHERE object_kind='receipt' AND object_id='pg-failed-private-intent'`);
      expect(db.prepare("SELECT changes() n").get()?.n).toBe(1);
    } finally { db.close(); }
    const report = await compare("done", "resequenced", 1, "tenant-a", false, false, false, true);
    expect(report.differences.receipts).toEqual({ referenceOnly: 0, restoredOnly: 0, changed: 1 });
    expect(await usage("resequenced")).toMatchObject({ failures: 1, successes: 1 });
  });
  it("reconciles claim, cancellation, uncertain, failure and success receipts", async () => {
    expect(await compare("claimed", "done", 1, "tenant-a", false, false, false, true)).toMatchObject({
      scope: "postgresql-attempt-accounting-and-controls-and-requests-and-receipts",
      restored: { receipts: 1 }, reference: { receipts: 6 },
      differences: { receipts: { referenceOnly: 5, changed: 0 } }, retryAuthorized: false });
    await compare("claimed", "done", 0, "tenant-b", false, false, false, true);
  });
  it.each([
    ["lost", "DROP TRIGGER receipt_immutable_delete; DELETE FROM evidence_receipts WHERE id='pg-failed-private-intent'"],
    ["sequence", "DROP TRIGGER control_event_no_update; UPDATE control_object_events SET sequence=0 WHERE object_id='pg-pending-private-second'"],
    ...["cancel", "observed", "failed"].map(kind => ["orphan-" + kind, `DROP TRIGGER control_event_append_guard;
      INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
      SELECT tenant_id,object_kind,'pg-${kind}-private-missing',actor,recorded_at FROM control_object_events
      WHERE object_kind='receipt' AND object_id='pg-pending-private-second'`]),
    ["event", "DROP TRIGGER control_event_no_delete; DELETE FROM control_object_events WHERE object_kind='receipt' AND object_id='pg-cancel-private-intent'"],
    ["duplicate", `DROP TRIGGER control_event_append_guard;
      INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
      SELECT tenant_id,object_kind,object_id,actor,recorded_at FROM control_object_events
      WHERE object_kind='receipt' AND object_id='pg-pending-private-second'`],
    ["reason", "DROP TRIGGER receipt_immutable_update; UPDATE evidence_receipts SET payload=json_set(payload,'$.reason','private-wrong') WHERE id='pg-observed-private-second'"],
  ])("rejects shared receipt damage: %s", async (name, sql) => {
    const target = "receipt-" + name;
    await copyFile(file("done"), file(target));
    const db = new DatabaseSync(file(target));
    try {
      db.exec("PRAGMA foreign_keys=OFF");
      db.exec(sql);
      expect(db.prepare("SELECT changes() AS n").get()?.n).toBe(1);
    } finally { db.close(); }
    await copyFile(file(target), file(target + "-copy"));
    await compare(target, target + "-copy", 0, "tenant-a", true, true, true);
    await compare(target, target + "-copy", 2, "tenant-a", true, true, true, true);
  });
  it("detects head deactivation independently of accounting, controls and other tenants", async () => {
    await copyFile(file("before"), file("disabled"));
    const db = new DatabaseSync(file("disabled"));
    try { db.exec("UPDATE postgresql_source_heads SET active=0"); } finally { db.close(); }
    await compare("before", "disabled", 0, "tenant-a", true);
    expect(await compare("before", "disabled", 1, "tenant-a", true, true)).toMatchObject({
      scope: "postgresql-attempt-accounting-and-controls-and-catalog",
      differences: { heads: { changed: 1 }, versions: { changed: 0 } },
      restored: { activeHeads: 1 }, reference: { activeHeads: 0, heads: 1 }, providerVerified: false });
    await compare("before", "disabled", 0, "tenant-b", false, true);
  });
  it("compares retained source bindings and rejects broken heads or missing tables", async () => {
    await copyFile(file("before"), file("changed-source"));
    const db = new DatabaseSync(file("changed-source"));
    try {
      db.exec("DROP TRIGGER postgresql_source_no_update");
      db.exec("UPDATE postgresql_source_versions SET role_name='private-role'");
    } finally { db.close(); }
    expect(await compare("before", "changed-source", 1, "tenant-a", false, true)).toMatchObject({
      scope: "postgresql-attempt-accounting-and-catalog",
      differences: { versions: { changed: 1 }, heads: { changed: 0 } } });
    for (const [name, sql] of [["broken-head", "UPDATE postgresql_source_heads SET target='unknown'"],
      ["missing-heads", "DROP TABLE postgresql_source_heads"]]) {
      await copyFile(file("before"), file(name));
      const broken = new DatabaseSync(file(name));
      try { broken.exec("PRAGMA foreign_keys=OFF"); broken.exec(sql); } finally { broken.close(); }
      await compare("before", name, 2, "tenant-a", false, true);
    }
  });
  it("counts each referenced release once after retirement and head deactivation", async () => {
    await copyFile(file("done"), file("retiring"));
    const store = openPostgresSqliteControl(file("retiring"));
    try {
      await retireSemanticRelease(pgAccess(store.db, "owner"), "release", "private-retirement");
      await pgRun(store.db, "UPDATE postgresql_source_heads SET active=0");
      const db = new DatabaseSync(file("retiring"));
      try { db.prepare("VACUUM INTO ?").run(file("retired")); } finally { db.close(); }
    } finally { store.close(); }
    const before = await readFile(file("retired"));
    expect(await usage("retired")).toMatchObject({ referencedReleases: 1, requests: 2, successes: 1, failures: 1 });
    expect(await usage("published")).toMatchObject({ referencedReleases: 0 });
    expect(await compare("published", "pending", 1, "tenant-a", false, false, true)).toMatchObject({
      restored: { releases: 0 }, reference: { releases: 1 }, differences: { releases: { referenceOnly: 1 } }
    });
    await compare("done", "retired", 0, "tenant-a", false, false, true);
    expect((await readFile(file("retired"))).equals(before)).toBe(true);
  });
  it("compares validation evidence for the linked revision without exporting it", async () => {
    await copyFile(file("pending"), file("revalidated"));
    const db = new DatabaseSync(file("revalidated"));
    try {
      db.exec(`DROP TRIGGER candidate_validation_no_update;
        UPDATE semantic_candidate_validations SET evidence_ref='private-replacement'`);
    } finally { db.close(); }
    await compare("pending", "revalidated", 0);
    const report = await compare("pending", "revalidated", 1, "tenant-a", false, false, true);
    expect(report.differences.releases).toEqual({ changed: 1, restoredOnly: 0, referenceOnly: 0 });
    expect(report.differences.requests.changed).toBe(0);
  });
  it.each([
    ["metric", { ...pgAction, metricId: "other" }],
    ["parameters", { ...pgAction, parameters: { extra: null } }],
    ["profile", { ...pgAction, profile: "unrelated" }],
  ] as const)("checks the rehashed action against its release before approval: %s", async (label, action) => {
    const name = "rehashed-" + label;
    await copyFile(file("pending"), file(name));
    const raw = canonicalControlJson(action);
    const db = new DatabaseSync(file(name));
    try {
      db.exec("DROP TRIGGER postgresql_request_no_update");
      db.prepare("UPDATE postgresql_read_requests SET action_json=?,action_digest=?").run(raw, await sha256Text(raw));
    } finally { db.close(); }
    await expect(usage(name)).rejects.toMatchObject({ code: 2, stdout: "" });
  });
  it.each([
    ["missing promotion", "DROP TRIGGER promotion_no_delete; DELETE FROM semantic_release_promotions"],
    ["peer approval", "DROP TRIGGER candidate_approval_no_update; UPDATE semantic_candidate_approvals SET tenant_id='tenant-b'"],
    ["missing approval", "DROP TRIGGER candidate_approval_no_delete; DELETE FROM semantic_candidate_approvals"],
    ["missing validation", "DROP TRIGGER candidate_validation_no_delete; DELETE FROM semantic_candidate_validations"],
    ["wrong revision", "DROP TRIGGER promotion_no_update; UPDATE semantic_release_promotions SET revision_id='private-other'"],
    ["wrong promoter", "DROP TRIGGER promotion_no_update; UPDATE semantic_release_promotions SET promoted_by='google:other-owner'"],
    ["mismatched validator", "DROP TRIGGER candidate_validation_no_update; UPDATE semantic_candidate_validations SET validated_by='google:other-owner'"],
    ["changed definition", `DROP TRIGGER candidate_revision_no_update;
      UPDATE semantic_candidate_revisions SET definition_json=json_set(definition_json,'$.measure.aggregate','SUM')`],
    ["changed release digest", `DROP TRIGGER release_immutable_update;
      UPDATE semantic_releases SET payload=json_set(payload,'$.definitionDigest','sha256:'||lower(hex(zeroblob(32))))`],
    ["wrong physical binding", `DROP TRIGGER postgresql_source_no_update;
      UPDATE postgresql_source_versions SET source_json=json_set(source_json,'$.tenantColumn','other_id')`],
    ["wrong release state", `DROP TRIGGER release_immutable_update;
      UPDATE semantic_releases SET payload=json_set(payload,'$.state','revoked')`],
    ["withdrawn approval", `DROP TRIGGER guard_approval_withdrawal;
      INSERT INTO semantic_approval_withdrawals(tenant_id,approval_id,revision_id,withdrawn_by,reason)
      SELECT tenant_id,id,revision_id,approved_by,'private-withdrawn' FROM semantic_candidate_approvals`],
    ["out of order review", `DROP TRIGGER candidate_validation_no_update;
      UPDATE semantic_candidate_validations SET validated_at='2090-01-01T00:00:00.000Z'`],
    ["request before release", `DROP TRIGGER postgresql_request_no_update;
      UPDATE postgresql_read_requests SET requested_at='2000-01-01T00:00:00.000Z'`],
    ["missing release event", "DROP TRIGGER control_event_no_delete; DELETE FROM control_object_events WHERE object_kind='release'"],
    ["duplicate release event", `DROP TRIGGER control_event_append_guard;
      INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
      SELECT tenant_id,object_kind,object_id,actor,recorded_at FROM control_object_events WHERE object_kind='release'`],
    ["release after contract", "DROP TRIGGER control_event_no_update; UPDATE control_object_events SET sequence=sequence+100 WHERE object_kind='release'"]
  ])("rejects shared PostgreSQL release history damage: %s", async (label, sql) => {
    const name = "lineage-" + label;
    await copyFile(file("claimed"), file(name));
    const db = new DatabaseSync(file(name));
    try {
      db.exec("PRAGMA foreign_keys=OFF");
      db.exec(sql);
      expect(db.prepare("SELECT changes() AS n").get()?.n).toBe(1);
    } finally { db.close(); }
    await copyFile(file(name), file(name + "-copy"));
    await compare(name, name + "-copy", 2, "tenant-a", false, false, true);
    await expect(usage(name)).rejects.toMatchObject({ code: 2, stdout: "" });
    expect(await usage(name, "tenant-b")).toMatchObject({ requests: 0 });
  });
  it("separates lost requests from lost approvals before the first claim", async () => {
    await compare("published", "before", 0, "tenant-a", true, true);
    expect(await compare("published", "pending", 1, "tenant-a", false, false, true)).toMatchObject({
      differences: { requests: { referenceOnly: 1 }, approvals: { referenceOnly: 0 } } });
    expect(await compare("pending", "before", 1, "tenant-a", true, true, true)).toMatchObject({
      restored: { attempts: 0, requests: 1, approvals: 0 }, reference: { attempts: 0, requests: 1, approvals: 1 },
      differences: { approvals: { referenceOnly: 1 }, requests: { changed: 0 } } });
    await compare("published", "before", 0, "tenant-b", false, false, true);
    await compare("before", "done", 1, "tenant-a", true, true, true);
  });
  it.each([
    ["missing", "DROP TRIGGER control_event_no_delete; DELETE FROM control_object_events WHERE object_kind='contract'"],
    ["clock", "DROP TRIGGER control_event_no_update; UPDATE control_object_events SET recorded_at='2090-01-01T00:00:00.000Z' WHERE object_kind='contract'"],
    ["actor", "DROP TRIGGER control_event_no_update; UPDATE control_object_events SET actor='private-other' WHERE object_kind='contract'"],
    ["sequence", "DROP TRIGGER control_event_no_update; UPDATE control_object_events SET sequence=0 WHERE object_kind='contract'"],
    ["duplicate", `DROP TRIGGER control_event_append_guard;
      INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
      SELECT tenant_id,object_kind,object_id,actor,recorded_at FROM control_object_events WHERE object_kind='contract'`],
    ["expiry", `DROP TRIGGER postgresql_approval_no_update; DROP TRIGGER contract_immutable_update;
      UPDATE postgresql_read_approvals SET expires_at='2090-01-01T00:00:00.000Z';
      UPDATE approval_contracts SET payload=json_set(payload,'$.expiresAt','2090-01-01T00:00:00.000Z')`],
  ])("rejects unusable approval timing in both copies: %s", async (name, sql) => {
    const target = "approval-" + name;
    await copyFile(file("before"), file(target));
    const db = new DatabaseSync(file(target));
    try {
      db.exec(sql);
      expect(db.prepare("SELECT changes() AS n").get()?.n).toBe(1);
    } finally { db.close(); }
    await copyFile(file(target), file(target + "-copy"));
    await compare(target, target + "-copy", 0);
    await compare(target, target + "-copy", 2, "tenant-a", false, false, true);
    await expect(usage(target)).rejects.toMatchObject({ code: 2, stdout: "" });
    expect(await usage(target, "tenant-b")).toMatchObject({ requests: 0 });
  });
  it("reports changed approval event sequence but ignores unrelated contracts", async () => {
    await copyFile(file("before"), file("other-contract"));
    const db = new DatabaseSync(file("other-contract"));
    try {
      db.exec(`DROP TRIGGER control_event_append_guard;
        INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
        SELECT tenant_id,object_kind,'private-unrelated',actor,recorded_at FROM control_object_events WHERE object_kind='contract'`);
      db.prepare("VACUUM INTO ?").run(file("unrelated"));
      db.exec(`DROP TRIGGER control_event_no_update;
        UPDATE control_object_events SET sequence=sequence+100 WHERE object_kind='contract' AND object_id!='private-unrelated'`);
      db.prepare("VACUUM INTO ?").run(file("approval-resequenced"));
    } finally { db.close(); }
    await compare("before", "unrelated", 0, "tenant-a", false, false, true);
    const report = await compare("before", "approval-resequenced", 1, "tenant-a", false, false, true);
    expect(report.differences.approvals).toEqual({ referenceOnly: 0, restoredOnly: 0, changed: 1 });
  });
  it("reports revocation after approval without rewriting the delegated contract", async () => {
    await copyFile(file("published"), file("agent"));
    const store = openPostgresSqliteControl(file("agent"));
    try {
      const { delegationId } = await approvePostgresAgentFixture(store.db);
      const db = new DatabaseSync(file("agent"));
      try {
        db.prepare("VACUUM INTO ?").run(file("consent"));
        await revokePostgresDelegation(pgAccess(store.db), pgAgentOrigin, delegationId);
        db.prepare("VACUUM INTO ?").run(file("revoked"));
        await stopPostgresRead(pgAccess(store.db), "agent-request");
        db.prepare("VACUUM INTO ?").run(file("revoked-stopped"));
      } finally { db.close(); }
    } finally { store.close(); }
    expect(await usage("consent")).toMatchObject({ unclaimedByApproval: { approved: { noStopOrRevocation: 1 } } });
    expect(await usage("revoked")).toMatchObject({ unclaimedByApproval: { approved: { revokedOnly: 1 } },
      requestToApprovalMs: { samples: 1, excluded: 0 }, approvalToClaimMs: { samples: 0, excluded: 1 } });
    expect(await usage("revoked-stopped")).toMatchObject({ unclaimed: 1,
      unclaimedByApproval: { approved: { revokedOnly: 0, requesterStopped: 1 } } });
    const deadline = clock("consent", "SELECT expires_at AS at FROM postgresql_agent_delegations");
    expect(await backlog("consent", deadline - 1)).toMatchObject({ awaitingClaim: { count: 1 } });
    expect(await backlog("consent", deadline)).toMatchObject({ awaitingClaim: noWait, closedUnclaimed: { expired: 1 } });
    expect(await backlog("revoked", deadline)).toMatchObject({ closedUnclaimed: { expired: 0, revoked: 1 } });
    expect(await backlog("revoked-stopped", deadline)).toMatchObject({ closedUnclaimed: { expired: 0, revoked: 0, stopped: 1 } });
    const revoked = clock("revoked", "SELECT revoked_at AS at FROM postgresql_agent_delegations");
    await expect(backlog("revoked", revoked - 1)).rejects.toMatchObject({ code: 2, stdout: "" });
    expect(await compare("consent", "revoked", 1, "tenant-a", false, false, true)).toMatchObject({
      differences: { delegations: { changed: 1 }, approvals: { changed: 0 }, requests: { changed: 0 } } });
  });
  it("rejects missing approval history even in matching copies with claims", async () => {
    await copyFile(file("claimed"), file("lost"));
    const db = new DatabaseSync(file("lost"));
    try {
      db.exec("PRAGMA foreign_keys=OFF");
      db.exec("DROP TRIGGER postgresql_approval_no_delete");
      db.exec("DELETE FROM postgresql_read_approvals");
    } finally { db.close(); }
    await copyFile(file("lost"), file("lost-copy"));
    await compare("lost", "lost-copy", 2, "tenant-a", false, false, true);
  });
  it("detects cancellation loss without reporting a refund or a completed read", async () => {
    expect(await compare("claimed", "cancelled-request", 0)).toMatchObject({
      scope: "postgresql-attempt-accounting-only", comparison: "equal" });
    expect(await compare("claimed", "cancelled-request", 1, "tenant-a", true)).toMatchObject({
      scope: "postgresql-attempt-accounting-and-controls", differences: { cancellations: { referenceOnly: 1 } },
      restored: { attempts: 1, unresolved: 1, cancellations: 0 }, reference: { attempts: 1, unresolved: 1, cancellations: 1 },
      retryAuthorized: false, servingAuthorized: false });
  });
  it("compares both owner stops after execution and requester stops before dispatch", async () => {
    expect(await compare("late-stop", "done", 1, "tenant-a", true)).toMatchObject({
      differences: { stops: { restoredOnly: 1 }, cancellations: { changed: 0 } } });
    expect(await compare("late-stop", "early-stop", 1, "tenant-a", true)).toMatchObject({
      differences: { stops: { referenceOnly: 1 } }, reference: { attempts: 2, stops: 2, cancellations: 1 } });
    expect(await compare("before", "early-stop", 0, "tenant-b", true)).toMatchObject({
      comparison: "equal", restored: { stops: 0, cancellations: 0 } });
  });
  it("does not silently downgrade an incomplete control snapshot", async () => {
    await copyFile(file("before"), file("incomplete"));
    const db = new DatabaseSync(file("incomplete"));
    try { db.exec("DROP TABLE postgresql_cancellation_requests"); } finally { db.close(); }
    await compare("incomplete", "before", 2, "tenant-a", true);
  });
  it("distinguishes two valid cancellation actors at equal counts", async () => {
    await copyFile(file("claimed"), file("branch"));
    const store = openPostgresSqliteControl(file("branch"));
    try {
      await cancelPostgresRead(pgAccess(store.db, "owner"), "request");
      const db = new DatabaseSync(file("branch"));
      try { db.prepare("VACUUM INTO ?").run(file("owner-cancel")); } finally { db.close(); }
    } finally { store.close(); }
    expect(await compare("owner-cancel", "cancelled-request", 1, "tenant-a", true)).toMatchObject({
      restored: { cancellations: 1 }, reference: { cancellations: 1 },
      differences: { cancellations: { changed: 1, restoredOnly: 0, referenceOnly: 0 } } });
  });
  it("finds lost attempts and distinguishes uncertainty from terminal history", async () => {
    expect(await compare("before", "claimed", 1)).toMatchObject({ differences: { claims: { referenceOnly: 1 } } });
    expect(await compare("claimed", "uncertain", 1)).toMatchObject({
      differences: { claims: { changed: 1 } }, restored: { unresolved: 1 }, reference: { unresolved: 1 } });
    expect(await compare("uncertain", "failed", 1)).toMatchObject({
      restored: { attempts: 1, unresolved: 1 }, reference: { attempts: 1, unresolved: 0 } });
  });
  it("preserves closed snapshots and isolates peer tenants", async () => {
    await copyFile(file("done"), file("copy"));
    expect(await compare("copy", "done", 0)).toMatchObject({ comparison: "equal", retryAuthorized: false,
      servingAuthorized: false, restored: { attempts: 2, unresolved: 0 } });
    expect((await readFile(file("copy"))).equals(await readFile(file("done")))).toBe(true);
    expect(await compare("before", "done", 0, "tenant-b")).toMatchObject({ restored: { attempts: 0 } });
  });
  it("compares limits even without attempts", async () => {
    initializePostgresLocalFixture(file("limits"));
    const store = openPostgresSqliteControl(file("limits"));
    try { await seedPostgresControl(store.db, undefined, 3, undefined, null); } finally { store.close(); }
    const db = new DatabaseSync(file("limits"));
    try { db.exec("PRAGMA journal_mode=DELETE"); } finally { db.close(); }
    expect(await compare("limits", "before", 1)).toMatchObject({
      differences: { budgets: { changed: 1 } }, restored: { missingLimits: 1 } });
  });
  it("rejects aliased files, unknown tenants, sidecars and WAL headers", async () => {
    await compare("done", "done", 2);
    await compare("before", "done", 2, "unknown");
    await copyFile(file("done"), file("sidecar"));
    await writeFile(file("sidecar") + "-wal", "");
    await compare("sidecar", "done", 2);
    await compare("live", "done", 2);
  });
});
