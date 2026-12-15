import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { exportCancellationEvidence } from "../lib/cancellation-evidence-export";
import { requestDelegatedCancellation } from "../lib/delegated-cancellation";
import { exportPostgresDenialEvidence } from "../lib/postgresql-denial-evidence-export";
import { recordPostgresMissingRelease } from "../lib/postgresql-preapproval-denial";
import { recordMissingReleaseDenial } from "../lib/preapproval-denial";
import { installedDelegationFixture } from "./fixtures/delegation";
import { pgAccess, pgAction, pgRun, seedPostgresControl } from "./fixtures/postgresql-control";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

const exec = promisify(execFile);
const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
let directory: string, first: string, second: string;
const file = (name: string) => join(directory, name);
const pins = (name = "both") => ["--postgresql-denial-pins", file(name)];

async function compare(left: string, right: string, code: number, flags = pins(), tenant = "tenant-a", tool = "denials") {
  const result = await exec(python, ["-B", "scripts/check-restore-" + tool + ".py", "--tenant", tenant,
    "--restored", file(left), "--reference", file(right), ...flags]).then(r => ({ ...r, code: 0 }),
    (e: {code: number; stdout: string; stderr: string}) => e);
  expect(result.code).toBe(code);
  if (code === 2 && tool === "denials") {
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe("No comparison: unusable snapshots, tenant or denial history.");
    return;
  }
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toMatch(/tenant-a|tenant-b|google:|pg-missing-|sha256:|private-filter|denied_preapproval_/);
  expect(result.stdout).not.toContain(directory);
  return JSON.parse(result.stdout);
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "gateway-denial-pins-"));
  const path = file("live.db");
  initializePostgresLocalFixture(path);
  const store = openPostgresSqliteControl(path);
  const backup = (name: string) => {
    const db = new DatabaseSync(path);
    try { db.prepare("VACUUM INTO ?").run(file(name)); } finally { db.close(); }
  };
  try {
    await seedPostgresControl(store.db);
    const deny = async (release: string, principal = "reader") => {
      const receipt = await recordPostgresMissingRelease(pgAccess(store.db, principal), release,
        { ...pgAction, parameters: { filter: "private-filter" } });
      return (await exportPostgresDenialEvidence(pgAccess(store.db, "owner"), receipt.intentId)).digest;
    };
    backup("empty");
    first = await deny("release-one");
    backup("one");
    const principal = "reader-\u6d4b\u8bd5-\u{1f310}";
    await pgRun(store.db, "INSERT INTO control_memberships VALUES('tenant-a',?,'reader',1)", ["google:" + principal]);
    second = await deny("release-two", principal);
    backup("two");
    await pgRun(store.db, "UPDATE control_memberships SET active=0 WHERE role='reader'");
    backup("withdrawn");
    await writeFile(file("both"), second + "\r\n" + first + "\r\n");
    await writeFile(file("first"), first);
    await writeFile(file("bad"), first + "\n" + first);
    await writeFile(file("absent"), "sha256:" + "a".repeat(64));
    await copyFile(file("empty"), file("stale"));
    await copyFile(file("two"), file("copy"));
  } finally { store.close(); }
});
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

it("matches retained PostgreSQL export pins across reader withdrawal without changing snapshots", async () => {
  const before = await readFile(file("two"));
  const report = await compare("two", "withdrawn", 0);
  expect(report).toEqual({ denialComparison: "equal", restoredOnly: 0, referenceOnly: 0, changed: 0,
    servingAuthorized: false, retainedPins: { expected: 2, missingFromRestored: 0, missingFromReference: 0,
      missingFromBoth: 0, allPresent: true } });
  expect(await readFile(file("two"))).toEqual(before);
  expect((await compare("copy", "two", 0, pins("first"))).retainedPins.expected).toBe(1);
});

it("detects shared refusal loss even when both inventories are equal", async () => {
  expect(await compare("empty", "stale", 0, [])).not.toHaveProperty("retainedPins");
  expect(await compare("empty", "stale", 1)).toMatchObject({ denialComparison: "equal",
    retainedPins: { missingFromRestored: 2, missingFromReference: 2, missingFromBoth: 2, allPresent: false } });
  expect((await compare("two", "copy", 1, pins(), "tenant-b")).retainedPins.missingFromBoth).toBe(2);
});

it("reports one-sided losses separately from inventory changes and pin subsets", async () => {
  expect(await compare("one", "two", 1)).toMatchObject({ referenceOnly: 1, restoredOnly: 0,
    retainedPins: { missingFromRestored: 1, missingFromReference: 0, missingFromBoth: 0, allPresent: false } });
  expect((await compare("two", "one", 1)).retainedPins.missingFromReference).toBe(1);
  expect(await compare("one", "two", 1, pins("first"))).toMatchObject({ denialComparison: "different",
    retainedPins: { allPresent: true } });
});

async function altered(sql: string) {
  const name = crypto.randomUUID();
  await copyFile(file("two"), file(name));
  const db = new DatabaseSync(file(name));
  try { db.exec(sql); } finally { db.close(); }
  return name;
}

it("does not match shared replacement of a refusal's action or another engine's decision", async () => {
  for (const field of ["action_digest='sha256:" + "b".repeat(64) + "'", "agent_id='other-session'"]) {
    const name = await altered("DROP TRIGGER missing_release_denial_no_update; UPDATE missing_release_denials SET " +
      field + " WHERE requested_release='release-one'");
    await copyFile(file(name), file(name + ".copy"));
    expect(await compare(name, name + ".copy", 1)).toMatchObject({ denialComparison: "equal",
      retainedPins: { missingFromBoth: 1, allPresent: false } });
  }
});

