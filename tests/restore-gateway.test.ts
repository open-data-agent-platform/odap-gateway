import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { jobDatabase, jobSqlite } from "./fixtures/job-sqlite";
import { stopBeforeDispatch } from "../lib/pre-dispatch-stop";
import { persistControlObject } from "../lib/control-storage";
import { approveSemanticRevision, promoteSemanticRevision, proposeSemanticRevision,
  recordSemanticValidation, retireSemanticRelease, withdrawSemanticApproval } from "../lib/semantic-candidate-storage";
import metric from "./fixtures/revenue-metric.json";
import { recordMissingReleaseDenial } from "../lib/preapproval-denial";
import { appendReceiptReasonCorrection } from "../lib/receipt-reason-correction";

const exec = promisify(execFile);
const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");

async function compare(restored: string, reference: string, code: number, audit = false) {
  const result = await exec(python, ["-B", "scripts/check-restore-gateway.py", "--restored", restored,
    "--reference", reference, "--tenant", "t", ...(audit ? ["--include-audit"] : [])]).then(r => ({ ...r, code: 0 }),
    (e: { stdout: string; stderr: string; code: number }) => e);
  expect(result.code).toBe(code);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toMatch(/owner|sha256:|sqlite|"user"/);
  const report = JSON.parse(result.stdout);
  if (audit) expect(report.semanticEventsChecked).toBe(report.checks.audit !== "unavailable");
  else expect(report).not.toHaveProperty("semanticEventsChecked");
  expect(report.delegationAdmissionsCompared).toBe(report.checks.delegations!=="unavailable");
  expect(report).toMatchObject({ complete: code !== 2, servingAuthorized: false,
    executionAuthorized: false, retryAuthorized: false, settlementAuthorized: false });
  expect(Object.keys(report.checks)).toHaveLength(audit ? 13 : 12);
  return report.checks;
}

it("detects audit rollback with unchanged objects and rejects a dangling checkpoint", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-audit-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(a, "setup-v34");
    await jobSqlite(a, "run", `INSERT INTO control_audit_checkpoints
      SELECT 't','private-reader',min(sequence),'owner' FROM control_object_events WHERE tenant_id='t'`);
    await copyFile(a, b);
    await jobSqlite(b, "run", `UPDATE control_audit_checkpoints SET sequence=(
      SELECT min(sequence) FROM control_object_events WHERE tenant_id='t' AND sequence>control_audit_checkpoints.sequence)`);
    const { audit, ...rest } = await compare(a, b, 1, true);
    expect(audit).toBe("different");
    expect(Object.values(rest)).toEqual(Array(12).fill("equal"));
    const detail = async (left = a, right = b, code = 1) => {
      const result = await exec(python, ["-B", "scripts/check-restore-audit.py", "--restored", left,
        "--reference", right, "--tenant", "t"]).then(r => ({ ...r, code: 0 }),
        (e: { code: number; stdout: string; stderr: string }) => e);
      expect(result.code).toBe(code);
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toMatch(/private-reader|owner|sqlite/);
      return JSON.parse(result.stdout);
    };
    expect(await detail()).toMatchObject({ checkpoints: { behind: 1, ahead: 0 }, events: { changed: 0 } });
    expect((await detail(b, a)).checkpoints.ahead).toBe(1);
    await jobSqlite(a, "run", `UPDATE control_audit_checkpoints SET sequence=(
      SELECT min(sequence) FROM control_object_events WHERE tenant_id='t' AND sequence>control_audit_checkpoints.sequence)`);
    expect(await detail(a, b, 0)).toMatchObject({ auditComparison: "equal", sinkVerified: false,
      replayAuthorized: false, checkpoints: { matching: 1 } });
    await jobSqlite(a, "run", "DROP TRIGGER control_audit_checkpoint_advance");
    await jobSqlite(a, "run", "UPDATE control_audit_checkpoints SET acknowledged_by='private-reader'");
    await jobSqlite(b, "run", `INSERT INTO control_audit_checkpoints
      SELECT 't','another',min(sequence),'owner' FROM control_object_events WHERE tenant_id='t'`);
    expect((await detail()).checkpoints).toMatchObject({ changedActor: 1, referenceOnly: 1 });
    await jobSqlite(a, "run", "DROP TRIGGER control_event_no_update");
    await jobSqlite(a, "run", "UPDATE control_object_events SET actor='private-reader' WHERE sequence=(SELECT sequence FROM control_audit_checkpoints)");
    expect((await detail()).events.changed).toBe(1);
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(a);
    try { db.exec("PRAGMA foreign_keys=OFF; UPDATE control_audit_checkpoints SET sequence=-1"); }
    finally { db.close(); }
    expect((await compare(a, b, 2, true)).audit).toBe("unavailable");
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);

