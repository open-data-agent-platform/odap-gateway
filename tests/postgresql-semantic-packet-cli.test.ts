import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { approveRecipient, reserveDisclosure, revokeRecipient } from "../integrations/postgresql/disclosure";
import { decideSemanticRead } from "../integrations/postgresql/semantic-control";
import { compareSemanticDisclosures, compareSemanticReviewPackets, exportSemanticDisclosures, exportSemanticRefusalPacket,
  exportSemanticReviewPacket, verifySemanticClaimSource, verifySemanticDisclosures,
  verifySemanticReviewPacket } from "../integrations/postgresql/semantic-review-packet";
import { openSemanticPostgresControl } from "../integrations/postgresql/sqlite-control";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { cancelPostgresRead, observePostgresRead, preparePostgresDispatch } from "../lib/postgresql-control";
import { exportPostgresEvidence } from "../lib/postgresql-evidence-export";
import { recordPostgresFailure } from "../lib/postgresql-terminal";
import { review } from "./cards-engine/semantic-cases";
import { cardWorkspace } from "./fixtures/monthly-cards";
import { initializeSemanticFixture } from "./fixtures/postgresql-local-store";

const exec = promisify(execFile);

type Snapshot = Awaited<ReturnType<typeof exportSemanticReviewPacket>>;
const compare = (a: Snapshot, b: Snapshot) => compareSemanticReviewPackets(a.json, a.digest, b.json, b.digest);

async function claim(file: string) {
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
    const intent = crypto.randomUUID(), scope = { ...request, tenantId: "T1" };
    await approveRecipient(active.owner, requestId, active.reader.principalId, terms.bindingDigest);
    expect(await decideSemanticRead(access, row, proof, scope, intent, deployment)).toBe("CLAIMED");
    const snapshot = () => exportSemanticReviewPacket(active.owner, requestId);
    const reserve = () => reserveDisclosure(access, proof, scope, row, intent, "direct", deployment);
    return { access, owner: active.owner, requestId, intent, row, refused, snapshot, reserve, close };
  } catch (error) { close(); throw error; }
}

async function packets(file: string) {
  const { access, owner, requestId, intent, row, refused, snapshot, close } = await claim(file);
  try {
    // Ledger observations only; the receiver has neither ledger nor provider access.
    const { review: claimed, disclosures } = await exportSemanticDisclosures(owner, requestId);
    const initialSource = await exportPostgresEvidence(owner, requestId);
    expect(await observePostgresRead(access, requestId, intent, "observation-required")).toBe(true);
    const pending = await snapshot();
    expect(await cancelPostgresRead(owner, requestId)).toMatchObject({ cancellationConfirmed: false });
    const requested = await snapshot();
    expect(await recordPostgresFailure(access, requestId, intent, row.statement_digest, "57014")).toBe(true);
    const final = await exportSemanticDisclosures(owner, requestId);
    const finalSource = await exportPostgresEvidence(owner, requestId);
    return { refused, claimed, disclosures, pending, requested, failed: final.review, final, initialSource, finalSource };
  } finally { close(); }
}

const sourceCheck = (review: Snapshot, source: Snapshot) =>
  verifySemanticClaimSource(review.json, review.digest, source.json, source.digest);

