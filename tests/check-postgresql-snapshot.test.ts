import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { cancelPostgresRead, claimPostgresRead, observePostgresRead, preparePostgresDispatch } from "../lib/postgresql-control";
import { exportPostgresEvidence } from "../lib/postgresql-evidence-export";
import { recordPostgresFailure } from "../lib/postgresql-terminal";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { approvePostgresFixture, pgAccess, pgRun, publishPostgresFixture, seedPostgresControl } from "./fixtures/postgresql-control";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
type Bundle = Awaited<ReturnType<typeof exportPostgresEvidence>>;
const tenant = "tenant-a", owner = "google:owner";
let dir: string, check: Awaited<ReturnType<typeof buildDetachedVerifier>>;
let pending: Bundle, success: Bundle, requested: Bundle, uncertain: Bundle, failed: Bundle;
const file = (name: string) => join(dir, name);
const invalid = { code: 2, stdout: "", stderr: expect.stringMatching(/^Unreadable or invalid snapshot input\r?\n$/) };

async function manifest(raw: string) {
  const id = crypto.randomUUID();
  await writeFile(file(id), raw);
  await writeFile(file(id + ".pin"), await sha256Text(raw) + "\r\n");
  return [id + ".pin", id];
}

function exportRow(bundle: Bundle) {
  const { requestId, intentId } = JSON.parse(bundle.json);
  return JSON.stringify([requestId, intentId, bundle.digest]);
}

async function args(snapshot: string, bundles: Bundle[], retained = false) {
  const id = crypto.randomUUID();
  if (retained) await mkdir(file(id));
  const rows: string[] = [];
  for (const [i, bundle] of bundles.entries()) {
    rows.push(exportRow(bundle));
    if (retained) await writeFile(join(file(id), (i + 1) + ".json"), bundle.json);
  }
  return [snapshot, ...await manifest(rows.join("\r\n") + "\r\n"), tenant, owner, ...(retained ? ["--retained", id] : [])];
}

async function report(code: 0 | 1, inputs: string[]) {
  const result = await check(...inputs).then(r => ({ ...r, code: 0 }), e => e);
  expect(result.code, result.stderr).toBe(code);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toMatch(/google:|tenant-a|private-|reader_a|pg-pending-|orders|SELECT |revision-1/);
  expect(result.stdout).not.toContain(dir);
  const value = JSON.parse(result.stdout);
  expect(value).toMatchObject({ requiresReview: code === 1, monetaryCost: "unpriced", issuerAuthenticated: false,
    executionAuthorized: false, providerVerified: false, archiveCompletenessVerified: false, cancellationConfirmed: false });
  return value;
}

