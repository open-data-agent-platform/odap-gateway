"""One synthetic export via coverage stdio or stateless PostgreSQL MCP."""
import http.client
import json
import sys

LIMIT = 1048576
config = json.loads(sys.stdin.buffer.readline())
kind, tenant, resource = config["kind"], config["tenant"], config["resource"]
stdio = kind in ("settled", "cancellation")
version = "2025-06-18" if stdio else "2025-11-25"


def incomplete(transport, raw):
    # Record only the observed byte count. Never save a partial frame as evidence.
    if not 0 < len(raw) <= LIMIT:
        raise ValueError("Invalid partial response size")
    with open("incomplete", "xb") as output:
        output.write(f"{transport}:{len(raw)}".encode("ascii"))
    sys.exit(0)


def exchange(method, params, rpc_id=None):
    message = {"jsonrpc": "2.0", "method": method, "params": params}
    if rpc_id is not None:
        message["id"] = rpc_id
    encoded = json.dumps(message, separators=(",", ":")).encode()
    if stdio:
        sys.stdout.buffer.write(encoded + b"\n")
        sys.stdout.buffer.flush()
        if rpc_id is None:
            return
        raw = sys.stdin.buffer.readline(LIMIT + 1)
        if not raw.endswith(b"\n"):
            incomplete("stdio", raw)
        raw = raw[:-1]
    else:
        raw = post(encoded, method == "initialize", rpc_id is None)
        if rpc_id is None:
            return
    if len(raw) > LIMIT:
        raise ValueError("Oversized MCP response")
    reply = json.loads(raw)
    if (reply.get("jsonrpc") != "2.0" or type(reply.get("id")) is not type(rpc_id)
            or reply["id"] != rpc_id or "error" in reply):
        raise ValueError("Unexpected MCP response")
    return reply["result"], raw


def post(body, initializing, notification):
    headers = {"Host": "gateway.test", "Origin": "https://gateway.test",
               "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
               "Cookie": config["cookie"]}
    if not initializing:
        headers["MCP-Protocol-Version"] = version
    conn = http.client.HTTPConnection("127.0.0.1", int(config["port"]), timeout=5)
    try:
        conn.request("POST", "/postgresql/" + tenant + "/mcp-stream", body, headers)
        response = conn.getresponse()
        raw = response.read(LIMIT + 1)
        # A bounded read may stop at EOF with bytes still owed by Content-Length.
        if response.length not in (None, 0):
            incomplete("http", raw)
        # An inactive tenant member cannot even initialize this transport.
        # Preserve the HTTP refusal as-is, never fabricate a JSON-RPC result.
        if initializing and response.status == 403:
            if (response.headers.get_content_type() != "application/json"
                    or response.headers.get("Cache-Control") != "no-store"
                    or raw != b'{"ok":false,"code":"tenant_access_denied"}'):
                raise ValueError("Unexpected MCP initialization refusal")
            with open("mcp.json", "xb") as output:
                output.write(raw)
            sys.exit(0)
        if response.status != (202 if notification else 200) or len(raw) > LIMIT:
            raise ValueError("Unexpected MCP HTTP status or size")
        if notification:
            return
        media = response.headers.get_content_type()
        if media == "application/json":
            return raw
        if media == "text/event-stream":
            # The fixture expects one event, not a general-purpose SSE stream.
            if not raw.endswith((b"\n\n", b"\r\n\r\n")):
                incomplete("sse", raw)
            data = [line[5:].removeprefix(b" ") for line in raw.splitlines() if line.startswith(b"data:")]
            if len(data) == 1:
                return data[0]
        raise ValueError("Expected one MCP response")
    finally:
        conn.close()


result, _ = exchange("initialize", {"protocolVersion": version, "capabilities": {},
                                    "clientInfo": {"name": "receipt-fixture", "version": "1"}}, 1)
if result["protocolVersion"] != version or "tools" not in result["capabilities"]:
    raise ValueError("Tool negotiation failed")
exchange("notifications/initialized", {})
tools, _ = exchange("tools/list", {}, 2)
if stdio:
    name = "odap_" + kind + "_evidence"
    arguments = {"tenantId": tenant, "intentId": resource}
elif kind == "denial":
    name, arguments = "postgresql_export_denial", {"attemptId": resource}
elif kind == "read":
    name, arguments = "postgresql_export_evidence", {"requestId": resource}
else:
    raise ValueError("Unknown export")
if sum(tool["name"] == name for tool in tools["tools"]) != 1:
    raise ValueError("Expected one matching tool")
_, frame = exchange("tools/call", {"name": name, "arguments": arguments}, config["id"])
with open("mcp.json", "xb") as output:
    output.write(frame)
