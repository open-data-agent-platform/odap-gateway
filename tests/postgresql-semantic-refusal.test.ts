import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkSemanticPostgresRead } from "../integrations/postgresql/control";
import { decideSemanticRead } from "../integrations/postgresql/semantic-control";
import { exportSemanticRefusalPacket as snapshot, exportSemanticReviewPacket,
  verifySemanticRefusalPacket as verify, verifySemanticReviewPacket } from "../integrations/postgresql/semantic-review-packet";
import { openSemanticPostgresControl } from "../integrations/postgresql/sqlite-control";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { preparePostgresDispatch, stopPostgresRead } from "../lib/postgresql-control";
import { review } from "./cards-engine/semantic-cases";
import { cardWorkspace } from "./fixtures/monthly-cards";
import { pgRun } from "./fixtures/postgresql-control";
import { initializeSemanticFixture } from "./fixtures/postgresql-local-store";

async function fixture(file: string, early: boolean) {
  initializeSemanticFixture(file);
  const store = openSemanticPostgresControl(file), { db } = store;
  try {
    const { active, issued } = await cardWorkspace(db, 1);
    const id = "unclaimed-private-request";
    const before = early ? await active.grant(id) : undefined;
    const deployment = await sha256Text("synthetic:active");
    const observe = (value: string) => pgRun(db, `INSERT INTO pg_semantic_deployments
      (tenant_id,target,source_id,deployment_ref) VALUES('T1',?,?,?)`, [active.source.table, active.sourceId, value]);
    await observe(deployment);
    const terms = await review(active, deployment);
    const grant = before ?? await active.grant(id);
    const { access, proof } = await grant.verify();
    const { row } = await preparePostgresDispatch(access, id, proof);
    const request = { tenantId: "T1", principalId: active.reader.principalId, agentId: active.agentId, ...terms,
      releaseId: active.releaseId, action: active.action, contractId: grant.contractId };
    const decide = (tenantId: string, intent: string | null = null) =>
      decideSemanticRead(access, row, proof, { ...request, tenantId }, intent, deployment);
    return { store, id, db, active, issued, terms, grant, request, deployment, observe, decide,
      exportPacket: () => snapshot(active.owner, id) };
  } catch (error) { store.close(); throw error; }
}

