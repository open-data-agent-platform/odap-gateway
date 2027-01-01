import { Server, type CallToolResult } from "@modelcontextprotocol/server";
import { exactFields, routeId } from "../../lib/control-command-request";
import type { D1Database } from "../../lib/d1";
import { postgresAgentAudience, postgresInspectionBinding, verifyPostgresAgent,
  type PostgresAgentOperation } from "../../lib/postgresql-agent";
import { deliverSemanticPostgresRead, executeSemanticPostgresRead, type PostgresConnectionResolver } from "./control";
import { servePostgresMcp } from "./mcp";
import { reconcileSemanticPostgresRead } from "./reconciliation";
import { mismatch, type SemanticRequest } from "./semantic-control";

export type DifyActor = Readonly<{
  kind: "person" | "service"; tenantId: string; principalId: string; agentId: string;
}>;

export type DifyMcpOptions = {
  origin: string;
  db: D1Database;
  authenticate: (credential: string) => Promise<DifyActor | null>;
  lookup: (actor: DifyActor, requestId: string, operation: PostgresAgentOperation) => Promise<{
    kind: DifyActor["kind"]; request: SemanticRequest; delegationId: string; signature: string;
  } | null>;
  resolve: PostgresConnectionResolver;
};

const tools = [
  { name: "odap_query", description: "Use a single existing approval. Never retry automatically; inspect by the same request ID." },
  { name: "odap_reason", description: "Inspect the original decision and delivery status without querying or resending a result." },
].map(tool => ({ ...tool, inputSchema: { type: "object" as const, required: ["requestId"], additionalProperties: false,
  properties: { requestId: { type: "string", pattern: routeId.source } } } }));

const reply = (data: object, isError = false): CallToolResult =>
  ({ content: [{ type: "text", text: JSON.stringify(data) }], isError });
const unavailable = () => reply({ status: "unavailable" }, true);
const refused = (status: number) => Response.json({ code: "unavailable" }, { status, headers: { "Cache-Control": "no-store" } });

function matches(actor: DifyActor, scope: Pick<DifyActor, "tenantId" | "principalId" | "agentId">) {
  return actor.tenantId === scope.tenantId && actor.principalId === scope.principalId && actor.agentId === scope.agentId;
}

type Verified = Awaited<ReturnType<typeof verifyPostgresAgent>>;

// Unspent requests have no intent to reconcile. Check live inspection rights and the
// original semantic pin in the same read. Neither path returns IDs, SQL or values.
async function reason({ access, proof, requestId }: Verified, request: SemanticRequest, current: () => Promise<boolean>) {
  const scope = postgresInspectionBinding(access, proof);
  // Match the server lookup to the original action, including its parameters.
  // A matching request ID alone does not establish which month was approved.
  const original = await access.db.prepare(`SELECT tenant_id,requester_id,agent_id,contract_id,
      release_id,action_json,delegation_id,public_hex FROM postgresql_agent_scopes
    WHERE tenant_id=? AND id=? AND delegation_id=? AND audience=? AND public_hex=? AND contract_id=?`)
    .bind(access.tenantId, requestId, scope.delegation_id, scope.audience, scope.public_hex, scope.contract_id)
    .first<Parameters<typeof mismatch>[0]>();
  if (!original || mismatch(original, request) || !await current()) return unavailable();

  // Refreshing the session can yield to a revocation, stop, new review or
  // claim. Read status only afterwards, under the live inspection grant.
  const row = await access.db.prepare(`SELECT c.intent_id AS intent, s.status AS deployment,
      EXISTS(SELECT 1 FROM postgresql_read_stops x WHERE x.tenant_id=q.tenant_id AND x.request_id=q.id) AS stopped,
      EXISTS(SELECT 1 FROM pg_semantic_bindings n WHERE n.tenant_id=b.tenant_id
        AND n.target=b.target AND n.generation>b.generation) AS superseded,
      (SELECT d.reason FROM pg_semantic_decisions d WHERE d.tenant_id=q.tenant_id
        AND d.request_id=q.id ORDER BY d.id DESC LIMIT 1) AS lastReason
    FROM postgresql_agent_scopes q
    JOIN pg_semantic_pins p ON p.tenant_id=q.tenant_id AND p.request_id=q.id
    JOIN pg_semantic_bindings b ON b.generation=p.generation AND b.tenant_id=q.tenant_id AND b.release_id=q.release_id
    JOIN pg_semantic_deployment_status s ON s.generation=p.generation
    LEFT JOIN postgresql_read_claims c ON c.tenant_id=q.tenant_id AND c.request_id=q.id
    WHERE q.tenant_id=? AND q.id=? AND q.requester_id=? AND q.agent_id=? AND q.release_id=?
      AND q.contract_id=? AND q.delegation_id=? AND q.audience=? AND q.public_hex=? AND q.action_json=?
      AND b.binding_digest=? AND json_extract(b.payload,'$.purpose')=? AND json_extract(b.payload,'$.recipient')=?`)
    .bind(access.tenantId, requestId, access.principalId, request.agentId, request.releaseId,
      scope.contract_id, scope.delegation_id, scope.audience, scope.public_hex, original.action_json,
      request.bindingDigest, request.purpose, request.recipient)
    .first<{ intent: string | null; deployment: string; stopped: number; superseded: number; lastReason: string | null }>();
  if (!row) return unavailable();
  if (row.intent !== null) {
    const status = await reconcileSemanticPostgresRead(access, proof, requestId, row.intent);
    return reply({ status: status.outcome, monetaryCost: status.monetaryCost,
      delivery: status.lastDecision === "denied" && status.delivery === "not-released" ? "denied" : status.delivery });
  }
  if (row.stopped) return reply({ status: "denied" });
  if (row.deployment === "REAPPROVAL_REQUIRED" || row.superseded) {
    return reply({ status: "reapproval-required", next: "request-new-review" });
  }
  if (row.deployment !== "CURRENT") return reply({ status: "deployment-unverified" });
  return reply({ status: row.lastReason && row.lastReason !== "CHECKED" ? "denied" : "not-submitted" });
}

