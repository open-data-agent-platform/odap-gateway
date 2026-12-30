import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { canonicalControlJson } from "../lib/control-objects";
import { revokePostgresDelegation } from "../lib/postgresql-agent";
import { approvePostgresRead, claimPostgresRead, inspectPostgresRead, preparePostgresDispatch,
  proposePostgresRevision, requestPostgresRead, validatePostgresRevision } from "../lib/postgresql-control";
import { activityRows, cardWorkspace, issuedCards, reportMonth } from "./fixtures/monthly-cards";
import { pgAgentOrigin } from "./fixtures/postgresql-agent";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

let directory: string, store: ReturnType<typeof openPostgresSqliteControl>;
beforeEach(async () => {
  await mkdir(".tmp", { recursive: true });
  directory = await mkdtemp(resolve(".tmp", "cards-control-"));
  const file = join(directory, "control.db");
  initializePostgresLocalFixture(file);
  store = openPostgresSqliteControl(file);
});
afterEach(async () => {
  store?.close();
  await rm(directory, { recursive: true, force: true });
});

it("keeps the same five card-month keys, counting cards rather than transactions", () => {
  const v1 = activityRows(1), v2 = activityRows(3);
  expect(v1.map(r => r.slice(0, 4))).toEqual(v2.map(r => r.slice(0, 4)));
  expect(v1.map(r => r[2])).toEqual(issuedCards);
  expect(v1.map(r => r[4])).toEqual([false, true, true, true, true]);
  expect(v2.map(r => r[4])).toEqual([false, false, false, true, true]);
});

it("publishes separate releases, signs fresh one-shot grants and leaves a V1 grant in reserve", async () => {
  const { active, issued } = await cardWorkspace(store.db);
  const first = await active.grant("report"), reserved = await active.grant("pending"), other = await issued.grant("control");
  expect(new Set([first.contractId, reserved.contractId, other.contractId]).size).toBe(3);
  for (const [line, grant] of [[active, first], [issued, other]] as const) {
    const { access, requestId, proof } = await grant.verify();
    const { row, compiled } = await preparePostgresDispatch(access, requestId, proof);
    expect(row).toMatchObject({ tenant_id: "T1", release_id: line.releaseId, contract_id: grant.contractId,
      source_id: line.sourceId, budget_id: line.line, requester_id: line.reader.principalId });
    expect(compiled.text).toContain("pg_catalog.count(*) AS metric_value FROM ONLY");
    expect(compiled.columns.map(c => c.name)).toEqual(["tenant_id", line.definition.filters.flag.column, "report_month"]);
    expect(compiled.values).toEqual(["T1", true, reportMonth]);
    expect(await claimPostgresRead(access, row, requestId + "-first", proof)).toBe(true);
    expect(await claimPostgresRead(access, row, requestId + "-again", proof)).toBe(false);
  }
  await expect(reserved.verify()).resolves.toMatchObject({ requestId: "pending" });
  expect(await inspectPostgresRead(active.reader, "pending")).toMatchObject({ intent_id: null, used_attempts: 1 });
});

it("rejects missing review evidence and a changed report month at approval", async () => {
  const { active } = await cardWorkspace(store.db);
  const candidate = await proposePostgresRevision({ ...active.owner, principalId: "google:reviewer" },
    { revisionId: "candidate", definition: active.definition, provenanceRef: "synthetic:review-test" });
  const input = { revisionId: candidate.revisionId, reviewedDigest: candidate.definitionDigest };
  await expect(validatePostgresRevision(active.owner, { ...input, evidenceRef: "" })).rejects.toThrow();
  await expect(validatePostgresRevision(active.owner, { ...input, evidenceRef: "synthetic:internal" }))
    .resolves.toMatchObject({ validated: true });
  const requestId = "changed-month";
  await requestPostgresRead(active.reader, { requestId, releaseId: active.releaseId, action: active.action });
  await expect(approvePostgresRead(active.owner, { requestId, releaseId: active.releaseId, sourceId: active.sourceId,
    requesterId: active.reader.principalId, reviewedAction: { ...active.action,
      parameters: { flag: true, month: "2026-12-01" } } })).rejects.toThrow();
  expect(await inspectPostgresRead(active.reader, requestId)).toMatchObject({ contract_id: null, used_attempts: 0 });
});

it("does not accept another tenant, agent proof, changed parameters or a revoked delegation", async () => {
  const { active, issued } = await cardWorkspace(store.db);
  const grant = await active.grant("revoked"), other = await issued.grant("independent");
  await expect(grant.verify("T2")).rejects.toThrow();
  const { access, requestId, proof } = await grant.verify();
  const { row } = await preparePostgresDispatch(access, requestId, proof);
  await expect(preparePostgresDispatch(access, requestId, (await other.verify()).proof)).rejects.toThrow();
  const changed = { ...active.action, parameters: { month: "2026-12-01", flag: true } };
  expect(await claimPostgresRead(access, { ...row, action_json: canonicalControlJson(changed) }, "edited", proof)).toBe(false);
  await revokePostgresDelegation(access, pgAgentOrigin, grant.delegationId);
  await expect(grant.verify()).rejects.toThrow();
  expect(await claimPostgresRead(access, row, "late", proof)).toBe(false);
  expect(await inspectPostgresRead(access, requestId)).toMatchObject({ intent_id: null, used_attempts: 0 });
  await expect(other.verify()).resolves.toMatchObject({ requestId: "independent" });
});

it("blocks a preflighted second grant on budget exhaustion without consuming the issuance quota", async () => {
  const { active, issued } = await cardWorkspace(store.db, 1);
  const first = await (await active.grant("first")).verify(), next = await (await active.grant("next")).verify();
  const a = await preparePostgresDispatch(first.access, first.requestId, first.proof);
  const b = await preparePostgresDispatch(next.access, next.requestId, next.proof);
  expect(await claimPostgresRead(first.access, a.row, "one", first.proof)).toBe(true);
  expect(await claimPostgresRead(next.access, b.row, "two", next.proof)).toBe(false);
  expect(await inspectPostgresRead(next.access, next.requestId)).toMatchObject({ intent_id: null, used_attempts: 1, limit_attempts: 1 });
  await expect((await issued.grant("other")).verify()).resolves.toMatchObject({ requestId: "other" });
});