async function isolated(run: (ctx: Awaited<ReturnType<typeof fixture>>) => Promise<void>, early = false) {
  const directory = mkdtempSync(join(tmpdir(), "odap-refusal-"));
  try {
    const ctx = await fixture(join(directory, "isolated.db"), early);
    try { await run(ctx); } finally { ctx.store.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

it("exports the latest refusal to the resource owner only, preserving the original binding after drift", () =>
  isolated(async ({ active, issued, grant, deployment, terms, id, db, observe, decide, exportPacket }) => {
    await expect(exportPacket()).rejects.toThrow();
    expect(await decide("T2")).toBe("TENANT_CHANGED");
    const packet = await exportPacket();
    expect(await verify(packet.json, packet.digest)).toMatchObject({
      consistent: true, stage: "preflight", reason: "TENANT_CHANGED", claim: "absent-at-snapshot",
      dispatch: "unknown", delivery: "unknown", outcome: "unknown", monetaryCost: "unpriced",
      providerVerified: false, issuerAuthenticated: false, authorizationGranted: false,
    });
    expect(JSON.parse(packet.json)).toMatchObject({ binding: terms.bindingDigest, reviewedDeployment: deployment });
    for (const raw of [id, active.owner.principalId, active.reader.principalId, active.agentId, active.source.table,
      active.releaseId, grant.contractId, terms.recipient, terms.purpose, "2026-11-01", "SELECT", "T1", "T2"]) {
      expect(packet.json).not.toContain(raw);
    }
    for (const other of [active.reader, issued.owner, { ...active.owner, tenantId: "T2" }]) {
      await expect(snapshot(other, id)).rejects.toThrow();
    }
    await expect(exportSemanticReviewPacket(active.owner, id)).rejects.toThrow();
    expect((await verifySemanticReviewPacket(packet.json, packet.digest)).consistent).toBe(false);
    await observe(await sha256Text("synthetic:successor"));
    expect(await exportPacket()).toEqual(packet);
    expect(await decide("T1", crypto.randomUUID())).toBe("REAPPROVAL_REQUIRED");
    const later = await exportPacket();
    expect(JSON.parse(later.json)).toMatchObject({ stage: "claim", reason: "REAPPROVAL_REQUIRED", reviewedDeployment: deployment });
    expect(await verify(later.json, packet.digest)).toEqual({ consistent: false, gaps: ["digest"] });
    const first = JSON.parse(packet.json), next = JSON.parse(later.json);
    for (const change of [{ eventRef: first.eventRef }, { decisionRef: first.decisionRef },
      { reason: first.reason }, { reviewedDeployment: first.binding }, { contract: first.request }]) {
      const mixed = canonicalControlJson({ ...next, ...change });
      expect(await verify(mixed, await sha256Text(mixed))).toEqual({ consistent: false, gaps: ["decisionRef"] });
    }
    await pgRun(db, "UPDATE control_memberships SET active=0 WHERE tenant_id='T1' AND principal_id=?", [active.owner.principalId]);
    await expect(exportPacket()).rejects.toThrow();
  }));

it("does not fall back to a refusal after a later positive check, claim or refused replay", () =>
  isolated(async ({ decide, exportPacket, active, id }) => {
    expect(await decide("T2")).toBe("TENANT_CHANGED");
    const historical = await exportPacket();
    expect(await decide("T1")).toBe("CHECKED");
    await expect(exportPacket()).rejects.toThrow();
    expect(await decide("T1", crypto.randomUUID())).toBe("CLAIMED");
    await expect(exportPacket()).rejects.toThrow();
    expect(await decide("T2")).toBe("TENANT_CHANGED");
    await expect(exportPacket()).rejects.toThrow();
    expect((await verify(historical.json, historical.digest)).consistent).toBe(true);
    const claimed = await exportSemanticReviewPacket(active.owner, id);
    expect((await verify(claimed.json, claimed.digest)).consistent).toBe(false);
  }));

it("locates missing evidence and rejects unsupported or contradictory states even under a fresh pin", () =>
  isolated(async ({ decide, exportPacket, db, id }) => {
    await decide("T2", crypto.randomUUID());
    const packet = await exportPacket(), raw = JSON.parse(packet.json);
    const incomplete = { ...raw };
    delete incomplete.contract;
    delete incomplete.decisionRef;
    expect(await verify(canonicalControlJson(incomplete), packet.digest))
      .toEqual({ consistent: false, gaps: ["contract", "decisionRef"] });
    expect(await verify(packet.json, "")).toEqual({ consistent: false, gaps: ["expectedDigest"] });
    for (const change of [{ claim: "confirmed" }, { reason: "ALREADY_CLAIMED" }, { reason: "CHECKED" },
      { reason: "DELEGATION_REVOKED" }, { stage: "postflight" }, { outcome: "succeeded" },
      { delivery: "not-released" }, { dispatch: "not-submitted" }, { monetaryCost: 0 }, { binding: null },
      { reviewedDeployment: null }, { reason: "BINDING_MISSING" }, { extra: "private" }, { statement: "bad" }]) {
      const altered = canonicalControlJson({ ...raw, ...change });
      expect((await verify(altered, await sha256Text(altered))).consistent).toBe(false);
    }
    for (const invalid of [packet.json + " ", '{"reason":"private",' + packet.json.slice(1), "x".repeat(8193)]) {
      expect(await verify(invalid, await sha256Text(invalid))).toEqual({ consistent: false, gaps: ["format"] });
    }
    await pgRun(db, `INSERT INTO pg_semantic_decisions(tenant_id,request_id,stage,reason)
      VALUES('T1',?,'claim','private future reason')`, [id]);
    await expect(exportPacket()).rejects.toThrow("Semantic refusal evidence unavailable");
  }));

it("reports exhausted attempts only for a matching live request, never for an unrelated proof or stopped read", () =>
  isolated(async ({ active, id, grant, request, deployment, decide, exportPacket }) => {
    const winner = await active.grant("last-attempt");
    const valid = await grant.verify();
    const { access, proof } = await winner.verify();
    const { row } = await preparePostgresDispatch(access, winner.requestId, proof);
    expect(await decideSemanticRead(access, row, proof, { ...request, contractId: winner.contractId },
      crypto.randomUUID(), deployment)).toBe("CLAIMED");
    await expect(grant.verify()).rejects.toThrow();
    const check = async (candidate: typeof request, expected: string, presented = valid.proof) => {
      expect(await checkSemanticPostgresRead(valid.access, id, presented, candidate)).toBe("denied");
      const packet = await exportPacket();
      expect(await verify(packet.json, packet.digest)).toMatchObject({
        consistent: true, stage: "preflight", reason: expected, providerVerified: false, monetaryCost: "unpriced",
      });
    };
    await check(request, "ATTEMPT_BUDGET_EXHAUSTED");
    await check(request, "AUTHORITY_UNAVAILABLE", proof);
    await check({ ...request, recipient: "other" }, "AUTHORITY_UNAVAILABLE");
    await check({ ...request, tenantId: "T2" }, "AUTHORITY_UNAVAILABLE");
    expect(await decide("T2", crypto.randomUUID())).toBe("TENANT_CHANGED");
    expect(await decide("T1", crypto.randomUUID())).toBe("ATTEMPT_BUDGET_EXHAUSTED");
    await stopPostgresRead(active.owner, id);
    await check(request, "AUTHORITY_UNAVAILABLE");
    expect(await decide("T1", crypto.randomUUID())).toBe("BINDING_OR_AUTHORITY_CHANGED");
  }));

it("never fills a missing pin from a later review", () =>
  isolated(async ({ decide, exportPacket }) => {
    expect(await decide("T1")).toBe("BINDING_MISSING");
    const packet = await exportPacket();
    expect(JSON.parse(packet.json)).toMatchObject({ binding: null, reviewedDeployment: null });
    expect(await verify(packet.json, packet.digest)).toMatchObject({ consistent: true, reason: "BINDING_MISSING" });
  }, true));
