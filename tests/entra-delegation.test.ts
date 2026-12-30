import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { profile, reviewEntraDelegation } from "../integrations/entra/review";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { claimPostgresRead, preparePostgresDispatch } from "../lib/postgresql-control";
import { exportPostgresEvidence } from "../lib/postgresql-evidence-export";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { cardWorkspace } from "./fixtures/monthly-cards";
import { syntheticPostgresEvidence } from "./fixtures/postgresql-evidence";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

async function pin(value: unknown) {
  const json = typeof value === "string" ? value : canonicalControlJson(value);
  return { json, digest: await sha256Text(json) };
}

function records(claimedAt: string, tenantId: string, requestId: string, intentId: string, principalId: string, agentId: string) {
  const at = (offset: number) => new Date(Date.parse(claimedAt) + offset).toISOString();
  const link = { profile, tenantId, requestId, exchangeRef: "private-exchange" };
  const mapping = { ...link, intentId, principalId, agentId, directory: "private-directory", user: "private-user",
    client: "client", middle: "broker", resource: "reader", middleScopes: ["call"], resourceScopes: ["read", "inspect"] };
  const common = { ...link, ver: "2.0", validation: "validated", kind: "user", issuerTenant: mapping.directory,
    tid: mapping.directory, oid: mapping.user, notBefore: at(-3000), expiresAt: at(1000) };
  return { mapping,
    middle: { ...common, stage: "middle", hopRef: "first", azp: "client", aud: "broker", observedAt: at(-2000), scp: ["call"] },
    exchange: { ...link, flow: "on_behalf_of", outcome: "issued", inputRef: "first", outputRef: "second",
      middle: "broker", resource: "reader", recordedAt: at(-1500) },
    resource: { ...common, stage: "resource", hopRef: "second", azp: "broker", aud: "reader", observedAt: at(-1000), scp: ["inspect", "read"] } };
}

async function fixture() {
  const data = await syntheticPostgresEvidence();
  data.contract.agentId = "registered-agent";
  const { mapping, middle, exchange, resource } = records(data.claim.claimedAt, data.tenantId, data.requestId, data.intentId,
    data.claim.principalId, data.contract.agentId);
  const input = { mapping: await pin(mapping), evidence: await pin(data), middle: await pin(middle),
    exchange: await pin(exchange), resource: await pin(resource) };
  return { data, mapping, middle, exchange, resource, input };
}

function result(status: string, reason: string) {
  return { profile, status, reason, issuerAuthenticated: false, exchangeVerified: false,
    providerVerified: false, authorizationGranted: false };
}

it("compares both delegated hops at claim time without returning an identity or authority", async () => {
  const { input, middle, resource } = await fixture();
  expect(await reviewEntraDelegation(input)).toEqual(result("consistent", "recorded-chain"));
  for (const stage of ["middle", "resource"] as const) {
    const hop = stage === "middle" ? middle : resource;
    for (const [reason, patch] of [
      ["identity", { kind: "application" }], ["identity", { validation: "invalid" }],
      ["subject", { tid: "other" }], ["subject", { issuerTenant: "other" }], ["subject", { oid: "another" }],
      ["application", { azp: "untrusted" }], ["application", { aud: "other" }],
      ["scope", { scp: [] }], ["scope", { scp: [...hop.scp, "admin"] }], ["scope", { scp: hop.scp.map(s => s.toUpperCase()) }],
      ["correlation", { exchangeRef: "different" }], ["correlation", { requestId: "other" }], ["correlation", { tenantId: "other" }],
      ["time", { notBefore: hop.expiresAt }], ["time", { observedAt: hop.expiresAt }],
    ] as const) {
      expect(await reviewEntraDelegation({ ...input, [stage]: await pin({ ...hop, ...patch }) }))
        .toEqual(result("conflict", stage + "." + reason));
    }
    expect(await reviewEntraDelegation({ ...input, [stage]: null })).toEqual(result("insufficient", stage));
    expect(await reviewEntraDelegation({ ...input, [stage]: await pin({ ...hop, validation: "unknown" }) }))
      .toEqual(result("insufficient", stage));
  }
});

it("prevents missing evidence from hiding a conflict and enforces order and exclusive expiry", async () => {
  const { input, data, middle, resource } = await fixture();
  expect(await reviewEntraDelegation({ ...input, middle: null, resource: await pin({ ...resource, kind: "application", scp: [] }) }))
    .toEqual(result("conflict", "resource.identity"));
  expect(await reviewEntraDelegation({ ...input, middle: await pin({ ...middle, observedAt: data.claim.claimedAt }) }))
    .toEqual(result("conflict", "order"));
  expect(await reviewEntraDelegation({ ...input, resource: await pin({ ...resource, expiresAt: data.claim.claimedAt }) }))
    .toEqual(result("conflict", "resource.time"));
});

