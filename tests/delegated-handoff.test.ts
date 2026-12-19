import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DelegatedHandoffBlockedError, handoffDelegatedRead, previewDelegatedRead } from "../lib/delegated-handoff";
import { verifyBlockedDelegatedRead } from "../lib/delegated-block-review";
import { compareDelegatedReadPreview } from "../lib/delegated-preview-check";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { dispatchBigQueryMetricRead } from "../lib/bigquery-governed-transport";
import { bigQueryByteCeiling } from "../lib/bigquery-byte-ceiling";
import { stopBeforeDispatch } from "../lib/pre-dispatch-stop";
import { delegationFixture } from "./fixtures/delegation";
import { jobSqlite } from "./fixtures/job-sqlite";
import metric from "./fixtures/revenue-metric.json";

let dir: string, baseline: string, file: string, enrolled: CryptoKeyPair;
let intentId: string, delegationId: string, jobId: string, receiptId: string;
const { db, first, sql, keys, post, seedAdmittedDelegation, revoke } = delegationFixture(() => file, () => enrolled);
const owner = { db, tenantId: "t", principalId: "google:operator" };
const subject = { principalId: "google:reader", agentId: "reporter", audience: "test-gateway" };
const action = { target: "orders", metricId: "revenue", parameters: { year: 2026 } };
const attempted = (review: string | null) => ({
  tenantId: owner.tenantId, operatorId: owner.principalId, intentId, ...subject, action, review,
});
const handoff = (send: (body: string) => Promise<void>, access = owner) =>
  handoffDelegatedRead(access,intentId,subject,action,send);
async function block(pending: Promise<unknown>) {
  const error: unknown = await pending.catch((reason: unknown) => reason);
  if (!(error instanceof DelegatedHandoffBlockedError)) throw new Error("Missing handoff block");
  expect(Object.isFrozen(error.observation)).toBe(true);
  return error.observation;
}
const ledger = () => first(`SELECT (SELECT count(*) FROM dispatch_claims) claims,
  (SELECT reserved_units FROM control_budgets WHERE tenant_id='t' AND id='b') reserved,
  (SELECT count(*) FROM cost_settlements) settlements,(SELECT count(*) FROM evidence_receipts) receipts`);

async function reviewInputs() {
  const row = await db.prepare(`SELECT c.payload AS contract, r.payload AS release FROM execution_intents e
    JOIN approval_contracts c ON c.tenant_id=e.tenant_id AND c.id=e.contract_id
    JOIN semantic_releases r ON r.tenant_id=c.tenant_id AND r.id=c.release_id
    WHERE e.tenant_id=? AND e.id=?`).bind(owner.tenantId, intentId).first<{ contract: string; release: string }>();
  if (!row) throw new Error("Missing admitted contract");
  const agreed = {
    contract: JSON.parse(row.contract), release: JSON.parse(row.release), definition: structuredClone(metric),
    action: structuredClone(action), intentId, operatorId: owner.principalId, audience: subject.audience,
    projectId: "demo-project", location: "US", reservedMicroUsd: 80, microUsdPerTiB: 5000000,
    maxJobBytes: 100000000, reviewedAt: new Date().toISOString(),
  };
  const { scope, scopeDigest } = await previewDelegatedRead(owner, intentId, subject, action);
  expect(agreed.contract.id).toBe(scope.contractId);
  return { agreed, scope, scopeDigest, json: canonicalControlJson(scope) };
}

