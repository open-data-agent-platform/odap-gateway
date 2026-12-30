import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect } from "vitest";

// Only broker the one tool invocation emitted by this workflow. A second
// request fails the test before reaching the host, even after a lost reply.
export async function runDifyWorkflow(call: (name: string, id: string) => Promise<unknown>,
  operation: "query" | "reason", requestId: string, expected: object) {
  const child = spawn(process.env.CARDS_PYTHON ?? "python",
    ["-I", "-S", "-B", "tests/cards-engine/dify_bridge.py", operation, requestId], {
      windowsHide: true, timeout: 30000, stdio: ["pipe", "pipe", "inherit"],
      env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP },
    });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  let called = false, outputs: unknown;
  try {
    for await (const line of lines) {
      const message = JSON.parse(line);
      if (!called) {
        expect(message).toEqual({ tool: "odap_" + operation, args: { requestId } });
        called = true;
        const raw = await call(message.tool, message.args.requestId);
        expect(raw).toEqual(expected);
        child.stdin.end(JSON.stringify(raw) + "\n");
      } else {
        expect(outputs).toBeUndefined();
        expect(message).toEqual({ outputs: expect.any(Object) });
        outputs = message.outputs;
      }
    }
    expect(await closed).toEqual([0, null]);
    expect(outputs).toBeDefined();
    return outputs;
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
  }
}