beforeAll(async () => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No provider access"));
  dir = await mkdtemp(join(tmpdir(), "odap-pg-recovery-"));
  check = await buildDetachedVerifier(dir, "check-postgresql-snapshot");
  const path = file("live.db");
  initializePostgresLocalFixture(path);
  const store = openPostgresSqliteControl(path), db = store.db;
  const access = pgAccess(db), operator = pgAccess(db, "owner");
  const snapshot = (name: string) => {
    const reader = new DatabaseSync(path);
    try { reader.prepare("VACUUM INTO ?").run(file(name)); } finally { reader.close(); }
  };
  const claim = async (request: string, intent: string) => {
    await approvePostgresFixture(db, request);
    const { row } = await preparePostgresDispatch(access, request);
    expect(await claimPostgresRead(access, row, intent)).toBe(true);
    return row;
  };
  try {
    await seedPostgresControl(db);
    await publishPostgresFixture(db);
    snapshot("empty");
    await approvePostgresFixture(db, "private-unclaimed");
    snapshot("approved");
    await claim("private-first", "private-i");
    pending = await exportPostgresEvidence(operator, "private-first");
    snapshot("pending");
    expect(await observePostgresRead(access, "private-first", "private-i", "succeeded")).toBe(true);
    success = await exportPostgresEvidence(operator, "private-first");
    const next = await claim("private-second", "private-j");
    await cancelPostgresRead(operator, "private-second");
    requested = await exportPostgresEvidence(operator, "private-second");
    snapshot("requested");
    expect(await observePostgresRead(access, "private-second", "private-j", "observation-required")).toBe(true);
    uncertain = await exportPostgresEvidence(operator, "private-second");
    snapshot("uncertain");
    expect(await recordPostgresFailure(access, "private-second", "private-j", next.statement_digest, "57014")).toBe(true);
    failed = await exportPostgresEvidence(operator, "private-second");
    snapshot("complete");
    await pgRun(db, "UPDATE postgresql_source_heads SET active=0");
    await pgRun(db, "UPDATE control_memberships SET active=0 WHERE role='reader'");
    snapshot("retired");
    await pgRun(db, "UPDATE control_memberships SET active=0 WHERE principal_id='google:owner'");
    snapshot("withdrawn");
  } finally { store.close(); }
}, 60000);
afterAll(async () => {
  expect(globalThis.fetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  if (dir) await rm(dir, { recursive: true, force: true });
});

it("verifies reordered exact exports after retirement and preserves all snapshot bytes", async () => {
  const inputs = await args("retired", [failed, success]);
  const before = await readFile(file("retired")), names = await readdir(dir);
  expect(await report(0, [...inputs, "--require-terminal"])).toMatchObject({
    listed: 2, matched: 2, exactLines: [1, 2], extendedLines: [], mismatchLines: [],
    outcomes: { succeededLines: [2], failedLines: [1], pendingLines: [], cancellationRequestLines: [1] }
  });
  expect(await readFile(file("retired"))).toEqual(before);
  expect(await readdir(dir)).toEqual(names);
});

it("separates an exact unresolved claim from a terminal requirement", async () => {
  const inputs = await args("pending", [pending]);
  expect((await report(0, inputs)).outcomes.pendingLines).toEqual([1]);
  expect(await report(1, [...inputs, "--require-terminal"])).toMatchObject({
    matched: 1, requireTerminal: true, mismatchLines: [], outcomes: { pendingLines: [1] } });
});

it("requires the retained bytes to recognize pending progress", async () => {
  const strict = await report(1, await args("complete", [pending, failed]));
  expect(strict).toMatchObject({ matched: 1, mismatchLines: [1], exactLines: [2] });
  expect(strict).not.toHaveProperty("outcomes");
  const advanced = await report(0, [...await args("complete", [uncertain, pending], true), "--require-terminal"]);
  expect(advanced).toMatchObject({ matched: 2, extendedLines: [1, 2], exactLines: [], mismatchLines: [],
    outcomes: { succeededLines: [2], failedLines: [1], cancellationRequestLines: [1], pendingLines: [] } });
});

it("does not treat a cancellation or an unconfirmed observation as final", async () => {
  const inputs = await args("uncertain", [success, requested], true);
  expect(await report(1, [...inputs, "--require-terminal"])).toMatchObject({
    exactLines: [1], extendedLines: [2], outcomes: { pendingLines: [2], cancellationRequestLines: [2] } });
  expect((await report(0, inputs)).outcomes.failedLines).toEqual([]);
});

it("flags shared omissions even if two stale copies agree", async () => {
  await copyFile(file("empty"), file("also-empty"));
  const inputs = await args("empty", [success, requested], true);
  for (const name of ["empty", "also-empty"]) {
    const result = await report(1, [name, ...inputs.slice(1)]);
    expect(result).toMatchObject({ matched: 0, mismatchLines: [1, 2] });
    expect(result).not.toHaveProperty("outcomes");
  }
});

it("rejects rollback of a terminal export and loss of a pending observation", async () => {
  for (const older of [failed, uncertain]) {
    expect((await report(1, await args("requested", [older], true))).mismatchLines).toEqual([1]);
  }
});

async function modified(bundle: Bundle, change: (data: { source: { roleName: string }; receipts: unknown[] }) => void) {
  const data = JSON.parse(bundle.json);
  change(data);
  const json = canonicalControlJson(data);
  return { json, digest: await sha256Text(json) };
}

it("rejects changed historical source bindings even with a valid earlier pin", async () => {
  const replaced = await modified(pending, data => { data.source.roleName = "another_role"; });
  expect((await report(1, await args("complete", [replaced], true))).mismatchLines).toEqual([1]);
});

it("requires byte equality for a terminal pin even when receipts can be reordered", async () => {
  const reordered = await modified(success, data => data.receipts.reverse());
  expect((await report(1, await args("complete", [reordered], true))).mismatchLines).toEqual([1]);
});

it("checks the current source owner and scoped claim on each copy", async () => {
  const inputs = await args("complete", [success]);
  for (const who of ["google:reader", "google:other-owner", "absent"]) {
    await expect(check(...inputs.map(v => v === owner ? who : v))).rejects.toMatchObject(invalid);
  }
  await expect(check("withdrawn", ...inputs.slice(1))).rejects.toMatchObject(invalid);
  await expect(check(...inputs.map(v => v === tenant ? "absent" : v))).rejects.toMatchObject(invalid);
  expect((await report(1, inputs.map(v => v === tenant ? "tenant-b" : v))).matched).toBe(0);
});

it("validates every retained file and its tenant before emitting even partial results", async () => {
  const inputs = await args("complete", [success, failed], true);
  await expect(check(...inputs.map(v => v === tenant ? "tenant-b" : v))).rejects.toMatchObject(invalid);
  const last = join(file(inputs[6]), "2.json");
  await writeFile(last, uncertain.json);
  await expect(check(...inputs)).rejects.toMatchObject(invalid);
  await rm(last);
  await expect(check(...inputs)).rejects.toMatchObject(invalid);
  await link(join(file(inputs[6]), "1.json"), last);
  await expect(check(...inputs)).rejects.toMatchObject(invalid);
});

it("rejects invalid, repeated or oversized inventory bindings before checking the snapshot", async () => {
  const row = (request: string, intent: string, digest = success.digest) => JSON.stringify([request, intent, digest]);
  const first = row("r", "i");
  for (const raw of ["", "\n", first + "\n\n", first + "\n" + row("r", "j", failed.digest),
    first + "\n" + row("s", "i", failed.digest), first + "\n" + row("s", "j"), row("r", "i", "bad"),
    row("?", "i"), row("r", "../i"), JSON.stringify(["r", "i", success.digest, "extra"]), "x".repeat(65537),
    Array.from({ length: 101 }, (_, i) => row("r" + i, "i" + i, "sha256:" + i.toString(16).padStart(64, "0"))).join("\n")]) {
    await expect(check("complete", ...await manifest(raw), tenant, owner)).rejects.toMatchObject(invalid);
  }
  const inputs = await args("complete", [success]);
  await writeFile(file(inputs[2]), first);
  await expect(check(...inputs)).rejects.toMatchObject(invalid);
}, 30000);

it("checks intent identity independently of a correct request and digest", async () => {
  const list = await manifest(JSON.stringify(["private-first", "private-j", success.digest]));
  expect((await report(1, ["complete", ...list, tenant, owner])).mismatchLines).toEqual([1]);
});

async function altered(sql: string, source = "complete") {
  const id = crypto.randomUUID();
  await copyFile(file(source), file(id));
  const db = new DatabaseSync(file(id));
  try { db.exec(sql); } finally { db.close(); }
  return id;
}

it("rejects an orphan creation event even when the pinned pending export is still reproducible", async () => {
  const snapshot = await altered("DROP TRIGGER control_event_append_guard; " +
    "INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at) " +
    "SELECT tenant_id,object_kind,'pg-observed-private-i',actor,recorded_at FROM control_object_events " +
    "WHERE object_id='pg-pending-private-i'", "pending");
  await expect(check(...await args(snapshot, [pending]))).rejects.toMatchObject(invalid);
});

it("does not accept a backdated addition to an independently verified pending history", async () => {
  const data = JSON.parse(uncertain.json);
  // Move the uncertain observation after the cancellation, even on a coarse clock.
  const observationTime = new Date(Date.parse(data.cancellation.recordedAt) + 1000).toISOString();
  const copy = await altered("DROP TRIGGER postgresql_observation_no_update; " +
    "DROP TRIGGER receipt_immutable_update; DROP TRIGGER control_event_no_update", "uncertain");
  const db = new DatabaseSync(file(copy));
  try {
    db.prepare("UPDATE postgresql_read_observations SET observed_at=? WHERE intent_id='private-j'").run(observationTime);
    db.prepare("UPDATE evidence_receipts SET created_at=?, payload=json_set(payload,'$.recordedAt',?) " +
      "WHERE id='pg-observed-private-j'").run(observationTime, observationTime);
    db.prepare("UPDATE control_object_events SET recorded_at=? WHERE object_id='pg-observed-private-j'").run(observationTime);
  } finally { db.close(); }
  data.cancellation = null;
  data.receipts = data.receipts.filter((r: { id: string }) => !r.id.startsWith("pg-cancel-"));
  data.observation.recordedAt = observationTime;
  data.receipts.find((r: { id: string }) => r.id.startsWith("pg-observed-")).recordedAt = observationTime;
  const json = canonicalControlJson(data);
  const result = await report(1, await args(copy, [{ json, digest: await sha256Text(json) }], true));
  expect(result.mismatchLines).toEqual([1]);
  expect(result.extendedLines).toEqual([]);
});

it("withholds results for broken receipt creation provenance or parent links", async () => {
  for (const sql of ["DROP TRIGGER control_event_no_delete; DELETE FROM control_object_events WHERE object_id='pg-failed-private-j'",
    "PRAGMA ignore_check_constraints=ON; DROP TRIGGER receipt_immutable_update; UPDATE evidence_receipts SET contract_id=NULL WHERE id='pg-failed-private-j'"]) {
    await expect(check(...await args(await altered(sql), [success, failed]))).rejects.toMatchObject(invalid);
  }
});

it("refuses substitute views, journal-dependent files and links without writing to them", async () => {
  const view = await altered("ALTER TABLE postgresql_read_claims RENAME TO original_claims;" +
    "CREATE VIEW postgresql_read_claims AS SELECT * FROM original_claims");
  await copyFile(file("complete"), file("wal"));
  await writeFile(file("wal-wal"), "offline");
  await copyFile(file("complete"), file("hard"));
  await link(file("hard"), file("linked"));
  for (const path of [view, "wal", "linked", "missing"]) {
    await expect(check(...await args(path, [success]))).rejects.toMatchObject(invalid);
  }
  expect(await readdir(dir)).not.toContain("missing");
});

it("does not accept ambiguous option combinations", async () => {
  const inputs = await args("complete", [success]);
  for (const tail of [["--require-terminal", "--require-terminal"], ["--retained"], ["--retained", "--require-terminal"],
    ["--allow-progress"], ["--retained", "one", "--retained", "two"]]) {
    await expect(check(...inputs, ...tail)).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("Usage:") });
  }
});

