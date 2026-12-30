import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Client } from "pg";
import { expect } from "vitest";
import type { PostgresHostConfig } from "../../integrations/postgresql";
import { checkSemanticPostgresRead, postgresConnectionDigest } from "../../integrations/postgresql/control";
import { observeDeployment } from "../../integrations/postgresql/deployment";
import { revokeRecipient } from "../../integrations/postgresql/disclosure";
import { reconcileSemanticPostgresRead } from "../../integrations/postgresql/reconciliation";
import { openSemanticPostgresControl } from "../../integrations/postgresql/sqlite-control";
import { revokePostgresDelegation } from "../../lib/postgresql-agent";
import { cardReader, cardWorkspace } from "../fixtures/monthly-cards";
import { pgAgentOrigin } from "../fixtures/postgresql-agent";
import { initializeSemanticFixture } from "../fixtures/postgresql-local-store";
import { runReadGraph } from "./graph";
import { loseQueryReply } from "./recovery-cases";
import { prepareRead, review } from "./semantic-cases";

type Read = Awaited<ReturnType<typeof prepareRead>>;
type Scenario = "reject" | "revoke" | "deny" | "allow" | "driver" | "host";
type RunSdk = (call: Read, scenario: Scenario, actor?: Read) => Promise<Awaited<ReturnType<Read["run"]>> | undefined>;

function preflight(call: Read, actor = call) {
  const { access, proof } = actor.verified;
  return checkSemanticPostgresRead(access, call.grant.requestId, proof, call.request);
}

// Only operation names and statuses cross the pipe. The authenticated host keeps
// the request, decision, execution handle and recipient authorization.
async function withSdk(reader: Parameters<typeof revokePostgresDelegation>[0],
  body: (run: RunSdk) => Promise<void>) {
  const child = spawn(process.env.CARDS_PYTHON ?? "python", ["-I", "-S", "-B", "tests/cards-engine/sdk_bridge.py"], {
    windowsHide: true, timeout: 180000,
    env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const receive = async (word: string) => expect((await lines.next()).value).toBe(word);
  const send = (word: string) => child.stdin.write(word + "\n");
  try {
    await receive("boundaries:ok");
    await body(async (call, scenario, actor = call) => {
      send("read");
      await receive("approval");
      if (scenario === "reject") {
        send("reject");
        await receive("end:denied");
        return;
      }
      if (scenario === "revoke") {
        expect(await preflight(call)).toBe("ready");
        await revokePostgresDelegation(reader, pgAgentOrigin, call.grant.delegationId);
      }
      send("approve");
      await receive("preflight");
      const decision = await preflight(call, actor);
      if (scenario === "deny" || scenario === "revoke") {
        expect(decision).toBe("denied");
        send(decision);
        await receive("end:denied");
        return;
      }
      expect(decision).toBe("ready");
      send(decision);
      await receive("execute");
      const result = scenario === "driver" ? await loseQueryReply(call.run) : await call.run();
      expect(result).not.toHaveProperty("value");
      if (result.claim !== "confirmed") throw new Error("Expected an authenticated claim");
      const outcome = scenario === "driver" ? "observation-required" : "succeeded";
      expect(result.outcome).toBe(outcome);
      if (scenario !== "allow") {
        send("observation-required");
        await receive("inspect");
        const { access, proof, requestId } = await call.grant.inspect();
        const status = await reconcileSemanticPostgresRead(access, proof, requestId, result.intentId);
        expect(status).toMatchObject({ outcome, monetaryCost: "unpriced", delivery: "not-released" });
        expect(await call.deliver(status, "retry")).toEqual({ delivery: "denied" });
        send(status.outcome === "succeeded" ? "executed" : status.outcome);
      } else {
        send("executed");
      }
      await receive(outcome === "succeeded" ? "end:executed" : "end:observation-required");
      return result;
    });
    child.stdin.end();
    expect((await lines.next()).done).toBe(true);
    expect(await closed).toEqual([0, null]);
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
  }
}

export async function sdkCases(admin: Client, config: PostgresHostConfig,
  counts: () => Promise<number>, directory: string) {
  const path = join(directory, "sdk.db");
  initializeSemanticFixture(path);
  const store = openSemanticPostgresControl(path), db = store.db;
  try {
    const { active } = await cardWorkspace(db, 8, await postgresConnectionDigest("T1", config));
    const sdk = { ...active, ...await cardReader(active.owner, "active", "sdk") };
    const { deployment } = await observeDeployment(active.owner, active.sourceId, admin);
    if (!deployment) throw new Error("Missing deployment");
    const terms = await review(active, deployment);
    const prepare = (id: string) => prepareRead(sdk, id, config, terms);
    const checkpoints: { phase: string; claims: number; aggregates: number }[] = [];
    async function check(phase: string, expected: number) {
      const claims = await db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first<number>("n");
      expect(claims, phase).toBe(expected);
      await expect.poll(counts, { timeout: 3000 }).toBe(expected);
      const aggregates = await counts();
      expect(aggregates, phase).toBe(expected);
      checkpoints.push({ phase, claims: claims!, aggregates });
    }
    await withSdk(sdk.reader, async run => {
      const graph = await prepareRead(active, "lg-bound", config, terms);
      const bound = await prepare("sdk-bound");
      for (const key of ["principalId", "agentId", "contractId"] as const) {
        expect(bound.request[key]).not.toBe(graph.request[key]);
      }
      expect(bound.grant.delegationId).not.toBe(graph.grant.delegationId);
      await run(bound, "reject");
      await run(await prepare("sdk-revoked"), "revoke");
      await check("rejected-and-revoked", 0);
      await run(bound, "deny", graph);
      await runReadGraph(() => preflight(graph, bound), async () => { throw new Error("Borrowed approval"); });
      await check("swapped", 0);
      bound.request.tenantId = graph.request.tenantId = "T2";
      await run(bound, "deny");
      expect(await graph.graph()).toBeUndefined();
      await check("other-tenant", 0);
      bound.request.tenantId = graph.request.tenantId = "T1";
      const expected = { delivery: "authorized", value: "4" };
      expect(await graph.graph()).toMatchObject(expected);
      await check("langgraph", 1);
      const held = await run(bound, "allow");
      if (!held) throw new Error("No SDK execution");
      expect(await graph.deliver(held)).toEqual({ delivery: "denied" });
      expect(await bound.deliver(held)).toEqual(expected);
      await run(bound, "deny");
      await check("sdk-and-replay", 2);

      const withdrawal = await prepare("sdk-withdrawn");
      const result = await run(withdrawal, "allow");
      if (!result) throw new Error("Missing receipt");
      await revokeRecipient(active.owner, withdrawal.grant.requestId);
      for (const channel of ["direct", "cache", "retry"] as const) {
        expect(await withdrawal.deliver(result, channel)).toEqual({ delivery: "denied" });
      }
      await check("withheld", 3);
      for (const phase of ["driver", "host"] as const) {
        const call = await prepare("sdk-" + phase);
        await run(call, phase);
        await run(call, "deny");
        expect(call.resolutions()).toBe(1);
        await check(phase + "-reconciled-and-retried", phase === "driver" ? 4 : 5);
      }
    });
    console.info(JSON.stringify({ sdk: "openai-agents:0.30.0", model: "offline", checkpoints }));
  } finally { store.close(); }
}