it("does not infer a delegated exchange from two otherwise matching users", async () => {
  const { input, exchange, data } = await fixture();
  expect(await reviewEntraDelegation({ ...input, exchange: null })).toEqual(result("insufficient", "exchange"));
  expect(await reviewEntraDelegation({ ...input, exchange: await pin({ ...exchange, outcome: "unknown" }) }))
    .toEqual(result("insufficient", "exchange"));
  for (const patch of [{ flow: "client_credentials" }, { outcome: "failed" }, { outputRef: "other" },
    { inputRef: "other" }, { outputRef: "first" }, { exchangeRef: "other" }, { middle: "other" }, { resource: "other" }]) {
    expect(await reviewEntraDelegation({ ...input, exchange: await pin({ ...exchange, ...patch }) }))
      .toEqual(result("conflict", "exchange"));
  }
  expect(await reviewEntraDelegation({ ...input, exchange: await pin({ ...exchange, recordedAt: data.claim.claimedAt }) }))
    .toEqual(result("conflict", "order"));
});

it("requires independent pins, a valid receipt chain and the original Agent rather than a session", async () => {
  const { input, mapping, data } = await fixture();
  for (const part of ["mapping", "middle", "exchange", "resource", "evidence"] as const) {
    expect(await reviewEntraDelegation({ ...input, [part]: { ...input[part], digest: undefined } }))
      .toEqual(result("conflict", part + ".pin"));
    expect(await reviewEntraDelegation({ ...input, [part]: { ...input[part], json: input[part].json + " " } }))
      .toEqual(result("conflict", part + ".pin"));
  }
  for (const patch of [{ principalId: "other" }, { agentId: "other" }]) {
    expect(await reviewEntraDelegation({ ...input, mapping: await pin({ ...mapping, ...patch }) })).toEqual(result("conflict", "holder"));
  }
  expect(await reviewEntraDelegation({ ...input, mapping: await pin({ ...mapping, intentId: "other" }) }))
    .toEqual(result("conflict", "evidence"));
  expect(await reviewEntraDelegation({ ...input, evidence: await pin({ ...data, receipts: [] }) }))
    .toEqual(result("conflict", "evidence"));
  data.contract.agentId = "postgresql-session";
  expect(await reviewEntraDelegation({ ...input, evidence: await pin(data),
    mapping: await pin({ ...mapping, agentId: data.contract.agentId }) })).toEqual(result("conflict", "holder"));
});

it("rejects duplicate keys, ambiguous scopes, unrecognized claims and unsupported versions", async () => {
  const { input, resource, mapping } = await fixture();
  for (const invalid of [
    '{"oid":"other",' + input.resource.json.slice(1), { ...resource, scp: ["read", "read"] },
    { ...resource, scp: ["inspect read"] }, { ...resource, ver: "1.0" }, { ...resource, email: "private-input" },
    { ...resource, request_tags: { user: "private-input" } }, { ...resource, observedAt: "2026-02-31T00:00:00.000Z" },
  ]) expect(await reviewEntraDelegation({ ...input, resource: await pin(invalid) })).toEqual(result("unsupported", "format"));
  for (const patch of [{ middleScopes: [] }, { client: mapping.middle }]) {
    expect(await reviewEntraDelegation({ ...input, mapping: await pin({ ...mapping, ...patch }) })).toEqual(result("unsupported", "format"));
  }
  expect(await reviewEntraDelegation({ ...input, middle: await pin("x".repeat(8193)) })).toEqual(result("unsupported", "middle"));
});

it("runs the detached CLI against a real local Agent claim with no provider observation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "odap-delegation-"));
  try {
    const dbPath = join(dir, "isolated.db");
    initializePostgresLocalFixture(dbPath);
    const store = openPostgresSqliteControl(dbPath);
    try {
      const { active } = await cardWorkspace(store.db);
      const grant = await active.grant("local-request");
      const { access, proof, requestId } = await grant.verify();
      const { row } = await preparePostgresDispatch(access, requestId, proof);
      const intent = crypto.randomUUID();
      expect(await claimPostgresRead(access, row, intent, proof)).toBe(true);
      const evidence = await exportPostgresEvidence(active.owner, requestId);
      const { claim, observation } = JSON.parse(evidence.json);
      expect(observation).toBeNull();
      const input = records(claim.claimedAt, access.tenantId, requestId, intent, access.principalId, active.agentId);
      for (const [name, part] of Object.entries({ ...input, evidence: JSON.parse(evidence.json) })) {
        const { json, digest } = await pin(part);
        await writeFile(join(dir, name), json);
        await writeFile(join(dir, name + ".sha256"), digest + "\n");
      }
    } finally {
      store.close();
    }
    const cli = await buildDetachedVerifier(dir, "check-entra-delegation");
    const args = ["mapping", "evidence", "middle", "exchange", "resource"].flatMap(name => [name, name + ".sha256"]);
    const ok = await cli(...args);
    expect(ok.stderr).toBe("");
    expect(JSON.parse(ok.stdout)).toEqual(result("consistent", "recorded-chain"));
    for (const [code, file, digest, status, reason] of [
      [1, "resource", "middle.sha256", "conflict", "resource.pin"],
      [2, "-", "-", "insufficient", "resource"],
      [3, "private-absent", "resource.sha256", "unsupported", "input"],
    ] as const) {
      const error = await cli(...args.slice(0, 8), file, digest).then(() => null, e => e);
      expect(error).toMatchObject({ code, stderr: "" });
      expect(JSON.parse(error.stdout)).toEqual(code === 3 ? { profile, status, reason, authorizationGranted: false }
        : result(status, reason));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 90000);