const coverage = "--require-owner-coverage";
const none = (path: string, who = owner, scope = tenant) => [path, "--expect-no-claims", scope, who];

it("detects an omitted failure even when every listed export matches exactly", async () => {
  const inputs = await args("complete", [success]);
  expect(await report(0, inputs)).not.toHaveProperty("coverage");
  const partial = await report(1, [...inputs, coverage, "--require-terminal"]);
  expect(partial).toMatchObject({ listed: 1, matched: 1, mismatchLines: [],
    coverage: { recordedClaims: 2, unlistedClaims: 1 } });
  expect(partial).not.toHaveProperty("outcomes");
});

it("counts retired source versions and supports retained progress across the full owner inventory", async () => {
  const inputs = await args("retired", [uncertain, pending], true);
  expect(await report(0, [...inputs, coverage, "--require-terminal"])).toMatchObject({
    extendedLines: [1, 2], coverage: { recordedClaims: 2, unlistedClaims: 0 },
    outcomes: { succeededLines: [2], failedLines: [1], pendingLines: [] } });
  expect((await report(1, [...await args("retired", [failed]), coverage])).coverage.unlistedClaims).toBe(1);
});

it("keeps owner coverage independent of unconfirmed observations and cancellation requests", async () => {
  const inputs = [...await args("uncertain", [success, uncertain]), coverage];
  expect(await report(0, inputs)).toMatchObject({ coverage: { recordedClaims: 2, unlistedClaims: 0 },
    outcomes: { pendingLines: [2], cancellationRequestLines: [2] } });
  expect(await report(1, [...inputs, "--require-terminal"])).toMatchObject({ outcomes: { pendingLines: [2] } });
});

