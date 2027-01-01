import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDifyMcpGateway, type DifyActor, type DifyMcpOptions } from "../integrations/postgresql/dify-mcp";
import { openSemanticPostgresControl } from "../integrations/postgresql/sqlite-control";
import { sha256Text } from "../lib/control-objects";
import { revokePostgresDelegation } from "../lib/postgresql-agent";
import { stopPostgresRead } from "../lib/postgresql-control";
import { replaceReview, review } from "./cards-engine/semantic-cases";
import { endpoint, withMcp } from "./fixtures/dify-mcp";
import { cardWorkspace } from "./fixtures/monthly-cards";
import { pgAgentOrigin } from "./fixtures/postgresql-agent";
import { pgRun } from "./fixtures/postgresql-control";
import { initializeSemanticFixture } from "./fixtures/postgresql-local-store";

let directory: string, store: ReturnType<typeof openSemanticPostgresControl>;
const resolve = vi.fn(async () => { throw new Error("synthetic-private-provider-failure"); });
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "odap-dify-"));
  const file = join(directory, "ledger.db");
  initializeSemanticFixture(file);
  store = openSemanticPostgresControl(file);
  resolve.mockClear();
});
afterEach(() => {
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

it("refuses unauthenticated, cross-origin, session, malformed and oversized requests before lookup", async () => {
  const authenticate = vi.fn(async (credential: string) => {
    if (credential === "exception") throw new Error("private-identity-message");
    return credential === "fixture" ? { kind: "service" as const, tenantId: "T1", principalId: "service", agentId: "one" } : null;
  });
  const lookup = vi.fn(async () => null);
  const serve = createDifyMcpGateway({ origin: pgAgentOrigin, db: store.db, authenticate, lookup, resolve });
  const post = async (headers: Record<string, string>, status: number, body = "{}", url = endpoint) => {
    const response = await serve(new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).not.toContain("private");
  };
  const valid = { authorization: "Bearer fixture" };
  await post({}, 401);
  await post({ authorization: "Bearer unknown", "X-User": "owner" }, 401);
  await post({ authorization: "Bearer exception" }, 403);
  await post({ ...valid, origin: "https://other.test" }, 403);
  await post({ ...valid, cookie: "a=b" }, 403);
  await post({ ...valid, "Mcp-Session-Id": "previous" }, 403);
  await post(valid, 404, "{}", endpoint + "?principal=owner");
  await post(valid, 400, "{");
  await post(valid, 413, "a".repeat(65537));
  expect(lookup).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});

it.each(["revoke", "stop", "review", "month"])("inspects the original terms and live state without executing: %s", async change => {
  const { db } = store, { active } = await cardWorkspace(db);
  const ref = await sha256Text("v1"), id = "inspect";
  await pgRun(db, `INSERT INTO pg_semantic_deployments
    (tenant_id,target,source_id,deployment_ref) VALUES('T1',?,?,?)`, [active.source.table, active.sourceId, ref]);
  const terms = await review(active, ref), grant = await active.grant(id);
  const actor = { kind: "service" as const, tenantId: "T1", principalId: active.reader.principalId, agentId: active.agentId };
  const request = { ...terms, tenantId: actor.tenantId, agentId: actor.agentId, principalId: actor.principalId,
    contractId: grant.contractId, releaseId: active.releaseId, action: structuredClone(active.action) };
  let armed = false, refreshes = 0, changed = false;
  await withMcp({ db, origin: pgAgentOrigin, resolve,
    lookup: async () => {
      if (armed) refreshes = 2;
      return { kind: actor.kind, request, delegationId: grant.delegationId, signature: grant.signed("inspect") };
    },
    authenticate: async () => {
      if (refreshes && --refreshes === 0) {
        if (change === "revoke") await revokePostgresDelegation(active.reader, pgAgentOrigin, grant.delegationId);
        if (change === "stop") await stopPostgresRead(active.reader, id);
        if (change === "review") await replaceReview(active, ref);
        changed = true;
      }
      return actor;
    },
  }, async call => {
    expect(await call("odap_reason", id)).toEqual({ status: "not-submitted" });
    if (change === "month") request.action.parameters.month = "2026-10-01";
    else armed = true;
    const result = await call("odap_reason", id);
    if (armed) expect(changed).toBe(true);
    expect(result).toEqual(change === "review" ? { status: "reapproval-required", next: "request-new-review" } :
      { status: change === "stop" ? "denied" : "unavailable" });
  });
  expect(resolve).not.toHaveBeenCalled();
  expect(await db.prepare("SELECT count(*) AS n FROM pg_semantic_decisions").first("n")).toBe(0);
  expect(await db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first("n")).toBe(0);
});

it.each([false, true])("requires the signed operation, holder and original reference (modern=%s)", async modern => {
  const { db } = store;
  const { active } = await cardWorkspace(db);
  const observe = async (name: string) => {
    const ref = await sha256Text(name);
    await pgRun(db, `INSERT INTO pg_semantic_deployments
      (tenant_id,target,source_id,deployment_ref) VALUES('T1',?,?,?)`, [active.source.table, active.sourceId, ref]);
    return ref;
  };
  const terms = await review(active, await observe("v1"));
  const id = "original", grant = await active.grant(id);
  const person: DifyActor = { kind: "person", tenantId: "T1", principalId: active.reader.principalId, agentId: active.agentId };
  const request = { ...terms, tenantId: person.tenantId, agentId: person.agentId, principalId: person.principalId,
    contractId: grant.contractId, releaseId: active.releaseId, action: active.action };
  let actor = person, swapProof = false;
  const options: DifyMcpOptions = { db, origin: pgAgentOrigin, resolve,
    authenticate: async credential => credential === "fixture" ? actor : null,
    // Deliberately overbroad lookup: the gateway must still reject a mismatched grant.
    lookup: async (_, __, operation) => ({ kind: "person", request, delegationId: grant.delegationId,
      signature: grant.signed(swapProof ? operation === "execute" ? "inspect" : "execute" : operation) }) };
  await withMcp(options, async call => {
    const refused = { status: "unavailable" };
    const both = async (ref: string) => {
      for (const name of ["odap_reason", "odap_query"]) expect(await call(name, ref)).toEqual(refused);
    };
    expect(await call("odap_reason", id)).toEqual({ status: "not-submitted" });
    await both("other");
    await both("invalid id");
    for (const override of [{ tenantId: "T2" }, { agentId: "other" }, { principalId: "other" }, { kind: "service" as const }]) {
      actor = { ...person, ...override };
      await both(id);
    }
    actor = person;
    swapProof = true;
    await both(id);
    swapProof = false;
    expect(await call("postgresql_agent_execute", id)).toEqual(refused);
    for (const field of ["principalId", "agentId", "tenantId", "sql", "recipient", "signature"]) {
      expect(await call("odap_query", id, { [field]: "other" })).toEqual(refused);
    }
    expect(await db.prepare("SELECT count(*) AS n FROM pg_semantic_decisions").first("n")).toBe(0);
    await observe("v2");
    expect(await call("odap_query", id)).toEqual(refused);
    expect(await call("odap_reason", id)).toEqual({ status: "reapproval-required", next: "request-new-review" });
    await revokePostgresDelegation(active.reader, pgAgentOrigin, grant.delegationId);
    await both(id);
  }, modern);
  expect(resolve).not.toHaveBeenCalled();
  expect(await db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first("n")).toBe(0);
});