it("checks all claim and receipt references against a separately pinned original export", async () => {
  const sender = await mkdtemp(join(tmpdir(), "odap-claim-source-"));
  try {
    const { claimed, failed, initialSource, finalSource } = await packets(join(sender, "private.db"));
    expect(await sourceCheck(claimed, initialSource)).toMatchObject({
      consistent: true, outcome: "observation-required", dispatch: "unknown", monetaryCost: "unpriced" });
    expect(await sourceCheck(failed, finalSource)).toMatchObject({
      consistent: true, outcome: "failed", dispatch: "acknowledged", authorizationGranted: false });
    expect(await sourceCheck(claimed, finalSource)).toMatchObject({
      consistent: false, gaps: expect.arrayContaining(["source.evidence", "source.outcome", "source.failureReceipt"]) });
    const original = JSON.parse(failed.json);
    const other = await packets(join(sender, "different.db"));
    const mixed = canonicalControlJson({ ...original, evidence: other.finalSource.digest });
    expect(await sourceCheck({ json: mixed, digest: await sha256Text(mixed) }, other.finalSource))
      .toMatchObject({ consistent: false, gaps: expect.arrayContaining(["source.intent", "source.pendingReceipt"]) });
    for (const key of ["request", "release", "contract", "intent", "definition", "action", "evidence",
      "pendingReceipt", "observationReceipt", "failureReceipt", "cancellationReceipt"]) {
      const json = canonicalControlJson({ ...original, [key]: await sha256Text("replacement") });
      const digest = await sha256Text(json);
      expect(await verifySemanticReviewPacket(json, digest)).toMatchObject({ consistent: true });
      expect(await sourceCheck({ json, digest }, finalSource)).toEqual({ consistent: false, gaps: ["source." + key] });
    }
    const invented = canonicalControlJson({ ...JSON.parse(claimed.json), outcome: "succeeded",
      dispatch: "acknowledged", observationReceipt: await sha256Text("unobserved") });
    expect(await sourceCheck({ json: invented, digest: await sha256Text(invented) }, initialSource))
      .toMatchObject({ consistent: false, gaps: expect.arrayContaining(["source.observationReceipt", "source.outcome"]) });
    expect(await sourceCheck({ ...failed, digest: claimed.digest }, finalSource))
      .toEqual({ consistent: false, gaps: ["review.digest"] });
    for (const digest of ["", initialSource.digest]) {
      expect(await sourceCheck(failed, { ...finalSource, digest })).toEqual({ consistent: false, gaps: ["source.pin"] });
    }
    const data = JSON.parse(finalSource.json);
    data.receipts.pop();
    const json = canonicalControlJson(data), digest = await sha256Text(json);
    const altered = canonicalControlJson({ ...original, evidence: digest });
    expect(await sourceCheck({ json: altered, digest: await sha256Text(altered) }, { json, digest }))
      .toEqual({ consistent: false, gaps: ["source.invalid"] });
  } finally { await rm(sender, { recursive: true, force: true }); }
});

it("binds redacted channel decisions to the original owner snapshot and refuses partial history", async () => {
  const sender = await mkdtemp(join(tmpdir(), "odap-channels-"));
  try {
    const { access, owner, requestId, intent, snapshot, reserve, close } = await claim(join(sender, "private.db"));
    try {
      const read = () => exportSemanticDisclosures(owner, requestId);
      await expect(exportSemanticDisclosures(access, requestId)).rejects.toThrow();
      await expect(exportSemanticDisclosures({ ...owner, tenantId: "T2" }, requestId)).rejects.toThrow();
      expect(await observePostgresRead(access, requestId, intent, "succeeded")).toBe(true);
      const prior = await snapshot();
      expect(await reserve()).toBe("authorized");
      expect(await reserve()).toBe("unconfirmed");
      await revokeRecipient(owner, requestId);
      expect(await reserve()).toBe("denied");
      const { review: packet, disclosures } = await read();
      const corroborated = await sourceCheck(packet, await exportPostgresEvidence(owner, requestId));
      expect(corroborated).toMatchObject({ consistent: true, outcome: "succeeded", providerVerified: false,
        deploymentVerified: false, bindingVerified: false, deliveryVerified: false, issuerAuthenticated: false });
      expect(JSON.stringify(corroborated)).not.toMatch(/sha256|detached-review|google:|T1|value|lastDecision/);
      expect(packet).toEqual(await snapshot());
      const verify = (body: string, pin: string) => verifySemanticDisclosures(packet.json, packet.digest, body, pin);
      const checked = await verify(disclosures.json, disclosures.digest);
      expect(checked).toMatchObject({ consistent: true, authorizationGranted: false, delivery: "unconfirmed",
        eventCount: 3, channels: { direct: { authorized: 1, unconfirmed: 1, denied: 1 } } });
      expect(JSON.stringify(checked)).not.toMatch(/sha256|detached-review|google:|T1|value/);
      expect(disclosures.json).not.toContain(intent);
      expect(await verifySemanticDisclosures(prior.json, prior.digest, disclosures.json, disclosures.digest))
        .toEqual({ consistent: false, gaps: ["reviewDigest"] });
      expect(await verify(disclosures.json, prior.digest)).toEqual({ consistent: false, gaps: ["digest"] });
      const original = JSON.parse(disclosures.json), [first, second, last] = original.events;
      for (const events of [
        [first, last], [first, second, second], [second, first, last], [first, last, second],
        [first, ["cache", "authorized", second[2]], last], [first, ["private", "denied", second[2]], last],
        [first, ["cache", "denied", prior.digest, "private"], last], [first, {}, last],
        [["direct", "authorized", prior.digest], second, last], [first, second, ["retry", "denied", prior.digest]],
      ]) {
        const body = canonicalControlJson({ ...original, events });
        const result = await verify(body, await sha256Text(body));
        expect(result.consistent).toBe(false);
        expect(JSON.stringify(result)).not.toMatch(/private|sha256/);
      }
      const altered = disclosures.json.replace("direct", "cache");
      expect(await verify(altered, disclosures.digest)).toEqual({ consistent: false, gaps: ["digest"] });
      for (let i = 3; i < 48; i++) expect(await reserve()).toBe("denied");
      expect(JSON.parse((await read()).disclosures.json).eventCount).toBe(48);
      expect(await reserve()).toBe("denied");
      await expect(read()).rejects.toThrow("Semantic evidence unavailable");
      expect(JSON.parse((await snapshot()).json).lastDecision).toBe("denied");
    } finally { close(); }
  } finally { await rm(sender, { recursive: true, force: true }); }
}, 30000);

