import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { join, resolve } from "node:path";
import { Writable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { startPostgresHttpHost } from "../../integrations/postgresql/server";
import type { D1Database } from "../../lib/d1";
import { serveCoverageStdio } from "../../scripts/coverage-stdio";
import worker from "../../worker";
import { recoveryCookie, recoveryEnv } from "./delegated-recovery-request-cases";

const origin = "https://gateway.test";
type Target = { kind: "settled" | "cancellation" | "read" | "denial"; tenant: string; resource: string; id: string | number };

function delegatedHost(db: D1Database) {
  // Simulate only the proxy-to-Worker hop. Restrict it to the two export routes.
  const server = createServer(async (req, res) => {
    if (req.method !== "GET" || req.headers.host !== "gateway.test" ||
        !/^\/gateway\/api\/control\/[\w-]+\/(settled|cancellation)-evidence\/[\w-]+$/.test(req.url ?? "")) {
      res.writeHead(404).end(); return;
    }
    try {
      const request = new Request(origin + req.url, { headers: { Cookie: req.headers.cookie ?? "" } });
      const reply = await worker.fetch(request, { ...recoveryEnv(db), GATEWAY_BASE_PATH: "/gateway" },
        { waitUntil: () => undefined });
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.end(Buffer.from(await reply.arrayBuffer()));
    } catch { res.destroy(); }
  });
  return listen(server);
}

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  return { port: address.port, address: "http://127.0.0.1:" + address.port, async close() {
    const closed = once(server, "close");
    server.close(); server.closeAllConnections();
    await closed;
    return { drained: true };
  } };
}

type Client = "rest" | "mcp";
type Interruption = { client: Client; at: "body" | "ending"; expected?: string };

function interrupt(bytes: Buffer, transport: "http" | "stdio" | "sse", fault: Interruption) {
  if (fault.expected || bytes.length < 2) throw new Error("Expected one complete export");
  const size = fault.at === "body" ? Math.floor(bytes.length / 2) : bytes.length - 1;
  fault.expected = transport + ":" + size;
  return bytes.subarray(0, size);
}

// Pass negotiation through unchanged. Interrupt only a successful export from
// the fixture's own loopback port, never the request or the stored evidence.
function interruptedHost(port: number, target: Target, fault: Interruption) {
  const mcp = fault.client === "mcp";
  const path = target.kind === "settled" ? `/gateway/api/control/${target.tenant}/settled-evidence/${target.resource}`
    : `/postgresql/${target.tenant}/${mcp ? "mcp-stream" : "export-evidence"}`;
  const server = createServer(async (req, res) => {
    try {
      if (req.headers.host !== "gateway.test" || req.url !== path || fault.expected ||
          req.method !== (target.kind === "settled" ? "GET" : "POST") ||
          req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) > 65536) {
        throw new Error("Unexpected fixture request");
      }
      const input = await buffer(req);
      const rpc = mcp ? JSON.parse(input.toString()) : null;
      const exporting = !mcp || rpc.method === "tools/call";
      if (mcp && (exporting ? rpc.params?.name !== "postgresql_export_evidence" || rpc.id !== target.id
        : !["initialize", "notifications/initialized", "tools/list"].includes(rpc.method))) {
        throw new Error("Unexpected receipt method");
      }
      const upstream = request({ hostname: "127.0.0.1", port, path,
        method: req.method, headers: req.headers, agent: false });
      const reply = once(upstream, "response");
      upstream.end(input);
      const [response] = await reply as [IncomingMessage];
      const bytes = await buffer(response);
      if (!response.complete || !response.statusCode) throw new Error("Incomplete upstream reply");
      if (!exporting) {
        res.writeHead(response.statusCode, response.headers);
        res.end(bytes);
        return;
      }
      if (response.statusCode !== 200 || response.headers["cache-control"] !== "no-store") {
        throw new Error("Expected successful upstream reply");
      }
      const media = response.headers["content-type"] ?? "";
      const event = media.startsWith("text/event-stream") && fault.at === "ending";
      // Withhold the SSE blank line on an otherwise complete HTTP response.
      // For JSON, withhold the last byte (a newline) of the declared body.
      if (event && !bytes.toString().endsWith("\n\n")) throw new Error("Expected a complete SSE event");
      const full = event ? bytes : Buffer.concat([bytes, Buffer.from("\n")]);
      const partial = interrupt(full, event ? "sse" : "http", fault);
      res.writeHead(200, { "Content-Type": media, "Cache-Control": "no-store", Connection: "close",
        "Content-Length": event ? partial.length : full.length });
      res.end(partial);
    } catch { res.destroy(); }
  });
  return listen(server);
}

