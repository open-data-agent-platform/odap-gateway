"""Compare recorded SQL/model/tool accounting in two detached Gateway snapshots."""
import argparse
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, job_identity, open_snapshot, weekly_usage


MAX_ROWS = 10000
MAX_UNITS = 2**53 - 1
TABLES = {
    "control_budgets": "id,limit_units,reserved_units,spent_units,overrun_units",
    "execution_intents": "id,contract_id,budget_id,reservation_id,principal_id,action_digest,reserved_units,created_at",
    "cost_settlements": "intent_id,receipt_id,actual_units,actor,recorded_at",
    "auxiliary_cost_reservations": "id,intent_id,kind,operation_ref,operation_digest,reserved_units,actor,recorded_at",
    "auxiliary_cost_settlements": "reservation_id,operation_ref,billing_ref,actual_units,actor,recorded_at",
}


def inventory(db, table, columns, tenant, extra="", nullable=()):
    # Table/column names and the optional predicate are fixed locally, never CLI input.
    rows = db.execute(f"SELECT {columns} FROM main.{table} WHERE tenant_id=? COLLATE BINARY {extra}",
                      (tenant,)).fetchmany(MAX_ROWS + 1)
    if len(rows) > MAX_ROWS:
        raise ValueError("inventory limit")
    result = {}
    names = columns.split(",")
    for values in rows:
        row = dict(zip(names, values))
        for key, value in row.items():
            if value is None and key in nullable:
                continue
            if key.endswith("_units") or key in ("sequence", "actual_micro_usd", "has_bytes", "billed_bytes"):
                if type(value) is not int or not 0 <= value <= MAX_UNITS:
                    raise ValueError("invalid counter")
            elif not isinstance(value, str) or not value.strip() or len(value) > 4096 or "\0" in value:
                raise ValueError("invalid binding")
        identity = values[:2] if table == "bigquery_terminal_observations" else values[0]
        if identity in result:
            raise ValueError("duplicate identity")
        result[identity] = row
    return result


def unique(rows, column):
    values = [row[column] for row in rows.values()]
    if len(set(values)) != len(values):
        raise ValueError("duplicate binding")


def job_receipts(db, tables, tenant, outcomes):
    jobs, bills = tables["bigquery_job_bindings"], tables["bigquery_billing_evidence"]
    expected = {row["receipt_id"]: (key, "pending", row["prepared_by"], row["created_at"])
                for key, row in jobs.items()}
    expected.update({row["receipt_id"]: (key, outcomes[key], row["actor"], row["recorded_at"])
                     for key, row in bills.items()})
    # Resolve only the receipt IDs pinned by jobs and bills, never arbitrary receipts with the same intent.
    rows = db.execute("""
        SELECT r.id,r.contract_id,r.release_id,r.created_by,r.created_at,r.payload,c.payload,s.payload,
               e.sequence,e.actor,e.recorded_at
        FROM main.evidence_receipts r
        JOIN main.approval_contracts c ON c.tenant_id COLLATE BINARY=r.tenant_id
          AND c.id COLLATE BINARY=r.contract_id AND c.release_id COLLATE BINARY=r.release_id
        JOIN main.semantic_releases s ON s.tenant_id COLLATE BINARY=r.tenant_id AND s.id COLLATE BINARY=r.release_id
        JOIN main.control_object_events e ON e.tenant_id COLLATE BINARY=r.tenant_id
          AND e.object_kind COLLATE BINARY='receipt' AND e.object_id COLLATE BINARY=r.id
        WHERE r.tenant_id=? COLLATE BINARY AND r.id COLLATE BINARY IN (
          SELECT receipt_id COLLATE BINARY FROM main.bigquery_job_bindings WHERE tenant_id=? COLLATE BINARY
          UNION ALL SELECT receipt_id COLLATE BINARY FROM main.bigquery_billing_evidence WHERE tenant_id=? COLLATE BINARY)
        """, (tenant, tenant, tenant))
    pins, sequences = {}, set()
    for rid, contract, release, creator, created, raw, approval, published, seq, actor, at in rows:
        if (rid not in expected or rid in pins or type(seq) is not int or seq < 1 or seq in sequences
                or not all(isinstance(v, str) and v.strip() for v in (release, created, raw, approval, published))):
            raise ValueError("invalid job receipt")
        sequences.add(seq)
        key, outcome, owner, recorded = expected[rid]
        intent = tables["execution_intents"][key]
        auth = json.loads(approval, object_pairs_hook=unique_fields)
        parent = json.loads(published, object_pairs_hook=unique_fields)
        if (not isinstance(parent, dict) or parent.get("id") != release or parent.get("tenantId") != tenant
                or parent.get("schemaVersion") != "0.1" or parent.get("state") != "released"
                or not isinstance(parent.get("sourceRevision"), str) or not parent["sourceRevision"].strip()):
            raise ValueError("invalid job release")
        links = dict(schemaVersion="0.1", id=contract, tenantId=tenant, semanticReleaseId=release,
                     sourceRevision=parent["sourceRevision"], principalId=intent["principal_id"],
                     actionDigest=intent["action_digest"], reservationId=intent["reservation_id"], state="authorized")
        reason = ("BigQuery job identity prepared; submission not confirmed" if outcome == "pending"
                  else "BigQuery terminal observation and final job charge")
        receipt = dict(schemaVersion="0.1", id=rid, tenantId=tenant, contractId=contract, semanticReleaseId=release,
                       intentId=key, outcome=outcome, recordedAt=recorded, reason=reason)
        if (contract != intent["contract_id"] or not isinstance(auth, dict)
                or any(auth.get(k) != v for k, v in links.items())
                or (creator, actor, at) != (owner, owner, created)
                or json.loads(raw, object_pairs_hook=unique_fields) != receipt):
            raise ValueError("inconsistent job receipt")
        pins[rid] = (seq, timestamp(created), hashlib.sha256(raw.encode()).digest())
    if len(pins) != len(jobs) + len(bills) or any(
            pins[jobs[key]["receipt_id"]][0] >= pins[bill["receipt_id"]][0] for key, bill in bills.items()):
        raise ValueError("missing or reordered job receipts")
    return pins