describe("semantic audit recovery", () => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  let dir: string;
  const path = (name: string) => join(dir, name + ".sqlite");
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "gateway-semantic-audit-"));
    const live = path("live");
    await jobSqlite(live, "setup-v34");
    await jobSqlite(live, "run", "INSERT INTO control_tenants VALUES ('peer','Peer')");
    const owner = { db: jobDatabase(() => live), tenantId: "t", principalId: "owner" };
    // Deliberately reuse the release ID as an approval ID in a different namespace.
    const ids = { revisionId: "rev", approvalId: "r" };
    const { definitionDigest } = await proposeSemanticRevision(owner, { revisionId: "rev", ownerId: "owner",
      provenanceRef: "fixture:private", definitionJson: JSON.stringify(metric) });
    await recordSemanticValidation(owner, "rev", definitionDigest, "fixture:review");
    await approveSemanticRevision(owner, { ...ids, reviewedDigest: definitionDigest, evidenceRef: "fixture:review" });
    await jobSqlite(live, "run", "VACUUM INTO ?", [path("before")]);
    await withdrawSemanticApproval(owner, { ...ids, reason: "private-withdrawal" });
    await retireSemanticRelease(owner, "r", "private-retirement");
    await jobSqlite(live, "run", "VACUUM INTO ?", [path("both")]);
    await copyFile(path("both"), path("copy"));
  }, 30000);
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  async function audit(left: string, right: string, code: number, tenant = "t") {
    const result = await exec(python, ["-B", "scripts/check-restore-audit.py", "--tenant", tenant,
      "--restored", path(left), "--reference", path(right)]).then(r => ({ ...r, code: 0 }),
      (e: { code: number; stdout: string; stderr: string }) => e);
    expect(result.code, result.stderr).toBe(code);
    if (code === 2) {
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe("No comparison: unusable snapshots, tenant or audit history.");
      return;
    }
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toMatch(/owner|fixture:|private-|sqlite|sha256:|recorded_at/);
    return JSON.parse(result.stdout);
  }
  async function pair(name: string, sql: string) {
    await copyFile(path("both"), path(name));
    const db = new DatabaseSync(path(name));
    try {
      db.exec("PRAGMA foreign_keys=OFF");
      db.exec(sql);
    } finally { db.close(); }
    await copyFile(path(name), path(name + "-copy"));
  }
  it("links same-ID semantic events separately and reports actual growth", async () => {
    const before = await readFile(path("both"));
    const full = { withdrawals: 1, attributedRetirements: 1, legacyRetirements: 0 };
    expect(await audit("both", "copy", 0)).toMatchObject({
      auditComparison: "equal", semanticEvents: { restored: full, reference: full }, sinkVerified: false });
    expect(await audit("before", "both", 1)).toMatchObject({ events: { referenceOnly: 2 },
      semanticEvents: { restored: { withdrawals: 0, attributedRetirements: 0 }, reference: full } });
    expect((await compare(path("both"), path("copy"), 0, true)).audit).toBe("equal");
    expect((await readFile(path("both"))).equals(before)).toBe(true);
  }, 60000);
  it("counts legacy retirements only when both attribution fields and the event are absent", async () => {
    await pair("legacy", `DROP TRIGGER retirement_no_update; DROP TRIGGER control_event_no_delete;
      UPDATE dispatch_retired_releases SET retired_by=NULL,retired_at=NULL;
      DELETE FROM control_object_events WHERE object_kind='semantic_release_retirement'`);
    expect(await audit("legacy", "legacy-copy", 0)).toMatchObject({
      semanticEvents: { restored: { withdrawals: 1, attributedRetirements: 0, legacyRetirements: 1 } }
    });
  });
  it("keeps the aggregate incomplete on shared orphan events without hiding other results", async () => {
    await pair("orphan", "DROP TRIGGER withdrawal_no_delete; DELETE FROM semantic_approval_withdrawals");
    const left = path("orphan"), right = path("orphan-copy");
    expect((await compare(left, right, 0)).withdrawals).toBe("equal");
    expect(await compare(left, right, 2, true)).toMatchObject({ withdrawals: "equal", retirements: "equal", audit: "unavailable" });
  }, 60000);
  it("checks semantic inventories at the row limit without truncating legacy history", async () => {
    await pair("limit", `DROP TRIGGER guard_semantic_retirement; DROP TRIGGER audit_semantic_retirement;
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<9999)
      INSERT INTO dispatch_retired_releases(tenant_id,release_id,reason) SELECT 't','old-'||i,'legacy' FROM n`);
    expect(await audit("limit", "limit-copy", 0)).toMatchObject({
      semanticEvents: { restored: { legacyRetirements: 9999, attributedRetirements: 1 } }
    });
    const db = new DatabaseSync(path("limit-copy"));
    try {
      db.exec("PRAGMA foreign_keys=OFF");
      db.exec("INSERT INTO dispatch_retired_releases(tenant_id,release_id,reason) VALUES ('t','over','legacy')");
    } finally { db.close(); }
    await audit("limit", "limit-copy", 2);
    await audit("limit", "limit-copy", 0, "peer");
  });
  it.each([
    ["lost withdrawal", "DROP TRIGGER withdrawal_no_delete; DELETE FROM semantic_approval_withdrawals"],
    ["lost retirement", "DROP TRIGGER retirement_no_delete; DELETE FROM dispatch_retired_releases"],
    ["no withdrawal event", "DROP TRIGGER control_event_no_delete; DELETE FROM control_object_events WHERE object_kind='semantic_approval_withdrawal'"],
    ["no retirement event", "DROP TRIGGER control_event_no_delete; DELETE FROM control_object_events WHERE object_kind='semantic_release_retirement'"],
    ["peer event", "DROP TRIGGER control_event_no_update; UPDATE control_object_events SET tenant_id='peer' WHERE object_kind='semantic_approval_withdrawal'"],
    ["wrong actor", "DROP TRIGGER control_event_no_update; UPDATE control_object_events SET actor='private-actor' WHERE object_kind='semantic_release_retirement'"],
    ["wrong clock", "DROP TRIGGER control_event_no_update; UPDATE control_object_events SET recorded_at='2090-01-01T00:00:00.000Z' WHERE object_kind='semantic_approval_withdrawal'"],
    ["invalid shared clock", `DROP TRIGGER withdrawal_no_update; DROP TRIGGER control_event_no_update;
      UPDATE semantic_approval_withdrawals SET withdrawn_at='2025-02-29T00:00:00.000Z';
      UPDATE control_object_events SET recorded_at='2025-02-29T00:00:00.000Z' WHERE object_kind='semantic_approval_withdrawal'`],
    ["nonpositive sequence", `DROP TRIGGER control_event_no_update;
      UPDATE control_object_events SET sequence=0 WHERE object_kind='semantic_release_retirement'`],
    ["wrong event ID", `DROP TRIGGER control_event_no_update;
      UPDATE control_object_events SET object_id='R' WHERE object_kind='semantic_approval_withdrawal'`],
    ["partial attribution", "DROP TRIGGER retirement_no_update; UPDATE dispatch_retired_releases SET retired_at=NULL"],
    ["false legacy", "DROP TRIGGER retirement_no_update; UPDATE dispatch_retired_releases SET retired_by=NULL,retired_at=NULL"],
    ["duplicate event", `INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
      SELECT tenant_id,object_kind,object_id,actor,recorded_at FROM control_object_events WHERE object_kind='semantic_release_retirement'`],
    ["duplicate row", `ALTER TABLE semantic_approval_withdrawals RENAME TO original;
      CREATE TABLE semantic_approval_withdrawals AS SELECT * FROM original UNION ALL SELECT * FROM original`],
    ["mixed legacy duplicate", `ALTER TABLE dispatch_retired_releases RENAME TO original;
      CREATE TABLE dispatch_retired_releases AS SELECT * FROM original UNION ALL
      SELECT tenant_id,release_id,reason,NULL,NULL FROM original`],
    ["marker view", `ALTER TABLE dispatch_retired_releases RENAME TO original;
      CREATE VIEW dispatch_retired_releases AS SELECT * FROM original`],
  ])("rejects shared semantic audit damage: %s", async (label, sql) => {
    await pair(label, sql);
    await audit(label, label + "-copy", 2);
    if (label === "peer event") await audit(label, label + "-copy", 2, "peer");
    if (label === "no withdrawal event") await audit(label, label + "-copy", 0, "peer");
  });
});

