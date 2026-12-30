import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect } from "vitest";
import { createDifyMcpGateway, type DifyMcpOptions } from "../../integrations/postgresql/dify-mcp";
import { pgAgentOrigin } from "./postgresql-agent";

export const endpoint = pgAgentOrigin + "/dify/mcp";

// Exercise the actual HTTP SDK and Fetch handler without a port, proxy or Dify account.
export async function withMcp(options: DifyMcpOptions,
  run: (call: (name: string, requestId: string, extra?: Record<string, unknown>) => Promise<unknown>) => Promise<void>,
  modern = false) {
  const gateway = createDifyMcpGateway(options);
  const client = new Client({ name: "synthetic", version: "0.1.0" },
    { supportedProtocolVersions: ["2026-07-28", "2025-11-25"],
      versionNegotiation: { mode: modern ? { pin: "2026-07-28" } : "legacy" } });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { authorization: "Bearer fixture" } },
    fetch: async (input, init) => {
      const response = await gateway(new Request(input, init));
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      return response;
    },
  });
  try {
    await client.connect(transport);
    const list = await client.listTools();
    expect(list.tools.map(tool => tool.name)).toEqual(["odap_query", "odap_reason"]);
    await run(async (name, requestId, extra) => {
      const result = await client.callTool({ name, arguments: { requestId, ...extra } });
      expect(result.content).toHaveLength(1);
      const part = result.content[0];
      if (part.type !== "text") throw new Error("Unexpected response");
      const payload = JSON.parse(part.text);
      expect(result.isError).toBe(payload.status === "unavailable");
      expect(result.structuredContent).toBeUndefined();
      return payload;
    });
  } finally { await client.close(); }
}
