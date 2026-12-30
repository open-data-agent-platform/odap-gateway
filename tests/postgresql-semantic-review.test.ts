import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { approveRecipient, confirmDisclosure, reserveDisclosure, revokeRecipient } from "../integrations/postgresql/disclosure";
import { exportSemanticReviewPacket, verifySemanticReviewPacket } from "../integrations/postgresql/semantic-review-packet";
import { decideSemanticRead } from "../integrations/postgresql/semantic-control";
import { openSemanticPostgresControl } from "../integrations/postgresql/sqlite-control";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { observePostgresRead, preparePostgresDispatch } from "../lib/postgresql-control";
import { review } from "./cards-engine/semantic-cases";
import { cardWorkspace } from "./fixtures/monthly-cards";
import { initializeSemanticFixture } from "./fixtures/postgresql-local-store";

it("requires a matching reservation and current recipient at the last disclosure check", async () => {
  const directory = mkdtempSync(join(tmpdir(), "odap-disclosure-"));
  const file = join(directory, "isolated.db");
  initializeSemanticFixture(file);
  const store = openSemanticPostgresControl(file);
  try {
    const { active } = await cardWorkspace(store.db);
    const pin = await sha256Text("synthetic:disclosure");
    await store.db.prepare(`INSERT INTO pg_semantic_deployments
      (tenant_id,target,source_id,deployment_ref) VALUES('T1',?,?,?)`)
      .bind(active.source.table, active.sourceId, pin).run();
    const terms = await review(active, pin);
    const grant = await active.grant("synthetic-disclosure");
    const { access, proof, requestId } = await grant.verify();
    await approveRecipient(active.owner, requestId, active.reader.principalId, terms.bindingDigest);
    const { row } = await preparePostgresDispatch(access, requestId, proof);
    const intent = crypto.randomUUID();
    const request = { tenantId: "T1", principalId: active.reader.principalId, agentId: active.agentId,
      releaseId: active.releaseId, action: active.action, contractId: grant.contractId, ...terms };
    expect(await decideSemanticRead(access, row, proof, request, intent, pin)).toBe("CLAIMED");
    // Exercise ledger decisions only. No provider executes in this test.
    expect(await observePostgresRead(access, requestId, intent, "succeeded")).toBe(true);
    const confirm = (channel: "direct" | "cache") =>
      confirmDisclosure(access, proof, request, row, intent, channel, pin, true);
    expect(await confirm("direct")).toBe(false);
    expect(await reserveDisclosure(access, proof, request, row, intent, "direct", pin)).toBe("authorized");
    expect(await confirm("direct")).toBe(true);
    expect(await confirm("cache")).toBe(false);
    await revokeRecipient(active.owner, requestId);
    expect(await confirm("direct")).toBe(false);
    const packet = await exportSemanticReviewPacket(active.owner, requestId);
    expect(await verifySemanticReviewPacket(packet.json, packet.digest)).toMatchObject({
      consistent: true, outcome: "succeeded", lastDecision: "denied", delivery: "unconfirmed",
    });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("pins historical evidence, reports missing references and rejects changed or contradictory packets", async () => {
  const directory = mkdtempSync(join(tmpdir(), "odap-review-"));
  const file = join(directory, "isolated.db");
  initializeSemanticFixture(file);
  const store = openSemanticPostgresControl(file);
  try {
    const { active } = await cardWorkspace(store.db);
    const deploy = async (pin: string) => store.db.prepare(`INSERT INTO pg_semantic_deployments
      (tenant_id,target,source_id,deployment_ref) VALUES('T1',?,?,?)`)
      .bind(active.source.table, active.sourceId, pin).run();
    const original = await sha256Text("synthetic:original");
    await deploy(original);
    const terms = await review(active, original);
    const grant = await active.grant("synthetic-review");
    const { access, proof, requestId } = await grant.verify();
    const { row } = await preparePostgresDispatch(access, requestId, proof);
    const intent = crypto.randomUUID();
    expect(await decideSemanticRead(access, row, proof, {
      tenantId: "T1", principalId: active.reader.principalId, agentId: active.agentId, ...terms,
      releaseId: active.releaseId, action: active.action, contractId: grant.contractId,
    }, intent, original)).toBe("CLAIMED");
    const packet = () => exportSemanticReviewPacket(active.owner, requestId);
    const pending = await packet();
    // Control-only event, not evidence of a provider dispatch.
    expect(await observePostgresRead(access, requestId, intent, "observation-required")).toBe(true);
    const current = await packet();
    await deploy(await sha256Text("synthetic:replacement"));
    expect(await packet()).toEqual(current);
    const verify = verifySemanticReviewPacket;
    expect(await verify(current.json, current.digest)).toMatchObject({
      consistent: true, dispatch: "unknown", outcome: "observation-required", providerVerified: false,
    });
    expect(await verify(current.json, pending.digest)).toEqual({ consistent: false, gaps: ["digest"] });
    for (const value of ["0.5", "-0", "1e100", "[]", "{}"]) {
      const changed = current.json.replace('"unpriced"', value);
      expect(await verify(changed, await sha256Text(changed))).toEqual({ consistent: false, gaps: ["state"] });
    }
    const summary = JSON.parse(current.json);
    expect(summary.deployment).toBe(original);
    expect(summary.observationReceipt).toMatch(/^sha256:/);
    delete summary.release;
    delete summary.contract;
    expect(await verify(canonicalControlJson(summary), current.digest))
      .toEqual({ consistent: false, gaps: ["release", "contract"] });
    for (const patch of [{ claim: "denied" }, { dispatch: "acknowledged" }, { monetaryCost: 0 },
      { lastDecision: "authorized", decisionRef: original }, { delivery: "unconfirmed", reservationRef: original },
      { outcome: "failed", dispatch: "acknowledged" }, { binding: "not-a-digest" }, { token: "untrusted" }]) {
      const changed = canonicalControlJson({ ...JSON.parse(current.json), ...patch });
      expect((await verify(changed, await sha256Text(changed))).consistent).toBe(false);
    }
    await store.db.prepare("UPDATE control_memberships SET active=0 WHERE tenant_id='T1' AND principal_id=?")
      .bind(active.owner.principalId).run();
    await expect(packet()).rejects.toThrow();
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
