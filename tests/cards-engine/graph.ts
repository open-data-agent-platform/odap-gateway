import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect } from "vitest";

// Test-only, one child per graph. The pipes carry fixed operation/status words, never a host result.
export async function runReadGraph(preflight: () => Promise<"ready" | "denied">,
  execute: () => Promise<"executed" | "denied" | "observation-required">,
  inspect?: () => Promise<"executed" | "failed" | "observation-required">) {
  const args = ["-I", "-B", "tests/cards-engine/graph.py"];
  if (inspect) args.push("--reconcile");
  const child = spawn(process.env.CARDS_PYTHON ?? "python", args, {
    windowsHide: true, timeout: 30000,
    env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  let next = "preflight";
  try {
    for await (const line of lines) {
      expect(line).toBe(next);
      if (line === "preflight") {
        const status = await preflight();
        next = status === "ready" ? "execute" : "end:denied";
        child.stdin.write(status + "\n");
      } else if (line === "execute") {
        const status = await execute();
        if (inspect && status === "observation-required") {
          next = "inspect";
          child.stdin.write(status + "\n");
          continue;
        }
        next = "end:" + status;
        child.stdin.end(status + "\n");
      } else if (line === "inspect" && inspect) {
        const status = await inspect();
        next = "end:" + status;
        child.stdin.end(status + "\n");
      } else {
        next = "closed";
      }
    }
    expect(await closed).toEqual([0, null]);
    expect(next).toBe("closed");
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
  }
}