it("keeps differences visible even when another comparison is unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-restore-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(a, "setup-v34");
    await jobSqlite(a, "run", "VACUUM INTO ?", [b]);
    expect(Object.values(await compare(a, b, 0))).toEqual(Array(12).fill("equal"));
    await stopBeforeDispatch({ db: jobDatabase(() => b), tenantId: "t", principalId: "owner" }, "i");
    expect((await compare(a, b, 1)).stops).toBe("different");
    await jobSqlite(a, "run", "DROP TABLE bigquery_cancellation_requests");
    expect(await compare(a, b, 2)).toMatchObject({ stops: "different", cancellations: "unavailable" });
    await jobSqlite(a, "run", "DROP TABLE delegated_admissions");
    expect(await compare(a, b, 2)).toMatchObject({ stops: "different", delegations: "unavailable" });
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);

it("detects a lost annotation even when the original receipt and accounting match", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-notes-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(b, "setup-v34");
    const owner = { db: jobDatabase(() => b), tenantId: "t", principalId: "owner" };
    const id = "annotated-receipt";
    await persistControlObject(owner, "receipt", { tenantId: "t", id, schemaVersion: "0.1",
      intentId: "attempt", semanticReleaseId: null, contractId: null, outcome: "denied",
      reason: "Missing release", recordedAt: "2026-01-01T00:00:00.000Z" });
    await copyFile(b, a);
    await appendReceiptReasonCorrection(owner, id, {
      expectedRevision: 0, correctedReason: "Release was not selected", evidenceRef: "ticket:42",
    });
    const { corrections, ...other } = await compare(a, b, 1);
    expect(corrections).toBe("different");
    expect(Object.values(other)).toEqual(Array(11).fill("equal"));
    await jobSqlite(a, "run", "DROP TABLE receipt_reason_corrections");
    expect((await compare(a, b, 2)).corrections).toBe("unavailable");
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);

