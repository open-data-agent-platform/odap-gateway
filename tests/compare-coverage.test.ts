import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";

describe("detached REST and MCP coverage counts", () => {
  let directory: string, invoke: Awaited<ReturnType<typeof buildDetachedVerifier>>;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "odap-coverage-"));
    invoke = await buildDetachedVerifier(directory, "compare-coverage");
  }, 30000);
  afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });
  const empty = { recordedAttempts: 0, admitted: 0, missingReleaseRefusals: 0, pendingOutcome: 0,
    pendingBilling: 0, attributedSettlements: 0, unattributedSettlements: 0, missingEvidence: 0 };
  const body = (values = {}) => JSON.stringify({ ok: true, coverage: { ...empty, ...values } });
  async function run(rest: string, mcp: string) {
    const a = join(directory, "rest.json"), b = join(directory, "mcp.json");
    await writeFile(a, rest);
    await writeFile(b, mcp);
    return invoke(a, b);
  }
  it("keeps zero admissions separate from refusals and unknown bypasses", async () => {
    const data = body({ recordedAttempts: 3, missingReleaseRefusals: 3 });
    const report = JSON.parse((await run(data, data + "\r\n")).stdout);
    expect(report).toMatchObject({ countsMatch: true, differences: [], bypassAttempts: null,
      tenantVerified: false, policyParityVerified: false, pilotAcceptance: false,
      rest: { attributedShareOfAdmissions: null } });
    expect(report.rest.inputDigest).not.toBe(report.mcp.inputDigest);
  });
  it("reports bucket drift even at equal admission and attempt counts", async () => {
    const values = { recordedAttempts: 8, admitted: 7, missingReleaseRefusals: 1,
      pendingOutcome: 1, pendingBilling: 2, attributedSettlements: 2, unattributedSettlements: 1, missingEvidence: 1 };
    const result = await run(body(values), body({ ...values, pendingBilling: 1, missingEvidence: 2 }))
      .then(() => { throw new Error("Expected mismatch"); }, error => error);
    expect(result).toMatchObject({ code: 1, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({ countsMatch: false, differences: ["pendingBilling", "missingEvidence"],
      rest: { pending: 3, attributedShareOfAdmissions: { numerator: 2, denominator: 7 } }, mcp: { pending: 2 } });
  });
  it.each([body({ admitted: 1 }), body({ missingEvidence: -1 }), body({ extra: "private" }),
    '{"ok":false}', body().replace('"ok":true', '"ok":false,"ok":true'), "x".repeat(16385)])(
    "rejects unusable input without a partial report %#", async bad => {
      await expect(run(body(), bad)).rejects.toMatchObject({ code: 2, stdout: "",
        stderr: expect.stringMatching(/^Unreadable or invalid coverage input\r?\n$/) });
    });
});
