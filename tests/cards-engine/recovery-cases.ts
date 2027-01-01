import { join } from "node:path";
import { Client } from "pg";
import { expect } from "vitest";
import type { D1Database } from "../../lib/d1";
import { revokePostgresDelegation } from "../../lib/postgresql-agent";
import { cancelPostgresRead, observePostgresRead, preparePostgresDispatch } from "../../lib/postgresql-control";
import { recordPostgresFailure } from "../../lib/postgresql-terminal";
import { checkSemanticPostgresRead, postgresConnectionDigest } from "../../integrations/postgresql/control";
import { observeDeployment } from "../../integrations/postgresql/deployment";
import { revokeRecipient } from "../../integrations/postgresql/disclosure";
import { reconcileSemanticPostgresRead } from "../../integrations/postgresql/reconciliation";
import { compareSemanticReviewPackets, exportSemanticReviewPacket, verifySemanticReviewPacket } from "../../integrations/postgresql/semantic-review-packet";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { decideSemanticRead } from "../../integrations/postgresql/semantic-control";
import { openSemanticPostgresControl } from "../../integrations/postgresql/sqlite-control";
import type { PostgresHostConfig } from "../../integrations/postgresql/transaction";
import { cardWorkspace } from "../fixtures/monthly-cards";
import { pgAgentOrigin } from "../fixtures/postgresql-agent";
import { initializeSemanticFixture } from "../fixtures/postgresql-local-store";
import { runReadGraph } from "./graph";
import { prepareRead, review } from "./semantic-cases";

// Drop the reply only after the real, isolated server has completed the aggregate.
export async function loseQueryReply<T>(run: () => Promise<T>) {
  const client = Client.prototype as { query: (...args: unknown[]) => unknown };
  const original = client.query;
  let dropped = 0;
  client.query = function (...args) {
    const reply = original.apply(this, args);
    const sql = (args[0] as { text?: string })?.text;
    if (!sql?.startsWith("SELECT pg_catalog.count(*) AS metric_value FROM ONLY")) return reply;
    return Promise.resolve(reply).then(() => { dropped++; throw new Error("Synthetic lost response"); });
  };
  try {
    const result = await run();
    expect(dropped).toBe(1);
    return result;
  } finally { client.query = original; }
}

async function loseCommitReply<T>(db: D1Database, run: () => Promise<T>) {
  const batch = db.batch!;
  let dropped = 0;
  db.batch = async statements => {
    await batch(statements);
    dropped++;
    throw new Error("Synthetic lost ledger acknowledgement");
  };
  try {
    const result = await run();
    expect(dropped).toBe(1);
    return result;
  } finally { db.batch = batch; }
}

