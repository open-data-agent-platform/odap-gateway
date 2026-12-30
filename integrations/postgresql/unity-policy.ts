import { exactFields, routeId } from "../../lib/control-command-request";
import { parseMetadataJson } from "../../lib/metadata-json";
import type { verifyPostgresAgent } from "../../lib/postgresql-agent";
import { checkSemanticPostgresRead } from "./control";
import type { SemanticRequest } from "./semantic-control";

// The host selects one service and one verified grant independently of the event.
// Neither request tags nor the request reference establish caller identity.
export type UnityPreviewBinding = {
  service: { kind: "service"; target: string; tenantId: string; principalId: string; agentId: string };
  verified: Awaited<ReturnType<typeof verifyPostgresAgent>>;
  request: SemanticRequest;
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matchesCall(body: string, target: string, requestId: string) {
  if (typeof body !== "string" || body.length > 65536 || typeof target !== "string" ||
      !/^[a-zA-Z_][a-zA-Z_0-9]{0,254}(?:\.[a-zA-Z_][a-zA-Z_0-9]{0,254}){2}$/.test(target)) return false;
  const input = parseMetadataJson(body, 65536, 8);
  if (!exactFields(input, ["config", "event"]) || !exactFields(input.config, ["profile"]) ||
      input.config.profile !== "odap-service-preview-v1" || !record(input.event)) return false;
  const event = input.event;
  const { context, data } = event;
  return event.type === "tool_call" && event.target === target && !("api_type" in event) && !("request_data" in event) &&
    exactFields(context, ["request_tags"]) && record(context.request_tags) &&
    Object.values(context.request_tags).every(value => typeof value === "string") &&
    exactFields(data, ["name", "arguments"]) && data.name === "odap_query" &&
    exactFields(data.arguments, ["requestId"]) && typeof data.arguments.requestId === "string" &&
    routeId.test(data.arguments.requestId) && data.arguments.requestId === requestId;
}

function preview(result: "ALLOW" | "DENY") {
  return { mode: "offline", authority: "none", enforcement: "unverified", wouldReturn: { result } } as const;
}

// Deliberately not an HTTP verdict. A successful preview records a preflight,
// never claims the approval and cannot authorize execution or disclosure.
export async function previewUnityToolCall(body: string, binding: UnityPreviewBinding | null) {
  try {
    if (!binding) return preview("DENY");
    const { service, verified: { access, requestId, proof } } = binding;
    if (service.kind !== "service" || !matchesCall(body, service.target, requestId)) return preview("DENY");
    const request = structuredClone(binding.request);
    if (service.tenantId !== access.tenantId || service.principalId !== access.principalId ||
        request.tenantId !== service.tenantId || request.principalId !== service.principalId ||
        request.agentId !== service.agentId) return preview("DENY");
    const status = await checkSemanticPostgresRead({ ...access }, requestId, proof, request);
    return preview(status === "ready" ? "ALLOW" : "DENY");
  } catch {
    return preview("DENY");
  }
}
