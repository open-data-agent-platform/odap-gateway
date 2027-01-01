import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "pg";
import { expect } from "vitest";
import { proposeDbtPostgresCandidate, reconcileDbtPostgresDeployment } from "../../integrations/dbt/postgres-candidate";
import { summarizeImpact } from "../../integrations/dbt/postgres-impact";
import type { PostgresHostConfig } from "../../integrations/postgresql";
import { postgresConnectionDigest } from "../../integrations/postgresql/control";
import { deploymentImpact, observeDeployment } from "../../integrations/postgresql/deployment";
import { exportSemanticRefusalPacket, verifySemanticRefusalPacket } from "../../integrations/postgresql/semantic-review-packet";
import { openSemanticPostgresControl } from "../../integrations/postgresql/sqlite-control";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { approvePostgresRevision, inspectPostgresRead, promotePostgresRevision,
  validatePostgresRevision } from "../../lib/postgresql-control";
import { cardReviews, impactContext, originalManifestDigest, pair, revisedMapping } from "../cards-dbt/fixture";
import { cardMetric, cardWorkspace } from "../fixtures/monthly-cards";
import { pgAccess, pgRun } from "../fixtures/postgresql-control";
import { initializeSemanticFixture } from "../fixtures/postgresql-local-store";
import { prepareRead, review } from "./semantic-cases";

// The upstream publisher materializes a stored flag. The reader never evaluates
// thresholds, executes dbt code or sees transaction totals in its result.
export async function deploy(admin: Client, minimum: 1 | 3) {
  await admin.query(`ALTER TABLE metrics.card_month DROP COLUMN is_active,
    ADD COLUMN is_active boolean GENERATED ALWAYS AS (successful_txn_count >= ${minimum}) STORED NOT NULL`);
}

// Construct the expected digest from the reviewed schema, not from the live query.
async function reviewedDeployment(minimum: 1 | 3 | "issued") {
  const col = (name: string, oid: number, key: number | null, expression: string | null = null) =>
    ({ name, oid, key, required: true, generated: expression ? "s" : "", expression });
  const columns = [col("tenant_id", 25, 1), col("report_month", 1082, 2), col("card_id", 25, 3)];
  if (minimum === "issued") columns.push(col("is_success", 16, null));
  else columns.push(col("successful_txn_count", 23, null), col("is_active", 16, null, "(successful_txn_count >= " + minimum + ")"));
  const { source } = cardMetric(minimum === "issued" ? "issued" : "active");
  return sha256Text(canonicalControlJson({ source, columns }));
}

