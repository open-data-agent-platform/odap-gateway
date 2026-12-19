// Exercise Gateway controls using fixed synthetic inputs and local callbacks only.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openPostgresSqliteControl } from "../../../integrations/postgresql/sqlite-control";
import { createDelegation, proveDelegation, revokeDelegation } from "../../../lib/agent-delegations";
import { recordHumanGrant } from "../../../lib/contract-human-grants";
import { requestMetricContract } from "../../../lib/contract-requests";
import { canonicalControlJson as json, isApprovalContract, isSemanticRelease, sha256Text } from "../../../lib/control-objects";
import type { D1Database } from "../../../lib/d1";
import { admitDelegatedContract, readOwnAdmission } from "../../../lib/delegated-admission";
import { readDelegatedBilling, reconcileDelegatedBill } from "../../../lib/delegated-billing";
import { handoffDelegatedRead } from "../../../lib/delegated-handoff";
import { issueDelegatedContract } from "../../../lib/delegated-issuance";
import { prepareDelegatedJob } from "../../../lib/delegated-job-preparation";
import { observeDelegatedClaim, readDelegatedRecovery } from "../../../lib/delegated-job-recovery";
import { bindMetricRead } from "../../../lib/dispatch-authority";
import { approveSemanticRevision, promoteSemanticRevision, proposeSemanticRevision,
  recordSemanticValidation } from "../../../lib/semantic-candidate-storage";
import { exportSettledEvidence } from "../../../lib/settled-evidence-export";
import { exerciseExpiry } from "./expiry";

declare const REVIEW_MIGRATIONS: string[];
const tenantId = "t", audience = "test-gateway", agentId = "reporter";
const subject = { audience, principalId: "google:reader", agentId };
export const definition = {
  profile: "odap.bigquery-metric.v1", tenantId, sourceRevision: "s1", target: "orders", metricId: "netCents",
  table: { project: "demo-project", dataset: "analytics", name: "orders" },
  measure: { aggregate: "SUM", column: "net_cents" },
  filters: { year: { column: "order_year", type: "INT64" }, status: { column: "status", type: "STRING" } },
};
const read = (status: string) => ({ target: definition.target, metricId: definition.metricId, parameters: { status, year: 2026 } });
const revised = { ...definition, measure: { aggregate: "SUM", column: "after_tax_cents" } };
const rows: [string, number, number, number][] = [
  ["paid", 2026, 1250, 1100], ["paid", 2026, -150, -150], ["refunded", 2026, 3900, 3600], ["paid", 2025, 7000, 6400],
];
const sql = "SELECT SUM(`net_cents`) AS metric_value FROM `demo-project.analytics.orders` " +
  "WHERE `status` = @p0 AND `order_year` = @p1";

// Execute only the fixed, checked SQL over a fresh in-memory table. This is not BigQuery.
export function aggregate(configuration: string, status: string, afterTax: boolean) {
  const { query } = JSON.parse(configuration);
  const expected = afterTax ? sql.replace("net_cents", "after_tax_cents") : sql;
  assert.deepEqual(query, { query: expected, parameterMode: "NAMED", useLegacySql: false, maximumBytesBilled: "17592186",
    queryParameters: [
      { name: "p0", parameterType: { type: "STRING" }, parameterValue: { value: status } },
      { name: "p1", parameterType: { type: "INT64" }, parameterValue: { value: "2026" } },
    ] });
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE `demo-project.analytics.orders`(status TEXT, order_year INTEGER, net_cents INTEGER, after_tax_cents INTEGER)");
    const insert = db.prepare("INSERT INTO `demo-project.analytics.orders` VALUES (?,?,?,?)");
    for (const row of rows) insert.run(...row);
    db.exec("PRAGMA query_only=ON");
    const [first, second] = query.queryParameters;
    const total = db.prepare(expected).get({ p0: first.parameterValue.value, p1: Number(second.parameterValue.value) })?.metric_value;
    assert.equal(total, afterTax ? 950 : status === "paid" ? 1100 : 3900);
    return total;
  } finally { db.close(); }
}