it("withholds owner totals when a listed binding is missing or changed", async () => {
  for (const path of ["empty", "complete"]) {
    const result = await report(1, [...await args(path, [pending, failed]), coverage]);
    expect(result).not.toHaveProperty("coverage");
    expect(result).not.toHaveProperty("outcomes");
  }
});

it("checks an explicit no-claims expectation without counting approvals or fabricating an inventory", async () => {
  for (const path of ["empty", "approved"]) {
    expect(await report(0, none(path))).toMatchObject({ listed: 0, inventoryDigest: null, expectedNone: true,
      coverage: { recordedClaims: 0, unlistedClaims: 0 } });
  }
  const first = await report(1, none("pending"));
  expect(first.coverage).toEqual({ recordedClaims: 1, unlistedClaims: 1 });
  expect(first).not.toHaveProperty("outcomes");
});

it("isolates other owners and tenants even with the same principal or retired sources", async () => {
  expect((await report(1, none("retired"))).coverage.recordedClaims).toBe(2);
  for (const inputs of [none("retired", "google:other-owner"), none("retired", owner, "tenant-b")]) {
    expect((await report(0, inputs)).coverage).toEqual({ recordedClaims: 0, unlistedClaims: 0 });
  }
  for (const inputs of [none("withdrawn"), none("complete", "google:reader"), none("empty", owner, "missing")]) {
    await expect(check(...inputs)).rejects.toMatchObject(invalid);
  }
});