def validate_jobs(db, tables, tenant):
    jobs, claims = tables["bigquery_job_bindings"], tables["dispatch_claims"]
    bills, settlements = tables["bigquery_billing_evidence"], tables["cost_settlements"]
    intents = tables["execution_intents"]
    unique(bills, "evidence_ref")
    if not bills.keys() <= claims.keys() <= jobs.keys() <= intents.keys() or not bills.keys() <= settlements.keys():
        raise ValueError("unbound job evidence")
    for key, job in jobs.items():
        expected, tag = job_identity(tenant, key, intents[key]["action_digest"])
        if job["job_id"] != expected or job["action_tag"] != tag or job["receipt_id"] != "pending_" + expected:
            raise ValueError("inconsistent job binding")
    outcomes = {}
    for (key, has_bytes), row in tables["bigquery_terminal_observations"].items():
        outcome = row["outcome"]
        if (key not in claims or has_bytes != int(row["billed_bytes"] is not None)
                or outcome not in ("succeeded", "failed", "cancelled")
                or outcomes.setdefault(key, outcome) != outcome
                or row["delegation_audience"] != claims[key]["delegation_audience"]
                or row["claim_body_digest"] != claims[key]["compiled_body_digest"]):
            raise ValueError("inconsistent terminal observation")
    if not bills.keys() <= outcomes.keys():
        raise ValueError("missing terminal observation")
    for key, local in bills.items():
        job, settled = jobs[key], settlements[key]
        if (local["receipt_id"] != "final_" + job["job_id"] or local["receipt_id"] != settled["receipt_id"]
                or local["actor"] != settled["actor"] or local["actual_micro_usd"] != settled["actual_units"]):
            raise ValueError("inconsistent job settlement")
        # Older evidence may have no delegated provenance; never infer it.
        if any(local[field] is not None for field in BILL_PROVENANCE):
            if (local["attributed_project"] != job["project_id"] or local["attributed_location"] != job["location"]
                    or local["delegation_audience"] is None or local["claim_body_digest"] is None
                    or local["delegation_audience"] != claims[key]["delegation_audience"]
                    or local["claim_body_digest"] != claims[key]["compiled_body_digest"]):
                raise ValueError("inconsistent job attribution")
    tables["bigquery_receipts"] = job_receipts(db, tables, tenant, outcomes)


BILL_PROVENANCE = ("attributed_project", "attributed_location", "delegation_audience", "claim_body_digest")


