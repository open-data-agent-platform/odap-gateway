import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { D1Value } from "../../lib/d1";

export const interruptions = ["exit-before-commit", "exit-after-commit", "exit-after-reply"] as const;

export class InterruptedWriter extends Error {
  constructor(readonly output: string | undefined) {
    super("Control writer exited with code 79");
  }
}

// The child waits for the competing write, not a guessed delay. Never use
// a RETURNING row or even a complete response from an unsuccessful child.
export async function heldWrite(file: string, sql: string, values: D1Value[],
  decision: "commit" | "rollback" | "lost-ack" | typeof interruptions[number], compete: () => Promise<void>) {
  const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const child = spawn(python, ["-I", "-S", "-B", "tests/fixtures/job-binding-sqlite.py",
    file, "hold-write", JSON.stringify([sql, values])], { windowsHide: true, timeout: 15000 });
  let failed = false;
  child.on("error", () => { failed = true; });
  child.stdin.on("error", () => { failed = true; });
  child.stderr.on("data", () => { failed = true; });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    let held = false, reply: string | undefined;
    for await (const line of lines) {
      if (!held) {
        if (line !== "held") throw new Error("Missing write checkpoint");
        held = true;
        await compete();
        child.stdin.end(decision + "\n");
      } else {
        if (reply !== undefined) throw new Error("Extra write response");
        reply = line;
      }
    }
    const { code, signal } = await closed;
    if (held && !failed && signal === null && code === 79) throw new InterruptedWriter(reply);
    if (code !== 0 || signal !== null || failed || !reply) throw new Error("Unconfirmed transaction fixture");
    const result: unknown = JSON.parse(reply);
    if (decision !== "commit" && result !== null) throw new Error("Unexpected write acknowledgement");
    return result;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}