it("detects rewrites of prior channel events even when both latest decisions and review pins match", async () => {
  const sender = await mkdtemp(join(tmpdir(), "odap-history-"));
  try {
    const { access, owner, requestId, intent, reserve, close } = await claim(join(sender, "private.db"));
    try {
      const read = () => exportSemanticDisclosures(owner, requestId);
      expect(await observePostgresRead(access, requestId, intent, "succeeded")).toBe(true);
      const empty = await read();
      expect(await reserve()).toBe("authorized");
      expect(await reserve()).toBe("unconfirmed");
      await revokeRecipient(owner, requestId);
      expect(await reserve()).toBe("denied");
      const earlier = await read();
      expect(await reserve()).toBe("denied");
      const later = await read();
      const { review, disclosures } = later;
      const body = JSON.parse(disclosures.json), [first, retry, denied, last] = body.events;
      for (const [index, events] of [
        [2, [first, retry, last]],
        [1, [first, denied, retry, last]],
        [2, [first, retry, ["cache", "denied", denied[2]], last]],
        [1, [first, ["direct", "denied", retry[2]], denied, last]],
        [2, [first, retry, ["direct", "denied", empty.review.digest], last]],
      ] as const) {
        // Model two independently pinned but contradictory exports, not a bad file digest.
        const json = canonicalControlJson({ ...body, events, eventCount: events.length }), digest = await sha256Text(json);
        expect(await verifySemanticDisclosures(review.json, review.digest, json, digest)).toMatchObject({ consistent: true });
        expect(await compareSemanticDisclosures(later, { review, disclosures: { json, digest } }))
          .toEqual({ consistent: false, gaps: ["history.events[" + index + "]"] });
      }
      expect(await compareSemanticDisclosures(empty, later)).toMatchObject({ appendedEvents: 4, reservationAdded: true });
      expect(await compareSemanticDisclosures(earlier, earlier)).toMatchObject({ comparison: "unchanged", appendedEvents: 0 });
      const result = await compareSemanticDisclosures(earlier, later);
      expect(result).toMatchObject({ comparison: "compatible", appendedEvents: 1, chronologyVerified: false,
        before: { eventCount: 3 }, after: { eventCount: 4, delivery: "unconfirmed", authorizationGranted: false } });
      expect(JSON.stringify(result)).not.toMatch(/sha256|detached-review|google:|T1|value/);
      expect(await compareSemanticDisclosures(later, earlier))
        .toEqual({ consistent: false, gaps: ["history.events[3]"] });
      expect(await compareSemanticDisclosures({ review, disclosures: earlier.disclosures }, { ...later, review: empty.review }))
        .toEqual({ consistent: false, gaps: ["before.reviewDigest", "after.reviewDigest"] });
    } finally { close(); }
  } finally { await rm(sender, { recursive: true, force: true }); }
});