describe("delegated one-time handoff (local sender)", { timeout: 25000 }, () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(),"odap-handoff-"));
    file = baseline = join(dir,"prepared-v23.db");
    enrolled = await keys();
    ({ intentId, delegationId } = await seedAdmittedDelegation());
    await jobSqlite(file,"apply-delegated-jobs");
    const prepared = await post("t/job-preparations",{ intentId },"operator");
    expect(prepared.status).toBe(201);
    const data = (await prepared.json() as { preparation: { jobReference: { jobId: string }; receiptId: string } }).preparation;
    jobId = data.jobReference.jobId;
    receiptId = data.receiptId;
  }, 30000);
  beforeEach(async () => {
    file = join(dir,crypto.randomUUID()+".db");
    await copyFile(baseline,file);
    await jobSqlite(file,"apply-delegated-handoff");
  });
  afterAll(async () => { if (dir) await rm(dir,{ recursive: true, force: true }); });

  it("previews the fixed scope without a claim or SQL and pins the exact sender bytes", async () => {
    const before = await ledger();
    const preview = await previewDelegatedRead(owner, intentId, subject, action);
    const { scope, scopeDigest } = preview;
    expect(preview.executionAuthorized).toBe(false);
    expect(scopeDigest).toBe(await sha256Text(canonicalControlJson(scope)));
    expect(scope).toEqual({
      tenantId: "t", intentId, operatorId: owner.principalId, ...subject,
      contractId: expect.any(String), policyRevision: "p1", expiresAt: expect.any(String),
      releaseId: "released", sourceRevision: "s1", definitionDigest: expect.stringMatching(/^sha256:/),
      target: "orders", metricId: "revenue",
      actionDigest: await sha256Text(canonicalControlJson({ profile: "odap.metric-read.v1", ...action })),
      table: { project: "demo-project", dataset: "analytics", name: "orders" },
      jobReference: { projectId: "demo-project", location: "US", jobId },
      compiledBodyDigest: expect.stringMatching(/^sha256:/), reservationId: expect.any(String),
      reservedMicroUsd: 80, microUsdPerTiB: 5000000, maxJobBytes: 100000000, maximumBytesBilled: 17592186,
    });
    expect(await previewDelegatedRead(owner, intentId, subject, action)).toEqual(preview);
    expect(await ledger()).toEqual(before);
    const send = vi.fn<(body: string) => Promise<void>>().mockResolvedValue(undefined);
    const result = await handoffDelegatedRead(owner, intentId, subject, action, send, { expectedScopeDigest: scopeDigest });
    expect(result.state).toBe("handed-off");
    expect(send).toHaveBeenCalledTimes(1);
    expect(await sha256Text(send.mock.calls[0][0])).toBe(scope.compiledBodyDigest);
    await expect(previewDelegatedRead(owner, intentId, subject, action)).rejects.toThrow("handoff unavailable");
    expect(await ledger()).toEqual({ ...before, claims: 1 });
  });

  it("derives the handoff pin from agreed terms without granting execution or changing the ledger", async () => {
    const before = await ledger();
    const { agreed, scopeDigest, json } = await reviewInputs();
    const pending = compareDelegatedReadPreview(json, agreed);
    agreed.contract.policyRevision = "later";
    agreed.release.id = "later";
    agreed.definition.measure.column = "later";
    agreed.action.parameters.year = 2025;
    const checked = await pending;
    expect(checked).toEqual({ scopeMatched: true, scopeDigest, executionAuthorized: false });
    expect(await ledger()).toEqual(before);
    await stopBeforeDispatch(owner, intentId);
    const send = vi.fn();
    await expect(handoffDelegatedRead(owner, intentId, subject, action, send, { expectedScopeDigest: checked.scopeDigest }))
      .rejects.toThrow("handoff unavailable");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects drift even when a different reservation and rate buy the same number of bytes", async () => {
    const { agreed, scope, json } = await reviewInputs();
    for (const changed of [
      { reservedMicroUsd: 160, microUsdPerTiB: 10000000 }, { maxJobBytes: 99999999 },
      { operatorId: "google:owner" }, { audience: "other" }, { intentId: "other" }, { location: "EU" },
      { contract: { ...agreed.contract, policyRevision: "p2" } },
      { contract: { ...agreed.contract, principalId: "other" } },
    ]) {
      await expect(compareDelegatedReadPreview(json, { ...agreed, ...changed })).rejects.toThrow("Preview does not match");
    }
    for (const changed of [
      { compiledBodyDigest: scope.actionDigest }, { jobReference: { ...scope.jobReference, jobId: "other" } },
      { maximumBytesBilled: scope.maximumBytesBilled + 1 }, { extra: true },
    ]) {
      await expect(compareDelegatedReadPreview(canonicalControlJson({ ...scope, ...changed }), agreed))
        .rejects.toThrow("Preview does not match");
    }
    await expect(compareDelegatedReadPreview(json + " ", agreed)).rejects.toThrow("Preview does not match");
  });

  it("checks the agreed action, source, release and contract at the exact review time", async () => {
    const { agreed, json } = await reviewInputs();
    const { contract, release } = agreed;
    const last = new Date(Date.parse(contract.expiresAt) - 1).toISOString();
    expect((await compareDelegatedReadPreview(json, { ...agreed, reviewedAt: last })).scopeMatched).toBe(true);
    for (const changed of [
      { reviewedAt: contract.expiresAt }, { reviewedAt: "unknown" }, { operatorId: "" },
      { contract: { ...contract, state: "revoked" } }, { contract: { ...contract, schemaVersion: "unknown" } },
      { contract: { ...contract, authority: { mode: "policy", reference: "rule" } } },
      { release: { ...release, state: "deprecated" } }, { release: { ...release, id: "other" } },
      { release: { ...release, tenantId: "other" } }, { release: { ...release, sourceRevision: "other" } },
    ]) {
      await expect(compareDelegatedReadPreview(json, { ...agreed, ...changed })).rejects.toThrow("Invalid delegated review terms");
    }
    await expect(compareDelegatedReadPreview(json, { ...agreed, action: { ...action, parameters: { year: 2025 } } }))
      .rejects.toThrow("Agreed action mismatch");
    const definition = { ...metric, measure: { ...metric.measure, column: "net_after_tax" } };
    await expect(compareDelegatedReadPreview(json, { ...agreed, definition })).rejects.toThrow("Metric release mismatch");
  });

  it("binds the attempted inputs and keeps rejected parameters out of the local observation", async () => {
    const before = await ledger(), send = vi.fn();
    const other = { ...action, parameters: { year: 2025 } };
    const actionDigest = await sha256Text(canonicalControlJson({ profile: "odap.metric-read.v1", ...other }));
    const attemptDigest = await sha256Text(canonicalControlJson({
      tenantId: owner.tenantId, operatorId: owner.principalId, intentId, ...subject, actionDigest, review: null,
    }));
    const pending = handoffDelegatedRead(owner, intentId, subject, other, send);
    other.parameters.year = 2026;
    const first = await block(pending);
    expect(first).toEqual({
      kind: "odap.gateway.local.delegated-handoff-block.v1", attemptId: expect.any(String),
      recordedAt: new Date(first.recordedAt).toISOString(), attemptDigest, reason: "unavailable",
      claim: "not-attempted", senderInvoked: false, providerExecution: "unknown",
    });
    other.parameters.year = 2025;
    const again = await block(handoffDelegatedRead(owner, intentId, subject, other, send));
    expect(again.attemptId).not.toBe(first.attemptId);
    expect(again.attemptDigest).toBe(first.attemptDigest);
    const foreign = await block(handoffDelegatedRead({ ...owner, tenantId: "other" }, intentId, subject, other, send));
    expect(foreign.reason).toBe(first.reason);
    expect(foreign.attemptDigest).not.toBe(first.attemptDigest);
    expect(send).not.toHaveBeenCalled();
    expect(await ledger()).toEqual(before);
  });

  it("binds the supplied review pin without copying untrusted input or a live scope", async () => {
    const send = vi.fn(), preview = await previewDelegatedRead(owner, intentId, subject, action);
    const rejected = (expectedScopeDigest: string) =>
      block(handoffDelegatedRead(owner, intentId, subject, action, send, { expectedScopeDigest }));
    const review = await sha256Text("another review");
    const observation = await rejected(review);
    expect(observation).toMatchObject({
      reason: "review-mismatch", claim: "not-attempted", senderInvoked: false, providerExecution: "unknown",
      attemptDigest: await sha256Text(canonicalControlJson({
        tenantId: owner.tenantId, operatorId: owner.principalId, intentId, ...subject,
        actionDigest: preview.scope.actionDigest, review,
      })),
    });
    const malformed = await rejected("not-for-export");
    expect(malformed.attemptDigest).not.toBe(observation.attemptDigest);
    expect(JSON.stringify(malformed)).not.toContain("not-for-export");
    expect(send).not.toHaveBeenCalled();
    expect((await ledger()).claims).toBe(0);
  });

  it("checks an unavailable attempt after withdrawal against the separately held request and full pin", async () => {
    const { scopeDigest } = await previewDelegatedRead(owner, intentId, subject, action);
    expect((await revoke(delegationId)).status).toBe(200);
    const send = vi.fn(), attempt = attempted(scopeDigest);
    const observation = await block(handoffDelegatedRead(owner, intentId, subject, action, send,
      { expectedScopeDigest: scopeDigest }));
    const json = canonicalControlJson(observation), pin = await sha256Text(json);
    expect(await verifyBlockedDelegatedRead(json, attempt, pin)).toEqual({
      attemptMatched: true, reason: "unavailable", claim: "not-attempted", senderInvoked: false,
      providerExecution: "unknown", issuerAuthenticated: false, executionAuthorized: false,
    });
    for (const field of ["tenantId", "operatorId", "intentId", "principalId", "agentId", "audience"]) {
      await expect(verifyBlockedDelegatedRead(json, { ...attempt, [field]: "other" }, pin))
        .rejects.toThrow("Handoff attempt mismatch");
    }
    for (const change of [{ review: null }, { review: pin }, { action: { ...action, parameters: { year: 2025 } } }]) {
      await expect(verifyBlockedDelegatedRead(json, { ...attempt, ...change }, pin)).rejects.toThrow("Handoff attempt mismatch");
    }
    expect(send).not.toHaveBeenCalled();
    expect((await ledger()).claims).toBe(0);
  });

  it("checks review mismatch without accepting a changed explanation, another invocation or a lossy pin", async () => {
    const review = await sha256Text("stale"), send = vi.fn();
    const reject = (expectedScopeDigest: string) =>
      block(handoffDelegatedRead(owner, intentId, subject, action, send, { expectedScopeDigest }));
    const observation = await reject(review), json = canonicalControlJson(observation), pin = await sha256Text(json);
    expect((await verifyBlockedDelegatedRead(json, attempted(review), pin)).reason).toBe("review-mismatch");
    for (const changed of [{ ...observation, reason: "unavailable" }, await reject(review)]) {
      expect(changed.attemptDigest).toBe(observation.attemptDigest);
      await expect(verifyBlockedDelegatedRead(canonicalControlJson(changed), attempted(review), pin))
        .rejects.toThrow("Observation checksum mismatch");
    }
    await expect(verifyBlockedDelegatedRead(json, attempted(review), "")).rejects.toThrow("Pinned handoff");
    const malformed = canonicalControlJson(await reject("invalid"));
    await expect(verifyBlockedDelegatedRead(malformed, attempted("invalid"), await sha256Text(malformed)))
      .rejects.toThrow("Invalid attempted handoff");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects inconsistent, noncanonical or unknown observations even with a matching checksum", async () => {
    const send = vi.fn();
    await stopBeforeDispatch(owner, intentId);
    const observation = await block(handoff(send)), attempt = attempted(null);
    const changes = [
      { kind: "v2" }, { attemptId: "missing" }, { recordedAt: "2026-02-30T00:00:00.000Z" },
      { reason: "other" }, { reason: "review-mismatch" }, { claim: "unknown" },
      { senderInvoked: true }, { providerExecution: "not-sent" }, { extra: true },
    ];
    const json = canonicalControlJson(observation);
    for (const input of ["{", "null", json+" ", '{"reason":"unavailable",'+json.slice(1),
      ...changes.map(fields => canonicalControlJson({ ...observation, ...fields }))]) {
      await expect(verifyBlockedDelegatedRead(input, attempt, await sha256Text(input)))
        .rejects.toThrow("Invalid handoff observation");
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("does not classify a preview or failed eligibility lookup as a blocked submission", async () => {
    const send = vi.fn();
    const error = new Error("Delegated handoff unavailable");
    const broken = { ...owner, db: { prepare() { throw error; } } };
    await expect(handoff(send, broken)).rejects.toBe(error);
    await expect(previewDelegatedRead({ ...owner, tenantId: "other" }, intentId, subject, action))
      .rejects.not.toBeInstanceOf(DelegatedHandoffBlockedError);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not transfer a review between two valid operators, even with identical job bytes", async () => {
    const before = await ledger(), send = vi.fn();
    const other = { ...owner, principalId: "google:owner" };
    const a = await previewDelegatedRead(owner, intentId, subject, action);
    const b = await previewDelegatedRead(other, intentId, subject, action);
    expect(b.scope.compiledBodyDigest).toBe(a.scope.compiledBodyDigest);
    expect(b.scopeDigest).not.toBe(a.scopeDigest);
    const wrongBudget = await sha256Text(canonicalControlJson({ ...b.scope, reservedMicroUsd: 79 }));
    for (const expectedScopeDigest of [a.scopeDigest, b.scope.compiledBodyDigest, wrongBudget, ""]) {
      await expect(handoffDelegatedRead(other, intentId, subject, action, send, { expectedScopeDigest }))
        .rejects.toThrow("scope changed");
    }
    await expect(handoffDelegatedRead(other, intentId, subject, action, send, {} as { expectedScopeDigest: string }))
      .rejects.toThrow("scope changed");
    expect(send).not.toHaveBeenCalled();
    expect(await ledger()).toEqual(before);
  });

  it("rechecks current eligibility after preview and denies a changed action or a subsequent stop", async () => {
    const send = vi.fn();
    const { scopeDigest } = await previewDelegatedRead(owner, intentId, subject, action);
    await expect(previewDelegatedRead(owner, intentId, subject, { ...action, parameters: { year: 2025 } }))
      .rejects.toThrow("handoff unavailable");
    await expect(previewDelegatedRead({ ...owner, tenantId: "other" }, intentId, subject, action))
      .rejects.toThrow("handoff unavailable");
    expect((await stopBeforeDispatch(owner, intentId)).state).toBe("stopped");
    await expect(handoffDelegatedRead(owner, intentId, subject, action, send, { expectedScopeDigest: scopeDigest }))
      .rejects.toThrow("handoff unavailable");
    expect(send).not.toHaveBeenCalled();
    expect((await ledger()).claims).toBe(0);
  });

  it("compiles the approved action and commits the digest of the exact sender bytes before a single concurrent handoff", async () => {
    const before = await ledger();
    const send = vi.fn(async (body: string) => {
      expect(JSON.parse(body)).toEqual({ jobReference: { projectId: "demo-project", location: "US", jobId },
        configuration: { labels: { odap_action: expect.stringMatching(/^[0-9a-f]{48}$/) }, query: {
          query: "SELECT SUM(`net_amount`) AS metric_value FROM `demo-project.analytics.orders` WHERE `order_year` = @p0",
          parameterMode: "NAMED", useLegacySql: false, maximumBytesBilled: "17592186", queryParameters: [
            { name: "p0", parameterType: { type: "INT64" }, parameterValue: { value: "2026" } }] } } });
      expect(await first("SELECT maximum_bytes_billed AS cap,compiled_body_digest AS digest,delegation_audience AS audience,claimed_by AS actor FROM dispatch_claims"))
        .toEqual({ cap: 17592186, digest: await sha256Text(body), audience: subject.audience, actor: owner.principalId });
    });
    const results = await Promise.allSettled([handoff(send),handoff(send)]);
    const loser = results.find(result => result.status === "rejected");
    expect(loser?.reason).toBeInstanceOf(DelegatedHandoffBlockedError);
    expect(loser?.reason.observation).toMatchObject({ senderInvoked: false, providerExecution: "unknown" });
    expect(results.filter(r=>r.status==="fulfilled")).toEqual([{ status: "fulfilled", value: {
      state: "handed-off", jobReference: { projectId: "demo-project", location: "US", jobId }, receiptId } }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await stopBeforeDispatch(owner,intentId)).state).toBe("already-claimed");
    expect(await ledger()).toEqual({ ...before, claims: 1 });
  });

  it("refuses mismatched scope or action, missing digest and either side of the funded byte ceiling", async () => {
    const send = vi.fn();
    for (const other of [{ ...subject, principalId: "google:operator" },{ ...subject, agentId: "other" },{ ...subject, audience: "other" }])
      await expect(handoffDelegatedRead(owner,intentId,other,action,send)).rejects.toThrow();
    await expect(handoff(send,{ ...owner, tenantId: "other" })).rejects.toThrow();
    await expect(handoff(send,{ ...owner, principalId: "google:reader" })).rejects.toThrow();
    await expect(handoffDelegatedRead(owner,intentId,subject,{ ...action, parameters: { year: 2025 } },send)).rejects.toThrow();
    const raw = "INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed,delegation_audience,compiled_body_digest) VALUES('t',?,'google:operator',?,'test-gateway',?)";
    for (const cap of [17592185,17592187]) await expect(sql(raw,[intentId,String(cap),"sha256:"+"f".repeat(64)])).rejects.toThrow();
    await expect(sql(raw,[intentId,"17592186","bad"])).rejects.toThrow();
    await expect(sql("INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t',?,'google:operator',17592186)",[intentId])).rejects.toThrow();
    expect((await ledger()).claims).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("will not hand off a different but internally consistent metric snapshot returned at preflight", async () => {
    let attempts = 0;
    const hooked: typeof db = { prepare(q) {
      const p = db.prepare(q);
      if (q.startsWith("INSERT INTO dispatch_claims")) attempts++;
      if (!q.startsWith("SELECT contract_payload,release_payload")) return p;
      return { ...p, bind(...args) {
        const stmt = p.bind(...args);
        return { ...stmt, async first<T>() {
          const row = await stmt.first<{ definition_json: string; release_payload: string }>();
          if (!row) throw new Error("fixture: missing preflight");
          const definition = JSON.parse(row.definition_json), release = JSON.parse(row.release_payload);
          definition.measure.column = "gross_amount";
          release.definitionDigest = await sha256Text(canonicalControlJson(definition));
          return { ...row, definition_json: JSON.stringify(definition), release_payload: JSON.stringify(release) } as T;
        } };
      } };
    } };
    const send = vi.fn();
    await expect(handoff(send,{ ...owner, db: hooked })).rejects.toThrow("not confirmed");
    expect(attempts).toBe(1);
    expect((await ledger()).claims).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the legacy transport locked out both before and after a delegated handoff", async () => {
    const transport = { projectId: "demo-project", location: "US", maxBytesBilled: 17592186,
      loadDefinition: vi.fn(), getAccessToken: vi.fn(), sendOnce: vi.fn() };
    const legacy = () => dispatchBigQueryMetricRead(owner,intentId,subject,action,transport);
    await expect(legacy()).rejects.toThrow("handoff disabled");
    expect((await handoff(vi.fn())).state).toBe("handed-off");
    await expect(legacy()).rejects.toThrow("handoff disabled");
    expect(transport.loadDefinition).not.toHaveBeenCalled();
    expect(transport.getAccessToken).not.toHaveBeenCalled();
    expect(transport.sendOnce).not.toHaveBeenCalled();
  });

  it.each(["stop","withdraw","rate expired","target drift","disable operator","budget overrun","lost commit response"])(
    "does not send if the final write cannot confirm authority: %s", async change => {
      const before = await ledger(), send = vi.fn();
      let writes = 0;
      const hooked: typeof db = { prepare(q) {
        const p = db.prepare(q);
        if (!q.startsWith("INSERT INTO dispatch_claims")) return p;
        return { ...p, bind(...args) {
          const stmt = p.bind(...args);
          return { ...stmt, async first<T>() {
            writes++;
            if (change === "stop") expect((await stopBeforeDispatch(owner,intentId)).state).toBe("stopped");
            if (change === "withdraw") expect((await revoke(delegationId)).status).toBe(200);
            if (change === "rate expired") return jobSqlite(file,"first-at-scan-expiry",q,args);
            if (change === "target drift") await sql("UPDATE dispatch_targets SET location='EU'");
            if (change === "disable operator") await sql("UPDATE control_memberships SET active=0 WHERE principal_id='google:operator'");
            if (change === "budget overrun") await sql("UPDATE control_budgets SET overrun_units=1");
            const row = await stmt.first<T>();
            if (change === "lost commit response") throw new Error("fixture: commit response lost");
            return row;
          } };
        } };
      } };
      const observation = await block(handoff(send,{ ...owner, db: hooked }));
      expect(observation).toMatchObject({
        reason: "claim-unconfirmed", claim: "unknown", senderInvoked: false, providerExecution: "unknown",
      });
      expect(JSON.stringify(observation)).not.toContain("fixture:");
      const json = canonicalControlJson(observation);
      expect(await verifyBlockedDelegatedRead(json, attempted(null), await sha256Text(json))).toMatchObject({
        reason: "claim-unconfirmed", claim: "unknown", providerExecution: "unknown",
      });
      expect(writes).toBe(1);
      if (change === "lost commit response") await expect(handoff(send)).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
      expect(await ledger()).toEqual({ ...before, claims: Number(change==="lost commit response") });
    });

  it.each(["stop","revoke"])("serializes concurrent %s and claim on independent connections", async kind => {
    const send = vi.fn();
    const [result, decision] = await Promise.all([handoff(send).then(()=>1,()=>0),
      kind==="stop" ? stopBeforeDispatch(owner,intentId).then(r=>r.state) : revoke(delegationId).then(r=>String(r.status))]);
    expect(decision).toBe(kind==="stop" ? (result ? "already-claimed" : "stopped") : "200");
    await expect(handoff(send)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(result);
    expect((await ledger()).claims).toBe(result);
  });
  it("retains a claim, pending evidence and reservation across sender timeout and restart", async () => {
    const before = await ledger(), send = vi.fn(async () => { throw new Error("ambiguous timeout"); });
    expect(await handoff(send)).toMatchObject({ state: "observation-required", jobReference: { jobId }, receiptId });
    expect(await block(handoff(send))).toMatchObject({
      reason: "unavailable", claim: "not-attempted", senderInvoked: false, providerExecution: "unknown",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await ledger()).toEqual({ ...before, claims: 1 });
    expect(await first("SELECT json_extract(payload,'$.outcome') outcome FROM evidence_receipts")).toEqual({ outcome: "pending" });
  });

  it("matches the exact BigInt bound at precision and saturation boundaries", async () => {
    const math = join(dir,"cap-arithmetic.db");
    // Isolate the shipped view from authorization to exercise extreme inputs.
    const { sql: capView } = await first("SELECT sql FROM sqlite_schema WHERE name='delegated_prepared_caps'");
    await jobSqlite(math,"run","CREATE TABLE bigquery_job_bindings(tenant_id,intent_id,delegation_audience,prepared_reserved_units INTEGER,prepared_rate INTEGER,prepared_byte_limit INTEGER)");
    await jobSqlite(math,"run",capView);
    const max = Number.MAX_SAFE_INTEGER;
    for (const [units,rate,limit] of [[max,max,max],[max-1,max,max],[max,1,max],[1,2**40,max],
      [1,2**40+1,max],[17,3,123],[4095,max,1],[80,5000000,100000000]]) {
      await jobSqlite(math,"run","INSERT INTO bigquery_job_bindings VALUES('t',?,'scope',?,?,?)",[String(rate)+":"+units,units,rate,limit]);
      const { cap } = await jobSqlite(math,"first","SELECT byte_cap AS cap FROM delegated_prepared_caps WHERE intent_id=?",[String(rate)+":"+units]);
      if (BigInt(units)*(1n<<40n)<BigInt(rate)) expect(cap).toBe(0);
      else expect(cap).toBe(bigQueryByteCeiling(units,rate,limit));
    }
  });
});