it("detects missing or changed pre-approval refusals without counting exact retries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-denials-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(b, "setup-v34");
    await jobSqlite(b, "run", "VACUUM INTO ?", [a]);
    const deny = (file: string, agent: string) => recordMissingReleaseDenial(
      { db: jobDatabase(() => file), tenantId: "t", principalId: "owner" }, "attempt", agent, "missing",
      { target: "orders", metricId: "revenue", parameters: {} });
    await deny(b, "agent");
    const { denials, objects, ...other } = await compare(a, b, 1);
    expect(objects).toBe("different");
    expect(denials).toBe("different");
    expect(Object.values(other)).toEqual(Array(10).fill("equal"));
    await deny(a, "other");
    expect((await compare(a, b, 1)).denials).toBe("different");
    await copyFile(b, a);
    await deny(b, "agent");
    expect((await compare(a, b, 0)).denials).toBe("equal");
    await jobSqlite(a, "run", "DROP TRIGGER missing_release_denial_no_delete");
    await jobSqlite(a, "run", "DELETE FROM missing_release_denials");
    await copyFile(a, b);
    expect((await compare(a, b, 2)).denials).toBe("unavailable");
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 90000);

it("detects a missing release before it has contracts, claims or retirements", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-releases-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(b, "setup-v34");
    await jobSqlite(b, "run", "VACUUM INTO ?", [a]);
    await jobSqlite(b, "run", `INSERT INTO semantic_releases(tenant_id,id,payload,created_by)
      SELECT tenant_id,'new-release',json_set(payload,'$.id','new-release'),created_by
      FROM semantic_releases WHERE tenant_id='t' AND id='r'`);
    expect((await compare(a, b, 1)).objects).toBe("different");
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30000);

