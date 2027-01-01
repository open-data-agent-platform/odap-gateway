import { join } from "node:path";
import type { Client } from "pg";
import { observeDeployment } from "../../integrations/postgresql/deployment";
import { expect } from "vitest";
import { checkSemanticPostgresRead, deliverSemanticPostgresRead, executeSemanticPostgresRead,
  postgresConnectionDigest } from "../../integrations/postgresql/control";
import { approveRecipient, type DisclosureChannel } from "../../integrations/postgresql/disclosure";
import type { PostgresHostConfig } from "../../integrations/postgresql";
import { registerSemanticReview, type SemanticRequest } from "../../integrations/postgresql/semantic-control";
import { exportSemanticRefusalPacket, verifySemanticRefusalPacket } from "../../integrations/postgresql/semantic-review-packet";
import { openPostgresSqliteControl, openSemanticPostgresControl } from "../../integrations/postgresql/sqlite-control";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { revokePostgresDelegation } from "../../lib/postgresql-agent";
import { approvePostgresRevision, claimPostgresRead, inspectPostgresRead, preparePostgresDispatch,
  promotePostgresRevision, proposePostgresRevision, validatePostgresRevision } from "../../lib/postgresql-control";
import { cardWorkspace, reportZone } from "../fixtures/monthly-cards";
import { pgAgentOrigin } from "../fixtures/postgresql-agent";
import { initializeSemanticFixture } from "../fixtures/postgresql-local-store";
import { runReadGraph } from "./graph";

type Line = Awaited<ReturnType<typeof cardWorkspace>>["active"];
export async function review(line: Line, deploymentRef: string, releaseId = line.releaseId,
  evidenceRef = "fixture:" + line.line) {
  const digest = await sha256Text(canonicalControlJson(line.definition));
  const terms = { unit: "card", grain: "tenant-month-card", zone: reportZone, purpose: "monthly-report",
    recipient: "internal-review", rule: line.line === "issued" ? "issuance-v1" :
      line.sourceId === "active-source-v2" ? "minimum-3" : "minimum-1",
    dependencyRevision: line.sourceId, deploymentRef, evidenceRef };
  await expect(registerSemanticReview(line.reader, releaseId, digest, line.action, terms)).rejects.toThrow();
  await expect(registerSemanticReview(line.owner, releaseId, digest, line.action, { ...terms, evidenceRef: "" })).rejects.toThrow();
  await expect(registerSemanticReview(line.owner, releaseId, digest, line.action,
    { ...terms, deploymentRef: "sha256:" + "0".repeat(64) })).rejects.toThrow();
  const bindingDigest = await registerSemanticReview(line.owner, releaseId, digest, line.action, terms);
  return { bindingDigest, purpose: terms.purpose, recipient: terms.recipient };
}

// A new internal review of an identical definition tests binding rotation independently of SQL drift.
export async function replaceReview(line: Line, deploymentRef: string) {
  const revisionId = "renewed-revision", approvalId = "renewed-approval", releaseId = "renewed-release";
  const { definitionDigest } = await proposePostgresRevision({ ...line.owner, principalId: "google:reviewer" },
    { revisionId, definition: line.definition, provenanceRef: "synthetic:renewal" });
  const input = { revisionId, reviewedDigest: definitionDigest, evidenceRef: "synthetic:renewal" };
  await validatePostgresRevision(line.owner, input);
  await approvePostgresRevision(line.owner, { ...input, approvalId });
  await promotePostgresRevision(line.owner, { revisionId, approvalId, releaseId });
  return review(line, deploymentRef, releaseId);
}

export async function prepareRead(line: Line, id: string, config: PostgresHostConfig,
  terms: { bindingDigest: string; purpose: string; recipient: string }, early?: Awaited<ReturnType<Line["grant"]>>,
  permitDelivery = true) {
  const grant = early ?? await line.grant(id);
  const verified = await grant.verify();
  if (permitDelivery) await approveRecipient(line.owner, id, line.reader.principalId, terms.bindingDigest);
  const request: SemanticRequest = { tenantId: "T1", principalId: line.reader.principalId, agentId: line.agentId,
    releaseId: line.releaseId, action: structuredClone(line.action), contractId: grant.contractId, ...terms };
  let resolutions = 0;
  const run = (between?: () => Promise<unknown>) => executeSemanticPostgresRead(verified.access, id, verified.proof,
    request, async (tenantId, ref) => {
      if (tenantId !== "T1" || ref !== "cards-fixture") throw new Error("Unknown fixture");
      resolutions++;
      await between?.();
      return config;
    });
  const deliver = (handle: object, channel: DisclosureChannel = "direct", scope = request) =>
    deliverSemanticPostgresRead(verified.access, verified.proof, scope, handle, channel, async () => config);
  const graph = async (between?: () => Promise<unknown>) => {
    let result: Awaited<ReturnType<typeof run>> | undefined;
    await runReadGraph(() => checkSemanticPostgresRead(verified.access, id, verified.proof, request), async () => {
      result = await run(between);
      if (result.outcome === "succeeded") return "executed";
      expect(result.claim).toBe("denied");
      return "denied";
    });
    if (result?.outcome !== "succeeded") return result;
    return { ...result, ...await deliver(result) };
  };
  return { request, verified, grant, run, deliver, graph, resolutions: () => resolutions };
}