it("does not silently exclude unassignable claims from the owner denominator", async () => {
  for (const sql of [
    "DROP TRIGGER postgresql_request_no_update; UPDATE postgresql_read_requests SET source_id='missing' WHERE id='private-second'",
    "DROP TRIGGER postgresql_approval_no_update; UPDATE postgresql_read_approvals SET approved_by='google:other-owner' WHERE request_id='private-second'",
    "DROP TRIGGER postgresql_request_no_delete; DELETE FROM postgresql_read_requests WHERE id='private-second'"
  ]) {
    const path = await altered("PRAGMA foreign_keys=OFF; " + sql);
    await expect(check(...await args(path, [success]), coverage)).rejects.toMatchObject(invalid);
  }
});

it("does not certify zero claims in the presence of a surviving pending receipt", async () => {
  const path = await altered("PRAGMA foreign_keys=OFF; DROP TRIGGER postgresql_claim_no_delete; DELETE FROM postgresql_read_claims", "pending");
  await expect(check(...none(path))).rejects.toMatchObject(invalid);
});

it("rejects a lone receipt event when the claim and receipt were both lost", async () => {
  const path = await altered("PRAGMA foreign_keys=OFF; DROP TRIGGER postgresql_claim_no_delete; " +
    "DELETE FROM postgresql_read_claims; DROP TRIGGER receipt_immutable_delete; DELETE FROM evidence_receipts", "pending");
  await expect(check(...none(path))).rejects.toMatchObject(invalid);
  expect((await report(0, none(path, owner, "tenant-b"))).coverage.recordedClaims).toBe(0);
});

it("rejects observations that combine a request and intent from different claims", async () => {
  const path = await altered("DROP TRIGGER postgresql_observation_no_update; " +
    "UPDATE postgresql_read_observations SET intent_id='private-i' WHERE request_id='private-second'");
  await expect(check(...await args(path, [success]), coverage)).rejects.toMatchObject(invalid);
});

it("keeps zero claims distinct from a missing inventory or incompatible options", async () => {
  const inputs = await args("empty", [pending]);
  for (const args of [[...none("empty"), coverage], [...none("empty"), "--require-terminal"],
    [...none("empty"), "--retained", "earlier"], [...inputs, coverage, coverage], [...inputs, "--require-terminal", coverage]]) {
    await expect(check(...args)).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("Usage:") });
  }
  await expect(check("empty", ...await manifest(""), tenant, owner, coverage)).rejects.toMatchObject(invalid);
});