def snapshot(path, tenant, *, include_jobs=False, include_requests=False):
    sources = TABLES.copy()
    if include_requests:
        sources["bigquery_cancellation_requests"] = "intent_id,job_id,delegation_audience,claim_body_digest"
        include_jobs = True
    if include_jobs:
        sources.update(bigquery_job_bindings="intent_id,project_id,location,job_id,action_tag,receipt_id,prepared_by,created_at",
                       dispatch_claims="intent_id,delegation_audience,compiled_body_digest,claimed_at",
                       bigquery_terminal_observations="intent_id,has_bytes,billed_bytes,outcome,observed_by,"
                       "observed_at,delegation_audience,claim_body_digest",
                       bigquery_billing_evidence="intent_id,receipt_id,evidence_ref,actual_micro_usd,actor,recorded_at,"
                       + ",".join(BILL_PROVENANCE))
    parents = ("semantic_releases",) if include_jobs else ()
    with open_snapshot(path, "control_tenants", "control_object_events", "evidence_receipts", "approval_contracts",
                       *parents, *sources) as db:
        if db.execute("SELECT id FROM main.control_tenants WHERE id=? COLLATE BINARY", (tenant,)).fetchmany(2) != [(tenant,)]:
            raise ValueError("missing tenant")
        optional = {"bigquery_billing_evidence": BILL_PROVENANCE,
                    "bigquery_cancellation_requests": ("delegation_audience", "claim_body_digest"),
                    "bigquery_terminal_observations": ("billed_bytes", "delegation_audience", "claim_body_digest"),
                    "dispatch_claims": ("delegation_audience", "compiled_body_digest")}
        tables = {name: inventory(db, name, columns, tenant, nullable=optional.get(name, ()))
                  for name, columns in sources.items()}
        if include_jobs:
            validate_jobs(db, tables, tenant)
        events = inventory(db, "control_object_events", "sequence,object_kind,object_id,actor,recorded_at", tenant,
                           "AND object_kind IN ('auxiliary_cost_reserved','auxiliary_cost_settled')")
        if db.execute("""SELECT 1 FROM main.cost_settlements s WHERE s.tenant_id=? COLLATE BINARY
            AND NOT EXISTS (SELECT 1 FROM main.execution_intents i
              JOIN main.approval_contracts c ON c.tenant_id=i.tenant_id AND c.id=i.contract_id
              JOIN main.evidence_receipts r ON r.tenant_id=i.tenant_id AND r.id=s.receipt_id
              WHERE i.tenant_id=s.tenant_id AND i.id=s.intent_id AND r.contract_id=i.contract_id
                AND r.release_id=c.release_id AND json_extract(r.payload,'$.intentId')=i.id
                AND json_extract(r.payload,'$.outcome') IN ('succeeded','failed','cancelled')) LIMIT 1""",
                      (tenant,)).fetchone():
            raise ValueError("unbound SQL receipt")
    budgets = tables["control_budgets"]
    intents = tables["execution_intents"]
    sql_bills = tables["cost_settlements"]
    components = tables["auxiliary_cost_reservations"]
    bills = tables["auxiliary_cost_settlements"]
    for rows, column in [(intents, "contract_id"), (intents, "reservation_id"), (sql_bills, "receipt_id"),
                         (components, "operation_ref"), (bills, "billing_ref")]:
        unique(rows, column)
    holds = {key: 0 for key in budgets}
    costs = {key: 0 for key in budgets}
    pending_sql = pending_auxiliary = sql_actual = auxiliary_actual = 0
    for key, row in intents.items():
        budget = row["budget_id"]
        if budget not in budgets:
            raise ValueError("unbound intent")
        if key not in sql_bills:
            holds[budget] += row["reserved_units"]
            pending_sql += row["reserved_units"]
    for key, row in sql_bills.items():
        if key not in intents:
            raise ValueError("unbound SQL settlement")
        costs[intents[key]["budget_id"]] += row["actual_units"]
        sql_actual += row["actual_units"]
    expected_events = {}
    for key, row in components.items():
        if (row["intent_id"] not in intents or row["kind"] not in ("model", "tool")
                or row["reserved_units"] == 0
                or not re.fullmatch(r"sha256:[a-f0-9]{64}", row["operation_digest"])):
            raise ValueError("unbound auxiliary reservation")
        budget = intents[row["intent_id"]]["budget_id"]
        expected_events[("auxiliary_cost_reserved", key)] = row["actor"], row["recorded_at"]
        if key not in bills:
            holds[budget] += row["reserved_units"]
            pending_auxiliary += row["reserved_units"]
    for key, row in bills.items():
        if key not in components or row["operation_ref"] != components[key]["operation_ref"]:
            raise ValueError("unbound auxiliary settlement")
        budget = intents[components[key]["intent_id"]]["budget_id"]
        costs[budget] += row["actual_units"]
        auxiliary_actual += row["actual_units"]
        expected_events[("auxiliary_cost_settled", key)] = row["actor"], row["recorded_at"]
    seen_events = {}
    sequences = {}
    for seq, row in events.items():
        key = row["object_kind"], row["object_id"]
        if seq == 0 or key in seen_events:
            raise ValueError("duplicate audit binding")
        seen_events[key] = row["actor"], row["recorded_at"]
        sequences[key] = seq
    if seen_events != expected_events or any(
        sequences[("auxiliary_cost_reserved", key)] >= sequences[("auxiliary_cost_settled", key)]
        for key in bills
    ):
        raise ValueError("inconsistent auxiliary audit")
    mismatches = 0
    for key, row in budgets.items():
        # The spent/overrun split depends on historical settlement order; only their sum is invariant.
        mismatches += int(row["reserved_units"] != holds[key]
                          or row["spent_units"] + row["overrun_units"] != costs[key]
                          or row["reserved_units"] + row["spent_units"] > row["limit_units"])
    tables["auxiliary_audit"] = events
    report = dict(budgets=len(budgets), sqlIntents=len(intents), sqlSettlements=len(sql_bills),
                  auxiliaryComponents=len(components), auxiliarySettlements=len(bills),
                  pendingSqlIntents=len(intents) - len(sql_bills),
                  pendingAuxiliaryComponents=len(components) - len(bills),
                  pendingSqlMicroUsd=str(pending_sql), pendingAuxiliaryMicroUsd=str(pending_auxiliary),
                  sqlActualMicroUsd=str(sql_actual), auxiliaryActualMicroUsd=str(auxiliary_actual),
                  recordedActualMicroUsd=str(sql_actual + auxiliary_actual), inconsistentBudgets=mismatches)
    return tables, report