export async function deploymentCases(admin: Client, config: PostgresHostConfig,
  counts: () => Promise<number>, directory: string) {
  expect(pair).toMatch(/^cards-dbt-[a-z0-9_-]+$/);
  const read = (v: string) => readFile(join(".tmp", pair, v, "target", "manifest.json"), "utf8");
  const before = await read("v1"), proposed = await read("v2");
  const { activity, issuance } = cardReviews(originalManifestDigest);
  const path = join(directory, "deployment.db");
  initializeSemanticFixture(path);
  const store = openSemanticPostgresControl(path), db = store.db;
  try {
    const { active, issued } = await cardWorkspace(db, 10, await postgresConnectionDigest("T1", config));
    const { owner } = active;
    const snapshot = async (line: typeof active, minimum: 1 | 3 | "issued") => {
      const expected = await reviewedDeployment(minimum);
      const observed = await observeDeployment(line.owner, line.sourceId, admin);
      expect(observed.deployment).toBe(expected);
      return expected;
    };
    const checkpoints: { step: string; claims: number; aggregates: number }[] = [];
    const check = async (step: string, n: number) => {
      const claims = await db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first<number>("n");
      expect(claims, step).toBe(n);
      await expect.poll(counts, { timeout: 3000 }).toBe(n);
      const aggregates = await counts();
      expect(aggregates, step).toBe(n);
      checkpoints.push({ step, claims: claims!, aggregates });
    };
    const denied = async (id: string, stage: "preflight" | "claim", reason: string) => {
      expect(await db.prepare(`SELECT stage,reason,intent_id FROM pg_semantic_decisions
        WHERE tenant_id='T1' AND request_id=? ORDER BY id DESC LIMIT 1`).bind(id).first())
        .toEqual({ stage, reason, intent_id: null });
      expect(await inspectPostgresRead(owner, id)).toMatchObject({ intent_id: null, contractState: "authorized" });
      const packet = await exportSemanticRefusalPacket(owner, id);
      expect(await verifySemanticRefusalPacket(packet.json, packet.digest)).toMatchObject({
        consistent: true, stage, reason, claim: "absent-at-snapshot", dispatch: "unknown", providerVerified: false,
      });
    };
    await deploy(admin, 1);
    await expect(observeDeployment(active.reader, active.sourceId, admin)).rejects.toThrow();
    const oldTerms = await review(active, await snapshot(active, 1));
    const independent = await review(issued, await snapshot(issued, "issued"));
    const initial = await prepareRead(active, "initial", config, oldTerms);
    expect(await initial.graph()).toMatchObject({ outcome: "succeeded", claim: "confirmed", value: "4" });
    await check("V1", 1);
    const history = () => db.prepare(`SELECT r.payload,b.payload AS binding FROM evidence_receipts r
      JOIN pg_semantic_bindings b ON b.tenant_id=r.tenant_id AND b.release_id=r.release_id
      WHERE r.tenant_id='T1' AND r.contract_id=? ORDER BY r.id`).bind(initial.grant.contractId).all();
    const prior = await history();
    expect(prior.results).toHaveLength(2);
    const held = await prepareRead(active, "held", config, oldTerms);
    const other = await prepareRead(issued, "independent", config, independent);
    const race = await prepareRead(active, "switch", config, oldTerms);
    const activeLabels = [held, race].map(({ grant }) => ({ tenantId: "T1", releaseId: active.releaseId,
      requestId: grant.requestId, contractId: grant.contractId, expected: "affected" as const }));
    const { forecast, followUp } = await (await impactContext(active, activity, before, proposed)).track(activeLabels);
    const { forecast: control, followUp: issuanceFollowUp } = await (await impactContext(issued, issuance, before, proposed))
      .track([{ tenantId: "T1", releaseId: issued.releaseId, requestId: other.grant.requestId,
        contractId: other.grant.contractId, expected: "unchanged" }]);
    if (forecast.status !== "affected" || control.status !== "unchanged" || !followUp || !issuanceFollowUp)
      throw new Error("Invalid forecast");
    expect(forecast.grants.map(g => g.contractId).sort()).toEqual([held.grant.contractId, race.grant.contractId].sort());
    expect(control.grants.map(g => g.contractId)).toEqual([other.grant.contractId]);
    const waiting = { phase: "follow-up", prediction: "affected", grants: 2, bound: 2, checked: 0,
      claimed: 0, reapprovalRequired: 0, paused: 0, otherDenials: 0, unobserved: 2, authorizationGranted: false,
      prelabels: { affected: 2, unchanged: 0, unlabeled: 0, missedByForecast: 0, extraFlags: 0,
        reapprovalOnUnchanged: 0, unresolvedUnchanged: 0 } };
    expect(await followUp(owner)).toEqual(waiting);
    const impact = () => Promise.all([active, issued].map(line => deploymentImpact(line.owner, line.releaseId)));
    await expect(deploymentImpact(active.reader, active.releaseId)).rejects.toThrow();
    await expect(deploymentImpact({ ...owner, tenantId: "T2" }, active.releaseId)).rejects.toThrow();
    const baseline = await impact();
    expect(baseline).toEqual([2, 1].map(unspentPins => ({ phase: "deployment", status: "CURRENT", unspentPins })));
    await check("prediction", 1);

    // Simulate a stale observation without waiting or editing past evidence.
    const missing = { decision: "DEPLOYMENT_UNVERIFIED", missing: ["currentDeploymentRef"] };
    await pgRun(db, `INSERT INTO pg_semantic_deployments(tenant_id,target,source_id,deployment_ref,observed_at)
      SELECT tenant_id,target,source_id,deployment_ref,datetime('now','-6 minutes') FROM pg_semantic_latest
      WHERE tenant_id='T1' AND source_id=?`, [active.sourceId]);
    expect(await held.run()).toMatchObject({ claim: "denied", ...missing });
    await denied("held", "preflight", missing.decision);
    await check("B4-stale", 1);
    await snapshot(active, 1);
    await expect(pgRun(db, "DELETE FROM pg_semantic_deployments WHERE source_id=?", [active.sourceId])).rejects.toThrow();

    // Missing metadata must pause without spending the pending grant.
    await admin.query("ALTER TABLE metrics.card_month RENAME TO unavailable");
    expect((await observeDeployment(owner, active.sourceId, admin)).deployment).toBeNull();
    expect(await held.run()).toMatchObject({ claim: "denied", ...missing });
    expect(await impact()).toMatchObject([{ status: missing.decision, unspentPins: 2, ...missing }, baseline[1]]);
    expect(held.resolutions()).toBe(0);
    await denied("held", "preflight", "DEPLOYMENT_UNVERIFIED");
    expect(await followUp(owner)).toEqual({ ...waiting, paused: 1, unobserved: 1 });
    await check("B4-missing", 1);
    await admin.query("ALTER TABLE metrics.unavailable RENAME TO card_month");
    await snapshot(active, 1);

    // The aggregate would still work without the key, but the reviewed
    // tenant/month/card grain could no longer be established at claim time.
    expect(await held.run(() => admin.query("ALTER TABLE metrics.card_month DROP CONSTRAINT card_month_pkey")))
      .toMatchObject({ outcome: "not-submitted", claim: "denied", ...missing });
    await denied("held", "claim", "DEPLOYMENT_UNVERIFIED");
    await admin.query("ALTER TABLE metrics.card_month ADD PRIMARY KEY(tenant_id,report_month,card_id)");
    expect(await held.run()).toMatchObject({ claim: "denied" });
    expect(held.resolutions()).toBe(1);
    await denied("held", "preflight", "DEPLOYMENT_UNVERIFIED");
    await check("B4-missing-key", 1);
    await snapshot(active, 1);

    // No control pointer switch or advance warning. Only the locked transaction
    // can see the changed generated expression after both graph preflights.
    const changed = { decision: "REAPPROVAL_REQUIRED", missing: ["newReview", "newApproval"] };
    expect(await race.graph(() => deploy(admin, 3))).toMatchObject({ outcome: "not-submitted", claim: "denied", ...changed });
    expect(race.resolutions()).toBe(1);
    await denied("switch", "claim", "REAPPROVAL_REQUIRED");
    await check("B4-race", 1);
    expect(await held.graph()).toBeUndefined();
    await denied("held", "preflight", "REAPPROVAL_REQUIRED");
    const after = await impact();
    expect(after).toEqual([{ ...baseline[0], status: changed.decision, ...changed }, baseline[1]]);
    const affected = await followUp(owner);
    expect(affected).toEqual({ ...waiting, checked: 2, reapprovalRequired: 2, paused: 1, unobserved: 0 });
    expect(await issuanceFollowUp(issued.owner)).toMatchObject({ unobserved: 1, claimed: 0, reapprovalRequired: 0,
      prelabels: { unresolvedUnchanged: 1 } });
    await check("B1", 1);
    expect(await other.graph()).toMatchObject({ outcome: "succeeded", claim: "confirmed", value: "5" });
    const unaffected = await issuanceFollowUp(issued.owner);
    expect(unaffected).toEqual({ ...waiting, prediction: "unchanged", grants: 1, bound: 1,
      checked: 1, claimed: 1, unobserved: 0, prelabels: { ...waiting.prelabels, affected: 0, unchanged: 1 } });
    await check("B2", 2);

    // Even an immediate physical rollback, before any new review or head
    // update, must not erase a confirmed mismatch.
    await deploy(admin, 1);
    await snapshot(active, 1);
    expect(await held.run()).toMatchObject({ claim: "denied", ...changed });
    await denied("held", "preflight", "REAPPROVAL_REQUIRED");
    await check("physical-rollback", 2);
    await deploy(admin, 3);
    const next = { ...active, ...cardMetric("active", 2) };
    await pgRun(db, `INSERT INTO postgresql_source_versions
      SELECT tenant_id,?,target,owner_id,connection_ref,connection_digest,source_json,role_name,budget_id,valid_until
      FROM postgresql_source_versions WHERE tenant_id='T1' AND id=?`, [next.sourceId, active.sourceId]);
    const head = (id: string) => pgRun(db,
      "UPDATE postgresql_source_heads SET source_id=? WHERE tenant_id='T1' AND target='card_month'", [id]);
    await head(next.sourceId);
    const nextRef = await snapshot(next, 3);
    const revisionId = "active-v2", approvalId = "reapproved-v2";
    const mapping = await revisedMapping();
    const mapped = await proposeDbtPostgresCandidate(pgAccess(db, "reviewer", "T1"), revisionId,
      before, proposed, activity, mapping);
    expect(mapped.evidence.to.ruleRevision).toBe("minimum-3");
    const input = { revisionId, reviewedDigest: mapped.definitionDigest, evidenceRef: mapped.provenanceRef };
    await validatePostgresRevision(owner, input);
    await approvePostgresRevision(owner, { ...input, approvalId });
    await promotePostgresRevision(owner, { revisionId, approvalId, releaseId: next.releaseId });
    const terms = await review(next, nextRef, next.releaseId, mapped.mappingDigest);
    const approved = { releaseId: next.releaseId, bindingDigest: terms.bindingDigest, deploymentRef: nextRef };
    const reconcile = () => reconcileDbtPostgresDeployment(owner, approved, before, proposed, activity, mapping);
    const pending = await reconcile();
    expect(pending).toEqual({ phase: "reconciliation", status: "DEPLOYMENT_UNVERIFIED", authorizationGranted: false });
    const sample = await observeDeployment(owner, next.sourceId, admin);
    const matched = await reconcile();
    expect(matched).toEqual({ ...pending, status: "MATCHED", observedAt: sample.observedAt });
    for (const viewer of [active.reader, issued.owner, { ...owner, tenantId: "T2" }]) {
      await expect(reconcileDbtPostgresDeployment(viewer, approved, before, proposed, activity, mapping)).rejects.toThrow();
    }
    expect(await reconcileDbtPostgresDeployment(owner, approved, before, before, activity, mapping))
      .toEqual({ ...pending, status: "MAPPING_UNVERIFIED" });
    for (const different of [{ bindingDigest: oldTerms.bindingDigest }, { deploymentRef: await reviewedDeployment(1) }]) {
      expect(await reconcileDbtPostgresDeployment(owner, { ...approved, ...different },
        before, proposed, activity, mapping)).toEqual({ ...pending, status: "REVIEW_MISMATCH" });
    }
    // Even the same executable definition with a different reviewed evidence path is not this promotion.
    const alternate = structuredClone(activity);
    alternate.revisions[1].evidenceRef = "other/model.sql";
    expect(await reconcileDbtPostgresDeployment(owner, approved, before, proposed, alternate,
      { ...mapping, reviewDigest: await sha256Text(canonicalControlJson(alternate)) }))
      .toEqual({ ...pending, status: "REVIEW_MISMATCH" });
    await pgRun(db, `INSERT INTO pg_semantic_deployments(tenant_id,target,source_id,deployment_ref,observed_at)
      SELECT tenant_id,target,source_id,deployment_ref,strftime('%Y-%m-%dT%H:%M:%fZ','now','-6 minutes')
      FROM pg_semantic_latest WHERE tenant_id='T1' AND source_id=?`, [next.sourceId]);
    expect(await reconcile()).toEqual(pending);
    await snapshot(next, 3);
    await check("post-review-observation", 2);
    expect(await held.run()).toMatchObject({ claim: "denied" });
    await denied("held", "preflight", "REAPPROVAL_REQUIRED");
    await check("B3-old", 2);
    const fresh = await prepareRead(next, "fresh", config, terms, await active.grant("fresh", 2));
    expect(fresh.grant.contractId).not.toBe(held.grant.contractId);
    expect(await fresh.graph()).toMatchObject({ outcome: "succeeded", claim: "confirmed", value: "2" });
    await check("B3-new", 3);
    expect((await history()).results).toEqual(prior.results);
    const rollback = await prepareRead(next, "rollback", config, terms, await active.grant("rollback", 2));
    // A second observer reports an unknown deployment during the switch.
    // A confirmed mismatch must stick even if the old schema is restored.
    expect(await rollback.run(async () => {
      await admin.query("ALTER TABLE metrics.card_month RENAME TO unavailable");
      expect((await observeDeployment(owner, next.sourceId, admin)).deployment).toBeNull();
      await admin.query("ALTER TABLE metrics.unavailable RENAME TO card_month");
      await deploy(admin, 1);
    })).toMatchObject({ claim: "denied", ...changed });
    await denied("rollback", "claim", changed.decision);
    await deploy(admin, 3);
    await snapshot(next, 3);
    const restored = await reconcile();
    expect(restored).toEqual({ ...pending, status: "REAPPROVAL_REQUIRED" });
    expect(await rollback.run()).toMatchObject({ claim: "denied", ...changed });
    await check("concurrent-pause", 3);
    await deploy(admin, 1);
    await head(active.sourceId);
    await snapshot(active, 1);
    expect(await held.run()).toMatchObject({ claim: "denied" });
    await denied("held", "preflight", "REAPPROVAL_REQUIRED");
    expect(await rollback.run()).toMatchObject({ claim: "denied" });
    await denied("rollback", "preflight", "REAPPROVAL_REQUIRED");
    await check("catalog-rollback", 3);
    expect((await history()).results).toEqual(prior.results);
    expect(await deploymentImpact(owner, next.releaseId)).toMatchObject({ status: changed.decision, unspentPins: 1 });
    expect(await reconcile()).toEqual(restored);
    expect(await followUp(owner)).toEqual(affected);
    expect(await issuanceFollowUp(issued.owner)).toEqual(unaffected);
    console.info(JSON.stringify({ prediction: [forecast, control].map(summarizeImpact), baseline, after, checkpoints,
      followUp: [affected, unaffected],
      reconciliation: [pending.status, matched.status, restored.status], historyUnchanged: true, intentOnDenial: false }));
  } finally { store.close(); }
}