async function indexed(snapshot: string, ...lists: string[]) {
  const files: string[] = [], digests: string[] = [];
  for (const list of lists) {
    const name = crypto.randomUUID();
    await writeFile(file(name), list);
    files.push(name);
    digests.push(await sha256Text(list));
  }
  const index = digests.join("\r\n") + "\r\n";
  return [snapshot, ...await manifest(index), tenant, owner, "--batches", ...files];
}

it("checks 101 PostgreSQL claims under one owner denominator and maps the last mismatch", async () => {
  const path = file("batch-live.db");
  initializePostgresLocalFixture(path);
  const store = openPostgresSqliteControl(path), db = store.db;
  const reader = pgAccess(db), operator = pgAccess(db, "owner");
  const rows: string[] = [];
  let earlier: Bundle;
  try {
    await seedPostgresControl(db, undefined, 101);
    await publishPostgresFixture(db);
    for (let n = 1; n <= 101; n++) {
      const request = "private-request-" + n, intent = "private-intent-" + n;
      await approvePostgresFixture(db, request);
      const { row } = await preparePostgresDispatch(reader, request);
      expect(await claimPostgresRead(reader, row, intent)).toBe(true);
      if (n < 101) expect(await observePostgresRead(reader, request, intent, "succeeded")).toBe(true);
      rows.push(exportRow(await exportPostgresEvidence(operator, request)));
    }
    earlier = await exportPostgresEvidence(operator, "private-request-101");
    expect(await observePostgresRead(reader, "private-request-101", "private-intent-101", "succeeded")).toBe(true);
    rows[100] = exportRow(await exportPostgresEvidence(operator, "private-request-101"));
  } finally { store.close(); }
  const copy = "batch.db";
  const native = new DatabaseSync(path);
  try { native.prepare("VACUUM INTO ?").run(file(copy)); } finally { native.close(); }
  const before = await readFile(file(copy));
  const first = rows.slice(0, 100).join("\n") + "\n";
  const inputs = await indexed(copy, first, rows[100]);
  const full = await report(0, [...inputs, coverage, "--require-terminal"]);
  expect(full).toMatchObject({ inventoryDigest: await sha256Text(await readFile(file(inputs[2]), "utf8")),
    listed: 101, matched: 101, coverage: { recordedClaims: 101, unlistedClaims: 0 },
    batches: [{ firstLine: 1, listed: 100, mismatchLines: [] }, { firstLine: 101, listed: 1, mismatchLines: [] }] });
  expect(full.outcomes.succeededLines).toEqual(Array.from({ length: 101 }, (_, i) => i + 1));
  const partial = await report(1, [...await indexed(copy, first), coverage]);
  expect(partial.coverage).toEqual({ recordedClaims: 101, unlistedClaims: 1 });
  expect(partial).not.toHaveProperty("outcomes");
  const stale = await report(1, [...await indexed(copy, first, exportRow(earlier)), coverage]);
  expect(stale).toMatchObject({ matched: 100, mismatchLines: [101],
    batches: [{ mismatchLines: [] }, { firstLine: 101, mismatchLines: [1] }] });
  expect(stale).not.toHaveProperty("coverage");
  expect(stale).not.toHaveProperty("outcomes");
  expect((await readFile(file(copy))).equals(before)).toBe(true);
}, 90000);

it("numbers retained exports globally and checks pending progress across batches", async () => {
  const inputs = await indexed("retired", exportRow(uncertain), exportRow(pending));
  const retained = (await args("retired", [uncertain, pending], true)).slice(5);
  const flags = [...inputs, ...retained, coverage, "--require-terminal"];
  expect(await report(0, flags)).toMatchObject({ matched: 2, extendedLines: [1, 2],
    coverage: { recordedClaims: 2, unlistedClaims: 0 },
    outcomes: { failedLines: [1], succeededLines: [2], cancellationRequestLines: [1] } });
  await writeFile(join(file(retained[1]), "2.json"), uncertain.json);
  await expect(check(...flags)).rejects.toMatchObject(invalid);
});

