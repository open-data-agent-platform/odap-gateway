import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startPostgresHttpHost } from "../integrations/postgresql/server";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { PostgresControlDenied, preparePostgresDispatch } from "../lib/postgresql-control";
import { action, digest, publishPostgresRevenue } from "./fixtures/claim-parity";
import { recoveryCookie, recoveryEnv } from "./fixtures/delegated-recovery-request-cases";
import { pgAccess } from "./fixtures/postgresql-control";
import { postgresHttpRequest } from "./fixtures/postgresql-http";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";
import { connectPostgresMcpFixture } from "./fixtures/postgresql-mcp";

const origin = "https://gateway.test", prefix = "/postgresql/tenant-a/";
const ids = { requestId: "read-1", releaseId: "release" };
const submitted = { profile: "odap.metric-read.v1", ...action };
// Independent review input, deliberately not copied from the server or the sender.
const canonical = '{"metricId":"revenue","parameters":{"year":2026},"profile":"odap.metric-read.v1","target":"orders"}';
const otherYear = '{"metricId":"revenue","parameters":{"year":2025},"profile":"odap.metric-read.v1","target":"orders"}';
const review = { ...ids, sourceId: "revision-1", requesterId: "google:reader", reviewedAction: JSON.parse(canonical) };
const changed = { ...submitted, parameters: { year: 2025 } };
const hash = (bytes: string) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

type Channel = "rest" | "mcp";
type Call = (via: Channel, command: "request" | "approve-read", input: Record<string, unknown>) =>
  Promise<Record<string, unknown> | null>;

async function exercise(modern: boolean, run: (call: Call) => Promise<string | null>) {
  expect(hash(canonical)).toBe(digest);
  const dir = await mkdtemp(join(tmpdir(), "odap-request-"));
  const file = join(dir, "control.db");
  const provider = vi.fn(async () => { throw new Error("No database transport expected"); });
  try {
    initializePostgresLocalFixture(file);
    const store = openPostgresSqliteControl(file);
    let contract: string | null;
    try {
      await publishPostgresRevenue(store.db);
      const host = await startPostgresHttpHost({ origin, port: 0, env: recoveryEnv(store.db), resolve: provider });
      try {
        contract = await run(async (via, command, input) => {
          const headers = { Origin: origin, Cookie: await recoveryCookie(command === "request" ? "reader" : "owner") };
          if (via === "rest") {
            const response = await postgresHttpRequest(host.address, prefix + command, input,
              { ...headers, Host: "gateway.test" }).result;
            const body = JSON.parse(response.data);
            if (response.status === 409) {
              expect(body).toEqual({ ok: false, code: "postgresql_operation_unavailable" });
              return null;
            }
            expect(response.status).toBe(200);
            expect(body.ok).toBe(true);
            return body.result;
          }
          const connection = await connectPostgresMcpFixture(host.address, origin, prefix + "mcp-stream", headers, modern);
          try {
            const result = await connection.client.callTool({
              name: "postgresql_" + command.replace("-", "_"), arguments: input,
            });
            const content = result.content as { type: string; text: string }[];
            expect(content).toHaveLength(1);
            expect(content[0].type).toBe("text");
            if (result.isError) {
              expect(content[0].text).toBe("PostgreSQL operation unavailable; inspect the request before retrying.");
              return null;
            }
            return JSON.parse(content[0].text);
          } finally { await connection.close(); }
        });
      } finally { expect(await host.close()).toEqual({ drained: true }); }
    } finally { store.close(); }
    expect(provider).not.toHaveBeenCalled();

    // Reopen after both transports have closed. Responses alone cannot prove
    // which request, contract and bound values survived a conflicting retry.
    const reopened = openPostgresSqliteControl(file);
    try {
      const { db } = reopened;
      const requests = await db.prepare(`SELECT tenant_id, id, requester_id, release_id, source_id,
        action_json, action_digest, statement_digest FROM postgresql_read_requests`).bind().all();
      const bytes = contract === null ? otherYear : canonical;
      expect(requests.results).toEqual([{ tenant_id: "tenant-a", id: ids.requestId, requester_id: "google:reader",
        release_id: ids.releaseId, source_id: review.sourceId, action_json: bytes, action_digest: hash(bytes),
        statement_digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) }]);
      const contracts = await db.prepare(`SELECT tenant_id, id, release_id, json_extract(payload,'$.actionDigest') AS digest
        FROM approval_contracts`).bind().all();
      const approvals = await db.prepare("SELECT tenant_id, request_id, contract_id, approved_by FROM postgresql_read_approvals").bind().all();
      expect(approvals.results).toEqual(contract === null ? [] : [{
        tenant_id: "tenant-a", request_id: ids.requestId, contract_id: contract, approved_by: "google:owner",
      }]);
      const prepared = preparePostgresDispatch(pgAccess(db), ids.requestId);
      if (contract === null) {
        await expect(prepared).rejects.toThrow(PostgresControlDenied);
        expect(contracts.results).toEqual([]);
      } else {
        const { compiled, row } = await prepared;
        expect(contracts.results).toEqual([{ tenant_id: "tenant-a", id: contract, release_id: ids.releaseId, digest }]);
        expect(row.contract_id).toBe(contract);
        expect(compiled.actionDigest).toBe(digest);
        expect(compiled.values).toEqual(["tenant-a", "2026"]);
        expect(compiled.statementDigest).toBe(requests.results?.[0].statement_digest);
      }
      expect(await db.prepare("SELECT COUNT(*) AS n FROM postgresql_read_claims").first("n")).toBe(0);
    } finally { reopened.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

describe.each([false, true])("PostgreSQL request binding (modern MCP=%s)", modern => {
  for (const sender of ["rest", "mcp"] as const) {
    const reviewer = sender === "rest" ? "mcp" : "rest";
    it(`${sender} submission survives a conflicting retry and ${reviewer} review`, () => exercise(modern, async call => {
      expect(await call(sender, "request", { ...ids, action: submitted })).toEqual({
        requestId: ids.requestId, state: "awaiting-approval", actionDigest: digest,
      });
      expect(await call(reviewer, "request", { ...ids, action: changed })).toBeNull();
      expect(await call(reviewer, "approve-read", { ...review, requesterId: "google:other-reader" })).toBeNull();
      expect(await call(reviewer, "approve-read", { ...review, reviewedAction: changed })).toBeNull();
      const approval = await call(reviewer, "approve-read", review);
      if (typeof approval?.contractId !== "string") throw new Error("Missing approval contract");
      expect(await call(sender, "approve-read", review)).toBeNull();
      return approval.contractId;
    }));

    it(`${reviewer} cannot approve a different year submitted by ${sender}`, () => exercise(modern, async call => {
      const reply = await call(sender, "request", { ...ids, action: changed });
      expect(reply).toEqual({ requestId: ids.requestId, state: "awaiting-approval",
        actionDigest: hash(otherYear) });
      expect(await call(reviewer, "approve-read", review)).toBeNull();
      return null;
    }));
  }
});