export async function setup(db: D1Database) {
  const owner = { db, tenantId, principalId: "google:owner" };
  const reader = { db, tenantId, principalId: subject.principalId };
  const operator = { db, tenantId, principalId: "google:operator" };
  const seed = async (statement: string, ...values: string[]) => {
    assert((await db.prepare(statement).bind(...values).run()).success);
  };
  await seed("INSERT INTO control_tenants VALUES('t','Synthetic'),('other','Other')");
  await seed("INSERT INTO control_budgets(tenant_id,id,limit_units) VALUES('t','b',500)");
  await seed(`INSERT INTO control_memberships VALUES ('t','google:owner','owner',1),
    ('t','google:reader','reader',1),('t','google:operator','owner',1),('other','google:operator','owner',1)`);
  await seed("INSERT INTO semantic_source_heads VALUES('t','orders','demo-project','analytics','orders','s1')");
  async function publish(releaseId: string, metric: typeof definition) {
    const revisionId = "rev-" + releaseId, approvalId = "approval-" + releaseId, evidenceRef = "fixture:" + releaseId;
    const { definitionDigest } = await proposeSemanticRevision(owner, { revisionId, ownerId: owner.principalId,
      definitionJson: json(metric), provenanceRef: evidenceRef });
    await recordSemanticValidation(owner, revisionId, definitionDigest, evidenceRef);
    await approveSemanticRevision(owner, { revisionId, approvalId, reviewedDigest: definitionDigest, evidenceRef });
    await promoteSemanticRevision(owner, { releaseId, revisionId, approvalId });
    return { releaseId, definitionDigest };
  }
  const original = await publish("released", definition);
  await seed("INSERT INTO dispatch_targets VALUES('t','orders','released','p1','s1','demo-project','US')");
  await seed("INSERT INTO dispatch_read_grants VALUES('t','orders','google:reader','reporter','p1')");
  await seed(`INSERT INTO bigquery_scan_policies VALUES('t','orders','p1','demo-project','US','on_demand',5000000,
    100000000,strftime('%Y-%m-%dT%H:%M:%fZ','now','+15 minutes'),'fixture')`);
  await seed("INSERT INTO delegated_budget_policies VALUES('t','orders','p1','b',80)");
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const hex = (value: ArrayBuffer) => Buffer.from(value).toString("hex");
  await seed("INSERT INTO agent_verification_keys VALUES('t','reporter','k1',?,1)",
    hex(await crypto.subtle.exportKey("raw", pair.publicKey)));

  async function prepare(id: string, status: "paid" | "refunded", selected = original) {
    const { releaseId, definitionDigest } = selected;
    const action = { profile: "odap.metric-read.v1", ...read(status) };
    const request = { requestId: "request-" + id, releaseId, requestedAgentId: agentId };
    const grantId = "grant-" + id;
    assert(await requestMetricContract(reader, { ...request, action }));
    const grant = await recordHumanGrant(owner, { ...request, grantId, requesterId: reader.principalId,
      reviewedAction: action, policyRevision: "p1" });
    assert(grant && !grant.replay);
    const delegated = await createDelegation(reader, audience, grantId, agentId, "k1");
    assert(delegated);
    const { delegationId, challenge } = delegated;
    const proof = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey,
      new TextEncoder().encode(challenge));
    assert(await proveDelegation(db, audience, tenantId, delegationId, hex(proof)));
    const contract = await issueDelegatedContract(reader, audience, delegationId);
    assert(contract && !contract.replay);
    const { contractId } = contract;
    const admitted = await admitDelegatedContract(reader, audience, contractId);
    assert(admitted && !admitted.replay);
    const { intentId } = admitted;
    const admission = await readOwnAdmission(reader, audience, contractId);
    assert(admission && admission.originalMicroUsd === 80 && admission.actionDigest === grant.grant.actionDigest);
    const reservedMicroUsd = admission.originalMicroUsd;
    const ready = await prepareDelegatedJob(operator, audience, intentId);
    assert(ready && !ready.replay);
    const raw = await db.prepare(`SELECT c.payload AS contract, r.payload AS release FROM approval_contracts c
      JOIN semantic_releases r ON r.tenant_id=c.tenant_id AND r.id=c.release_id
      WHERE c.tenant_id=? AND c.id=?`).bind(tenantId, contractId).first<{ contract: string; release: string }>();
    assert(raw);
    const contractSnapshot: unknown = JSON.parse(raw.contract), release: unknown = JSON.parse(raw.release);
    assert(isApprovalContract(contractSnapshot) && isSemanticRelease(release));
    assert.equal(contractSnapshot.actionDigest, grant.grant.actionDigest);
    assert.equal(contractSnapshot.semanticReleaseId, release.id);
    assert.equal(release.definitionDigest, definitionDigest);
    const scope = { tenantId, contractId, intentId, action, actionDigest: grant.grant.actionDigest };
    const snapshot = { ...scope, contract: contractSnapshot, release };
    const claims = () => db.prepare("SELECT COUNT(*) AS n FROM dispatch_claims WHERE tenant_id=? AND intent_id=?")
      .bind(tenantId, intentId).first<{ n: number }>();
    const sent: string[] = [];
    async function deny(change: "filter" | "tenant" | "revoked" | "retry" | "release") {
      const attempt = read(change === "filter" ? "refunded" : status);
      const attemptedTenant = change === "tenant" ? "other" : tenantId;
      const before = sent.length;
      assert.equal(before, change === "retry" ? 1 : 0);
      await assert.rejects(handoffDelegatedRead({ ...operator, tenantId: attemptedTenant }, intentId, subject, attempt,
        async body => { sent.push(body); }), { message: "Delegated handoff unavailable" });
      assert.equal(sent.length, before);
      assert.equal((await claims())?.n, before);
      const bound = await bindMetricRead(attempt);
      assert.equal(bound.actionDigest !== scope.actionDigest, change === "filter");
      return { change, attemptedTenant, attemptedAction: JSON.parse(bound.canonicalAction), attemptedDigest: bound.actionDigest,
        additionalSends: sent.length - before, priorSends: before, diagnostic: "Delegated handoff unavailable" };
    }
    async function settle(loseAck: boolean) {
      const claim = await handoffDelegatedRead(operator, intentId, subject, read(status), async body => {
        sent.push(body);
        if (loseAck) throw new Error("Synthetic acknowledgement lost");
      });
      assert.equal(claim.state, loseAck ? "observation-required" : "handed-off");
      assert.equal(sent.length, 1);
      const job = JSON.parse(sent[0]);
      const { jobReference, configuration } = job;
      assert.deepEqual(jobReference, claim.jobReference);
      const netCents = aggregate(json(configuration), status, releaseId === "after-tax");
      const before = await readDelegatedRecovery(operator, audience, intentId);
      assert.equal(before.observation, null);
      assert.deepEqual(before.jobReference, jobReference);
      assert.equal((await readDelegatedBilling(operator, audience, intentId)).state, "pending-terminal");
      const retry = loseAck ? await deny("retry") : null;
      const lookedUp: unknown[] = [];
      const observed = await observeDelegatedClaim(operator, audience, intentId, async ref => {
        lookedUp.push(ref);
        return Response.json({ jobReference, configuration: { jobType: "QUERY", labels: configuration.labels,
          query: { maximumBytesBilled: configuration.query.maximumBytesBilled } }, status: { state: "DONE" } });
      });
      assert.deepEqual(lookedUp, [jobReference]);
      assert.equal(observed.observation.state, "succeeded");
      const pending = await reconcileDelegatedBill(operator, audience, intentId, async key => ({
        ...key, status: "estimated", unit: "micro-USD", amount: 9,
      }));
      assert.deepEqual(pending, { state: "pending-bill" });
      assert.equal(await exportSettledEvidence(operator, intentId, audience), null);
      const final = await reconcileDelegatedBill(operator, audience, intentId, async key => ({
        ...key, status: "final", unit: "micro-USD", amount: 12, reference: "fixture:" + id,
      }));
      assert(final.state === "settled" && final.actualMicroUsd === 12);
      const evidence = await exportSettledEvidence(operator, intentId, audience);
      assert(evidence);
      const bundle = JSON.parse(evidence.json);
      assert.equal(bundle.contract.id, contractId);
      assert.equal(bundle.contract.actionDigest, scope.actionDigest);
      assert.equal(bundle.release.definitionDigest, definitionDigest);
      assert.equal(bundle.delegation.claimDigest, await sha256Text(sent[0]));
      assert.equal(bundle.final.outcome, "succeeded");
      assert.equal((await claims())?.n, 1);
      assert.equal(sent.length, 1);
      return { ...scope, job, netCents, sends: sent.length, handoff: claim.state, before, retry, lookedUp,
        execution: observed.observation.state, beforeSettlement: { state: pending.state, estimateMicroUsd: 9,
          reservedMicroUsd, actualMicroUsd: null, maximumBytesBilled: bundle.job.maximumBytesBilled },
        settlement: final.state, actualMicroUsd: final.actualMicroUsd, bundle, digest: evidence.digest };
    }
    return { snapshot, deny, settle, revoke: () => revokeDelegation(reader, audience, delegationId),
      expiry: (path: string) => exerciseExpiry(path, operator, intentId, subject, read(status), contractId) };
  }
  async function switchRelease() {
    const next = await publish("after-tax", revised);
    assert.notEqual(original.definitionDigest, next.definitionDigest);
    const changed = await db.prepare(`UPDATE dispatch_targets SET release_id=? WHERE tenant_id=?
      AND target='orders' AND release_id=? AND source_revision='s1'`).bind(next.releaseId, tenantId, original.releaseId).run();
    assert.equal(changed.meta?.changes, 1);
    return next;
  }
  return { prepare, switchRelease, operator, reader, subject, paidRead: read("paid") };
}

