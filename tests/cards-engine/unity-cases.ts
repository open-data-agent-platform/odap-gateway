import { join } from "node:path";
import type { Client } from "pg";
import { expect } from "vitest";
import type { PostgresHostConfig } from "../../integrations/postgresql";
import { postgresConnectionDigest } from "../../integrations/postgresql/control";
import { observeDeployment } from "../../integrations/postgresql/deployment";
import { openSemanticPostgresControl } from "../../integrations/postgresql/sqlite-control";
import { previewUnityToolCall } from "../../integrations/postgresql/unity-policy";
import { cardReader, cardWorkspace } from "../fixtures/monthly-cards";
import { initializeSemanticFixture } from "../fixtures/postgresql-local-store";
import { config as profile, serviceBinding, unityEvent } from "../fixtures/unity-policy";
import { deploy } from "./deployment-cases";
import { prepareRead, review } from "./semantic-cases";

export async function unityCases(admin: Client, config: PostgresHostConfig, counts: () => Promise<number>, directory: string) {
  const path = join(directory, "unity.db");
  initializeSemanticFixture(path);
  const store = openSemanticPostgresControl(path), { db } = store;
  try {
    const { active } = await cardWorkspace(db, 4, await postgresConnectionDigest("T1", config));
    const service = { ...active, ...await cardReader(active.owner, "active", "unity") };
    await deploy(admin, 1);
    const observe = () => observeDeployment(active.owner, active.sourceId, admin);
    const { deployment } = await observe();
    if (!deployment) throw new Error("Missing test deployment");
    const terms = await review(active, deployment);
    const prepare = async (id: string) => {
      const read = await prepareRead(service, id, config, terms);
      const event = JSON.stringify({ config: profile, event: unityEvent(id) });
      return { read, preview: async () => (await previewUnityToolCall(event, serviceBinding(read))).wouldReturn.result };
    };
    const checkpoints: { step: string; claims: number; aggregates: number }[] = [];
    const check = async (step: string, expected: number) => {
      const claims = await db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first<number>("n");
      expect(claims).toBe(expected);
      await expect.poll(counts, { timeout: 3000 }).toBe(expected);
      const aggregates = await counts();
      expect(aggregates).toBe(expected);
      checkpoints.push({ step, claims: claims!, aggregates });
    };
    const first = await prepare("unity-first"), held = await prepare("unity-held");
    expect(await Promise.all([first.preview(), first.preview(), held.preview()])).toEqual(["ALLOW", "ALLOW", "ALLOW"]);
    await check("offline-preview", 0);
    expect(await first.read.graph()).toMatchObject({ outcome: "succeeded", claim: "confirmed", value: "4" });
    expect(await first.preview()).toBe("DENY");
    await check("separate-host-execution", 1);
    await deploy(admin, 3);
    expect((await observe()).deployment).not.toBe(deployment);
    expect(await held.preview()).toBe("DENY");
    expect(await db.prepare(`SELECT stage,reason,intent_id FROM pg_semantic_decisions
      WHERE request_id='unity-held' ORDER BY id DESC LIMIT 1`).first())
      .toEqual({ stage: "preflight", reason: "REAPPROVAL_REQUIRED", intent_id: null });
    expect(await held.read.graph()).toBeUndefined();
    expect(held.read.resolutions()).toBe(0);
    await check("changed-deployment", 1);
    console.info(JSON.stringify({ unityOffline: checkpoints }));
  } finally {
    store.close();
  }
}
