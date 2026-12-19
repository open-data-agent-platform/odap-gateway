// Shutdown of one synthetic reader with one stopped read and one uncertain submission.
import assert from "node:assert/strict";
import { readBudgetReconciliation } from "../../../lib/budget-reconciliation";
import { canonicalControlJson, sha256Text } from "../../../lib/control-objects";
import type { D1Database } from "../../../lib/d1";
import { readOwnAdmission } from "../../../lib/delegated-admission";
import { readDelegatedBilling, reconcileDelegatedBill } from "../../../lib/delegated-billing";
import { verifyBlockedDelegatedRead } from "../../../lib/delegated-block-review";
import { DelegatedHandoffBlockedError, handoffDelegatedRead, previewDelegatedRead } from "../../../lib/delegated-handoff";
import { observeDelegatedClaim, readDelegatedRecovery } from "../../../lib/delegated-job-recovery";
import { inspectPendingDelegatedRead } from "../../../lib/delegated-pending-review";
import { compareDelegatedReadPreview, verifyAgreedDelegatedSettlement, verifyDelegatedReadHandover } from "../../../lib/delegated-preview-check";
import { verifyReviewedDelegatedRead } from "../../../lib/delegated-review-evidence";
import { bindMetricRead } from "../../../lib/dispatch-authority";
import { readEvidenceCoverage } from "../../../lib/evidence-coverage";
import { PreDispatchStopUnavailableError, readPreDispatchStop, stopBeforeDispatch } from "../../../lib/pre-dispatch-stop";
import { exportSettledEvidence } from "../../../lib/settled-evidence-export";
import { readReservationHandover } from "../../../lib/sql-reservation-handover";
import { aggregate, definition, setup, withLedger } from "./replay";

