import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { startPostgresHttpHost } from "../../integrations/postgresql/server";
import type { D1Database } from "../../lib/d1";
import { serveCoverageStdio } from "../../scripts/coverage-stdio";
import worker from "../../worker";
import { recoveryCookie, recoveryEnv } from "./delegated-recovery-request-cases";

const origin = "https://gateway.test";
type Target = { kind: "settled" | "cancellation" | "read" | "denial"; tenant: string; resource: string; id: string | number };

async function delegatedHost(db: D1Database) {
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
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  return { address: "http://127.0.0.1:" + address.port, async close() {
    const closed = once(server, "close");
    server.close(); server.closeAllConnections();
    await closed;
    return { drained: true };
  } };
}

type Client = "rest" | "mcp";

async function withClients<T>(root: string, db: D1Database, target: Target, alternateOwner: boolean,
  collect: (cwd: string, run: (client: Client) => Promise<void>) => Promise<T>) {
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
  const port = Number(new URL(host.address).port);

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
        await serveCoverageStdio(child.stdout, child.stdin, env,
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
    return await collect(cwd, run);
  } finally {
    if (!(await host.close()).drained || contacted || unexpectedStatement) throw new Error("Expected a drained read-only fixture");
  }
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