it("distinguishes changed contract payloads from ambiguous creation events", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-contracts-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(b, "setup-v34");
    await jobSqlite(b, "run", "VACUUM INTO ?", [a]);
    const args = ["-B", "scripts/check-restore-objects.py", "--restored", a, "--reference", b, "--tenant", "t"];
    await jobSqlite(b, "run", "DROP TRIGGER contract_immutable_update");
    await jobSqlite(b, "run", "UPDATE approval_contracts SET payload=json_set(payload,'$.policyRevision','private-revision')");
    const changed = await exec(python, args).catch(e => e);
    expect(changed.code).toBe(1);
    expect(changed.stdout).not.toContain("private-revision");
    expect(JSON.parse(changed.stdout)).toMatchObject({ contract: { changed: 1 }, release: { changed: 0 } });
    await jobSqlite(b, "run", `INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
      SELECT tenant_id,object_kind,object_id,actor,recorded_at FROM control_object_events WHERE object_kind='contract'`);
    await copyFile(b, a);
    await expect(exec(python, args)).rejects.toMatchObject({ code: 2, stdout: "" });
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30000);

it("detects a lost unpublished review and separates subsequent catalog drift from historical promotion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-review-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(b, "setup-v34");
    const owner = { db: jobDatabase(() => b), tenantId: "t", principalId: "owner" };
    const input = { revisionId: "rev", approvalId: "dec", releaseId: "new" };
    await jobSqlite(b, "run", "INSERT INTO semantic_source_heads VALUES('t','orders','demo-project','analytics','orders','s1')");
    await jobSqlite(b, "run", "VACUUM INTO ?", [a]);
    const { definitionDigest } = await proposeSemanticRevision(owner, { revisionId: "rev", ownerId: "owner",
      provenanceRef: "fixture:catalog", definitionJson: JSON.stringify(metric) });
    await recordSemanticValidation(owner, "rev", definitionDigest, "fixture:review");
    await approveSemanticRevision(owner, { ...input, reviewedDigest: definitionDigest, evidenceRef: "fixture:review" });
    expect((await compare(a, b, 1)).reviews).toBe("different");
    await promoteSemanticRevision(owner, input);
    await copyFile(b, a);
    const args = ["-B", "scripts/check-restore-reviews.py", "--restored", a, "--reference", b, "--tenant", "t"];
    expect(JSON.parse((await exec(python, args)).stdout).reviewComparison).toBe("equal");
    await jobSqlite(b, "run", "UPDATE semantic_source_heads SET source_revision='s2'");
    const drift = await exec(python, args).catch(e => e);
    expect(drift.code).toBe(1);
    expect(drift.stdout).not.toMatch(/fixture:|orders|demo-project|owner|sha256:/);
    expect(JSON.parse(drift.stdout)).toMatchObject({ heads: { changed: 1 }, promotions: { changed: 0 },
      publicationAuthorized: false });
    await jobSqlite(b, "run", "DROP TRIGGER candidate_validation_no_update");
    await jobSqlite(b, "run", "UPDATE semantic_candidate_validations SET validated_at='2000-01-01T00:00:00.000Z'");
    await copyFile(b, a);
    await expect(exec(python, args)).rejects.toMatchObject({ code: 2, stdout: "" });
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);