def timestamp(value):
    if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", value, re.ASCII):
        raise ValueError("invalid timestamp")
    return datetime.fromisoformat(value[:-1] + "+00:00")


def backlog(tables, as_of, hours):
    end = timestamp(as_of)
    starts = {key: timestamp(row["created_at"]) for key, row in tables["execution_intents"].items()}
    result = {kind: dict(oldestMs=None, stale=0, staleMicroUsd=0) for kind in ("sql", "model", "tool")}
    stale = set()
    for source, bills in (("execution_intents", "cost_settlements"),
                          ("auxiliary_cost_reservations", "auxiliary_cost_settlements")):
        for key, row in tables[source].items():
            intent = row.get("intent_id", key)
            start = timestamp(row["recorded_at"]) if "kind" in row else starts[intent]
            if not starts[intent] <= start <= end:
                raise ValueError("invalid reservation time")
            if key in tables[bills]:
                if not start <= timestamp(tables[bills][key]["recorded_at"]) <= end:
                    raise ValueError("invalid settlement time")
                continue
            age = (end - start) // timedelta(milliseconds=1)
            group = result[row.get("kind", "sql")]
            group["oldestMs"] = max(group["oldestMs"] or 0, age)
            if age >= hours * 3600000:
                stale.add(intent)
                group["stale"] += 1
                group["staleMicroUsd"] += row["reserved_units"]
    for group in result.values():
        group["staleMicroUsd"] = str(group["staleMicroUsd"])
    return dict(asOf=as_of, staleAfterHours=hours, staleIntents=len(stale), **result)


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate field")
    return fields


def statement_rows(path, tenant):
    limit = 8 * 1024 * 1024
    if not path.is_file():
        raise ValueError("invalid statement")
    with path.open("rb") as src:
        raw = src.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("statement too large")
    data = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
    if (not isinstance(data, dict) or set(data) != {"tenantId", "bills"} or data["tenantId"] != tenant
            or not isinstance(data["bills"], list) or len(data["bills"]) > MAX_ROWS):
        raise ValueError("invalid statement scope")
    return data["bills"]


