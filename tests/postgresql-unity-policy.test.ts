import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openSemanticPostgresControl } from "../integrations/postgresql/sqlite-control";
import { previewUnityToolCall, type UnityPreviewBinding } from "../integrations/postgresql/unity-policy";
import { sha256Text } from "../lib/control-objects";
import { revokePostgresDelegation } from "../lib/postgresql-agent";
import { review } from "./cards-engine/semantic-cases";
import { cardReader, cardWorkspace } from "./fixtures/monthly-cards";
import { pgAgentOrigin } from "./fixtures/postgresql-agent";
import { pgRun } from "./fixtures/postgresql-control";
import { initializeSemanticFixture } from "./fixtures/postgresql-local-store";
import { config, serviceBinding, unityEvent } from "./fixtures/unity-policy";

let directory: string, store: ReturnType<typeof openSemanticPostgresControl>;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "odap-unity-"));
  const path = join(directory, "ledger.db");
  initializeSemanticFixture(path);
  store = openSemanticPostgresControl(path);
});
afterEach(() => {
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

const id = "unity-original", event = unityEvent(id);
const body = JSON.stringify({ config, event });
const denied = { mode: "offline", authority: "none", enforcement: "unverified", wouldReturn: { result: "DENY" } };
const allowed = { ...denied, wouldReturn: { result: "ALLOW" } };

async function fixture() {
  const { db } = store;
  const { active } = await cardWorkspace(db);
  const service = await cardReader(active.owner, "active", "unity");
  const ref = await sha256Text("observed");
  await pgRun(db, "INSERT INTO pg_semantic_deployments (tenant_id,target,source_id,deployment_ref) VALUES('T1',?,?,?)",
    [active.source.table, active.sourceId, ref]);
  const terms = await review(active, ref);
  const grant = await service.grant(id);
  const binding = serviceBinding({ verified: await grant.verify(), request: { ...terms, tenantId: "T1",
    agentId: service.agentId, principalId: service.reader.principalId, contractId: grant.contractId,
    releaseId: active.releaseId, action: active.action } });
  return { binding, grant, service, active };
}

it("rejects ambiguous or out-of-profile calls before selecting any ledger row", async () => {
  const { binding } = await fixture();
  for (const patch of [
    { target: "main.default.other" }, { type: "tool_result", request_data: event.data }, { type: "model_call" },
    { request_data: event.data }, { api_type: "responses" }, { context: {} }, { context: { request_tags: [] } },
    { context: { request_tags: { tenantId: 1 } } }, { data: { ...event.data, name: "odap_reason" } },
    { data: { ...event.data, arguments: { requestId: "other" } } },
    { data: { ...event.data, arguments: { requestId: id, tenantId: "T1" } } },
    { data: { ...event.data, query: "sensitive" } },
  ]) {
    expect(await previewUnityToolCall(JSON.stringify({ config, event: { ...event, ...patch } }), binding)).toEqual(denied);
  }
  for (const invalid of [
    "{", JSON.stringify({ event, config: {} }), JSON.stringify({ event, config: { ...config, service: "other" } }),
    body.replace('"requestId":', '"request\\u0049d":"other","requestId":'),
    body.replace('"event":', '"event":null,"event":'),
    JSON.stringify({ config, event: { ...event, context: { request_tags: { limit: "\u00e9".repeat(33000) } } } }),
  ]) expect(await previewUnityToolCall(invalid, binding)).toEqual(denied);
  expect(await store.db.prepare("SELECT count(*) AS n FROM pg_semantic_decisions").first("n")).toBe(0);
});

it("never uses caller tags, traces or unknown event fields as credentials or verdict text", async () => {
  const { binding, active } = await fixture();
  const tagged = JSON.stringify({ config, event: { ...event, trace_id: "f".repeat(32), principal: "owner",
    context: { request_tags: { tenant: "T2", user: "owner", role: "admin", receipt: "sensitive" } } } });
  expect(await previewUnityToolCall(tagged, null)).toEqual(denied);
  expect(await previewUnityToolCall(tagged, binding)).toEqual(allowed);
  for (const override of [{ tenantId: "T2" }, { agentId: active.agentId }, { principalId: active.reader.principalId },
    { kind: "person" }, { target: "other.default.odap_mcp" }]) {
    const changed = { ...binding.service, ...override } as UnityPreviewBinding["service"];
    expect(await previewUnityToolCall(tagged, { ...binding, service: changed })).toEqual(denied);
  }
  const decisions = await store.db.prepare("SELECT stage,reason,intent_id FROM pg_semantic_decisions").all();
  expect(decisions.results).toEqual([{ stage: "preflight", reason: "CHECKED", intent_id: null }]);
});

it("requires a live matching execute proof and never consumes it or caches readiness", async () => {
  const { binding, grant, service } = await fixture();
  const { verified, request } = binding;
  const other = await service.grant("second");
  for (const mismatch of [await grant.inspect(), await other.verify(), { ...verified, proof: (await other.verify()).proof },
    { ...verified, proof: structuredClone(verified.proof) }]) {
    expect(await previewUnityToolCall(body, { ...binding, verified: mismatch })).toEqual(denied);
  }
  for (const patch of [{ recipient: "different" }, { purpose: "different" }, { bindingDigest: "other" },
    { contractId: other.contractId }, { action: {} }]) {
    expect(await previewUnityToolCall(body, { ...binding, request: { ...request, ...patch } })).toEqual(denied);
  }
  expect(await previewUnityToolCall(body, binding)).toEqual(allowed);
  await revokePostgresDelegation(service.reader, pgAgentOrigin, grant.delegationId);
  expect(await previewUnityToolCall(body, binding)).toEqual(denied);
  expect(await store.db.prepare("SELECT reason FROM pg_semantic_decisions ORDER BY id DESC LIMIT 1").first("reason"))
    .toBe("DELEGATION_REVOKED");
  expect(await store.db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first("n")).toBe(0);
});