it("ages review backlog from stage entry at the declared snapshot time", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-age-"));
  try {
    const path = join(dir, "review.sqlite");
    await jobSqlite(path, "setup-v34");
    const owner = { db: jobDatabase(() => path), tenantId: "t", principalId: "owner" };
    for (const revisionId of ["new", "checked", "approved"]) {
      const { definitionDigest } = await proposeSemanticRevision(owner, { revisionId, ownerId: "owner",
        provenanceRef: "fixture:catalog", definitionJson: JSON.stringify(metric) });
      if (revisionId === "new") continue;
      await recordSemanticValidation(owner, revisionId, definitionDigest, "fixture:review");
      if (revisionId === "approved") await approveSemanticRevision(owner, { revisionId, approvalId: revisionId,
        reviewedDigest: definitionDigest, evidenceRef: "fixture:review" });
    }
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(path);
    try {
      db.exec(`DROP TRIGGER candidate_revision_no_update;
        DROP TRIGGER candidate_validation_no_update;
        DROP TRIGGER candidate_approval_no_update;
        UPDATE semantic_candidate_revisions SET proposed_at='2025-01-01T00:00:00.000Z';
        UPDATE semantic_candidate_validations SET validated_at='2025-01-01T01:00:00.000Z';
        UPDATE semantic_candidate_approvals SET approved_at='2025-01-01T01:00:00.001Z';`);
    } finally { db.close(); }
    const args = ["-B", "scripts/check-restore-reviews.py", "--metrics-snapshot", path, "--tenant", "t"];
    const at = ["--as-of", "2025-01-01T02:00:00.000Z"];
    const threshold = ["--stale-after-hours", "1"];
    const result = await exec(python, [...args, ...at, ...threshold]);
    expect(JSON.parse(result.stdout).backlog).toEqual({
      asOf: at[1], staleAfterHours: 1,
      awaitingValidation: { count: 1, stale: 1, oldestMs: 7200000 },
      awaitingApproval: { count: 1, stale: 1, oldestMs: 3600000 },
      awaitingPromotion: { count: 1, stale: 0, oldestMs: 3599999 }
    });
    for (const flags of [at, threshold, [...at, "--stale-after-hours", "0"],
      ["--as-of", "2025-01-01T01:00:00.000Z", ...threshold]]) {
      await expect(exec(python, [...args, ...flags])).rejects.toMatchObject({ code: 2, stdout: "" });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);

it("measures review latency and withdrawal share without counting open reviews as approvals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-metrics-"));
  try {
    const path = join(dir, "review.sqlite");
    await jobSqlite(path, "setup-v34");
    const owner = { db: jobDatabase(() => path), tenantId: "t", principalId: "owner" };
    const args = ["-B", "scripts/check-restore-reviews.py", "--metrics-snapshot", path, "--tenant", "t"];
    const report = async () => {
      const result = await exec(python, args);
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toMatch(/private|owner|fixture|sha256:|sqlite|orders/);
      return JSON.parse(result.stdout);
    };
    expect(await report()).toMatchObject({ proposals: 0, approvalLatencyMs: null, withdrawalShare: null,
      validationLatencyMs: null, validationToApprovalMs: null });
    await expect(exec(python, [...args, "--reference", path])).rejects.toMatchObject({ code: 2, stdout: "" });
    await jobSqlite(path, "run", "INSERT INTO semantic_source_heads VALUES('t','orders','demo-project','analytics','orders','s1')");
    for (const revisionId of ["one", "two", "open"]) {
      const { definitionDigest } = await proposeSemanticRevision(owner, { revisionId, ownerId: "owner",
        provenanceRef: "fixture:catalog", definitionJson: JSON.stringify(metric) });
      if (revisionId === "open") continue;
      await recordSemanticValidation(owner, revisionId, definitionDigest, "fixture:review");
      if (revisionId === "one") expect(await report()).toMatchObject({ awaitingApproval: 1, approvalLatencyMs: null,
        validationLatencyMs: { samples: 1 }, validationToApprovalMs: null });
      await approveSemanticRevision(owner, { revisionId, approvalId: revisionId, reviewedDigest: definitionDigest,
        evidenceRef: "fixture:review" });
    }
    expect(await report()).toMatchObject({ awaitingPromotion: 2, withdrawals: 0 });
    await withdrawSemanticApproval(owner, { approvalId: "one", revisionId: "one", reason: "private" });
    await promoteSemanticRevision(owner, { approvalId: "two", revisionId: "two", releaseId: "published" });
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(path);
    try {
      db.exec(`DROP TRIGGER candidate_revision_no_update;
        DROP TRIGGER candidate_validation_no_update;
        DROP TRIGGER candidate_approval_no_update;
        UPDATE semantic_candidate_revisions SET proposed_at='2001-01-01T00:00:00.000Z';
        UPDATE semantic_candidate_validations SET validated_at=CASE revision_id WHEN 'one' THEN '2001-01-01T00:00:00.001Z'
          ELSE '2001-01-01T12:00:00.000Z' END;
        UPDATE semantic_candidate_approvals SET approved_at=CASE id WHEN 'one' THEN '2001-01-01T00:00:00.001Z'
          ELSE '2001-01-02T00:00:00.002Z' END;`);
    } finally { db.close(); }
    expect(await report()).toMatchObject({ proposals: 3, awaitingValidation: 1, awaitingApproval: 0,
      approvals: 2, promotions: 1, awaitingPromotion: 0, withdrawalShare: { numerator: 1, denominator: 2 },
      validationLatencyMs: { samples: 2, p50: 1, p95: 43200000 },
      validationToApprovalMs: { samples: 2, p50: 0, p95: 43200002 },
      approvalLatencyMs: { samples: 2, p50: 1, p95: 86400002 }, pilotAcceptance: false });
    const aged = await exec(python, [...args, "--as-of", "2099-01-01T00:00:00.000Z", "--stale-after-hours", "24"]);
    expect(JSON.parse(aged.stdout).backlog.awaitingPromotion).toEqual({ count: 0, stale: 0, oldestMs: null });
    await expect(exec(python, [...args, "--as-of", "2001-01-03T00:00:00.000Z", "--stale-after-hours", "24"]))
      .rejects.toMatchObject({ code: 2, stdout: "" });
    await jobSqlite(path, "run", "DROP TRIGGER withdrawal_no_update");
    await jobSqlite(path, "run", "UPDATE semantic_approval_withdrawals SET withdrawn_at='2000-01-01T00:00:00.000Z'");
    await expect(exec(python, args)).rejects.toMatchObject({ code: 2, stdout: "" });
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);

it("reports inconsistent counters even for identical copies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-counters-"));
  try {
    const a = join(dir, "a.sqlite"), b = join(dir, "b.sqlite");
    await jobSqlite(a, "setup-v34");
    await jobSqlite(a, "run", "UPDATE control_budgets SET reserved_units=21");
    await copyFile(a, b);
    expect((await compare(a, b, 1)).costs).toBe("inconsistent");
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30000);
