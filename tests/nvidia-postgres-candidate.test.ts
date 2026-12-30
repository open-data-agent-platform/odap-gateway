import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { decideNvidiaPostgresCandidate as decide, inspectNvidiaPostgresCandidate as inspect,
  previewNvidiaPostgresCandidate as preview, proposeNvidiaPostgresCandidate as propose } from "../integrations/nvidia/postgres-candidate";
import { openNvidiaPostgresControl, openSemanticPostgresControl } from "../integrations/postgresql/sqlite-control";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { NVIDIA_IMPORT_COMMIT, NVIDIA_REVIEW_IMPORT_COMMIT } from "../lib/nvidia-semantic-import";
import { approvePostgresRevision, validatePostgresRevision } from "../lib/postgresql-control";
import { cardMetric, cardWorkspace } from "./fixtures/monthly-cards";
import { pgAccess, pgRun } from "./fixtures/postgresql-control";
import { initializeSemanticFixture } from "./fixtures/postgresql-local-store";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const attribute = { id: "activity", name: "Monthly activity", expression: "COUNT(*)",
  sql: "SELECT COUNT(*) FROM synthetic_source", certified: true, review_status: "current", owner_id: "upstream" };
const source = JSON.stringify({ data: attribute });
const revisionId = "nvidia-activity", evidenceRef = "synthetic:review-v1", approvalId = "nvidia-approval";
const definition = cardMetric("active").definition;
const mapping = { upstreamCommit: NVIDIA_REVIEW_IMPORT_COMMIT, sourceInstance: "synthetic", attributeId: attribute.id,
  capturedAt: "2026-12-17T12:50:00.000Z", tenantId: "T1", revisionId, ownerId: "google:active-owner", definition };
const json = JSON.stringify(mapping);

async function setup(file: string) {
  initializeSemanticFixture(file);
  const native = new DatabaseSync(file);
  try { native.exec(readFileSync("integrations/nvidia/postgres-review.sql", "utf8")); }
  finally { native.close(); }
  const store = openNvidiaPostgresControl(file);
  try {
    const { db } = store;
    const { active, issued } = await cardWorkspace(db);
    const reviewer = pgAccess(db, "reviewer", "T1");
    const candidateDigest = await sha256Text(canonicalControlJson({ profile: "nvidia-postgres-v1",
      sourceDigest: await sha256Text(source), mapping }));
    const definitionDigest = await sha256Text(canonicalControlJson(definition));
    const identity = { revisionId, candidateDigest, definitionDigest, evidenceRef };
    const approve = { ...identity, decision: "approved" as const, approvalId };
    const reject = { ...identity, decision: "rejected" as const, reason: "mapping-mismatch" as const };
    const validation = { revisionId, reviewedDigest: definitionDigest, evidenceRef };
    return { store, db, reviewer, active, issued, owner: active.owner, candidateDigest, approve, reject, validation,
      submit: () => propose(reviewer, source, json, candidateDigest),
      status: () => inspect(active.owner, revisionId, candidateDigest) };
  } catch (error) { store.close(); throw error; }
}