it("retains an unconfirmed reservation when a later delivery attempt is denied", async () => {
  const sender = await mkdtemp(join(tmpdir(), "odap-reservation-"));
  try {
    const { access, owner, requestId, intent, snapshot, reserve, close } = await claim(join(sender, "private.db"));
    try {
      expect(await observePostgresRead(access, requestId, intent, "succeeded")).toBe(true);
      const observed = await snapshot();
      expect(await reserve()).toBe("authorized");
      const reserved = await snapshot();
      await revokeRecipient(owner, requestId);
      expect(await reserve()).toBe("denied");
      const denied = await snapshot();
      expect(await compare(observed, reserved)).toMatchObject({
        appendedReceipts: [], reservationAdded: true, decisionChanged: true,
      });
      expect(await compare(reserved, denied)).toMatchObject({
        appendedReceipts: [], reservationAdded: false, decisionChanged: true,
        after: { lastDecision: "denied", delivery: "unconfirmed" },
      });
      expect(await compare(denied, reserved)).toEqual({ consistent: false, gaps: ["history.lastDecision"] });
      expect(await compare(denied, observed)).toEqual({
        consistent: false, gaps: ["history.reservationRef", "history.decisionRef"],
      });
      const switched = canonicalControlJson({ ...JSON.parse(denied.json), reservationRef: await sha256Text("different") });
      expect(await compare(denied, { json: switched, digest: await sha256Text(switched) }))
        .toMatchObject({ consistent: false, gaps: expect.arrayContaining(["history.reservationRef"]) });
    } finally { close(); }
  } finally { await rm(sender, { recursive: true, force: true }); }
});

