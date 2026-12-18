// Synthetic receipt reader. The test host supplies only loopback coordinates
// and a short-lived fixture session on stdin. Never follow redirects.
import { writeFileSync } from "node:fs";
import { request } from "node:http";
import { once } from "node:events";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const { kind, tenant, resource, port, cookie } = JSON.parse(input);
if (!Number.isInteger(port) || port < 1 || port > 65535 ||
    ![tenant, resource].every(s => /^[a-zA-Z0-9_-]{1,128}$/.test(s))) throw new Error("Invalid local fixture");

const delegated = kind === "settled" || kind === "cancellation";
if (!delegated && kind !== "read" && kind !== "denial") throw new Error("Unknown export");
const path = delegated ? "/gateway/api/control/" + tenant + "/" + kind + "-evidence/" + resource
  : "/postgresql/" + tenant + (kind === "denial" ? "/export-denial" : "/export-evidence");
const body = delegated ? undefined : JSON.stringify(kind === "denial" ? { attemptId: resource } : { requestId: resource });
const req = request({ hostname: "127.0.0.1", port, path, method: delegated ? "GET" : "POST",
  agent: false, headers: { Host: "gateway.test", Cookie: cookie,
    ...(body ? { Origin: "https://gateway.test", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}) } });
req.setTimeout(5000, () => req.destroy(new Error("Receipt request timed out")));
const reply = once(req, "response");
req.end(body);
const [response] = await reply;
if (response.headers["cache-control"] !== "no-store") throw new Error("Missing cache policy");
const chunks = [];
let size = 0;
try {
  for await (const chunk of response) {
    if ((size += chunk.length) > 1048576) throw new Error("Oversized receipt response");
    chunks.push(chunk);
  }
} catch (error) {
  if (error.code !== "ECONNRESET" || !response.aborted || response.complete) throw error;
}
if (response.complete) {
  writeFileSync("rest.json", Buffer.concat(chunks), { flag: "wx" });
  writeFileSync("status", String(response.statusCode), { flag: "wx" });
} else {
  if (!size || !(size < Number(response.headers["content-length"]))) throw new Error("Unexpected receipt interruption");
  writeFileSync("incomplete", "http:" + size, { flag: "wx" });
}