export async function recoveryCases(admin: Client, config: PostgresHostConfig,
  counts: () => Promise<number>, directory: string) {
  const path = join(directory, "recovery.db");
  initializeSemanticFixture(path);
  const store = openSemanticPostgresControl(path), db = store.db;
  try {
    const { active } = await cardWorkspace(db, 6, await postgresConnectionDigest("T1", config));
    const { deployment } = await observeDeployment(active.owner, active.sourceId, admin);
    if (!deployment) throw new Error("Missing deployment");
    const terms = await review(active, deployment);
    const prepare = (id: string) => prepareRead(active, id, config, terms);
    const checkpoints: { phase: string; claims: number; aggregates: number }[] = [];
    const check = async (phase: string, expectedClaims: number, expectedReads: number) => {
      const claims = await db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first<number>("n");
      expect(claims).toBe(expectedClaims);
      await expect.poll(counts, { timeout: 3000 }).toBe(expectedReads);
      const aggregates = await counts();
      expect(aggregates).toBe(expectedReads);
      checkpoints.push({ phase, claims: claims!, aggregates });
    };
    const inspect = async (call: Awaited<ReturnType<typeof prepare>>, intent: string | null) => {
      const reopened = openSemanticPostgresControl(path);
      try {
        const { access, proof, requestId } = await call.grant.inspect(reopened.db);
        return await reconcileSemanticPostgresRead(access, proof, requestId, intent);
      } finally { reopened.close(); }
    };

    await check("start", 0, 0);
    const claim = await prepare("claim");
    await expect(exportSemanticReviewPacket(active.owner, "claim")).rejects.toThrow();
    await expect(inspect(claim, null)).rejects.toThrow();
    const lost = await loseCommitReply(db, claim.run);
    expect(lost).toEqual({ outcome: "observation-required", claim: "unknown", requestId: "claim", monetaryCost: "unpriced" });
    const pending = await inspect(claim, null);
    const pendingPacket = await exportSemanticReviewPacket(active.owner, "claim");
    expect(await verifySemanticReviewPacket(pendingPacket.json, pendingPacket.digest)).toMatchObject({
      consistent: true, claim: "confirmed", dispatch: "unknown", outcome: "observation-required",
      delivery: "not-released", lastDecision: null, monetaryCost: "unpriced",
    });
    await expect(exportSemanticReviewPacket(active.reader, "claim")).rejects.toThrow();
    await expect(exportSemanticReviewPacket({ ...active.owner, tenantId: "T2" }, "claim")).rejects.toThrow();
    expect(pending).toEqual({ requestId: "claim", intentId: expect.any(String), claim: "confirmed",
      dispatch: "unknown", cancellationRequestedAt: null, cancellationConfirmed: false,
      receiptIds: ["pg-pending-" + pending.intentId], outcome: "observation-required",
      lastDecision: null, delivery: "not-released", monetaryCost: "unpriced" });
    expect(await claim.run()).toMatchObject({ claim: "denied" });
    expect(await inspect(claim, pending.intentId)).toEqual(pending);
    await check("claim-retry", 1, 0);
    const cancellation = await cancelPostgresRead(active.owner, "claim");
    const requested = await inspect(claim, null);
    expect(requested).toEqual({ ...pending, cancellationRequestedAt: expect.any(String),
      receiptIds: [...pending.receiptIds, cancellation.receiptId] });
    expect(await inspect(claim, pending.intentId)).toEqual(requested);
    await check("cancel-pending", 1, 0);

    const graphCases: { phase: string; outcome: string; delivery: string; cost: string }[] = [];
    for (const phase of ["driver", "host"] as const) {
      const call = await prepare(phase);
      const { access, proof } = call.verified;
      let intent: string | null = null;
      const [claims, reads] = phase === "driver" ? [2, 1] : [3, 2];
      const outcome = phase === "driver" ? "observation-required" : "succeeded";
      await runReadGraph(() => checkSemanticPostgresRead(access, phase, proof, call.request), async () => {
        const result = phase === "driver" ? await loseQueryReply(call.run) : await call.run();
        expect(result).not.toHaveProperty("value");
        if (result.claim !== "confirmed") throw new Error("Missing claim");
        intent = result.intentId;
        expect(result.outcome).toBe(outcome);
        await check(phase, claims, reads);
        // In the host case the ledger already has success but the graph lost the response.
        return "observation-required";
      }, async () => {
        const status = await inspect(call, intent);
        expect(status).toEqual({ requestId: phase, intentId: intent, claim: "confirmed", outcome,
          dispatch: phase === "driver" ? "unknown" : "acknowledged", cancellationRequestedAt: null, cancellationConfirmed: false,
          receiptIds: ["pg-pending-" + intent, "pg-observed-" + intent], lastDecision: null,
          delivery: "not-released", monetaryCost: "unpriced" });
        expect(await call.deliver(status, "retry")).toEqual({ delivery: "denied" });
        graphCases.push({ phase, outcome: status.outcome, delivery: status.delivery, cost: status.monetaryCost });
        return status.outcome === "succeeded" ? "executed" : status.outcome;
      });
      expect(await call.run()).toMatchObject({ claim: "denied" });
      expect(call.resolutions()).toBe(1);
      expect((await inspect(call, intent)).outcome).toBe(outcome);
      await check(phase + "-retry", claims, reads);
    }
    expect(graphCases).toHaveLength(2);

    const outbound = await prepare("outbound");
    const handle = await outbound.run();
    if (handle.outcome !== "succeeded") throw new Error("Missing execution");
    const id = handle.intentId;
    const observed = await exportSemanticReviewPacket(active.owner, "outbound");
    expect(await loseCommitReply(db, () => outbound.deliver(handle))).toEqual({ delivery: "unconfirmed" });
    expect(await inspect(outbound, id)).toMatchObject({ lastDecision: "authorized", delivery: "unconfirmed" });
    const before = await exportSemanticReviewPacket(active.owner, "outbound");
    expect(await verifySemanticReviewPacket(before.json, before.digest)).toMatchObject({
      consistent: true, outcome: "succeeded", lastDecision: "authorized", delivery: "unconfirmed",
    });
    expect(await compareSemanticReviewPackets(observed.json, observed.digest, before.json, before.digest))
      .toMatchObject({ comparison: "compatible", before: { delivery: "not-released" }, after: { delivery: "unconfirmed" } });
    expect(await compareSemanticReviewPackets(before.json, before.digest, observed.json, observed.digest))
      .toEqual({ consistent: false, gaps: ["history.reservationRef", "history.decisionRef"] });
    expect(await outbound.deliver(handle, "retry")).toEqual({ delivery: "unconfirmed" });
    await revokeRecipient(active.owner, "outbound");
    expect(await outbound.deliver(handle, "cache")).toEqual({ delivery: "denied" });
    const after = await inspect(outbound, id);
    const packet = await exportSemanticReviewPacket(active.owner, "outbound");
    expect(await exportSemanticReviewPacket(active.owner, "outbound")).toEqual(packet);
    expect(await verifySemanticReviewPacket(packet.json, packet.digest)).toMatchObject({
      consistent: true, issuerAuthenticated: false, providerVerified: false, authorizationGranted: false,
      outcome: "succeeded", dispatch: "acknowledged", lastDecision: "denied", delivery: "unconfirmed",
    });
    expect(await compareSemanticReviewPackets(before.json, before.digest, packet.json, packet.digest)).toMatchObject({
      comparison: "compatible", chronologyVerified: false, before: { lastDecision: "authorized" },
      after: { lastDecision: "denied", delivery: "unconfirmed" },
    });
    expect(await compareSemanticReviewPackets(packet.json, packet.digest, before.json, before.digest))
      .toEqual({ consistent: false, gaps: ["history.lastDecision"] });
    expect(await compareSemanticReviewPackets(pendingPacket.json, pendingPacket.digest, packet.json, packet.digest))
      .toMatchObject({ consistent: false, gaps: expect.arrayContaining(["history.intent", "history.request"]) });
    for (const privateValue of [id, "outbound", "T1", active.sourceId, "metric_value", "SELECT", "recipient"]) {
      expect(packet.json).not.toContain(privateValue);
    }
    const summary = JSON.parse(packet.json);
    expect(summary.binding).toBe(outbound.request.bindingDigest);
    expect(summary.deployment).toBe(deployment);
    for (const field of ["binding", "contract", "pendingReceipt", "deployment", "decisionRef", "reservationRef"]) {
      const incomplete = { ...summary };
      delete incomplete[field];
      expect(await verifySemanticReviewPacket(canonicalControlJson(incomplete), packet.digest))
        .toEqual({ consistent: false, gaps: [field] });
    }
    for (const pin of [before.digest, pendingPacket.digest, ""]) {
      expect((await verifySemanticReviewPacket(packet.json, pin)).consistent).toBe(false);
    }
    for (const bad of [canonicalControlJson({ ...summary, result: "private" }),
      canonicalControlJson({ ...summary, cancellationReceipt: await sha256Text("synthetic:cancel") }),
      canonicalControlJson({ ...summary, delivery: "not-released" }),
      canonicalControlJson({ ...summary, observationReceipt: null }),
      packet.json.replace("{", '{"claim":"denied",')]) {
      const result = await verifySemanticReviewPacket(bad, await sha256Text(bad));
      expect(result.consistent).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private");
    }
    expect(after).toMatchObject({ outcome: "succeeded", lastDecision: "denied", delivery: "unconfirmed",
      monetaryCost: "unpriced" });
    expect(await db.prepare("SELECT count(*) AS n FROM pg_semantic_disclosures WHERE decision='authorized'")
      .first<number>("n")).toBe(1);

    const { access, proof } = await outbound.grant.inspect();
    const reconcile = reconcileSemanticPostgresRead;
    await expect(reconcile(access, outbound.verified.proof, "outbound", id)).rejects.toThrow();
    await expect(reconcile(access, proof, "claim", pending.intentId)).rejects.toThrow();
    await expect(reconcile(access, proof, "outbound", pending.intentId)).rejects.toThrow();
    await expect(reconcile({ ...access, tenantId: "T2" }, proof, "outbound", id)).rejects.toThrow();
    await expect(reconcile({ ...access, principalId: active.owner.principalId }, proof, "outbound", id)).rejects.toThrow();
    await revokePostgresDelegation(active.reader, pgAgentOrigin, outbound.grant.delegationId);
    await expect(reconcile(access, proof, "outbound", id)).rejects.toThrow();
    await check("delivery-retry", 4, 3);
    console.info(JSON.stringify({ checkpoints, graphCases, lastDecision: after.lastDecision, delivery: after.delivery }));
  } finally { store.close(); }
  await lateFailureFixture(admin, config, join(directory, "failure-fixture.db"));
}

