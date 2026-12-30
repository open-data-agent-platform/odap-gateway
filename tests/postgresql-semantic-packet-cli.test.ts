import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { decideSemanticRead } from "../integrations/postgresql/semantic-control";
import { exportSemanticRefusalPacket, exportSemanticReviewPacket } from "../integrations/postgresql/semantic-review-packet";
import { openSemanticPostgresControl } from "../integrations/postgresql/sqlite-control";
import { sha256Text } from "../lib/control-objects";
import { preparePostgresDispatch } from "../lib/postgresql-control";
import { review } from "./cards-engine/semantic-cases";
import { cardWorkspace } from "./fixtures/monthly-cards";
import { initializeSemanticFixture } from "./fixtures/postgresql-local-store";

const exec = promisify(execFile);

async function packets(file: string) {
  initializeSemanticFixture(file);
  const { db, close } = openSemanticPostgresControl(file);
  try {
    const { active } = await cardWorkspace(db);
    const deployment = await sha256Text("synthetic:active");
    await db.prepare(`INSERT INTO pg_semantic_deployments
      (tenant_id,target,source_id,deployment_ref) VALUES('T1',?,?,?)`)
      .bind(active.source.table, active.sourceId, deployment).run();
    const terms = await review(active, deployment);
    const grant = await active.grant("detached-review");
    const { access, proof, requestId } = await grant.verify();
    const { row } = await preparePostgresDispatch(access, requestId, proof);
    const request = { principalId: active.reader.principalId, agentId: active.agentId, ...terms,
      releaseId: active.releaseId, action: active.action, contractId: grant.contractId };
    await decideSemanticRead(access, row, proof, { ...request, tenantId: "T2" }, null);
    const refused = await exportSemanticRefusalPacket(active.owner, requestId);
    await decideSemanticRead(access, row, proof, { ...request, tenantId: "T1" }, crypto.randomUUID(), deployment);
    return { refused, claimed: await exportSemanticReviewPacket(active.owner, requestId) };
  } finally { close(); }
}

it("runs the single-file reviewer without a ledger, installed packages or inferred packet type", async () => {
  const sender = await mkdtemp(join(tmpdir(), "odap-sender-"));
  const receiver = await mkdtemp(join(tmpdir(), "odap-receiver-"));
  try {
    const pair = await packets(join(sender, "private.db"));
    const build = await exec(process.execPath, [resolve("scripts/build-semantic-verifier.mjs")], { cwd: receiver });
    const outfile = join(receiver, "dist", "semantic-verifier", "verify-semantic-packet.cjs");
    expect(await sha256Text(await readFile(outfile, "utf8"))).toBe("sha256:" + JSON.parse(build.stdout).sha256);
    const run = (...args: string[]) => exec(process.execPath, [outfile, ...args], { cwd: receiver, windowsHide: true,
      env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP } });
    const json = join(receiver, "private-packet.json"), pin = join(receiver, "private-pin.sha256");
    for (const kind of ["claimed", "refused"] as const) {
      await writeFile(json, pair[kind].json);
      await writeFile(pin, pair[kind].digest + "\r\n");
      const { stdout, stderr } = await run(kind, json, pin);
      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toMatchObject({ consistent: true, issuerAuthenticated: false,
        providerVerified: false, authorizationGranted: false, claim: kind === "claimed" ? "confirmed" : "absent-at-snapshot" });
      await expect(run(kind === "claimed" ? "refused" : "claimed", json, pin)).rejects.toMatchObject({ code: 1, stdout: "" });
    }
    await expect(run("refused", json)).rejects.toMatchObject({ code: 2, stdout: "" });
    await writeFile(pin, pair.claimed.digest);
    await expect(run("refused", json, pin)).rejects.toMatchObject({ code: 1, stdout: "",
      stderr: expect.stringContaining('"gaps":["digest"]') });
    const incomplete = JSON.parse(pair.refused.json);
    delete incomplete.contract;
    delete incomplete.decisionRef;
    await writeFile(pin, pair.refused.digest);
    await writeFile(json, JSON.stringify(incomplete));
    await expect(run("refused", json, pin)).rejects.toMatchObject({ code: 1, stdout: "",
      stderr: expect.stringContaining('"gaps":["contract","decisionRef"]') });
    for (const invalid of [Buffer.from([0xff]), Buffer.alloc(8193)]) {
      await writeFile(json, invalid);
      await expect(run("refused", json, pin)).rejects.toMatchObject({ code: 1, stdout: "",
        stderr: expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/) });
    }
    await writeFile(pin, "private-data");
    await expect(run("claimed", json, pin)).rejects.toMatchObject({ code: 1, stdout: "",
      stderr: expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/) });
  } finally {
    await rm(sender, { recursive: true, force: true });
    await rm(receiver, { recursive: true, force: true });
  }
}, 30000);