it("checks a missing last retained export even after another batch failed to match", async () => {
  const inputs = await indexed("empty", exportRow(success), exportRow(failed));
  const retained = (await args("empty", [success, failed], true)).slice(5);
  const flags = [...inputs, ...retained, coverage];
  expect((await report(1, flags)).mismatchLines).toEqual([1, 2]);
  await rm(join(file(retained[1]), "2.json"));
  await expect(check(...flags)).rejects.toMatchObject(invalid);
});

it("does not let a batch boundary turn an unconfirmed request into a terminal outcome", async () => {
  const inputs = await indexed("uncertain", exportRow(success), exportRow(uncertain));
  const result = await report(1, [...inputs, coverage, "--require-terminal"]);
  expect(result).toMatchObject({ matched: 2, coverage: { unlistedClaims: 0 },
    outcomes: { succeededLines: [1], pendingLines: [2], cancellationRequestLines: [2] } });
  for (const name of inputs.slice(6)) expect(JSON.stringify(result)).not.toContain(name);
  expect(await report(0, await args("complete", [success]))).not.toHaveProperty("batches");
});

it("rejects repeated PostgreSQL request, intent and digest bindings across valid batch pins", async () => {
  const first = exportRow(success);
  for (const last of [first, JSON.stringify(["private-first", "private-j", failed.digest]),
    JSON.stringify(["private-second", "private-i", failed.digest]),
    JSON.stringify(["private-second", "private-j", success.digest])]) {
    await expect(check(...await indexed("complete", first, last))).rejects.toMatchObject(invalid);
  }
});

it("binds the exact index, batch order, file count and final bytes before reporting", async () => {
  const inputs = await indexed("complete", exportRow(success), exportRow(failed));
  const prefix = inputs.slice(0, 6), [one, two] = inputs.slice(6);
  for (const files of [[two, one], [one], [one, two, one], [one, one], [one, "absent"]]) {
    await expect(check(...prefix, ...files)).rejects.toMatchObject(invalid);
  }
  await writeFile(file(two), exportRow(failed) + "\n");
  await expect(check(...inputs)).rejects.toMatchObject(invalid);
  await writeFile(file(two), exportRow(failed));
  await writeFile(file(inputs[2]), (await readFile(file(inputs[2]), "utf8")).replaceAll("\r", ""));
  await expect(check(...inputs)).rejects.toMatchObject(invalid);
});

it("bounds each PostgreSQL batch and the complete index without accepting empty lists", async () => {
  const rows = Array.from({ length: 1000 }, (_, i) =>
    JSON.stringify(["r" + i, "i" + i, "sha256:" + i.toString(16).padStart(64, "0")]));
  const largest = await indexed("empty", ...Array.from({ length: 10 }, (_, i) =>
    rows.slice(i * 100, (i + 1) * 100).join("\n")));
  const missing = await report(1, largest);
  expect(missing).toMatchObject({ listed: 1000, matched: 0 });
  expect(missing.batches[9]).toMatchObject({ firstLine: 901, listed: 100 });
  for (const lists of [rows.slice(0, 11), [rows.slice(0, 101).join("\n")], [rows[0], ""], [rows[0], rows[1].padEnd(65537)]]) {
    await expect(check(...await indexed("empty", ...lists))).rejects.toMatchObject(invalid);
  }
});

it("refuses non-digest indexes, stale top-level pins and mixed PostgreSQL list modes", async () => {
  const inputs = await indexed("complete", exportRow(success), exportRow(failed));
  const options = inputs.slice(5);
  for (const index of ["one.jsonl\ntwo.jsonl", "\n", "x".repeat(1025), success.digest + "\n\n" + failed.digest]) {
    await expect(check("complete", ...await manifest(index), tenant, owner, ...options)).rejects.toMatchObject(invalid);
  }
  await writeFile(file(inputs[1]), success.digest);
  await expect(check(...inputs)).rejects.toMatchObject(invalid);
  for (const values of [[...inputs.slice(0, 6)], [...inputs, ...options], [...none("empty"), ...options],
    [...inputs.slice(0, 5), "--earlier-batches", "file"], [...inputs, coverage, ...options]]) {
    await expect(check(...values)).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("Usage:") });
  }
});