def bigquery_bills(path, tenant, tables):
    statement, references = {}, set()
    for bill in statement_rows(path, tenant):
        if (not isinstance(bill, dict) or set(bill) != {"tenantId", "jobReference", "reference", "amount", "unit", "status"}
                or bill["tenantId"] != tenant or bill["status"] != "final" or bill["unit"] != "micro-USD"):
            raise ValueError("invalid job charge")
        job, ref, amount = bill["jobReference"], bill["reference"], bill["amount"]
        if (not isinstance(job, dict) or set(job) != {"projectId", "location", "jobId"}
                or not all(isinstance(v, str) and v.strip() and len(v) <= 4096 and "\0" not in v for v in job.values())
                or not re.fullmatch(r"odap_[0-9a-f]{64}", job["jobId"])
                or not isinstance(ref, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}", ref)
                or type(amount) is not int or not 0 <= amount <= MAX_UNITS):
            raise ValueError("invalid job bill")
        identity = job["projectId"], job["location"], job["jobId"]
        if identity in statement or ref in references:
            raise ValueError("duplicate job bill")
        references.add(ref)
        statement[identity] = ref, amount

    jobs, claims = tables["bigquery_job_bindings"], tables["dispatch_claims"]
    bills, settlements = tables["bigquery_billing_evidence"], tables["cost_settlements"]
    counts = dict(matched=0, changed=0, ledgerOnly=0, pendingWithBill=0, pendingWithoutBill=0,
                  unclaimed=len(jobs) - len(claims), unboundSettlements=len(settlements) - len(bills))
    for key in claims:
        job = jobs[key]
        if key in settlements and key not in bills:
            continue  # No evidence to bind a statement row to this settlement.
        external = statement.pop((job["project_id"], job["location"], job["job_id"]), None)
        if key not in bills:
            counts["pendingWithoutBill" if external is None else "pendingWithBill"] += 1
            continue
        local = bills[key]
        if external is None:
            counts["ledgerOnly"] += 1
        elif external == (local["evidence_ref"], local["actual_micro_usd"]):
            counts["matched"] += 1
        else:
            counts["changed"] += 1
    counts["statementOnly"] = len(statement)
    return dict(counts, issuerAuthenticated=False), any(n for k, n in counts.items() if k not in ("matched", "unclaimed"))


def auxiliary_bills(path, tenant, tables):
    statement, references = {}, set()
    for bill in statement_rows(path, tenant):
        if (not isinstance(bill, dict) or set(bill) != {"operationRef", "reference", "actualMicroUsd", "unit", "status"}
                or bill["status"] != "final" or bill["unit"] != "micro-USD"):
            raise ValueError("invalid statement row")
        op, ref, amount = bill["operationRef"], bill["reference"], bill["actualMicroUsd"]
        if (not all(isinstance(v, str) and re.fullmatch(r"[a-zA-Z0-9:._/-]{1,256}", v) for v in (op, ref))
                or op in statement or ref in references or type(amount) is not int or not 0 <= amount <= MAX_UNITS):
            raise ValueError("invalid or ambiguous bill")
        references.add(ref)
        statement[op] = (ref, amount)

    counts = dict(matched=0, changed=0, ledgerOnly=0, pendingWithBill=0, pendingWithoutBill=0)
    for key, hold in tables["auxiliary_cost_reservations"].items():
        external = statement.pop(hold["operation_ref"], None)
        local = tables["auxiliary_cost_settlements"].get(key)
        if local is None:
            counts["pendingWithoutBill" if external is None else "pendingWithBill"] += 1
        elif external is None:
            counts["ledgerOnly"] += 1
        elif external == (local["billing_ref"], local["actual_units"]):
            counts["matched"] += 1
        else:
            counts["changed"] += 1
    counts["statementOnly"] = len(statement)
    return dict(counts, issuerAuthenticated=False), any(n for k, n in counts.items() if k != "matched")


