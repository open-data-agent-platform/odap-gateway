import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createPostgresGateway } from "../integrations/postgresql/gateway";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { revokePostgresDelegation, verifyPostgresAgent } from "../lib/postgresql-agent";
import { approvePostgresAgentFixture, pgAgentOrigin } from "./fixtures/postgresql-agent";
import { pgAccess, publishPostgresFixture, seedPostgresControl } from "./fixtures/postgresql-control";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

it("retains the approval and rejects signed execution replays after revocation and restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "odap-revoked-replay-"));
  const path = join(dir, "control.db");
  const resolve = vi.fn(async () => { throw new Error("Unexpected connection attempt"); });
  try {
    initializePostgresLocalFixture(path);
    let store = openPostgresSqliteControl(path);
    try {
      await seedPostgresControl(store.db);
      await publishPostgresFixture(store.db);
      const { delegationId, contractId, signature } = await approvePostgresAgentFixture(store.db);
      const eligible = () => store.db.prepare(`SELECT count(*) AS n FROM postgresql_claimable_reads
        WHERE tenant_id='tenant-a' AND id='agent-request' AND delegation_id=?`).bind(delegationId).first("n");
      expect(await eligible()).toBe(1);
      const verified = await verifyPostgresAgent(store.db, pgAgentOrigin, "tenant-a", delegationId, signature, "execute");
      expect(verified.requestId).toBe("agent-request");
      const { revokedAt } = await revokePostgresDelegation(pgAccess(store.db), pgAgentOrigin, delegationId);
      expect(revokedAt).toBeTruthy();
      store.close();
      store = openPostgresSqliteControl(path);
      expect(await eligible()).toBe(0);

      const gateway = createPostgresGateway({ origin: pgAgentOrigin, env: { DB: store.db },
        maxConcurrentExecutions: 4, resolve });
      const body = JSON.stringify({ delegationId, signature });
      const replay = async () => {
        const request = new Request(pgAgentOrigin + "/postgresql/tenant-a/agent-execute", {
          method: "POST", headers: { "Content-Type": "application/json" }, body,
        });
        const start = performance.now();
        const response = await gateway(request);
        const result = await response.json();
        const ms = performance.now() - start;
        expect(response.status).toBe(403);
        expect(result).toEqual({ ok: false, code: "postgresql_agent_unavailable" });
        return ms;
      };

      // Measure only the in-process refusal path. No network, database server or latency threshold.
      const metrics = [];
      for (const concurrency of [1, 4]) {
        const batch = () => Promise.all(Array.from({ length: concurrency }, replay));
        await batch();
        const samples: number[] = [];
        const start = performance.now();
        while (samples.length < 100) samples.push(...await batch());
        const elapsed = performance.now() - start;
        samples.sort((a, b) => a - b);
        const percentile = (p: number) => Number(samples[Math.ceil(samples.length * p) - 1].toFixed(3));
        metrics.push({ concurrency, requests: samples.length, p50ms: percentile(0.5),
          p95ms: percentile(0.95), p99ms: percentile(0.99), refusalsPerSecond: Math.round(1000 * samples.length / elapsed) });
      }

      expect(resolve).not.toHaveBeenCalled();
      const audit = await store.db.prepare(`SELECT d.revoked_at AS revokedAt, a.contract_id AS contractId,
        a.approved_by AS approver, c.release_id AS releaseId, count(*) AS entries
        FROM postgresql_agent_delegations d
        JOIN postgresql_read_approvals a ON a.tenant_id=d.tenant_id AND a.request_id=d.request_id AND a.delegation_id=d.id
        JOIN approval_contracts c ON c.tenant_id=a.tenant_id AND c.id=a.contract_id
        JOIN control_object_events e ON e.tenant_id=c.tenant_id AND e.object_kind='contract' AND e.object_id=c.id
        WHERE d.tenant_id='tenant-a' AND d.id=? AND d.request_id='agent-request'
        GROUP BY d.revoked_at,a.contract_id,a.approved_by,c.release_id`).bind(delegationId).first();
      expect(audit).toEqual({ revokedAt, contractId, approver: "google:owner", releaseId: "release", entries: 1 });
      expect(await store.db.prepare("SELECT count(*) AS n FROM postgresql_read_claims").first("n")).toBe(0);
      console.log(JSON.stringify({ scenario: "local-revoked-replay", node: process.version, metrics }));
    } finally { store.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30000);