// Separate control-only fixture: no provider failure is inferred from a lost response.
async function lateFailureFixture(admin: Client, config: PostgresHostConfig, path: string) {
  initializeSemanticFixture(path);
  const store = openSemanticPostgresControl(path);
  try {
    const { active } = await cardWorkspace(store.db, 1, await postgresConnectionDigest("T1", config));
    const { deployment } = await observeDeployment(active.owner, active.sourceId, admin);
    if (!deployment) throw new Error("Missing deployment");
    const call = await prepareRead(active, "failure", config, await review(active, deployment));
    const { access, requestId, proof } = call.verified;
    const { row } = await preparePostgresDispatch(access, requestId, proof);
    const id = crypto.randomUUID();
    expect(await decideSemanticRead(access, row, proof, call.request, id, deployment)).toBe("CLAIMED");
    expect(await observePostgresRead(access, requestId, id, "observation-required")).toBe(true);
    const inspector = await call.grant.inspect();
    const inspect = () => reconcileSemanticPostgresRead(inspector.access, inspector.proof, requestId, id);
    expect((await inspect()).outcome).toBe("observation-required");
    const cancellation = await cancelPostgresRead(active.owner, requestId);
    const requested = await inspect();
    expect(requested).toMatchObject({ outcome: "observation-required", dispatch: "unknown",
      cancellationRequestedAt: expect.any(String), cancellationConfirmed: false,
      receiptIds: ["pg-pending-" + id, "pg-observed-" + id, cancellation.receiptId] });
    expect(await recordPostgresFailure(access, requestId, id, row.statement_digest, "57014")).toBe(true);
    const packet = await exportSemanticReviewPacket(active.owner, requestId);
    expect(await verifySemanticReviewPacket(packet.json, packet.digest)).toMatchObject({
      consistent: true, dispatch: "acknowledged", outcome: "failed", delivery: "not-released",
    });
    expect(await inspect()).toMatchObject({ outcome: "failed", delivery: "not-released", monetaryCost: "unpriced",
      dispatch: "acknowledged", cancellationRequestedAt: requested.cancellationRequestedAt, cancellationConfirmed: false,
      receiptIds: ["pg-pending-" + id, "pg-observed-" + id, "pg-failed-" + id, cancellation.receiptId] });
  } finally { store.close(); }
}