export async function budgetCases(admin: Client, config: PostgresHostConfig, counts: () => Promise<number>, directory: string) {
  const path = join(directory, "attempts.db");
  initializeSemanticFixture(path);
  const store = openSemanticPostgresControl(path);
  const { db } = store;
  try {
    const { active, issued } = await cardWorkspace(db, 1, await postgresConnectionDigest("T1", config));
    const a = await observeDeployment(active.owner, active.sourceId, admin);
    const b = await observeDeployment(issued.owner, issued.sourceId, admin);
    if (!a.deployment || !b.deployment) throw new Error("Missing deployment");
    const terms = await review(active, a.deployment);
    const prepare = (id: string) => prepareRead(active, id, config, terms);
    const waiting = await prepare("waiting"), last = await prepare("last"), later = await prepare("later");
    async function check(step: string, expected: number) {
      const claims = await db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first<number>("n");
      expect(claims).toBe(expected);
      await expect.poll(counts, { timeout: 3000 }).toBe(expected);
      const aggregates = await counts();
      expect(aggregates).toBe(expected);
      console.info(JSON.stringify({ step, claims, aggregates }));
    }
    async function refusal(id: string, stage: "preflight" | "claim") {
      expect(await inspectPostgresRead(active.reader, id)).toMatchObject({
        contractState: "authorized", intent_id: null, used_attempts: 1, limit_attempts: 1,
      });
      const packet = await exportSemanticRefusalPacket(active.owner, id);
      expect(await verifySemanticRefusalPacket(packet.json, packet.digest)).toMatchObject({
        consistent: true, stage, reason: "ATTEMPT_BUDGET_EXHAUSTED", claim: "absent-at-snapshot",
        dispatch: "unknown", monetaryCost: "unpriced", providerVerified: false,
      });
    }
    await check("before", 0);
    // Spend the one attempt after the graph and host checks, before the waiting claim.
    const result = await waiting.graph(async () => {
      const winner = await last.run();
      expect(winner).toMatchObject({ outcome: "succeeded", claim: "confirmed" });
      expect(await last.deliver(winner)).toMatchObject({ delivery: "authorized", value: "4" });
      await check("last-attempt", 1);
    });
    expect(result).toMatchObject({ outcome: "not-submitted", claim: "denied" });
    expect(JSON.stringify(result)).not.toContain("ATTEMPT_BUDGET_EXHAUSTED");
    await refusal("waiting", "claim");
    await check("exhausted-claim", 1);
    expect(await later.graph()).toBeUndefined();
    expect(later.resolutions()).toBe(0);
    await refusal("later", "preflight");
    await check("exhausted-preflight", 1);
    const other = await prepareRead(issued, "independent", config, await review(issued, b.deployment));
    expect(await other.graph()).toMatchObject({ outcome: "succeeded", claim: "confirmed", value: "5" });
    await check("separate-issuance-budget", 2);
  } finally { store.close(); }
}

