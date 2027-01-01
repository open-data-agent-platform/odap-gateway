import { join } from "node:path";
import type { Client } from "pg";
import { expect } from "vitest";
import { revokePostgresDelegation } from "../../lib/postgresql-agent";
import type { PostgresHostConfig } from "../../integrations/postgresql";
import { checkSemanticPostgresRead, deliverSemanticPostgresRead, postgresConnectionDigest } from "../../integrations/postgresql/control";
import { deploymentImpact, observeDeployment } from "../../integrations/postgresql/deployment";
import { approveRecipient, revokeRecipient } from "../../integrations/postgresql/disclosure";
import { openSemanticPostgresControl } from "../../integrations/postgresql/sqlite-control";
import { cardWorkspace } from "../fixtures/monthly-cards";
import { pgAgentOrigin } from "../fixtures/postgresql-agent";
import { initializeSemanticFixture } from "../fixtures/postgresql-local-store";
import { prepareRead, review } from "./semantic-cases";
import { compareSemanticDisclosures, exportSemanticDisclosures, exportSemanticReviewPacket, verifySemanticDisclosures,
  verifySemanticReviewPacket } from "../../integrations/postgresql/semantic-review-packet";
import { runReadGraph } from "./graph";

export async function disclosureCases(admin: Client, config: PostgresHostConfig,
  counts: () => Promise<number>, directory: string) {
  const path = join(directory, "disclosure.db");
  initializeSemanticFixture(path);
  const store = openSemanticPostgresControl(path), db = store.db;
  try {
    const { active } = await cardWorkspace(db, 10, await postgresConnectionDigest("T1", config));
    const { owner, reader } = active;
    const observed = await observeDeployment(owner, active.sourceId, admin);
    if (!observed.deployment) throw new Error("Missing deployment");
    const terms = await review(active, observed.deployment);
    const prepare = (id: string, permit = true) => prepareRead(active, id, config, terms, undefined, permit);
    const denied = { delivery: "denied" };
    const check = async (expected: number) => {
      const claims = await db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first<number>("n");
      expect(claims).toBe(expected);
      await expect.poll(counts, { timeout: 3000 }).toBe(expected);
      expect(await counts()).toBe(expected);
    };
    const readAttempts = async () => (await db.prepare(
      "SELECT channel,decision FROM pg_semantic_disclosures ORDER BY id").all()).results ?? [];

    // The real graph carries statuses only. Revoke recipient access after the
    // warehouse observation and receipt commit, not the execution grant.
    const call = await prepare("withdrawn");
    const { access, proof } = call.verified;
    await expect(revokeRecipient(reader, "withdrawn")).rejects.toThrow();
    const trace: unknown[] = [], modelInput: unknown[] = [];
    await runReadGraph(() => checkSemanticPostgresRead(access, "withdrawn", proof, call.request), async () => {
      const result = await call.run();
      if (result.outcome !== "succeeded") throw new Error("Missing execution: " + result.outcome + "/" + result.claim);
      const { intentId } = result;
      expect(result).toEqual({ outcome: "succeeded", claim: "confirmed", requestId: "withdrawn", intentId,
        receiptId: "pg-observed-" + intentId, statementDigest: expect.any(String), monetaryCost: "unpriced" });
      const history = () => db.prepare(`SELECT o.outcome, r.payload FROM postgresql_read_observations o
        JOIN evidence_receipts r ON r.tenant_id=o.tenant_id AND r.id='pg-observed-'||o.intent_id
        WHERE o.tenant_id='T1' AND o.request_id='withdrawn' AND o.intent_id=?`).bind(intentId).first<{outcome: string; payload: string}>();
      const before = await history();
      expect(before?.outcome).toBe("succeeded");
      expect(JSON.parse(before!.payload)).not.toHaveProperty("value");
      await check(1);
      await revokeRecipient(owner, "withdrawn");
      for (const channel of ["direct", "cache", "retry"] as const) {
        const outbound = await call.deliver(result, channel);
        trace.push(JSON.stringify(outbound));
        if ("value" in outbound) modelInput.push(outbound.value);
        expect(outbound).toEqual(denied);
      }
      expect(await history()).toEqual(before);
      return "denied";
    });
    expect(trace).toEqual(Array(3).fill(JSON.stringify(denied)));
    expect(modelInput).toEqual([]);
    const first = await readAttempts();
    expect(first).toEqual(["direct", "cache", "retry"].map(channel => ({ channel, decision: "denied" })));
    const packet = await exportSemanticReviewPacket(active.owner, "withdrawn");
    expect(await verifySemanticReviewPacket(packet.json, packet.digest)).toMatchObject({
      consistent: true, outcome: "succeeded", lastDecision: "denied", delivery: "not-released",
    });
    const { review: claimed, disclosures } = await exportSemanticDisclosures(owner, "withdrawn");
    expect(claimed).toEqual(packet);
    const summary = await verifySemanticDisclosures(packet.json, packet.digest, disclosures.json, disclosures.digest);
    const withheld = { denied: 1, authorized: 0, unconfirmed: 0 };
    expect(summary).toMatchObject({ consistent: true, providerVerified: false, outcome: "succeeded",
      eventCount: 3, delivery: "not-released", channels: { direct: withheld, cache: withheld, retry: withheld } });
    expect(disclosures.json).not.toMatch(/withdrawn|google:|T1|card_|"value"|amount|principal/);
    await check(1);

    const noConsent = await prepare("absent", false);
    await expect(approveRecipient(reader, "absent", reader.principalId, terms.bindingDigest)).rejects.toThrow();
    await expect(approveRecipient(owner, "absent", owner.principalId, terms.bindingDigest)).rejects.toThrow();
    await expect(approveRecipient(owner, "absent", reader.principalId, "other")).rejects.toThrow();
    const noResult = await noConsent.run();
    expect(noResult.outcome).toBe("succeeded");
    expect(await noConsent.deliver(noResult)).toEqual(denied);
    await expect(approveRecipient(owner, "absent", reader.principalId, terms.bindingDigest)).rejects.toThrow();
    await check(2);

    const allowed = await prepare("approved");
    const held = await allowed.run();
    expect(held.outcome).toBe("succeeded");
    expect(await allowed.deliver(JSON.parse(JSON.stringify(held)))).toEqual(denied);
    expect(await call.deliver(held)).toEqual(denied);
    const v = allowed.verified;
    expect(await deliverSemanticPostgresRead({ ...v.access, tenantId: "T2" }, v.proof, allowed.request, held,
      "cache", async () => config)).toEqual(denied);
    for (const change of [{ tenantId: "T2" }, { recipient: "other" }, { principalId: "other" },
      { purpose: "export" }, { agentId: "other" }, { bindingDigest: "other" }, { action: {} }]) {
      expect(await allowed.deliver(held, "cache", { ...allowed.request, ...change })).toEqual(denied);
    }
    const race = await Promise.all([allowed.deliver(held, "direct"), allowed.deliver(held, "cache")]);
    expect(race).toContainEqual({ delivery: "authorized", value: "4" });
    expect(race).toContainEqual({ delivery: "unconfirmed" });
    const reserved = await exportSemanticDisclosures(owner, "approved");
    expect(await allowed.deliver(held, "retry")).toEqual({ delivery: "unconfirmed" });
    await revokeRecipient(owner, "approved");
    expect(await allowed.deliver(held, "cache")).toEqual(denied);
    const retried = await exportSemanticDisclosures(owner, "approved");
    const history = await compareSemanticDisclosures(reserved, retried);
    expect(history).toMatchObject({ consistent: true, comparison: "compatible", appendedEvents: 2,
      reservationAdded: false, chronologyVerified: false,
      before: { delivery: "unconfirmed", outcome: "succeeded" },
      after: { delivery: "unconfirmed", lastDecision: "denied", outcome: "succeeded", monetaryCost: "unpriced" } });
    if (!history.consistent) throw new Error("Inconsistent delivery history");
    expect(history.after.channels.retry.unconfirmed - history.before.channels.retry.unconfirmed).toBe(1);
    expect(history.after.channels.cache.denied - history.before.channels.cache.denied).toBe(1);
    expect(JSON.stringify(history)).not.toMatch(/sha256|google:|T1|card_|"value"|amount|principal/);
    await check(3);

    const revoked = await prepare("revoked");
    const old = await revoked.run();
    expect(old.outcome).toBe("succeeded");
    await revokePostgresDelegation(reader, pgAgentOrigin, revoked.grant.delegationId);
    expect(await revoked.deliver(old, "cache")).toEqual(denied);
    await check(4);

    const cached = await prepare("late-cache");
    const cachedHandle = await cached.run();
    expect(cachedHandle.outcome).toBe("succeeded");
    const { access: viewer, proof: authorization } = cached.verified;
    expect(await deliverSemanticPostgresRead(viewer, authorization, cached.request, cachedHandle,
      "cache", async () => config, async () => {
        await revokePostgresDelegation(reader, pgAgentOrigin, cached.grant.delegationId);
        return true;
      })).toEqual(denied);
    expect((await readAttempts()).slice(-2)).toEqual([
      { channel: "cache", decision: "authorized" }, { channel: "cache", decision: "denied" },
    ]);
    await check(5);

    const retry = await prepare("late-retry");
    const retryHandle = await retry.run();
    expect(retryHandle.outcome).toBe("succeeded");
    expect(await deliverSemanticPostgresRead(retry.verified.access, retry.verified.proof, retry.request, retryHandle,
      "retry", async () => config, () => { throw new Error("Session unavailable"); })).toEqual(denied);
    expect((await readAttempts()).slice(-2)).toEqual([
      { channel: "retry", decision: "authorized" }, { channel: "retry", decision: "denied" },
    ]);
    expect(await retry.deliver(retryHandle, "direct")).toEqual({ delivery: "unconfirmed" });
    await check(6);

    // Cover both a catalog read with insufficient evidence and a failed relation lock.
    for (const [id, channel, change, restore, expected] of [
      ["late-missing-key", "cache", "ALTER TABLE metrics.card_month DROP CONSTRAINT card_month_pkey",
        "ALTER TABLE metrics.card_month ADD PRIMARY KEY (tenant_id, report_month, card_id)", 7],
      ["late-missing-table", "retry", "ALTER TABLE metrics.card_month RENAME TO unavailable_month",
        "ALTER TABLE metrics.unavailable_month RENAME TO card_month", 8],
    ] as const) {
      const uncertain = await prepare(id);
      const prior = await uncertain.run();
      expect(prior.outcome).toBe("succeeded");
      await check(expected);
      expect(await deliverSemanticPostgresRead(uncertain.verified.access, uncertain.verified.proof, uncertain.request,
        prior, channel, async () => config, async () => {
          await admin.query(change);
          return true;
        })).toEqual(denied);
      expect((await readAttempts()).slice(-2)).toEqual([
        { channel, decision: "authorized" }, { channel, decision: "denied" },
      ]);
      expect(await deploymentImpact(owner, active.releaseId)).toMatchObject({ status: "DEPLOYMENT_UNVERIFIED" });
      await admin.query(restore);
      expect((await observeDeployment(owner, active.sourceId, admin)).deployment).toBe(observed.deployment);
      expect(await uncertain.deliver(prior, "retry")).toEqual({ delivery: "unconfirmed" });
      await check(expected);
      console.info(JSON.stringify({ id, channel, status: "DEPLOYMENT_UNVERIFIED", claims: expected, aggregates: await counts() }));
    }

    const drift = await prepare("changed");
    const past = await drift.run();
    expect(past.outcome).toBe("succeeded");
    await admin.query(`ALTER TABLE metrics.card_month DROP COLUMN is_active,
      ADD COLUMN is_active boolean GENERATED ALWAYS AS (successful_txn_count >= 3) STORED NOT NULL`);
    expect(await drift.deliver(past, "cache")).toEqual(denied);
    expect(await deploymentImpact(owner, active.releaseId)).toMatchObject({ status: "REAPPROVAL_REQUIRED" });
    await check(9);
    const attempts = await readAttempts();
    expect(attempts.filter(a => a.decision === "authorized")).toHaveLength(5);
    console.info(JSON.stringify({ warehouse: "succeeded", afterWithdrawal: first, withheldModelInputs: modelInput.length,
      executionCount: await counts(), deliveryReservations: attempts.filter(a => a.decision === "authorized").length,
      acknowledgement: "unknown", cost: "unpriced" }));
  } finally { store.close(); }
}
