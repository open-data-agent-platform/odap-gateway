import { join } from "node:path";
import type { Client } from "pg";
import { expect } from "vitest";
import { revokePostgresDelegation } from "../../lib/postgresql-agent";
import { stopPostgresRead } from "../../lib/postgresql-control";
import type { PostgresHostConfig } from "../../integrations/postgresql";
import { postgresConnectionDigest } from "../../integrations/postgresql/control";
import { deploymentImpact, observeDeployment } from "../../integrations/postgresql/deployment";
import type { DifyActor } from "../../integrations/postgresql/dify-mcp";
import { revokeRecipient } from "../../integrations/postgresql/disclosure";
import { openSemanticPostgresControl } from "../../integrations/postgresql/sqlite-control";
import { withMcp } from "../fixtures/dify-mcp";
import { cardReader, cardWorkspace } from "../fixtures/monthly-cards";
import { pgAgentOrigin } from "../fixtures/postgresql-agent";
import { initializeSemanticFixture } from "../fixtures/postgresql-local-store";
import { deploy } from "./deployment-cases";
import { runDifyWorkflow } from "./dify-workflow";
import { loseQueryReply } from "./recovery-cases";
import { prepareRead, review } from "./semantic-cases";

export async function difyCases(admin: Client, config: PostgresHostConfig,
  counts: () => Promise<number>, directory: string) {
  const path = join(directory, "mcp.db");
  initializeSemanticFixture(path);
  const store = openSemanticPostgresControl(path), db = store.db;
  try {
    const { active } = await cardWorkspace(db, 9, await postgresConnectionDigest("T1", config));
    const service = { ...active, ...await cardReader(active.owner, "active", "dify") };
    const { deployment } = await observeDeployment(active.owner, active.sourceId, admin);
    if (!deployment) throw new Error("Missing deployment");
    const terms = await review(active, deployment);
    const graph = await prepareRead(active, "graph", config, terms);
    const reads = new Map([[graph.grant.requestId, graph]]);
    for (const id of ["bound", "withdraw", "lost", "session", "late-withdraw", "late-session", "late-deploy", "changed"]) {
      reads.set(id, await prepareRead(service, id, config, terms));
    }
    const actor: DifyActor = { tenantId: "T1", kind: "service",
      agentId: service.agentId, principalId: service.reader.principalId };
    const checkpoints: { phase: string; claims: number; aggregates: number }[] = [];
    async function check(phase: string, expected: number) {
      const claims = await db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first<number>("n");
      expect(claims, phase).toBe(expected);
      await expect.poll(counts, { timeout: 3000 }).toBe(expected);
      const aggregates = await counts();
      expect(aggregates, phase).toBe(expected);
      checkpoints.push({ phase, claims: claims!, aggregates });
    }
    const refused = { status: "unavailable" };
    let withdraw: "withdraw" | "session" | null = null;
    let afterReservation: "late-withdraw" | "late-session" | "late-deploy" | null = null;
    let connected = true, expireOnResolve = false;
    let revokeOnLastRefresh = 0;
    await withMcp({
      origin: pgAgentOrigin, db,
      authenticate: async credential => {
        if (revokeOnLastRefresh && --revokeOnLastRefresh === 0) {
          await revokePostgresDelegation(service.reader, pgAgentOrigin, reads.get("bound")!.grant.delegationId);
        }
        // Change consent only once the actual successful observation has committed.
        if (withdraw && await db.prepare("SELECT 1 FROM postgresql_read_observations WHERE request_id=? AND outcome='succeeded'")
          .bind(withdraw).first()) {
          if (withdraw === "session") connected = false;
          else await revokeRecipient(active.owner, withdraw);
          withdraw = null;
        }
        // Exercise the final identity refresh, not the earlier preflight or resolver.
        if (afterReservation && await db.prepare(`SELECT 1 FROM pg_semantic_disclosures d
          JOIN postgresql_read_claims c ON d.tenant_id=c.tenant_id AND d.intent_id=c.intent_id
          WHERE c.request_id=? AND d.decision='authorized'`).bind(afterReservation).first()) {
          if (afterReservation === "late-session") connected = false;
          else if (afterReservation === "late-deploy") await deploy(admin, 3);
          else await revokeRecipient(active.owner, afterReservation);
          afterReservation = null;
        }
        return credential === "fixture" && connected ? actor : null;
      },
      lookup: async (_, id, operation) => {
        const read = reads.get(id);
        if (!read) return null;
        return { kind: "service", request: read.request, delegationId: read.grant.delegationId,
          signature: read.grant.signed(operation) };
      },
      resolve: async (tenant, ref) => {
        if (tenant !== "T1" || ref !== "cards-fixture") throw new Error("Unexpected connection");
        if (expireOnResolve) connected = false;
        return config;
      },
    }, async call => {
      const query = (id: string) => call("odap_query", id);
      const reason = (id: string) => call("odap_reason", id);
      const withheld = { decision: "unavailable", count: "", next: "inspect-original-request" };
      expect(await reason("bound")).toEqual({ status: "not-submitted" });
      expect(await runDifyWorkflow(call, "query", "graph", refused)).toEqual(withheld);
      expect(await reason("graph")).toEqual(refused);
      expect(await call("odap_query", "bound", { principalId: actor.principalId })).toEqual(refused);
      await check("inspection-and-substitution", 0);
      expireOnResolve = true;
      expect(await query("bound")).toEqual(refused);
      expect(connected).toBe(false);
      expireOnResolve = false;
      connected = true;
      await check("expired-before-connection", 0);
      expect(await graph.graph()).toMatchObject({ outcome: "succeeded", value: "4" });
      expect(await runDifyWorkflow(call, "query", "bound", { status: "authorized", value: "4" }))
        .toEqual({ decision: "authorized", count: "4", next: "none" });
      expect(await query("bound")).toEqual(refused);
      expect(await runDifyWorkflow(call, "reason", "bound", {
        status: "succeeded", delivery: "unconfirmed", monetaryCost: "unpriced",
      })).toEqual({ decision: "succeeded", delivery: "unconfirmed", cost: "unpriced", next: "do-not-resend", review: "" });
      await check("separate-grants-and-retry", 2);

      // Stopping future execution does not erase a committed observation. Losing
      // inspection consent during the final session refresh must hide it.
      await stopPostgresRead(service.reader, "bound");
      expect(await reason("bound")).toEqual({ status: "succeeded", delivery: "unconfirmed", monetaryCost: "unpriced" });
      revokeOnLastRefresh = 3; // HTTP authentication, verified holder, final status check
      expect(await runDifyWorkflow(call, "reason", "bound", refused)).toEqual({
        decision: "unavailable", delivery: "unknown", cost: "unknown", next: "contact-owner", review: "",
      });
      expect(revokeOnLastRefresh).toBe(0);
      expect(await reason("bound")).toEqual(refused);
      await check("inspection-revoked", 2);

      withdraw = "withdraw";
      expect(await runDifyWorkflow(call, "query", "withdraw", refused)).toEqual(withheld);
      expect(await query("withdraw")).toEqual(refused);
      expect(await runDifyWorkflow(call, "reason", "withdraw", {
        status: "succeeded", delivery: "denied", monetaryCost: "unpriced",
      })).toEqual({ decision: "succeeded", delivery: "denied", cost: "unpriced", next: "do-not-resend", review: "" });
      await check("withheld", 3);
      expect(await loseQueryReply(() => runDifyWorkflow(call, "query", "lost", refused))).toEqual(withheld);
      expect(await query("lost")).toEqual(refused);
      expect(await runDifyWorkflow(call, "reason", "lost", {
        status: "observation-required", delivery: "not-released", monetaryCost: "unpriced",
      })).toEqual({ decision: "observation-required", delivery: "not-released", cost: "unpriced",
        next: "reconcile-with-owner", review: "" });
      await check("lost-and-inspected", 4);
      withdraw = "session";
      expect(await query("session")).toEqual(refused);
      connected = true;
      expect(await reason("session")).toEqual({ status: "succeeded", delivery: "not-released", monetaryCost: "unpriced" });
      await check("expired-session", 5);

      for (const [id, expected] of [["late-withdraw", 6], ["late-session", 7], ["late-deploy", 8]] as const) {
        afterReservation = id;
        expect(await runDifyWorkflow(call, "query", id, refused)).toEqual(withheld);
        expect(afterReservation).toBeNull();
        expect(connected).toBe(id !== "late-session");
        connected = true;
        expect(await query(id)).toEqual(refused);
        expect(await reason(id)).toEqual({ status: "succeeded", delivery: "unconfirmed", monetaryCost: "unpriced" });
        const attempts = await db.prepare(`SELECT d.channel,d.decision FROM pg_semantic_disclosures d
          JOIN postgresql_read_claims c ON d.tenant_id=c.tenant_id AND d.intent_id=c.intent_id
          WHERE c.request_id=? ORDER BY d.id`).bind(id).all();
        expect(attempts.results).toEqual([
          { channel: "direct", decision: "authorized" }, { channel: "direct", decision: "denied" },
        ]);
        await check(id, expected);
      }

      // No owner observation has been made since the change during authentication.
      expect(await deploymentImpact(active.owner, active.releaseId)).toMatchObject({ status: "REAPPROVAL_REQUIRED" });
      expect(await runDifyWorkflow(call, "query", "changed", refused)).toEqual(withheld);
      // The ninth attempt is still available. The refusal must come from the semantic gate.
      expect(await db.prepare(`SELECT stage, reason, intent_id FROM pg_semantic_decisions
        WHERE tenant_id='T1' AND request_id='changed' ORDER BY id DESC LIMIT 1`).first())
        .toEqual({ stage: "preflight", reason: "REAPPROVAL_REQUIRED", intent_id: null });
      expect(await runDifyWorkflow(call, "reason", "changed", {
        status: "reapproval-required", next: "request-new-review",
      })).toEqual({ decision: "reapproval-required", delivery: "unknown", cost: "unknown",
        next: "request-new-review", review: "https://review.example.test/new" });
      await check("reapproval", 8);
      const revised = await observeDeployment(active.owner, active.sourceId, admin);
      expect(revised.deployment).toBeTruthy();
      expect(revised.deployment).not.toBe(deployment);
    });
    console.info(JSON.stringify({ transport: "http-mcp", workflowEngine: "graphon-0.10.0", checkpoints }));
  } finally { store.close(); }
}
