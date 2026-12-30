import type { UnityPreviewBinding } from "../../integrations/postgresql/unity-policy";

export const target = "main.default.odap_mcp";
export const config = { profile: "odap-service-preview-v1" };
export function unityEvent(requestId: string) {
  return { type: "tool_call", target, context: { request_tags: {} }, data: { name: "odap_query", arguments: { requestId } } };
}

export function serviceBinding({ verified, request }: Pick<UnityPreviewBinding, "verified" | "request">): UnityPreviewBinding {
  return { service: { kind: "service", target, tenantId: "T1", agentId: "unity-agent", principalId: "google:unity-reader" },
    verified, request };
}
