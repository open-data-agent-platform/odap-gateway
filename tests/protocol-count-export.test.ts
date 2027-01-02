import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { revokePostgresDelegation } from "../lib/postgresql-agent";
import { claimPostgresRead, inspectPostgresRead, preparePostgresDispatch } from "../lib/postgresql-control";
import { verifyPostgresEvidence } from "../lib/postgresql-evidence";
import { exportPostgresEvidence } from "../lib/postgresql-evidence-export";
import { cardWorkspace } from "./fixtures/monthly-cards";
import { pgAgentOrigin } from "./fixtures/postgresql-agent";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

it("captures one native count claim without promoting it to a provider outcome", async () => {
  const dir = await mkdtemp(join(tmpdir(), "odap-count-"));
  const file = join(dir, "control.db");
  try {
    initializePostgresLocalFixture(file);
    const store = openPostgresSqliteControl(file);
    try {
      const { active, issued } = await cardWorkspace(store.db);
      const revoked = await active.grant("revoked-count");
      const before = await revoked.verify();
      const prepared = await preparePostgresDispatch(before.access, before.requestId, before.proof);
      await revokePostgresDelegation(before.access, pgAgentOrigin, revoked.delegationId);
      expect(await claimPostgresRead(before.access, prepared.row, "late-count", before.proof)).toBe(false);
      expect(await inspectPostgresRead(before.access, before.requestId)).toMatchObject({
        intent_id: null, used_attempts: 0,
      });
      await expect(exportPostgresEvidence(active.owner, before.requestId)).rejects.toThrow("evidence unavailable");

      const grant = await active.grant("monthly-count");
      const { access, requestId, proof } = await grant.verify();
      const { row } = await preparePostgresDispatch(access, requestId, proof);
      const scope = { tenantId: "T1", requestId, intentId: "monthly-claim" };
      expect(await claimPostgresRead(access, row, scope.intentId, proof)).toBe(true);
      expect(await claimPostgresRead(access, row, "duplicate", proof)).toBe(false);
      await expect(exportPostgresEvidence(issued.owner, requestId)).rejects.toThrow("evidence unavailable");

      const { json, digest } = await exportPostgresEvidence(active.owner, requestId);
      const sha256 = createHash("sha256").update(json).digest("hex");
      expect(digest).toBe("sha256:" + sha256);
      expect(JSON.parse(json)).toMatchObject({
        definition: { measure: { aggregate: "COUNT_ROWS" } }, action: active.action,
        release: { id: active.releaseId }, contract: { id: grant.contractId },
        observation: null, cancellation: null, failure: null, receipts: [{ outcome: "pending" }],
      });
      await expect(verifyPostgresEvidence(json, scope, digest)).resolves.toMatchObject({
        state: "observation-required", consistent: true, providerVerified: false, issuerAuthenticated: false,
        authorizationGranted: false, agentSignatureVerified: false, monetaryCost: "unpriced",
      });
      for (const change of [{ tenantId: "T2" }, { requestId: before.requestId }, { intentId: "duplicate" }]) {
        await expect(verifyPostgresEvidence(json, { ...scope, ...change }, digest)).rejects.toThrow("scope mismatch");
      }

      // Opt-in, synthetic files only. Never initialize a caller-supplied database.
      if (process.env.ODAP_COUNT_CAPTURE) {
        const out = resolve(process.env.ODAP_COUNT_CAPTURE);
        await mkdir(out);
        await writeFile(join(out, "count.json"), json, { flag: "wx" });
        console.log(JSON.stringify({ synthetic: true, sha256, state: "observation-required" }));
      }
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
