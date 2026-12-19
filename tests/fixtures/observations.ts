import { createHash } from "node:crypto";

export const at = (second: number) => "2026-12-17T12:00:" + String(second).padStart(2, "0") + ".000Z";
export const sha = (text: string) => createHash("sha256").update(text).digest("hex");

export function pair() {
  const scope = {
    profile: "odap-snowflake-correlation/v1", tenantId: "private-tenant",
    accountId: "private-account", cutoffAt: at(40),
  };
  const view = { viewId: "private-view", definitionDigest: sha("private-revision") };
  const turns = [1, 2].map(n => ({
    requestId: "private-request-" + n, traceId: "private-trace-" + n,
    agentId: "private-agent", threadId: "private-thread",
  }));
  const identities = [1, 2].map(n => ({ principalId: "private-user", roleId: "private-role-" + n }));
  const requests = turns.map((turn, i) => ({
    ...turn, ...identities[i], ...view, intentId: "private-intent-" + i,
    issuedAt: at(5 + i), dueAt: at(20),
  }));
  const spans = turns.map((turn, i) => ({
    ...turn, ...view, queryId: "private-query-" + i, spanId: "private-span-" + i,
    observedAt: at(11),
  }));
  const queries = identities.map((identity, i) => ({
    ...identity, queryId: spans[i].queryId, outcome: "success", endedAt: at(12), observedAt: at(20),
  }));
  return {
    expected: { ...scope, requests },
    observed: { ...scope, views: [{ ...view, observedAt: at(1) }], spans, queries },
  };
}

type Export = ReturnType<typeof pair>["observed"];
export function delivery(second: number, rows: Partial<Pick<Export, "spans" | "queries" | "views">> = {}): Export {
  return { ...pair().observed, cutoffAt: at(second), spans: [], queries: [], views: [], ...rows };
}

export function snowflakePin(input: ReturnType<typeof pair>, extras: string[]) {
  return sha(JSON.stringify(["odap-snowflake-exports/v1", sha(JSON.stringify(input.expected)),
    [sha(JSON.stringify(input.observed)), ...extras.map(sha)]]));
}

export const trinoScope = { profile: "odap-trino-probe/v1", tenantId: "private-tenant", clusterId: "private-cluster" };
export function attempt(n: number) {
  return {
    intentId: "private-i" + n, traceToken: "private-t" + n, user: "private-user",
    decision: "admitted", calls: 1, queryId: "private-q" + n as string | null,
  };
}

export function event(n: number, error?: { name: string; code: number }) {
  return {
    metadata: { queryId: "private-q" + n, queryState: error ? "FAILED" : "FINISHED" },
    context: {
      serverVersion: "483", source: "odap-probe", queryType: "SELECT", user: "private-user",
      traceToken: "private-t" + n,
    },
    statistics: {
      complete: true, physicalInputBytes: 350, physicalInputRows: 11, peakUserMemoryBytes: 177,
      outputRows: 1, writtenRows: 0, writtenBytes: 0,
    },
    failureInfo: error ? { errorCode: error } : null,
  };
}

export function listener(...events: ReturnType<typeof event>[]) {
  return JSON.stringify({ ...trinoScope, events });
}

export function trinoPin(client: string, batches: string[]) {
  return sha(JSON.stringify(["odap-trino-listeners/v1", sha(client), batches.map(sha)]));
}
