import { join } from "node:path";
import type { Client } from "pg";
import { expect } from "vitest";
import type { PostgresHostConfig } from "../../integrations/postgresql";
import { postgresConnectionDigest } from "../../integrations/postgresql/control";
import { observeDeployment } from "../../integrations/postgresql/deployment";
import type { DifyActor } from "../../integrations/postgresql/dify-mcp";
import { revokeRecipient } from "../../integrations/postgresql/disclosure";
import { openSemanticPostgresControl } from "../../integrations/postgresql/sqlite-control";
import { withMcp } from "../fixtures/dify-mcp";
import { cardReader, cardWorkspace } from "../fixtures/monthly-cards";
import { pgAgentOrigin } from "../fixtures/postgresql-agent";
import { initializeSemanticFixture } from "../fixtures/postgresql-local-store";
import { loseQueryReply } from "./recovery-cases";
import { prepareRead, review } from "./semantic-cases";

export async function difyCases(admin: Client, config: PostgresHostConfig,
  counts: () => Promise<number>, directory: string) {
  const path = join(directory, "mcp.db");
  initializeSemanticFixture(path);
  const store = openSemanticPostgresControl(path), db = store.db;
  try {
    const { active } = await cardWorkspace(db, 8, await postgresConnectionDigest("T1", config));
    const service = { ...active, ...await cardReader(active.owner, "active", "dify") };
    const { deployment } = await observeDeployment(active.owner, active.sourceId, admin);
    if (!deployment) throw new Error("Missing deployment");
    const terms = await review(active, deployment);
    const graph = await prepareRead(active, "graph", config, terms);
    const reads = new Map([[graph.grant.requestId, graph]]);
    for (const id of ["bound", "withdraw", "lost", "session"]) {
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
    let connected = true, expireOnResolve = false;
    await withMcp({
      origin: pgAgentOrigin, db,
      authenticate: async credential => {
        // Change consent only once the actual successful observation has committed.
        if (withdraw && await db.prepare("SELECT 1 FROM postgresql_read_observations WHERE request_id=? AND outcome='succeeded'")
          .bind(withdraw).first()) {
          if (withdraw === "session") connected = false;
          else await revokeRecipient(active.owner, withdraw);
          withdraw = null;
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
      expect(await reason("bound")).toEqual({ status: "not-submitted" });
      expect(await query("graph")).toEqual(refused);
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
      expect(await query("bound")).toEqual({ status: "authorized", value: "4" });
      expect(await query("bound")).toEqual(refused);
      expect(await reason("bound")).toEqual({ status: "succeeded", delivery: "unconfirmed", monetaryCost: "unpriced" });
      await check("separate-grants-and-retry", 2);

      withdraw = "withdraw";
      expect(await query("withdraw")).toEqual(refused);
      expect(await query("withdraw")).toEqual(refused);
      expect(await reason("withdraw")).toEqual({ status: "succeeded", delivery: "denied", monetaryCost: "unpriced" });
      await check("withheld", 3);
      expect(await loseQueryReply(() => query("lost"))).toEqual(refused);
      expect(await query("lost")).toEqual(refused);
      expect(await reason("lost")).toEqual({ status: "observation-required", delivery: "not-released", monetaryCost: "unpriced" });
      await check("lost-and-inspected", 4);
      withdraw = "session";
      expect(await query("session")).toEqual(refused);
      connected = true;
      expect(await reason("session")).toEqual({ status: "succeeded", delivery: "not-released", monetaryCost: "unpriced" });
      await check("expired-session", 5);
    });
    console.info(JSON.stringify({ transport: "http-mcp", checkpoints }));
  } finally { store.close(); }
}