export async function exercise(db: D1Database, path: string) {
  const { prepare, switchRelease } = await setup(db);
  const original = await prepare("original", "paid");
  const filter = await original.deny("filter");
  const tenant = await original.deny("tenant");
  const paid = await original.settle(false);
  const reapproved = await (await prepare("replacement", "refunded")).settle(false);
  assert.notEqual(paid.contractId, reapproved.contractId);
  assert.equal(filter.attemptedDigest, reapproved.actionDigest);
  const recovery = await (await prepare("uncertain", "paid")).settle(true);
  const last = await prepare("withdrawn", "paid");
  const revocation = await last.revoke();
  assert(revocation);
  const revoked = { ...last.snapshot, revokedAt: revocation.revokedAt, refusal: await last.deny("revoked") };
  const timed = await prepare("expiry", "paid");
  const expiry = { ...timed.snapshot, ...await timed.expiry(path) };
  const old = await prepare("stale", "paid");
  const eligible = () => db.prepare(`SELECT COUNT(*) AS n FROM claimable_delegated_reads
    WHERE tenant_id=? AND intent_id=? AND operator_id='google:operator'`)
    .bind(tenantId, old.snapshot.intentId).first<{ n: number }>();
  assert.equal((await eligible())?.n, 1);
  const selected = await switchRelease();
  const stale = { ...old.snapshot, refusal: await old.deny("release") };
  const replacement = await (await prepare("revised", "paid", selected)).settle(false);
  assert.equal(stale.actionDigest, replacement.actionDigest);
  assert.notEqual(stale.contractId, replacement.contractId);
  assert.deepEqual(await exportSettledEvidence({ db, tenantId, principalId: "google:operator" }, paid.intentId, audience),
    { json: json(paid.bundle), digest: paid.digest });
  return { version: "paid-orders-review-2", synthetic: true, providerExecution: false, definition, rows, paid,
    expiry, revised, stale, replacement,
    refused: { contractId: paid.contractId, intentId: paid.intentId, filter, tenant }, reapproved, recovery, revoked };
}

export async function withLedger<T>(run: (db: D1Database, path: string) => Promise<T>) {
  const dir = mkdtempSync(join(tmpdir(), "odap-paid-"));
  try {
    const path = join(dir, "scratch.db");
    const scratch = new DatabaseSync(path);
    try {
      for (const migration of REVIEW_MIGRATIONS) scratch.exec(migration);
    } finally { scratch.close(); }
    const store = openPostgresSqliteControl(path);
    try { return await run(store.db, path); } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