it("compares non-PostgreSQL denials without requiring an extra PostgreSQL pin", async () => {
  const path = file("mixed");
  await copyFile(file("two"), path);
  const store = openPostgresSqliteControl(path);
  try {
    const { target, metricId, parameters } = pgAction;
    await recordMissingReleaseDenial(pgAccess(store.db), "other", "different", "missing", { target, metricId, parameters });
    const db = new DatabaseSync(path);
    try { db.prepare("VACUUM INTO ?").run(file("mixed-copy")); } finally { db.close(); }
  } finally { store.close(); }
  expect(await compare("two", "mixed-copy", 1)).toMatchObject({ referenceOnly: 1, retainedPins: { allPresent: true } });
});

it("refuses to attest inconsistent creation clocks, orphan events or a conflicting admitted intent", async () => {
  const clocks = await altered("DROP TRIGGER receipt_immutable_update; DROP TRIGGER control_event_no_update;" +
    "UPDATE evidence_receipts SET created_at='2021-01-01T00:00:00.000Z'; UPDATE control_object_events SET recorded_at='2021-01-01T00:00:00.000Z'");
  const orphan = await altered("DROP TRIGGER control_event_no_delete; DELETE FROM control_object_events");
  const admitted = await altered("ALTER TABLE execution_intents RENAME TO old_intents;" +
    "CREATE TABLE execution_intents AS SELECT tenant_id,attempt_id AS id FROM missing_release_denials");
  for (const path of [clocks, orphan, admitted]) await compare(path, "two", 2);
});

it("rejects missing, repeated, malformed, oversized and empty pin lists without a partial report", async () => {
  for (const data of ["", "\n", first + "\n\n", first.toUpperCase(), first + " ", first.slice(1), "x".repeat(730001)]) {
    await writeFile(file("invalid"), data);
    await compare("two", "copy", 2, pins("invalid"));
  }
  for (const args of [pins("bad"), pins("missing"), [...pins(), ...pins("first")]]) await compare("two", "copy", 2, args);
});

it("propagates retained denial and cancellation gaps through the Gateway summary", async () => {
  const gateway = (flags: string[], code: number) => compare("two", "copy", code, flags, "tenant-a", "gateway");
  const ok = await gateway([...pins(), "--include-postgresql"], 0);
  expect(ok).toMatchObject({ complete: true, servingAuthorized: false, checks: { denials: "equal", postgresql: "equal" },
    retainedPins: { denials: "present" } });
  const gap = await gateway([...pins("absent"), "--request-pins", file("absent")], 1);
  expect(gap).toMatchObject({ complete: true, checks: { denials: "equal", cancellations: "equal" },
    retainedPins: { denials: "missing", cancellations: "missing" } });
  const bad = await gateway([...pins("bad"), "--request-pins", file("absent")], 2);
  expect(bad).toMatchObject({ complete: false, checks: { denials: "unavailable", cancellations: "equal" },
    retainedPins: { denials: "unavailable", cancellations: "missing" } });
}, 60000);

it("keeps the two pin checks independent and does not infer them from the engine flag", async () => {
  const summary = (flags: string[], code: number) => compare("two", "copy", code, flags, "tenant-a", "gateway");
  const plain = await summary(["--include-postgresql"], 0);
  expect(plain).not.toHaveProperty("retainedPins");
  const partial = await summary([...pins(), "--request-pins", file("absent")], 1);
  expect(partial.retainedPins).toEqual({ denials: "present", cancellations: "missing" });
  expect(partial.checks).not.toHaveProperty("postgresql");
  const repeated = await summary([...pins(), ...pins("first")], 2);
  expect(repeated.retainedPins).toEqual({ denials: "unavailable" });
}, 60000);

it("matches both retained profiles in one migrated tenant after a lost submission acknowledgement", async () => {
  const path = file("combined-live");
  initializePostgresLocalFixture(path);
  const store = openPostgresSqliteControl(path);
  try {
    const fixture = await installedDelegationFixture(store.db);
    const { intentId } = await fixture.seedAmbiguousDelegation(async () => {});
    const owner = pgAccess(store.db, "operator", "t");
    const audience = fixture.env.ODAP_DELEGATION_AUDIENCE;
    await requestDelegatedCancellation(owner, audience, intentId);
    const cancellation = await exportCancellationEvidence(owner, audience, intentId);
    if (!cancellation) throw new Error("Missing request");
    const receipt = await recordPostgresMissingRelease(pgAccess(store.db, "reader", "t"), "absent", pgAction);
    const denial = await exportPostgresDenialEvidence(owner, receipt.intentId);
    await writeFile(file("requests"), cancellation.digest);
    await writeFile(file("refusals"), denial.digest);
    const db = new DatabaseSync(path);
    try { db.prepare("VACUUM INTO ?").run(file("combined")); } finally { db.close(); }
  } finally { store.close(); }
  await copyFile(file("combined"), file("combined-copy"));
  const result = await compare("combined", "combined-copy", 0,
    [...pins("refusals"), "--request-pins", file("requests"), "--include-audit", "--include-postgresql"], "t", "gateway");
  expect(result).toMatchObject({ complete: true, retryAuthorized: false, executionAuthorized: false,
    checks: { denials: "equal", cancellations: "equal", audit: "equal", postgresql: "equal" },
    retainedPins: { denials: "present", cancellations: "present" } });
}, 30000);