it("distinguishes late observations from replacement or loss of previously pinned facts", async () => {
  const sender = await mkdtemp(join(tmpdir(), "odap-history-"));
  try {
    const { claimed, pending, requested, failed } = await packets(join(sender, "private.db"));
    expect(await compare(claimed, claimed)).toMatchObject({ comparison: "unchanged", chronologyVerified: false,
      appendedReceipts: [], reservationAdded: false, decisionChanged: false });
    for (const [a, b] of [[claimed, pending], [pending, requested], [requested, failed], [claimed, failed]]) {
      expect(await compare(a, b)).toMatchObject({ comparison: "compatible", chronologyVerified: false });
      expect(await compare(b, a)).toMatchObject({ consistent: false });
    }
    expect(await compare(pending, requested)).toMatchObject({
      appendedReceipts: ["cancellationReceipt"], reservationAdded: false, decisionChanged: false,
      after: { outcome: "observation-required", dispatch: "unknown", delivery: "not-released" },
    });
    expect(await compare(requested, pending)).toEqual({ consistent: false, gaps: ["history.cancellationReceipt"] });
    const original = JSON.parse(pending.json);
    const changed = await sha256Text("synthetic:replacement");
    for (const key of ["request", "release", "contract", "intent", "definition", "action", "binding",
      "deployment", "pendingReceipt", "evidence", "observationReceipt"]) {
      const json = canonicalControlJson({ ...original, [key]: changed });
      const digest = await sha256Text(json);
      expect(await verifySemanticReviewPacket(json, digest)).toMatchObject({ consistent: true });
      expect(await compare(pending, { json, digest })).toMatchObject({
        consistent: false, gaps: expect.arrayContaining(["history." + key]),
      });
    }
    const success = canonicalControlJson({ ...original, outcome: "succeeded", dispatch: "acknowledged" });
    expect(await compare(pending, { json: success, digest: await sha256Text(success) }))
      .toEqual({ consistent: false, gaps: ["history.outcome"] });
    const stale = canonicalControlJson({ ...original, evidence: JSON.parse(claimed.json).evidence });
    expect(await compare(claimed, { json: stale, digest: await sha256Text(stale) }))
      .toEqual({ consistent: false, gaps: ["history.evidence"] });
    expect(await compare({ ...claimed, digest: failed.digest }, { ...failed, digest: claimed.digest }))
      .toEqual({ consistent: false, gaps: ["before.digest", "after.digest"] });
    const incomplete = JSON.parse(failed.json);
    delete incomplete.intent;
    delete incomplete.pendingReceipt;
    expect(await compare({ ...pending, json: "{}" }, { ...failed, json: canonicalControlJson(incomplete) }))
      .toMatchObject({ consistent: false, gaps: expect.arrayContaining(["before.request", "after.intent", "after.pendingReceipt"]) });
  } finally { await rm(sender, { recursive: true, force: true }); }
});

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
    // Run the source comparison on the sender side. The receiver only gets redacted packets.
    const privateFiles = ["review", "review.pin", "bundle", "bundle.pin"].map(name => join(sender, name));
    await Promise.all([pair.failed.json, pair.failed.digest, pair.finalSource.json, pair.finalSource.digest]
      .map((text, i) => writeFile(privateFiles[i], text)));
    const local = await run("claimed-source", ...privateFiles);
    expect(local.stderr).toBe("");
    expect(JSON.parse(local.stdout)).toMatchObject({ consistent: true, outcome: "failed",
      issuerAuthenticated: false, deliveryVerified: false, authorizationGranted: false });
    expect(local.stdout).not.toMatch(/sha256|private|detached-review|google:|T1|value/);
    await expect(run("claimed-source", ...privateFiles.slice(0, -1))).rejects.toMatchObject({ code: 2, stdout: "" });
    await writeFile(privateFiles[3], pair.initialSource.digest);
    await expect(run("claimed-source", ...privateFiles)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringMatching(/^\{"consistent":false,"gaps":\["source.pin"\]\}\r?\n$/) });
    await writeFile(privateFiles[2], Buffer.alloc(262145));
    await expect(run("claimed-source", ...privateFiles)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/) });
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
    await expect(run("claimed-pair", json, pin)).rejects.toMatchObject({ code: 2, stdout: "" });
    const later = join(receiver, "second.json"), laterPin = join(receiver, "second.sha256");
    await writeFile(json, pair.claimed.json);
    await writeFile(pin, pair.claimed.digest);
    await writeFile(later, pair.disclosures.json);
    await writeFile(laterPin, pair.disclosures.digest);
    const audit = await run("disclosures", json, pin, later, laterPin);
    expect(JSON.parse(audit.stdout)).toMatchObject({ consistent: true, eventCount: 0, lastDecision: null,
      channels: { direct: { denied: 0, authorized: 0, unconfirmed: 0 } }, authorizationGranted: false });
    expect(audit.stdout).not.toMatch(/sha256|detached-review|google:|T1|value/);
    await expect(run("disclosures", json, pin)).rejects.toMatchObject({ code: 2, stdout: "" });
    const finalFiles = ["claim.json", "claim.sha256", "events.json", "events.sha256"].map(name => join(receiver, name));
    const { review, disclosures } = pair.final;
    await Promise.all([review.json, review.digest, disclosures.json, disclosures.digest]
      .map((body, index) => writeFile(finalFiles[index], body)));
    const initialFiles = [json, pin, later, laterPin];
    const compared = await run("disclosures-pair", ...initialFiles, ...finalFiles);
    expect(compared.stderr).toBe("");
    expect(JSON.parse(compared.stdout)).toMatchObject({ consistent: true, appendedEvents: 0,
      comparison: "compatible", chronologyVerified: false,
      before: { eventCount: 0, outcome: "observation-required" },
      after: { eventCount: 0, outcome: "failed", authorizationGranted: false, providerVerified: false } });
    expect(compared.stdout).not.toMatch(/sha256|private|detached-review|google:|T1|value/);
    await expect(run("disclosures-pair", ...finalFiles, ...initialFiles)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("history.failureReceipt"),
    });
    await expect(run("disclosures-pair", ...initialFiles, ...finalFiles.slice(0, 3)))
      .rejects.toMatchObject({ code: 2, stdout: "" });
    await writeFile(finalFiles[3], pair.disclosures.digest);
    await expect(run("disclosures-pair", ...initialFiles, ...finalFiles)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("after.digest"),
    });
    await writeFile(json, pair.pending.json);
    await writeFile(pin, pair.pending.digest);
    await expect(run("disclosures", json, pin, later, laterPin)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("reviewDigest"),
    });
    await writeFile(json, pair.refused.json);
    await writeFile(pin, pair.refused.digest);
    await writeFile(later, pair.failed.json);
    await writeFile(laterPin, pair.failed.digest);
    await expect(run("claimed-pair", json, pin, later, laterPin)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("before.intent"),
    });
    await writeFile(json, pair.pending.json);
    await writeFile(pin, pair.pending.digest);
    const history = await run("claimed-pair", json, pin, later, laterPin);
    expect(history.stderr).toBe("");
    expect(JSON.parse(history.stdout)).toMatchObject({ consistent: true, comparison: "compatible",
      appendedReceipts: ["failureReceipt", "cancellationReceipt"], reservationAdded: false, decisionChanged: false,
      chronologyVerified: false, before: { outcome: "observation-required", providerVerified: false },
      after: { outcome: "failed", authorizationGranted: false, monetaryCost: "unpriced" } });
    expect(history.stdout).not.toMatch(/sha256:|private|detached-review|T1/);
    await expect(run("claimed-pair", later, laterPin, json, pin)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("history.failureReceipt"),
    });
    await writeFile(json, pair.refused.json);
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