export async function semanticCases(admin: Client, config: PostgresHostConfig, counts: () => Promise<number>, directory: string) {
  const path = join(directory, "semantic.db");
  initializeSemanticFixture(path);
  expect(() => openPostgresSqliteControl(path)).toThrow();
  const store = openSemanticPostgresControl(path);
  const db = store.db;
  try {
    const { active, issued } = await cardWorkspace(db, 6, await postgresConnectionDigest("T1", config));
    const early = await active.grant("early");
    const a = await observeDeployment(active.owner, active.sourceId, admin);
    const b = await observeDeployment(issued.owner, issued.sourceId, admin);
    if (!a.deployment || !b.deployment) throw new Error("Missing deployment");
    const activeRef = a.deployment;
    const terms = { active: await review(active, activeRef), issued: await review(issued, b.deployment) };
    const checkpoints: { step: string; claims: number; aggregates: number }[] = [];
    async function check(step: string, expected: number) {
      const claims = await db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first<number>("n");
      expect(claims, step).toBe(expected);
      await expect.poll(counts, { timeout: 3000 }).toBe(expected);
      const aggregates = await counts();
      expect(aggregates, step).toBe(expected);
      checkpoints.push({ step, claims: claims!, aggregates });
    }
    const decision = (id: string) => db.prepare(`SELECT stage,reason,intent_id FROM pg_semantic_decisions
      WHERE request_id=? ORDER BY id DESC LIMIT 1`).bind(id).first();
    const prepare = (line: Line, id: string) => prepareRead(line, id, config, terms[line.line],
      id === "early" ? early : undefined, id !== "early");
    await check("before", 0);
    const first = await prepare(active, "first");
    expect(await first.graph()).toMatchObject({ outcome: "succeeded", value: "4", claim: "confirmed" });
    await check("active", 1);
    expect(await decision("first")).toMatchObject({ stage: "claim", reason: "CLAIMED" });
    const race = await prepare(active, "race");
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const waitForBoth = () => {
      if (race.resolutions() === 2) release();
      return barrier;
    };
    const results = await Promise.all([race.graph(waitForBoth), race.graph(waitForBoth)]);
    expect(results.filter(r => r?.outcome === "succeeded")).toHaveLength(1);
    expect(results.filter(r => r?.claim === "denied")).toHaveLength(1);
    await check("race", 2);
    expect(await decision("race")).toMatchObject({ reason: "ALREADY_CLAIMED", intent_id: null });
    await expect(exportSemanticRefusalPacket(active.owner, "race")).rejects.toThrow();

    for (const [id, change, reason] of [
      ["early", {}, "BINDING_MISSING"],
      ["tenant", { tenantId: "T2" }, "TENANT_CHANGED"],
      ["month", { action: { ...active.action, parameters: { month: "2026-12-01", flag: true } } }, "PARAMETERS_CHANGED"],
      ["agent", { agentId: "issued-agent" }, "AGENT_CHANGED"],
      ["principal", { principalId: issued.reader.principalId }, "PRINCIPAL_CHANGED"],
      ["digest", { bindingDigest: terms.issued.bindingDigest }, "BINDING_OR_AUTHORITY_CHANGED"],
      ["recipient", { recipient: "other" }, "BINDING_OR_AUTHORITY_CHANGED"],
      ["purpose", { purpose: "other" }, "BINDING_OR_AUTHORITY_CHANGED"],
      ["revoked", {}, "DELEGATION_REVOKED"],
    ] as const) {
      const call = await prepare(active, id);
      Object.assign(call.request, change);
      if (id === "revoked") await revokePostgresDelegation(active.reader, pgAgentOrigin, call.grant.delegationId);
      if (["tenant", "month", "agent"].includes(id)) expect(await call.graph(), id).toBeUndefined();
      else expect(await call.run(), id).toMatchObject({ outcome: "not-submitted", claim: "denied" });
      expect(call.resolutions()).toBe(0);
      expect(await decision(id)).toEqual({ stage: "preflight", reason, intent_id: null });
      const packet = await exportSemanticRefusalPacket(active.owner, id);
      expect(await verifySemanticRefusalPacket(packet.json, packet.digest)).toMatchObject({
        consistent: true, stage: "preflight", reason, claim: "absent-at-snapshot", providerVerified: false,
      });
      expect(JSON.parse(packet.json).binding).toBe(id === "early" ? null : terms.active.bindingDigest);
      await check(id, 2);
    }
    const attempt = await prepare(active, "changed");
    expect(await attempt.run(async () => { attempt.request.agentId = "issued-agent"; })).toMatchObject({ claim: "denied" });
    expect(await decision("changed")).toEqual({ stage: "claim", reason: "AGENT_CHANGED", intent_id: null });
    const refused = await exportSemanticRefusalPacket(active.owner, "changed");
    expect(await verifySemanticRefusalPacket(refused.json, refused.digest))
      .toMatchObject({ consistent: true, stage: "claim", reason: "AGENT_CHANGED" });
    await check("changed-after-preflight", 2);
    const old = await prepare(active, "old");
    const { access, proof } = old.verified;
    const { row } = await preparePostgresDispatch(access, "old", proof);
    await expect(claimPostgresRead(access, row, "legacy", proof)).rejects.toThrow();
    expect(await old.run(() => replaceReview(active, activeRef))).toMatchObject({ outcome: "not-submitted", claim: "denied" });
    expect(old.resolutions()).toBe(1);
    expect(await decision("old")).toEqual({ stage: "claim", reason: "BINDING_SUPERSEDED", intent_id: null });
    expect(await inspectPostgresRead(active.reader, "old")).toMatchObject({ intent_id: null, contractState: "authorized" });
    await check("review-switched", 2);
    const other = await prepare(issued, "other");
    expect(await other.graph()).toMatchObject({ outcome: "succeeded", claim: "confirmed", value: "5" });
    await check("issuance", 3);
    const audit = await db.prepare("SELECT stage,reason,count(*) AS n FROM pg_semantic_decisions GROUP BY stage,reason ORDER BY stage,reason").all();
    expect(audit.success).toBe(true);
    console.info(JSON.stringify({ checkpoints, decisions: audit.results }));
  } finally { store.close(); }
}