async function isolated(run: (context: Awaited<ReturnType<typeof setup>>, file: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "odap-candidate-"));
  try {
    const file = join(dir, "fresh.db"), context = await setup(file);
    try { await run(context, file); } finally { context.store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

it("records opposite owner decisions for the same certified input in separate stores, without granting a read", async () => {
  const pins = new Set<string>();
  for (const outcome of ["rejected", "approved"]) {
    await isolated(async ({ db, owner, reviewer, submit, status, approve, reject, validation, candidateDigest, store }, file) => {
      const staged = await submit();
      pins.add(staged.candidateDigest);
      expect(staged).toMatchObject({ decision: "pending", authorizationGranted: false, definitionDigest: approve.definitionDigest });
      expect(await status()).toMatchObject({ decision: "pending", approvalId: null });
      expect(JSON.stringify(staged)).not.toContain("synthetic_source");
      await validatePostgresRevision(owner, validation);
      const generic = () => approvePostgresRevision(owner, { ...validation, approvalId });
      await expect(generic()).rejects.toThrow();
      const result = await decide(owner, outcome === "approved" ? approve : reject);
      expect(result).toMatchObject({ decision: outcome, authorizationGranted: false });
      expect(await inspect(reviewer, revisionId, candidateDigest)).toEqual(result);
      await expect(decide(owner, reject)).rejects.toThrow();
      await expect(decide(owner, approve)).rejects.toThrow();
      await expect(generic()).rejects.toThrow();
      await expect(pgRun(db, "UPDATE pg_nvidia_reviews SET evidence_ref='changed'")).rejects.toThrow();
      await expect(pgRun(db, "DELETE FROM pg_nvidia_reviews")).rejects.toThrow();
      expect(await db.prepare(`SELECT
        (SELECT count(*) FROM semantic_candidate_approvals WHERE revision_id=?) AS approvals,
        (SELECT count(*) FROM semantic_release_promotions WHERE revision_id=?) AS promotions,
        (SELECT count(*) FROM postgresql_read_requests) AS requests,
        (SELECT count(*) FROM approval_contracts) AS contracts,
        (SELECT count(*) FROM postgresql_read_claims) AS claims`).bind(revisionId, revisionId).first())
        .toEqual({ approvals: Number(outcome === "approved"), promotions: 0, requests: 0, contracts: 0, claims: 0 });
      store.close();
      const reopened = openNvidiaPostgresControl(file);
      try { expect(await inspect({ ...owner, db: reopened.db }, revisionId, candidateDigest)).toEqual(result); }
      finally { reopened.close(); }
    });
  }
  expect(pins.size).toBe(1);
});

it("requires current resource ownership, the reviewed pin and matching validation; collisions leave no decision", () =>
  isolated(async ({ db, owner, active, issued, reviewer, submit, status, approve, reject, validation, candidateDigest }) => {
    await expect(propose(owner, source, json, candidateDigest)).rejects.toThrow();
    await expect(propose(active.reader, source, json, candidateDigest)).rejects.toThrow();
    await submit();
    await expect(decide(owner, approve)).rejects.toThrow();
    await validatePostgresRevision(owner, validation);
    for (const other of [issued.owner, active.reader, { ...owner, tenantId: "T2" }]) {
      await expect(inspect(other, revisionId, candidateDigest)).rejects.toThrow();
      await expect(decide(other, approve)).rejects.toThrow();
      await expect(decide(other, reject)).rejects.toThrow();
    }
    await expect(decide(reviewer, reject)).rejects.toThrow();
    await expect(decide(owner, { ...approve, candidateDigest: approve.definitionDigest })).rejects.toThrow();
    await expect(decide(owner, { ...reject, definitionDigest: candidateDigest })).rejects.toThrow();
    await expect(decide(owner, { ...approve, evidenceRef: "other" })).rejects.toThrow();
    await expect(decide(owner, { ...approve, approvalId: "active-approval" })).rejects.toThrow();
    expect(await status()).toMatchObject({ decision: "pending" });
    await pgRun(db, "UPDATE control_memberships SET active=0 WHERE tenant_id='T1' AND principal_id=?", [owner.principalId]);
    await expect(decide(owner, approve)).rejects.toThrow();
    expect(await inspect(reviewer, revisionId, candidateDigest)).toMatchObject({ decision: "pending" });
  }));

it("rejects before validation and cannot subsequently validate or replace the disposition", () =>
  isolated(async ({ owner, submit, reject, validation, status }) => {
    await submit();
    await decide(owner, reject);
    await expect(validatePostgresRevision(owner, validation)).rejects.toThrow();
    await expect(submit()).rejects.toThrow();
    expect(await status()).toMatchObject({ decision: "rejected", reason: "mapping-mismatch", approvalId: null });
  }));

it("allows only one terminal decision across two connections", () =>
  isolated(async ({ owner, submit, approve, reject, validation, status }, file) => {
    await submit();
    await validatePostgresRevision(owner, validation);
    const other = openNvidiaPostgresControl(file);
    try {
      const results = await Promise.allSettled([decide(owner, approve), decide({ ...owner, db: other.db }, reject)]);
      const successes = results.flatMap(r => r.status === "fulfilled" ? [r.value] : []);
      expect(successes).toEqual([await status()]);
    } finally { other.close(); }
  }));

it("binds both source bytes and the explicit operator mapping, including resource and source instance", () =>
  isolated(async ({ reviewer, submit, candidateDigest }) => {
    await expect(propose(reviewer, source + " ", json, candidateDigest)).rejects.toThrow();
    await expect(propose(reviewer, source, JSON.stringify({ ...mapping, sourceInstance: "unrelated" }), candidateDigest))
      .rejects.toThrow();
    for (const changed of [{ ...mapping, ownerId: "google:issued-owner" },
      { ...mapping, definition: { ...definition, table: { ...definition.table, name: "other" } } }]) {
      const proposed = JSON.stringify(changed);
      const pin = await preview(source, proposed);
      await expect(propose(reviewer, source, proposed, pin.candidateDigest)).rejects.toThrow();
    }
    expect(await submit()).toMatchObject({ decision: "pending" });
  }));

it("fails closed for ambiguous JSON, incompatible metadata, mismatched identifiers or non-count mappings", async () => {
  const incompatible = { ...attribute, certified: false, review_status: "incompatible" };
  for (const invalid of [source.replace('"data":', '"data":{},"data":'),
    JSON.stringify({ data: incompatible }), JSON.stringify({ data: { ...attribute, certified: false } })]) {
    await expect(preview(invalid, json)).rejects.toThrow();
  }
  for (const invalid of [json.replace('"tenantId":', '"tenantId":"another","tenantId":'),
    json.replace("COUNT_ROWS", "SUM"), JSON.stringify({ ...mapping, attributeId: "other" }),
    JSON.stringify({ ...mapping, upstreamCommit: "latest" })]) {
    await expect(preview(source, invalid)).rejects.toThrow();
  }
  const legacy = JSON.stringify({ data: { ...attribute, review_status: undefined } });
  for (const result of [await preview(legacy, JSON.stringify({ ...mapping, upstreamCommit: NVIDIA_IMPORT_COMMIT })),
    await preview(JSON.stringify({ data: { ...incompatible, review_status: "pending" } }), json)]) {
    expect(result).toMatchObject({ sourceAuthenticated: false, authorizationGranted: false });
  }
});

it("does not approve a withdrawn source even after validation", () =>
  isolated(async ({ db, owner, submit, validation, approve, status }) => {
    await submit();
    await validatePostgresRevision(owner, validation);
    await pgRun(db, "UPDATE postgresql_source_heads SET active=0 WHERE tenant_id='T1' AND target='card_month'");
    await expect(decide(owner, approve)).rejects.toThrow();
    expect(await status()).toMatchObject({ decision: "pending" });
  }));

it("does not silently upgrade ordinary semantic stores or substitute the wrong schema", () =>
  isolated(async ({ candidateDigest }, file) => {
    expect(() => openSemanticPostgresControl(file)).toThrow();
    const ordinary = file + ".ordinary";
    initializeSemanticFixture(ordinary);
    expect(() => openNvidiaPostgresControl(ordinary)).toThrow();
    const previous = openSemanticPostgresControl(ordinary);
    try {
      await cardWorkspace(previous.db);
      await expect(propose(pgAccess(previous.db, "reviewer", "T1"), source, json, candidateDigest)).rejects.toThrow();
    } finally { previous.close(); }
  }));