async function shutdown(db: D1Database) {
  const { prepare, operator, reader, subject, paidRead } = await setup(db);
  const { audience } = subject;
  const parked = await prepare("parked", "paid");
  const uncertain = await prepare("lost", "paid");
  const parkedId = parked.snapshot.intentId, { intentId, contractId } = uncertain.snapshot;
  const { scope } = await previewDelegatedRead(operator, intentId, subject, paidRead);
  const scopeJson = canonicalControlJson(scope);
  // Use the original admission records and fixture terms, not values copied from the preview.
  const agreed = {
    contract: uncertain.snapshot.contract, release: uncertain.snapshot.release, definition,
    action: { target: "orders", metricId: "netCents", parameters: { status: "paid", year: 2026 } },
    intentId, operatorId: "google:operator", audience: "test-gateway", reviewedAt: new Date().toISOString(),
    projectId: "demo-project", location: "US", reservedMicroUsd: 80, microUsdPerTiB: 5000000, maxJobBytes: 100000000,
  };
  const { scopeDigest, executionAuthorized } = await compareDelegatedReadPreview(scopeJson, agreed);
  assert.equal(executionAuthorized, false);
  assert.deepEqual(scope.table, { project: "demo-project", dataset: "analytics", name: "orders" });
  assert.equal(scope.jobReference.location, "US");
  const expected = await bindMetricRead({ target: "orders", metricId: "netCents", parameters: { status: "paid", year: 2026 } });
  assert.equal(scope.actionDigest, expected.actionDigest);
  assert.equal(scope.reservedMicroUsd, 80);
  assert.equal(scope.maximumBytesBilled, 17592186);
  const sent: string[] = [];
  const send = async (body: string) => {
    sent.push(body);
    throw new Error("Synthetic acknowledgement lost");
  };
  async function blocked(id: string) {
    const before = sent.length;
    const error: unknown = await handoffDelegatedRead(operator, id, subject, paidRead, send)
      .catch((cause: unknown) => cause);
    assert(error instanceof DelegatedHandoffBlockedError);
    assert.equal(error.message, "Delegated handoff unavailable");
    assert.equal(sent.length, before);
    return canonicalControlJson(error.observation);
  }

  const claim = await handoffDelegatedRead(operator, intentId, subject, paidRead, send,
    { expectedScopeDigest: scopeDigest });
  assert.equal(claim.state, "observation-required");
  assert.equal(sent.length, 1);
  const { jobReference, configuration } = JSON.parse(sent[0]);
  assert.deepEqual(jobReference, claim.jobReference);
  const netCents = aggregate(canonicalControlJson(configuration), "paid", false);

  await assert.rejects(readPreDispatchStop({ ...operator, tenantId: "other" }, parkedId), PreDispatchStopUnavailableError);
  const stop = await stopBeforeDispatch(operator, parkedId);
  assert.equal(stop.state, "stopped");
  assert.deepEqual(await stopBeforeDispatch(operator, parkedId), stop);
  await blocked(parkedId);
  const afterClaim = await stopBeforeDispatch(operator, intentId);
  assert.equal(afterClaim.state, "already-claimed");

  // Withdraw the requester, not the separate operator needed to reconcile the job.
  assert((await parked.revoke())?.revokedAt);
  assert((await uncertain.revoke())?.revokedAt);
  assert(await readOwnAdmission(reader, audience, contractId));
  const disabled = await db.prepare("UPDATE control_memberships SET active=0 WHERE tenant_id=? AND principal_id=?")
    .bind(reader.tenantId, reader.principalId).run();
  assert.equal(disabled.meta?.changes, 1);
  assert.equal(await readOwnAdmission(reader, audience, contractId), null);
  await blocked(parkedId);
  const denied = await blocked(intentId);
  const denialPin = await sha256Text(denied);
  const handovers: { pendingJson: string; expectedPendingDigest: string }[] = [];

  async function checkpoint() {
    const coverage = await readEvidenceCoverage(operator);
    const budget = await readBudgetReconciliation(operator, "b");
    assert(coverage && budget?.consistent);
    assert.equal(coverage.admitted, 2);
    assert.equal(coverage.missingEvidence + coverage.unattributedSettlements, 0);
    assert.equal(coverage.pendingOutcome + coverage.pendingBilling, budget.totals.pendingComponents);
    assert.equal(budget.ledger.overrunMicroUsd, "0");
    assert.deepEqual(await readPreDispatchStop(operator, parkedId), stop);
    assert.equal(await exportSettledEvidence(operator, parkedId, audience), null);
    const bill = await readDelegatedBilling(operator, audience, intentId);
    const inventory = await readReservationHandover(operator, "b");
    assert(inventory?.reservedMatches && stop.state === "stopped");
    assert.deepEqual(inventory.auxiliary, []);
    assert.equal(inventory.ledgerReservedMicroUsd, budget.ledger.reservedMicroUsd);
    const holds = inventory.sql;
    assert.equal(holds.pendingReservedMicroUsd, budget.sql.pendingReservedMicroUsd);
    assert.equal(holds.items.length, bill.state === "settled" ? 1 : 2);
    assert.deepEqual(holds.items.find(item => item.intentId === parkedId), {
      intentId: parkedId, reservationId: parked.snapshot.contract.reservationId, state: "stopped",
      reservedMicroUsd: 80, actualMicroUsd: null, stoppedAt: stop.stoppedAt,
    });
    if (bill.state !== "settled") {
      assert.deepEqual(holds.items.find(item => item.intentId === intentId), {
        intentId, reservationId: uncertain.snapshot.contract.reservationId, state: "claimed",
        reservedMicroUsd: 80, actualMicroUsd: null, stoppedAt: null,
      });
    }
    const open = await inspectPendingDelegatedRead(operator, audience, intentId, paidRead, scopeDigest);
    if (bill.state === "settled") {
      assert.equal(open, null);
    } else {
      assert.equal(await exportSettledEvidence(operator, intentId, audience), null);
      assert(open);
      assert.equal(open.state, bill.state);
      assert.equal(open.outcome, bill.state === "pending-terminal" ? null : "succeeded");
      assert.equal(open.pendingReceiptId, claim.receiptId);
      assert.equal(open.actualMicroUsd, null);
      assert.equal(open.reservedMicroUsd, 80);
      assert.equal(open.maximumBytesBilled, 17592186);
      const pendingJson = canonicalControlJson(open);
      handovers.push({ pendingJson, expectedPendingDigest: await sha256Text(pendingJson) });
    }
    return { pendingOutcome: coverage.pendingOutcome, pendingBilling: coverage.pendingBilling,
      settled: coverage.attributedSettlements, reservedMicroUsd: budget.ledger.reservedMicroUsd,
      spentMicroUsd: budget.ledger.spentMicroUsd, claimedBill: bill.state,
      claimedActualMicroUsd: bill.state === "settled" ? bill.actualMicroUsd : null };
  }

  const missing = await observeDelegatedClaim(operator, audience, intentId, async ref => {
    assert.deepEqual(ref, jobReference);
    return new Response(null, { status: 404 });
  });
  assert.equal(missing.observation.state, "not-found");
  assert.equal((await readDelegatedRecovery(operator, audience, intentId)).observation, null);
  const later = await blocked(intentId);
  const pending = await reconcileDelegatedBill(operator, audience, intentId, async () => assert.fail("Premature billing"));
  assert.equal(pending.state, "pending-terminal");
  const notFound = await checkpoint();

  const done = await observeDelegatedClaim(operator, audience, intentId, async ref => {
    assert.deepEqual(ref, jobReference);
    return Response.json({ jobReference, configuration: { jobType: "QUERY", labels: configuration.labels,
      query: { maximumBytesBilled: configuration.query.maximumBytesBilled } }, status: { state: "DONE" } });
  });
  assert.equal(done.observation.state, "succeeded");
  await reconcileDelegatedBill(operator, audience, intentId, async key => ({
    ...key, status: "estimated", unit: "micro-USD", amount: 9,
  }));
  const estimated = await checkpoint();

  const settle = (amount: number) => reconcileDelegatedBill(operator, audience, intentId, async key => {
    assert.deepEqual(key.jobReference, jobReference);
    return { ...key, status: "final", unit: "micro-USD", amount, reference: "fixture:exit" };
  });
  const final = await settle(12);
  assert.equal(final.state, "settled");
  const evidence = await exportSettledEvidence(operator, intentId, audience);
  assert(evidence);
  const records = { scopeJson, evidenceJson: evidence.json, canonicalAction: expected.canonicalAction,
    definitionJson: canonicalControlJson(definition) };
  const pins = { expectedScopeDigest: scopeDigest, expectedEvidenceDigest: evidence.digest };
  assert.equal(handovers.length, 2);
  const [waiting, verified] = await Promise.all(handovers.map(({ pendingJson, expectedPendingDigest }) =>
    verifyDelegatedReadHandover({ scopeJson, evidenceJson: evidence.json, pendingJson },
      { ...pins, expectedPendingDigest }, agreed)));
  assert.equal(waiting.pendingState, "pending-terminal");
  assert.equal(verified.pendingState, "pending-bill");
  assert.equal(verified.billedBytesComparison, "unknown");
  assert.equal(verified.actualMicroUsd, waiting.actualMicroUsd);
  assert.equal(verified.issuedObjectsMatched, true);
  assert.equal(verified.reviewTimeInRange, true);
  assert.equal(verified.executionAuthorized, false);
  const differentGrant = { ...agreed.contract.authority, reference: "fixture:other-grant" };
  await assert.rejects(verifyAgreedDelegatedSettlement(records, pins,
    { ...agreed, contract: { ...agreed.contract, authority: differentGrant } }),
    { message: "Settlement does not match issued objects" });
  assert.equal(verified.scopeMatched, true);
  assert.equal(verified.warehouseResultVerified, false);
  assert.equal(verified.reservedMicroUsd, 80);
  assert.equal(verified.overrunMicroUsd, 0);
  assert.equal(verified.actualMicroUsd, 12);
  // The earlier send settled even though both subsequent attempts were blocked.
  const attempt = { tenantId: operator.tenantId, operatorId: operator.principalId, intentId,
    ...subject, action: paidRead, review: null };
  const check = await verifyBlockedDelegatedRead(denied, attempt, denialPin);
  assert.equal(check.reason, "unavailable");
  assert.equal(check.senderInvoked, false);
  assert.equal(check.providerExecution, "unknown");
  await assert.rejects(verifyBlockedDelegatedRead(later, attempt, denialPin),
    { message: "Observation checksum mismatch" });
  const changed = await bindMetricRead({ ...paidRead, parameters: { status: "refunded", year: 2026 } });
  await assert.rejects(verifyReviewedDelegatedRead({ ...records, canonicalAction: changed.canonicalAction }, pins),
    { message: "Reviewed action mismatch" });
  assert.deepEqual(await settle(12), final);
  await assert.rejects(settle(13), { message: "Delegated billing evidence conflict" });
  assert.deepEqual(await exportSettledEvidence(operator, intentId, audience), evidence);
  const reconciled = await checkpoint();
  assert.equal(sent.length, 1);
  assert.equal(reconciled.reservedMicroUsd, "80");
  return { synthetic: true, providerExecution: false, customerAcceptance: false, netCents, sends: sent.length,
    beforeClaim: stop.state, afterClaim: afterClaim.state, readerDisabled: true, notFound, estimated, reconciled,
    outstanding: "stopped-read-reservation" };
}

void withLedger(shutdown).then(report => console.log(JSON.stringify(report)));