def hold_variance(tables):
    groups = {kind: dict(settled=0, aboveHold=0, excessMicroUsd=0, unusedMicroUsd=0)
              for kind in ("sql", "model", "tool")}
    affected = set()
    for source, bills in (("execution_intents", "cost_settlements"),
                          ("auxiliary_cost_reservations", "auxiliary_cost_settlements")):
        for key, bill in tables[bills].items():
            hold = tables[source][key]
            group = groups[hold.get("kind", "sql")]
            group["settled"] += 1
            delta = bill["actual_units"] - hold["reserved_units"]
            if delta > 0:
                affected.add(hold.get("intent_id", key))
                group["aboveHold"] += 1
                group["excessMicroUsd"] += delta
            else:
                group["unusedMicroUsd"] -= delta
    for group in groups.values():
        for field in ("excessMicroUsd", "unusedMicroUsd"):
            group[field] = str(group[field])
    overrun = sum(row["overrun_units"] for row in tables["control_budgets"].values())
    return dict(aboveHoldIntents=len(affected), recordedBudgetOverrunMicroUsd=str(overrun), **groups)


def receipt_delays(values):
    ordered = sorted(values)
    n = len(ordered)
    return dict(samples=n, p50Ms=ordered[(n - 1) // 2] if n else None,
                p95Ms=ordered[(95 * n - 1) // 100] if n else None,
                maxMs=ordered[-1] if n else None, above5000Ms=sum(ms > 5000 for ms in ordered))


def bigquery_usage(tables, as_of, receipt_timing):
    jobs, claims = tables["bigquery_job_bindings"], tables["dispatch_claims"]
    bills, settlements = tables["bigquery_billing_evidence"], tables["cost_settlements"]
    observations = tables["bigquery_terminal_observations"]
    end = timestamp(as_of) if as_of else datetime.max.replace(tzinfo=timezone.utc)
    if any(created > end for _, created, _ in tables["bigquery_receipts"].values()):
        raise ValueError("receipt after capture")
    stages = dict.fromkeys(("unclaimed", "awaitingOutcome", "terminalWithoutBill", "unlinkedSettlement",
                            "succeeded", "failed", "cancelled"), 0)
    starts, successes = [], []
    delays = {outcome: [] for outcome in ("succeeded", "failed", "cancelled")}
    waiting = []
    for key, job in jobs.items():
        intent = tables["execution_intents"][key]
        start, prepared = timestamp(intent["created_at"]), timestamp(job["created_at"])
        starts.append(start)
        if not start <= prepared <= end:
            raise ValueError("invalid preparation time")
        claimed = timestamp(claims[key]["claimed_at"]) if key in claims else None
        if claimed is not None and not prepared <= claimed <= end:
            raise ValueError("invalid claim time")
        if receipt_timing:
            pending = tables["bigquery_receipts"][job["receipt_id"]][1]
            if not prepared <= pending <= (claimed or end):
                raise ValueError("invalid pending receipt time")
        # Unknown bytes can be enriched later. Use the first observation, never the billing date.
        witnesses = [observations[key, flag] for flag in (0, 1) if (key, flag) in observations]
        times = [timestamp(row["observed_at"]) for row in witnesses]
        if times and (claimed is None or not claimed <= times[0] <= times[-1] <= end):
            raise ValueError("invalid observation time")
        if key in bills:
            billed, settled = timestamp(bills[key]["recorded_at"]), timestamp(settlements[key]["recorded_at"])
            if not times[0] <= billed <= settled <= end:
                raise ValueError("invalid charge time")
            stage = witnesses[0]["outcome"]
            if receipt_timing:
                # The payload's recordedAt is the bill clock, not the receipt creation event.
                created = tables["bigquery_receipts"][bills[key]["receipt_id"]][1]
                if not billed <= created <= settled:
                    raise ValueError("invalid final receipt time")
                delays[stage].append((created - times[0]) // timedelta(milliseconds=1))
            if stage == "succeeded":
                successes.append((intent["principal_id"], times[0]))
        elif key in settlements:
            stage = "unlinkedSettlement"
        elif witnesses:
            stage = "terminalWithoutBill"
            if receipt_timing:
                waiting.append((end - times[0]) // timedelta(milliseconds=1))
        else:
            stage = "awaitingOutcome" if key in claims else "unclaimed"
        stages[stage] += 1
    elapsed = (min(at for _, at in successes) - min(starts)) // timedelta(milliseconds=1) if successes else None
    report = dict(boundJobs=len(jobs), unboundIntents=len(tables["execution_intents"]) - len(jobs),
                  byStage=stages, firstSuccessMs=elapsed, **weekly_usage(successes),
                  providerVerified=False, pilotAcceptance=False)
    if receipt_timing:
        report["receiptTiming"] = dict(
            scope="first-terminal-observation-to-final-receipt-creation",
            finalized=receipt_delays(ms for group in delays.values() for ms in group),
            byOutcome={stage: receipt_delays(group) for stage, group in delays.items()},
            awaitingBill=dict(jobs=len(waiting), oldestMs=max(waiting, default=None),
                              above5000Ms=sum(ms > 5000 for ms in waiting)))
    return report


def bigquery_backlog(tables):
    jobs, claims = tables["bigquery_job_bindings"], tables["dispatch_claims"]
    requests = tables["bigquery_cancellation_requests"]
    for key, request in requests.items():
        if key not in claims or request["job_id"] != jobs[key]["job_id"]:
            raise ValueError("unbound cancellation request")
        attribution = request["delegation_audience"], request["claim_body_digest"]
        if attribution != (None, None) and (None in attribution or attribution != (
                claims[key]["delegation_audience"], claims[key]["compiled_body_digest"])):
            raise ValueError("inconsistent cancellation attribution")

    # validate_jobs already established agreement between both byte witnesses.
    outcomes = {key: row["outcome"] for (key, _), row in tables["bigquery_terminal_observations"].items()}
    stages = ("noJobBinding", "prepared", "awaitingOutcome", "cancelRequested",
              "succeededAwaitingBill", "failedAwaitingBill", "cancelledAwaitingBill")
    groups = {stage: dict(intents=0, heldMicroUsd=0) for stage in stages}
    for key, intent in tables["execution_intents"].items():
        if key in tables["cost_settlements"]:
            continue
        if key in outcomes:
            stage = outcomes[key] + "AwaitingBill"
        elif key in requests:
            stage = "cancelRequested"
        elif key in claims:
            stage = "awaitingOutcome"
        elif key in jobs:
            stage = "prepared"
        else:
            stage = "noJobBinding"
        groups[stage]["intents"] += 1
        groups[stage]["heldMicroUsd"] += intent["reserved_units"]
    for group in groups.values():
        group["heldMicroUsd"] = str(group["heldMicroUsd"])
    return groups


def coverage(tables, report):
    by_kind = {kind: dict(operations=0, pending=0, pendingMicroUsd=0, actualMicroUsd=0)
               for kind in ("sql", "model", "tool")}
    pending = set()
    for source, settlements in (("execution_intents", "cost_settlements"),
                                ("auxiliary_cost_reservations", "auxiliary_cost_settlements")):
        for key, row in tables[source].items():
            counts = by_kind[row.get("kind", "sql")]
            counts["operations"] += 1
            if key in tables[settlements]:
                counts["actualMicroUsd"] += tables[settlements][key]["actual_units"]
            else:
                pending.add(row.get("intent_id", key))
                counts["pending"] += 1
                counts["pendingMicroUsd"] += row["reserved_units"]
    for counts in by_kind.values():
        for field in ("pendingMicroUsd", "actualMicroUsd"):
            counts[field] = str(counts[field])
    total = report["sqlIntents"]
    return dict(operations=total + report["auxiliaryComponents"],
                pendingOperations=report["pendingSqlIntents"] + report["pendingAuxiliaryComponents"],
                intents=total, pendingIntents=len(pending),
                settledIntentRate=(total - len(pending)) / total if total else None,
                byKind=by_kind, inconsistentBudgets=report["inconsistentBudgets"],
                countersConsistent=not report["inconsistentBudgets"],
                scope="recorded-tenant-accounting-only", completeWorkflowCost=False, pilotAcceptance=False)


def compare(old, other):
    return dict(referenceOnly=len(other.keys() - old.keys()), restoredOnly=len(old.keys() - other.keys()),
                changed=sum(old[key] != other[key] for key in old.keys() & other.keys()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--restored", type=Path)
    mode.add_argument("--metrics-snapshot", type=Path, help="summarize recorded settlement coverage")
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--as-of", help="detached snapshot time in UTC with milliseconds")
    parser.add_argument("--stale-after-hours", type=int)
    parser.add_argument("--hold-variance", action="store_true", help="compare settled bills with their original holds")
    parser.add_argument("--auxiliary-bills", type=Path, help="compare a detached tenant model/tool statement")
    parser.add_argument("--bigquery-bills", type=Path, help="compare detached tenant BigQuery charges")
    parser.add_argument("--bigquery-backlog", action="store_true", help="group pending SQL holds by job stage")
    parser.add_argument("--bigquery-usage", action="store_true", help="count receipt-backed job outcomes and weekly reuse")
    parser.add_argument("--bigquery-receipt-timing", action="store_true",
                        help="measure recorded terminal-to-receipt delays and outstanding waits at capture")
    args = parser.parse_args()
    if args.bigquery_receipt_timing and not (args.bigquery_usage and args.as_of):
        parser.error("--bigquery-receipt-timing requires --bigquery-usage, --as-of and --stale-after-hours")
    if args.bigquery_usage and not args.metrics_snapshot:
        parser.error("--bigquery-usage requires --metrics-snapshot")
    if args.bigquery_backlog and not args.metrics_snapshot:
        parser.error("--bigquery-backlog requires --metrics-snapshot")
    if args.bigquery_bills and not args.metrics_snapshot:
        parser.error("--bigquery-bills requires --metrics-snapshot")
    if args.auxiliary_bills and not args.metrics_snapshot:
        parser.error("--auxiliary-bills requires --metrics-snapshot")
    if args.hold_variance and not args.metrics_snapshot:
        parser.error("--hold-variance requires --metrics-snapshot")
    if args.as_of is not None or args.stale_after_hours is not None:
        if not args.metrics_snapshot or not args.as_of or (args.stale_after_hours or 0) < 1:
            parser.error("backlog requires --metrics-snapshot, --as-of and positive --stale-after-hours")
    if bool(args.restored) != bool(args.reference):
        parser.error("--reference must be used together with --restored")
    try:
        if not args.tenant.strip() or len(args.tenant) > 256 or "\0" in args.tenant:
            raise ValueError("invalid tenant")
        if args.metrics_snapshot:
            tables, report = snapshot(args.metrics_snapshot.resolve(strict=True), args.tenant,
                                      include_jobs=bool(args.bigquery_bills or args.bigquery_usage),
                                      include_requests=args.bigquery_backlog)
            metrics = coverage(tables, report)
            if args.bigquery_usage:
                metrics["bigQueryUsage"] = bigquery_usage(tables, args.as_of, args.bigquery_receipt_timing)
            if args.bigquery_backlog:
                metrics["bigQueryBacklog"] = bigquery_backlog(tables)
            discrepancies = False
            if args.auxiliary_bills:
                metrics["auxiliaryBills"], discrepancies = auxiliary_bills(args.auxiliary_bills, args.tenant, tables)
            if args.bigquery_bills:
                metrics["bigQueryBills"], job_diff = bigquery_bills(args.bigquery_bills, args.tenant, tables)
                discrepancies = discrepancies or job_diff
            if args.hold_variance:
                metrics["holdVariance"] = hold_variance(tables)
            if args.as_of:
                metrics["backlog"] = backlog(tables, args.as_of, args.stale_after_hours)
            print(json.dumps(metrics))
            return int(discrepancies or report["inconsistentBudgets"] > 0)
        restored, reference = distinct_snapshots(args.restored, args.reference)
        old, old_report = snapshot(restored, args.tenant, include_jobs=True)
        other, other_report = snapshot(reference, args.tenant, include_jobs=True)
    except (OSError, RuntimeError, ValueError, sqlite3.Error):
        print("No comparison: unusable standalone snapshots, tenant or accounting bindings.", file=sys.stderr)
        return 2
    differences = {table: compare(old[table], other[table]) for table in old}
    different = any(any(counts.values()) for counts in differences.values())
    inconsistent = old_report["inconsistentBudgets"] + other_report["inconsistentBudgets"] > 0
    print(json.dumps(dict(costComparison="different" if different else "equal", differences=differences,
                          restored=old_report, reference=other_report, countersConsistent=not inconsistent,
                          scope="recorded-tenant-accounting-only", issuerAuthenticated=False,
                          completeWorkflowCost=False, retryAuthorized=False, servingAuthorized=False)))
    return int(different or inconsistent)


if __name__ == "__main__":
    sys.exit(main())