async function withClients<T>(root: string, db: D1Database, target: Target, alternateOwner: boolean,
  collect: (cwd: string, run: (client: Client) => Promise<void>) => Promise<T>, fault?: Interruption) {
  const cwd = await mkdtemp(join(root, "clients-"));
  const delegated = target.kind === "settled" || target.kind === "cancellation";
  const cookie = await recoveryCookie(alternateOwner ? "other-owner" : delegated ? "operator" : "owner");
  let contacted = false, unexpectedStatement = false;
  const reads: D1Database = { prepare(sql) {
    if (!sql.startsWith("SELECT ")) {
      unexpectedStatement = true;
      throw new Error("Only receipt reads expected");
    }
    return db.prepare(sql);
  } };
  const env = recoveryEnv(reads);
  const host = delegated ? await delegatedHost(reads) : await startPostgresHttpHost({ origin, port: 0, env,
    resolve: async () => { contacted = true; throw new Error("Provider unavailable in fixture"); } });
  let port = Number(new URL(host.address).port);
  let bridge: Awaited<ReturnType<typeof interruptedHost>> | undefined;

  async function run(client: Client) {
    const pipe = delegated && client === "mcp";
    const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
    const child = spawn(client === "rest" ? process.execPath : python, client === "rest"
      ? [resolve("tests/fixtures/receipt-rest-client.mjs")] : ["-I", "-S", resolve("tests/fixtures/receipt-mcp-client.py")],
    { cwd, windowsHide: true, timeout: 10000, env: { NODE_ENV: "test", PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    const closed = once(child, "close");
    let diagnostics = false;
    child.stderr.on("data", () => { diagnostics = true; });
    child.stdin.on("error", () => {}); // A failed write is also reported by the child or pipeline.
    const line = JSON.stringify(pipe ? target : { ...target, port, cookie }) + "\n";
    try {
      if (pipe) {
        child.stdin.write(line);
        // The stdio host writes one newline-terminated JSON-RPC reply per chunk.
        const output = !fault ? child.stdin : new Writable({ write(chunk: Buffer, _encoding, done) {
          const reply = JSON.parse(chunk.toString());
          if (reply.id !== target.id) { child.stdin.write(chunk, done); return; }
          if (reply.result?.isError || !reply.result?.content || chunk.at(-1) !== 10) {
            done(new Error("Expected complete tool response")); return;
          }
          child.stdin.end(interrupt(chunk, "stdio", fault), done);
        } });
        await serveCoverageStdio(child.stdout, output, env,
          () => new Request(origin, { headers: { Cookie: cookie } }));
      } else {
        child.stdout.resume();
        child.stdin.end(line);
      }
      const [code, signal] = await closed;
      if (code !== 0 || signal || diagnostics) throw new Error(client + " capture failed: " + (signal ?? code));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  }

  try {
    if (fault && !(delegated && fault.client === "mcp")) {
      bridge = await interruptedHost(port, target, fault);
      port = bridge.port;
    }
    return await collect(cwd, run);
  } finally {
    await bridge?.close();
    if (!(await host.close()).drained || contacted || unexpectedStatement) throw new Error("Expected a drained read-only fixture");
  }
}

export async function interruptResponse(root: string, db: D1Database, target: Target & { kind: "settled" | "read" },
  client: Client, at: Interruption["at"]) {
  const fault: Interruption = { client, at };
  return withClients(root, db, target, false, async (cwd, run) => {
    await run(client);
    const files = await readdir(cwd);
    if (!fault.expected || files.length !== 1 || files[0] !== "incomplete" ||
        await readFile(join(cwd, "incomplete"), "utf8") !== fault.expected) {
      throw new Error("Expected only the partial transfer marker");
    }
    return fault.expected.split(":")[0];
  }, fault);
}

export async function captureResponses(root: string, db: D1Database, target: Target,
  options: { betweenClients?: () => Promise<void>; alternateOwner?: boolean } = {}) {
  return withClients(root, db, target, !!options.alternateOwner, async (cwd, run) => {
    await run("rest");
    // Only the test host may change fixture state; both clients still get SELECTs only.
    await options.betweenClients?.();
    await run("mcp");
    return { rest: await readFile(join(cwd, "rest.json"), "utf8"), mcp: await readFile(join(cwd, "mcp.json"), "utf8"),
      status: Number(await readFile(join(cwd, "status"), "utf8")), id: target.id };
  });
}

// A fresh host and process for exactly one export. Never repair a pair by
// silently replacing the other client's retained response.
export async function recaptureResponse(root: string, db: D1Database, target: Target, client: Client) {
  return withClients(root, db, target, false, async (cwd, run) => {
    await run(client);
    if (client === "rest" && await readFile(join(cwd, "status"), "utf8") !== "200") {
      throw new Error("REST export unavailable");
    }
    return readFile(join(cwd, client + ".json"), "utf8");
  });
}