// Opt-in host handler only. Never infer a person from workflow variables or a shared credential.
export function createDifyMcpGateway(options: DifyMcpOptions) {
  const origin = postgresAgentAudience(options.origin);
  return async (request: Request): Promise<Response> => {
    if (request.url !== origin + "/dify/mcp") return refused(404);
    if (request.method !== "POST") return refused(405);
    const h = request.headers;
    if (h.has("Cookie") || h.has("Mcp-Session-Id") || (h.has("Origin") && h.get("Origin") !== origin) ||
        h.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return refused(403);
    const credential = /^Bearer ([a-zA-Z0-9._~+/-]{1,4096}={0,2})$/.exec(h.get("Authorization") ?? "")?.[1];
    if (!credential) return refused(401);
    try {
      const authenticated = await options.authenticate(credential);
      if (!authenticated || !["person", "service"].includes(authenticated.kind) ||
          ![authenticated.tenantId, authenticated.principalId, authenticated.agentId].every(v =>
            typeof v === "string" && !!v && v === v.trim())) return refused(401);
      const { kind, tenantId, principalId, agentId } = authenticated;
      const actor = Object.freeze({ kind, tenantId, principalId, agentId });
      const current = async () => {
        const fresh = await options.authenticate(credential);
        return fresh?.kind === actor.kind && matches(actor, fresh);
      };
      const invoke = async (name: string, args: unknown, signal: AbortSignal) => {
        if (!tools.some(t => t.name === name) || !exactFields(args, ["requestId"]) ||
            typeof args.requestId !== "string" || !routeId.test(args.requestId)) return unavailable();
        const operation = name === "odap_query" ? "execute" : "inspect";
        const grant = await options.lookup(actor, args.requestId, operation);
        if (!grant || grant.kind !== actor.kind || !matches(actor, grant.request)) return unavailable();
        const terms = structuredClone(grant.request);
        const verified = await verifyPostgresAgent(options.db, origin, actor.tenantId,
          grant.delegationId, grant.signature, operation);
        const { access, proof, requestId } = verified;
        if (requestId !== args.requestId || access.principalId !== actor.principalId ||
            signal.aborted || !await current()) return unavailable();
        if (operation === "inspect") {
          const status = await reason(verified, terms, current);
          return signal.aborted ? unavailable() : status;
        }
        const resolve: PostgresConnectionResolver = async (tenant, ref) => {
          const config = await options.resolve(tenant, ref);
          if (signal.aborted || !await current()) throw new Error("Session unavailable");
          return config;
        };
        const handle = await executeSemanticPostgresRead(access, requestId, proof, terms, resolve, signal);
        if (handle.outcome !== "succeeded" || signal.aborted || !await current()) return unavailable();
        const result = await deliverSemanticPostgresRead(access, proof, terms, handle, "direct", resolve,
          async () => await current() && !signal.aborted);
        if (result.delivery !== "authorized" || signal.aborted) return unavailable();
        return reply({ status: "authorized", value: result.value });
      };
      return await servePostgresMcp(request, track => {
        const server = new Server({ name: "odap-semantic-read", version: "0.1.0" },
          { capabilities: { tools: {} }, supportedProtocolVersions: ["2026-07-28", "2025-11-25"] });
        server.onerror = () => {};
        server.setRequestHandler("tools/list", async () => ({ tools }));
        server.setRequestHandler("tools/call", (call, ctx) => track(invoke(call.params.name, call.params.arguments,
          AbortSignal.any([request.signal, ctx.mcpReq.signal])).catch(unavailable)));
        return server;
      });
    } catch { return refused(403); }
  };
}
