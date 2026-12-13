import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { D1Database } from "../lib/d1";
import { approveSemanticRevision, promoteSemanticRevision, proposeSemanticRevision,
  recordSemanticValidation, withdrawSemanticApproval } from "../lib/semantic-candidate-storage";
import { jobSqlite } from "./fixtures/job-sqlite";
import metric from "./fixtures/revenue-metric.json";

const publication = { revisionId: "rev", approvalId: "dec", releaseId: "new" };
const withdrawal = { revisionId: "rev", approvalId: "dec", reason: "fixture:correction" };
let dir: string, migrations: string[], mf: Miniflare, db: D1Database;
const owner = () => ({ db, tenantId: "t", principalId: "owner" });
const publish = () => promoteSemanticRevision(owner(), publication);
const withdraw = () => withdrawSemanticApproval(owner(), withdrawal);

async function openStore() {
  mf = new Miniflare({ host: "127.0.0.1", port: 0, modules: true, d1Persist: dir,
    d1Databases: { DB: "promotion" }, script: "export default {fetch(){return new Response()}}" });
  db = await mf.getD1Database("DB") as unknown as D1Database;
}

async function snapshot() {
  return db.prepare(`SELECT
    (SELECT release_id FROM semantic_release_promotions WHERE approval_id='dec') AS published,
    (SELECT count(*) FROM semantic_releases) AS releases,
    (SELECT count(*) FROM control_object_events WHERE object_kind='release') AS publishedEvents,
    (SELECT reason FROM semantic_approval_withdrawals WHERE approval_id='dec') AS reason,
    (SELECT count(*) FROM control_object_events WHERE object_kind='semantic_approval_withdrawal') AS withdrawnEvents`).first();
}

describe("semantic decisions across native D1 restarts", { timeout: 30000 }, () => {
  beforeAll(async () => { migrations = await jobSqlite(":memory:", "migration-statements"); });
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odap-decision-"));
    await openStore();
    await db.batch!([...migrations,
      "INSERT INTO control_tenants VALUES ('t','Tenant')",
      "INSERT INTO control_memberships VALUES ('t','owner','owner',1)",
      "INSERT INTO semantic_source_heads VALUES ('t','orders','demo-project','analytics','orders','s1')"
    ].map(q => db.prepare(q)));
    const { definitionDigest } = await proposeSemanticRevision(owner(), { revisionId: "rev", ownerId: "owner",
      provenanceRef: "fixture:catalog", definitionJson: JSON.stringify(metric) });
    await recordSemanticValidation(owner(), "rev", definitionDigest, "fixture:review");
    await approveSemanticRevision(owner(), { ...publication, reviewedDigest: definitionDigest, evidenceRef: "fixture:review" });
  }, 30000);
  afterEach(async () => {
    await mf?.dispose();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("rechecks a changed source after restart without consuming the approval", async () => {
    await db.prepare("UPDATE semantic_source_heads SET source_revision='s2' WHERE tenant_id='t'").run();
    await mf.dispose();
    await openStore();
    await expect(publish()).rejects.toThrow("semantic promotion unavailable");
    expect(await snapshot()).toEqual({ published: null, releases: 0, publishedEvents: 0, reason: null, withdrawnEvents: 0 });
    await expect(withdraw()).resolves.toMatchObject({ status: "withdrawn" });
  });

  it.each(["publish", "withdraw", "race"])("persists only the winning decision and audit event: %s", async mode => {
    // Force each order as well as racing: the scheduler need not produce both winners.
    if (mode === "publish") await expect(publish()).resolves.toEqual({ releaseId: "new" });
    const result = mode === "race" ? await Promise.allSettled([publish(), withdraw()] as const) : null;
    const response = result?.[1];
    if (response?.status === "rejected") throw response.reason;
    const decision = response ? response.value : await withdraw();
    const published = decision.status === "already_promoted";
    if (mode !== "race") expect(published).toBe(mode === "publish");
    if (result) expect(result[0].status).toBe(published ? "fulfilled" : "rejected");
    if (published) expect(decision).toEqual({ status: "already_promoted", releaseId: "new" });
    else expect(decision.status).toBe("withdrawn");
    const expected = published
      ? { published: "new", releases: 1, publishedEvents: 1, reason: null, withdrawnEvents: 0 }
      : { published: null, releases: 0, publishedEvents: 0, reason: withdrawal.reason, withdrawnEvents: 1 };
    expect(await snapshot()).toEqual(expected);
    await mf.dispose();
    await openStore();
    expect(await snapshot()).toEqual(expected);
    await expect(promoteSemanticRevision(owner(), { ...publication, releaseId: "retry" })).rejects.toThrow();
    await expect(withdrawSemanticApproval(owner(), { ...withdrawal, reason: "replacement" })).resolves.toEqual(
      decision.status === "withdrawn" ? { status: "already_withdrawn", withdrawnAt: decision.withdrawnAt } : decision);
    expect(await snapshot()).toEqual(expected);
  });
});
