"""Compare PostgreSQL attempt and concurrency accounting in detached SQLite backups."""
import argparse
from collections import Counter
import hashlib
from datetime import datetime, timedelta
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, open_snapshot, weekly_usage


def require(condition):
    if not condition:
        raise ValueError("invalid accounting")


def identifier(value):
    require(isinstance(value, str) and value.strip() and len(value) <= 1024)


def timestamp(value):
    require(isinstance(value, str) and re.fullmatch(
        r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", value, re.ASCII))
    return datetime.fromisoformat(value[:-1] + "+00:00")


TABLES = {
    "postgresql_read_budgets": "id,limit_attempts",
    "postgresql_concurrency_limits": "budget_id,limit_in_flight",
    "postgresql_read_claims": "request_id,intent_id,budget_id,claimed_by,statement_digest,claimed_at",
    "postgresql_read_observations": "request_id,intent_id,outcome,observed_at",
    "postgresql_terminal_failures": "request_id,intent_id,statement_digest,sql_state,recorded_at",
}


CONTROL_TABLES = ("postgresql_read_requests", "postgresql_source_versions",
                  "postgresql_read_stops", "postgresql_cancellation_requests")


def control_history(db, tenant, claims, observations, failures):
    # A stop can be recorded even after a claim. Only cancellation binds an intent.
    query = """
      WITH controls(kind,request_id,intent_id,actor,at) AS (
        SELECT 'stops',request_id,NULL,stopped_by,stopped_at FROM main.postgresql_read_stops
          WHERE tenant_id=? COLLATE BINARY
        UNION ALL
        SELECT 'cancellations',request_id,intent_id,requested_by,requested_at
          FROM main.postgresql_cancellation_requests WHERE tenant_id=? COLLATE BINARY
      )
      SELECT x.*,q.requester_id,q.release_id,q.source_id,q.action_digest,q.statement_digest,
             q.requested_at,s.owner_id
      FROM controls x LEFT JOIN main.postgresql_read_requests q
        ON q.tenant_id=? COLLATE BINARY AND q.id=x.request_id COLLATE BINARY
      LEFT JOIN main.postgresql_source_versions s
        ON s.tenant_id=? COLLATE BINARY AND s.id=q.source_id COLLATE BINARY
      LIMIT 20001
    """
    result = {"stops": {}, "cancellations": {}}
    for row in db.execute(query, (tenant,) * 4):
        kind, request, intent, actor, at, reader, release, source, action, statement, requested, owner = row
        group = result[kind]
        require(len(group) < 10000 and request not in group)
        for value in (request, reader, release, source, owner):
            identifier(value)
        for digest in (action, statement):
            require(isinstance(digest, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", digest))
        timestamp(at)
        timestamp(requested)
        require(actor in (reader, owner) and at >= requested)
        if kind == "cancellations":
            require(request in claims)
            claimed, _, principal, bound, claimed_at = claims[request]
            require((intent, reader, statement) == (claimed, principal, bound) and requested <= claimed_at <= at)
            if request in failures:
                require(at <= failures[request][1])
            if request in observations and observations[request][0] == "succeeded":
                require(at <= observations[request][1])
        group[request] = row[2:]
    return result


CATALOG_TABLES = ("postgresql_source_versions", "postgresql_source_heads")


def catalog_history(db, tenant, budgets):
    versions, heads = {}, {}
    # Compare all retained versions, not the time-dependent current-sources view.
    for row in db.execute("""
        SELECT id,target,owner_id,connection_ref,connection_digest,source_json,role_name,budget_id,valid_until
        FROM main.postgresql_source_versions WHERE tenant_id=? COLLATE BINARY LIMIT 10001
    """, (tenant,)):
        key, target, owner, ref, digest, raw, role, budget, expiry = row
        for value in (key, target, owner, ref, role, budget):
            identifier(value)
        require(len(versions) < 10000 and key not in versions and budget in budgets)
        require(isinstance(digest, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", digest))
        timestamp(expiry)
        require(isinstance(raw, str))
        source = json.loads(raw)
        require(isinstance(source, dict))
        for field in ("database", "schema", "table", "tenantColumn"):
            identifier(source.get(field))
        versions[key] = (target, owner, ref, digest, hashlib.sha256(raw.encode()).digest(), role, budget, expiry)
    for target, key, active in db.execute("""
        SELECT target,source_id,active FROM main.postgresql_source_heads
        WHERE tenant_id=? COLLATE BINARY LIMIT 10001
    """, (tenant,)):
        require(len(heads) < 10000 and target not in heads)
        require(key in versions and versions[key][0] == target)
        require(type(active) is int and active in (0, 1))
        heads[target] = (key, active)
    return dict(versions=versions, heads=heads)


REQUEST_TABLES = ("postgresql_read_requests", "postgresql_read_approvals", "postgresql_agent_delegations",
                  "postgresql_source_versions", "semantic_releases", "approval_contracts", "control_object_events",
                  "semantic_release_promotions", "semantic_candidate_approvals", "semantic_candidate_validations",
                  "semantic_candidate_revisions", "semantic_approval_withdrawals")


def unique_fields(pairs):
    fields = dict(pairs)
    require(len(fields) == len(pairs))
    return fields


def release_history(db, tenant, budgets):
    # Resolve each referenced publication once. Current heads and availability
    # views may have changed since the request was accepted.
    releases, sequences, revisions, approvals = {}, set(), set(), set()
    cursor = db.cursor()
    cursor.row_factory = sqlite3.Row
    for row in cursor.execute("""
        WITH used AS (
          SELECT DISTINCT tenant_id,release_id,source_id FROM (
            SELECT tenant_id,release_id,source_id FROM main.postgresql_read_requests
            WHERE tenant_id=? COLLATE BINARY LIMIT 10001
          )
        )
        SELECT q.release_id,q.source_id,s.target,s.owner_id,s.budget_id,s.source_json,
               r.payload,r.created_at,r.created_by,e.sequence,e.actor,e.recorded_at,
               p.approval_id,p.revision_id,p.promoted_by,a.approved_by,a.approved_at,
               v.validated_by,v.validated_at,v.evidence_ref,v.definition_digest AS reviewed,
               d.definition_json,d.definition_digest,d.owner_id AS revision_owner,
               d.provenance_ref,d.proposed_by,d.proposed_at
        FROM used q
        JOIN main.postgresql_source_versions s ON s.tenant_id=q.tenant_id AND s.id=q.source_id
        JOIN main.semantic_releases r ON r.tenant_id=q.tenant_id AND r.id=q.release_id
        JOIN main.control_object_events e ON e.tenant_id=q.tenant_id AND e.object_kind='release' AND e.object_id=r.id
        JOIN main.semantic_release_promotions p ON p.tenant_id=q.tenant_id AND p.release_id=r.id
        JOIN main.semantic_candidate_approvals a ON a.tenant_id=q.tenant_id AND a.id=p.approval_id AND a.revision_id=p.revision_id
        JOIN main.semantic_candidate_validations v ON v.tenant_id=q.tenant_id AND v.revision_id=p.revision_id
        JOIN main.semantic_candidate_revisions d ON d.tenant_id=q.tenant_id AND d.id=p.revision_id
        WHERE NOT EXISTS (SELECT 1 FROM main.semantic_approval_withdrawals w
                          WHERE w.tenant_id=q.tenant_id AND w.approval_id=p.approval_id)
        LIMIT 10001
    """, (tenant,)):
        release, source, owner = row["release_id"], row["source_id"], row["owner_id"]
        revision, approval, sequence = row["revision_id"], row["approval_id"], row["sequence"]
        for field in ("release_id", "source_id", "owner_id", "target", "revision_id", "approval_id",
                      "provenance_ref", "proposed_by", "evidence_ref"):
            identifier(row[field])
        require(len(releases) < 10000 and release not in releases and row["budget_id"] in budgets)
        require(revision not in revisions and approval not in approvals)
        require(type(sequence) is int and sequence > 0 and sequence not in sequences)
        revisions.add(revision)
        approvals.add(approval)
        sequences.add(sequence)
        require(owner == row["revision_owner"] == row["validated_by"] == row["approved_by"]
                == row["promoted_by"] == row["created_by"] == row["actor"])
        require(row["recorded_at"] == row["created_at"])
        require(timestamp(row["proposed_at"]) <= timestamp(row["validated_at"])
                <= timestamp(row["approved_at"]) <= timestamp(row["created_at"]))

        raw = row["definition_json"]
        require(isinstance(raw, str) and len(raw) <= 32768)
        digest = "sha256:" + hashlib.sha256(raw.encode()).hexdigest()
        require(digest == row["definition_digest"] == row["reviewed"])
        require(isinstance(row["payload"], str) and isinstance(row["source_json"], str))
        require(json.loads(row["payload"], object_pairs_hook=unique_fields) == dict(
            schemaVersion="0.1", id=release, tenantId=tenant, sourceRevision=source,
            definitionDigest=digest, owner=owner, state="released"))
        definition = json.loads(raw, object_pairs_hook=unique_fields)
        physical = json.loads(row["source_json"], object_pairs_hook=unique_fields)
        require(isinstance(physical, dict) and set(physical) == {"database", "schema", "table", "tenantColumn"})
        for value in physical.values():
            identifier(value)
        require(isinstance(definition, dict) and set(definition) == {
            "profile", "tenantId", "sourceRevision", "target", "metricId", "table", "measure", "filters"})
        require(definition["profile"] == "odap.postgresql-metric.v1"
                and definition.get("tenantId") == tenant and definition.get("sourceRevision") == source
                and definition["target"] == row["target"] and isinstance(definition["filters"], dict)
                and len(definition["filters"]) <= 16 and isinstance(definition["measure"], dict)
                and isinstance(definition["metricId"], str) and definition["metricId"].strip())
        require(definition.get("table") == dict(database=physical["database"], schema=physical["schema"],
                                                name=physical["table"], tenantColumn=physical["tenantColumn"]))
        releases[release] = dict(source=source, owner=owner, target=row["target"], budget=row["budget_id"],
                                 metric=definition["metricId"], filters=set(definition["filters"]),
                                 revision=revision, digest=digest, approval=approval, sequence=sequence,
                                 provenance=row["provenance_ref"], proposer=row["proposed_by"], proposed=row["proposed_at"],
                                 evidence=row["evidence_ref"], validated=row["validated_at"], approved=row["approved_at"],
                                 created=row["created_at"])
    return releases


def request_history(db, tenant, budgets, claims):
    releases = release_history(db, tenant, budgets)
    requests, delegations, approvals = {}, {}, {}
    for row in db.execute("""
        SELECT id,requester_id,release_id,source_id,action_digest,statement_digest,requested_at,action_json
        FROM main.postgresql_read_requests WHERE tenant_id=? COLLATE BINARY LIMIT 10001
    """, (tenant,)):
        key, reader, release, source, action, statement, at, raw = row
        for value in (key, reader, release, source):
            identifier(value)
        # A missing link in the publication joins must not hide its request.
        require(len(requests) < 10000 and key not in requests and release in releases)
        publication = releases[release]
        timestamp(at)
        require(publication["source"] == source and publication["created"] <= at and isinstance(raw, str))
        require(action == "sha256:" + hashlib.sha256(raw.encode()).hexdigest())
        require(isinstance(statement, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", statement))
        operation = json.loads(raw, object_pairs_hook=unique_fields)
        require(isinstance(operation, dict) and set(operation) == {"profile", "target", "metricId", "parameters"})
        require(operation["profile"] == "odap.metric-read.v1"
                and operation.get("target") == publication["target"] and operation.get("metricId") == publication["metric"]
                and isinstance(operation.get("parameters"), dict) and set(operation["parameters"]) == publication["filters"])
        requests[key] = (*row[1:7], publication["target"], publication["owner"], publication["budget"])

    seen = set()
    for row in db.execute("""
        SELECT request_id,id,requester_id,agent_id,key_id,audience,expires_at,revoked_at
        FROM postgresql_agent_delegations WHERE tenant_id=? COLLATE BINARY LIMIT 10001
    """, (tenant,)):
        key, delegation, reader, agent, key_id, audience, expiry, revoked = row
        for value in (delegation, agent, key_id, audience):
            identifier(value)
        require(key in requests and key not in delegations and delegation not in seen)
        timestamp(expiry)
        require(reader == requests[key][0] and requests[key][5] < expiry)
        if revoked is not None:
            timestamp(revoked)
            require(requests[key][5] <= revoked)
        seen.add(delegation)
        delegations[key] = row[1:]

    # The log also contains contracts issued outside this adapter. Only the
    # selected tenant's linked approvals can supply PostgreSQL timing evidence.
    events = {}
    sequences = {release["sequence"] for release in releases.values()}
    for contract, actor, recorded, sequence in db.execute("""
        SELECT object_id,actor,recorded_at,sequence FROM main.control_object_events
        WHERE tenant_id=? COLLATE BINARY AND object_kind='contract' COLLATE BINARY
          AND object_id COLLATE BINARY IN (
            SELECT contract_id FROM main.postgresql_read_approvals WHERE tenant_id=? COLLATE BINARY LIMIT 10001
          ) LIMIT 10001
    """, (tenant, tenant)):
        require(len(events) < 10000 and contract not in events and type(sequence) is int
                and sequence > 0 and sequence not in sequences)
        sequences.add(sequence)
        events[contract] = (actor, recorded, sequence)

    for row in db.execute("""
        SELECT a.request_id,a.contract_id,a.approved_by,a.expires_at,a.delegation_id,
               c.release_id,c.created_by,c.payload,c.created_at
        FROM postgresql_read_approvals a LEFT JOIN approval_contracts c
          ON c.tenant_id=a.tenant_id AND c.id=a.contract_id
        WHERE a.tenant_id=? COLLATE BINARY LIMIT 10001
    """, (tenant,)):
        key, contract, actor, expiry, delegation, linked, creator, payload, issued = row
        identifier(contract)
        require(key in requests and key not in approvals)
        event = events.pop(contract, None)
        require(event is not None and event[:2] == (creator, issued))
        reader, release, source, action, statement, at, target, owner, budget = requests[key]
        require(releases[release]["sequence"] < event[2])
        require(actor == creator == owner and actor != reader and linked == release and isinstance(payload, str))
        # Migration 0035 sets this deadline in the same insert as the contract.
        # Delegated consent can shorten the effective term, not the raw approval.
        require(timestamp(expiry) - timestamp(issued) == timedelta(minutes=10))
        consent = delegations.get(key)
        require(delegation == (consent[0] if consent else None))
        effective = min(expiry, consent[5]) if consent else expiry
        require(at <= issued < effective)
        require(json.loads(payload, object_pairs_hook=unique_fields) == dict(
            schemaVersion="0.1", id=contract, tenantId=tenant, semanticReleaseId=release,
            principalId=reader, agentId=consent[2] if consent else "postgresql-session", actionDigest=action,
            policyRevision=source, sourceRevision=source, target=target, actionType="data.read",
            authority=dict(mode="human", reference=key), reservationId=contract, expiresAt=effective, state="authorized"))
        latest = issued
        if key in claims:
            _, charged, principal, bound, latest = claims[key]
            require((charged, principal, bound) == (budget, reader, statement) and issued <= latest < effective)
        if consent and consent[6] is not None:
            require(latest <= consent[6])
        approvals[key] = (contract, actor, expiry, delegation, issued, event[2])
    require(not events and claims.keys() <= approvals.keys())
    return dict(requests=requests, releases=releases, approvals=approvals, delegations=delegations)


def lifecycle_history(db, tenant, approvals, claims):
    # Only PostgreSQL-linked contracts participate. The lifecycle log has
    # its own sequence, independent of the object creation log.
    current = {}
    for contract, state, actor, reason in db.execute("""
        SELECT contract_id,state,changed_by,reason FROM main.contract_lifecycle
        WHERE tenant_id=? COLLATE BINARY AND contract_id COLLATE BINARY IN (
          SELECT contract_id FROM main.postgresql_read_approvals WHERE tenant_id=? COLLATE BINARY LIMIT 10001
        ) LIMIT 10001
    """, (tenant, tenant)):
        require(len(current) < 10000 and contract not in current)
        current[contract] = (state, actor, reason)

    histories = {}
    previous = 0
    for contract, state, actor, reason, at, sequence in db.execute("""
        SELECT contract_id,state,actor,reason,recorded_at,sequence FROM main.contract_lifecycle_events
        WHERE tenant_id=? COLLATE BINARY AND contract_id COLLATE BINARY IN (
          SELECT contract_id FROM main.postgresql_read_approvals WHERE tenant_id=? COLLATE BINARY LIMIT 10001
        ) ORDER BY sequence LIMIT 20001
    """, (tenant, tenant)):
        require(contract in current and type(sequence) is int and sequence > previous)
        previous = sequence
        events = histories.setdefault(contract, [])
        require(len(events) < 2 and isinstance(reason, str) and reason.strip())
        identifier(actor)
        timestamp(at)
        events.append((state, actor, reason, at, sequence))

    result = {}
    for request, (contract, owner, _, _, issued, _) in approvals.items():
        events = histories.get(contract)
        require(events and events[0][:4] == ("authorized", owner, "initial snapshot", issued))
        state, actor, reason, at, _ = events[-1]
        require(current[contract] == (state, actor, reason) and at >= issued)
        if request in claims:
            _, _, reader, _, claimed = claims[request]
            require(events[-1][:4] == ("consumed", reader, "PostgreSQL read attempt claimed", claimed))
        else:
            require(len(events) == 1 or state == "revoked")
        result[request] = events
    return result


def retirement_history(db, tenant, controls):
    # Read both sides independently so an orphan event cannot look like an
    # available release. PostgreSQL publications postdate attributed retirements.
    events = {}
    for release, actor, at, sequence in db.execute("""
        SELECT object_id,actor,recorded_at,sequence FROM main.control_object_events
        WHERE tenant_id=? COLLATE BINARY AND object_kind='semantic_release_retirement' COLLATE BINARY
          AND object_id COLLATE BINARY IN (
            SELECT release_id FROM main.postgresql_read_requests WHERE tenant_id=? COLLATE BINARY LIMIT 10001
          ) LIMIT 10001
    """, (tenant, tenant)):
        require(release in controls["releases"] and release not in events)
        publication = controls["releases"][release]
        require(actor == publication["owner"] and type(sequence) is int and sequence > publication["sequence"])
        timestamp(at)
        require(at >= publication["created"])
        events[release] = (actor, at, sequence)

    retired = {}
    for release, actor, at, reason in db.execute("""
        SELECT release_id,retired_by,retired_at,reason FROM main.dispatch_retired_releases
        WHERE tenant_id=? COLLATE BINARY AND release_id COLLATE BINARY IN (
          SELECT release_id FROM main.postgresql_read_requests WHERE tenant_id=? COLLATE BINARY LIMIT 10001
        ) LIMIT 10001
    """, (tenant, tenant)):
        event = events.pop(release, None)
        require(event is not None and event[:2] == (actor, at))
        require(isinstance(reason, str) and reason.strip() and len(reason) <= 1024 and "\0" not in reason)
        retired[release] = dict(actor=actor, at=at, reason=reason, sequence=event[2])
    require(not events)
    for key, request in controls["requests"].items():
        retirement = retired.get(request[1])
        if retirement:
            require(request[5] <= retirement["at"])
            approval = controls["approvals"].get(key)
            if approval:
                require(approval[4] <= retirement["at"] and approval[5] < retirement["sequence"])
    return retired


def receipt_history(db, tenant, claims, observations, failures, controls):
    expected = {}
    for request, (intent, _, actor, _, claimed_at) in claims.items():
        release = controls["requests"][request][1]
        contract = controls["approvals"][request][0]
        events = [("pending", actor, claimed_at, "pending", "postgresql_claimed_observation_required")]
        if request in controls["cancellations"]:
            _, requester, at = controls["cancellations"][request][:3]
            events.append(("cancel", requester, at, "pending", "postgresql_cancellation_requested"))
        if request in observations:
            status, at = observations[request]
            if status == "succeeded":
                events.append(("observed", actor, at, "succeeded", "postgresql_read_acknowledged"))
            else:
                events.append(("observed", actor, at, "pending", "postgresql_execution_unconfirmed"))
        if request in failures:
            state, at = failures[request]
            reason = ("postgresql_query_canceled_acknowledged" if state == "57014"
                      else "postgresql_permission_denied_acknowledged")
            events.append(("failed", actor, at, "failed", reason))
        for kind, creator, at, outcome, reason in events:
            key = f"pg-{kind}-{intent}"
            payload = dict(schemaVersion="0.1", id=key, tenantId=tenant, intentId=intent,
                           contractId=contract, semanticReleaseId=release, outcome=outcome,
                           reason=reason, recordedAt=at)
            expected[key] = (release, contract, creator, at, payload)

    # Start from the audit log independently: a receipt-led join misses the
    # surviving event when both a claim and its receipt have been lost.
    events = {}
    for key, actor, recorded, sequence in db.execute("""
        SELECT object_id,actor,recorded_at,sequence FROM main.control_object_events
        WHERE tenant_id=? COLLATE BINARY AND object_kind='receipt' COLLATE BINARY
          AND (object_id GLOB 'pg-pending-*' OR object_id GLOB 'pg-observed-*'
            OR object_id GLOB 'pg-failed-*' OR object_id GLOB 'pg-cancel-*') LIMIT 40001
    """, (tenant,)):
        require(key in expected and key not in events and type(sequence) is int and sequence > 0)
        events[key] = (actor, recorded, sequence)

    found = {}
    for key, release, contract, creator, at, raw in db.execute("""
        SELECT id,release_id,contract_id,created_by,created_at,payload FROM main.evidence_receipts
        WHERE tenant_id=? COLLATE BINARY AND (id GLOB 'pg-pending-*' OR id GLOB 'pg-observed-*'
          OR id GLOB 'pg-failed-*' OR id GLOB 'pg-cancel-*') LIMIT 40001
    """, (tenant,)):
        event = events.pop(key, None)
        require(event is not None and event[:2] == (creator, at))
        require(isinstance(raw, str) and len(raw) <= 65536)
        payload = json.loads(raw, object_pairs_hook=unique_fields)
        require((release, contract, creator, at, payload) == expected[key])
        found[key] = (expected[key], event[2])
    require(not events and found.keys() == expected.keys())
    return found


def concurrency_bands(budgets, occupancy):
    bands = dict(belowLimit=0, atLimit=0, overLimit=0, missingLimit=0)
    for key, (_, limit) in budgets.items():
        if limit is None:
            bands["missingLimit"] += 1
        elif occupancy[key] < limit:
            bands["belowLimit"] += 1
        else:
            bands["atLimit" if occupancy[key] == limit else "overLimit"] += 1
    return bands


def concurrency_history(budgets, claims, controls, unresolved):
    # receipt_history has already checked each payload against its original row.
    # Replay the shared append order, not the wall clock or the receipt ID.
    approvals = controls["approvals"]
    seen = {release["sequence"] for release in controls["releases"].values()}
    seen.update(approval[5] for approval in approvals.values())
    for retirement in controls["retirements"].values():
        require(retirement["sequence"] not in seen)
        seen.add(retirement["sequence"])
    bindings = {claim[0]: (claim[1], approvals[key][5]) for key, claim in claims.items()}
    active = set()
    occupied, peaks = Counter(), Counter()
    tenant_peak = 0
    for key, (receipt, sequence) in sorted(controls["receipts"].items(), key=lambda item: item[1][1]):
        require(sequence not in seen)
        seen.add(sequence)
        payload = receipt[4]
        intent = payload["intentId"]
        budget, approved = bindings[intent]
        if key == "pg-pending-" + intent:
            require(approved < sequence)
            retirement = controls["retirements"].get(payload["semanticReleaseId"])
            if retirement:
                require(sequence < retirement["sequence"] and payload["recordedAt"] <= retirement["at"])
            active.add(intent)
            occupied[budget] += 1
            peaks[budget] = max(peaks[budget], occupied[budget])
            tenant_peak = max(tenant_peak, len(active))
        else:
            require(intent in active)
            if payload["outcome"] in ("succeeded", "failed"):
                active.remove(intent)
                occupied[budget] -= 1
    require(len(active) == unresolved)
    return dict(tenantPeak=tenant_peak, largestBudgetPeak=max(peaks.values(), default=0),
                budgetsWithOverlap=sum(peak > 1 for peak in peaks.values()),
                budgetPeaks=concurrency_bands(budgets, peaks))


def budget_capacity(budgets, history):
    spent, occupied = Counter(), Counter()
    for claim, observation, failure in history.values():
        budget = claim[1]
        spent[budget] += 1
        # Uncertainty and cancellation intent do not return an in-flight slot.
        if not failure and (not observation or observation[0] != "succeeded"):
            occupied[budget] += 1

    attempts = dict(belowLimit=0, atLimit=0)
    concurrency = concurrency_bands(budgets, occupied)
    without_limit = 0
    pressure = {}
    for key, (quota, limit) in budgets.items():
        # Attempt quotas predate claims. Concurrency limits can postdate them.
        require(spent[key] <= quota)
        exhausted = spent[key] == quota
        attempts["atLimit" if exhausted else "belowLimit"] += 1
        if limit is None:
            without_limit += occupied[key]
        if exhausted:
            pressure[key] = "attemptLimit"
        elif limit is None:
            pressure[key] = "missingConcurrencyLimit"
        elif occupied[key] >= limit:
            pressure[key] = "concurrencyLimit"
        else:
            pressure[key] = "withinBothLimits"

    capacity = dict(budgets=len(budgets), attempts=attempts, concurrency=concurrency,
                    unresolvedWithoutLimit=without_limit, withinBothLimits=sum(
                        state == "withinBothLimits" for state in pressure.values()))
    counts = dict(budgets=len(budgets), missingLimits=concurrency["missingLimit"],
                  attempts=len(history), unresolved=sum(occupied.values()), capacity=capacity)
    return counts, pressure


def inventory(path, tenant, include_controls, include_catalog, include_requests, include_receipts):
    required = CONTROL_TABLES if include_controls else ()
    if include_receipts:
        required += ("evidence_receipts", "contract_lifecycle", "contract_lifecycle_events", "dispatch_retired_releases")
    if include_requests:
        required += REQUEST_TABLES
    if include_catalog:
        required += CATALOG_TABLES
    with open_snapshot(path, "control_tenants", *TABLES, *required) as db:
        require(db.execute("SELECT id FROM main.control_tenants WHERE id=? COLLATE BINARY",
                           (tenant,)).fetchmany(2) == [(tenant,)])

        def rows(table):
            # Only fixed table and column names from TABLES are used here.
            query = f"SELECT {TABLES[table]} FROM main.{table} WHERE tenant_id=? COLLATE BINARY LIMIT 10001"
            for index, row in enumerate(db.execute(query, (tenant,))):
                require(index < 10000)
                yield row

        budgets = {}
        for key, limit in rows("postgresql_read_budgets"):
            identifier(key)
            require(key not in budgets and type(limit) is int and 1 <= limit <= 1000000)
            budgets[key] = (limit, None)
        for key, limit in rows("postgresql_concurrency_limits"):
            require(key in budgets and budgets[key][1] is None and type(limit) is int and 1 <= limit <= 1000)
            budgets[key] = (budgets[key][0], limit)

        claims, intents = {}, set()
        for request, intent, budget, actor, digest, at in rows("postgresql_read_claims"):
            for value in (request, intent, actor):
                identifier(value)
            require(request not in claims and intent not in intents and budget in budgets)
            require(isinstance(digest, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", digest))
            timestamp(at)
            intents.add(intent)
            claims[request] = (intent, budget, actor, digest, at)

        observations, failures = {}, {}
        for request, intent, outcome, at in rows("postgresql_read_observations"):
            timestamp(at)
            require(request in claims and claims[request][0] == intent and request not in observations)
            require(outcome in ("succeeded", "observation-required") and at >= claims[request][4])
            observations[request] = (outcome, at)
        for request, intent, digest, state, at in rows("postgresql_terminal_failures"):
            timestamp(at)
            require(request in claims and claims[request][0] == intent and request not in failures)
            require(digest == claims[request][3] and state in ("57014", "42501"))
            outcome, prior = observations.get(request, (None, claims[request][4]))
            require(outcome != "succeeded" and at >= prior)
            failures[request] = (state, at)
        controls = control_history(db, tenant, claims, observations, failures) if include_controls else {}
        if include_requests:
            controls.update(request_history(db, tenant, budgets, claims))
        if include_receipts:
            controls["retirements"] = retirement_history(db, tenant, controls)
            controls["receipts"] = receipt_history(db, tenant, claims, observations, failures, controls)
            controls["lifecycles"] = lifecycle_history(db, tenant, controls["approvals"], claims)
        if include_catalog:
            controls.update(catalog_history(db, tenant, budgets))

    history = {key: (row, observations.get(key), failures.get(key)) for key, row in claims.items()}
    counts, pressure = budget_capacity(budgets, history)
    if include_receipts:
        counts["concurrencyHistory"] = concurrency_history(budgets, claims, controls, counts["unresolved"])
    counts.update({name: len(rows) for name, rows in controls.items()})
    if include_catalog:
        counts["activeHeads"] = sum(active for _, active in controls["heads"].values())
    return dict(budgets=budgets, claims=history, **controls), counts, pressure


def revoked(history, key):
    delegation = history["delegations"].get(key)
    lifecycle = history["lifecycles"].get(key)
    return ((delegation is not None and delegation[-1] is not None)
            or (lifecycle is not None and lifecycle[-1][0] == "revoked"))


def unclaimed_by_approval(history):
    groups = {stage: dict(noStopOrRevocation=0, requesterStopped=0, ownerStopped=0, revokedOnly=0)
              for stage in ("approved", "notApproved")}
    for key, request in history["requests"].items():
        if key in history["claims"]:
            continue
        group = groups["approved" if key in history["approvals"] else "notApproved"]
        stop = history["stops"].get(key)
        # A stop takes precedence even when both the contract and delegation were revoked.
        if stop:
            group["requesterStopped" if stop[1] == request[0] else "ownerStopped"] += 1
        elif revoked(history, key):
            group["revokedOnly"] += 1
        else:
            group["noStopOrRevocation"] += 1
    return groups


def stage_delays_ms(denominator, pairs):
    values = sorted((timestamp(end) - timestamp(start)) // timedelta(milliseconds=1) for start, end in pairs)
    n = len(values)
    return dict(denominator=denominator, excluded=denominator - n, samples=n,
                p50=values[(n - 1) // 2] if n else None, p95=values[(95 * n - 1) // 100] if n else None)


def request_backlog(history, pressure, as_of, minutes):
    end = timestamp(as_of)
    waiting = {stage: [] for stage in ("awaitingApproval", "awaitingClaim", "awaitingOutcome", "cancellationRequested")}
    closed = dict(stopped=0, revoked=0, retired=0, expired=0)
    by_capacity = dict(attemptLimit=0, missingConcurrencyLimit=0, concurrencyLimit=0, withinBothLimits=0)
    for key, request in history["requests"].items():
        approval = history["approvals"].get(key)
        consent = history["delegations"].get(key)
        stop = history["stops"].get(key)
        cancellation = history["cancellations"].get(key)
        retirement = history["retirements"].get(request[1])
        # This measures one capture, not an earlier reconstruction of it.
        require(not retirement or retirement["at"] <= as_of)
        require(request[5] <= as_of and (not approval or approval[4] <= as_of))
        require(not approval or history["lifecycles"][key][-1][3] <= as_of)
        require((not stop or stop[2] <= as_of) and (not cancellation or cancellation[2] <= as_of))
        if consent:
            # Migration 0036 fixes expiry at ten minutes after delegation.
            require(timestamp(consent[5]) - end <= timedelta(minutes=10))
            require(consent[6] is None or consent[6] <= as_of)

        if key in history["claims"]:
            claim, observation, failure = history["claims"][key]
            require(claim[4] <= as_of and (not observation or observation[1] <= as_of)
                    and (not failure or failure[1] <= as_of))
            if failure or (observation and observation[0] == "succeeded"):
                continue
            # A later stop, expiry or revocation cannot resolve an admitted read.
            if cancellation:
                waiting["cancellationRequested"].append(cancellation[2])
            else:
                waiting["awaitingOutcome"].append(claim[4])
        elif stop:
            closed["stopped"] += 1
        elif revoked(history, key):
            closed["revoked"] += 1
        elif retirement:
            closed["retired"] += 1
        elif (approval and approval[2] <= as_of) or (consent and consent[5] <= as_of):
            closed["expired"] += 1
        elif approval:
            waiting["awaitingClaim"].append(approval[4])
            by_capacity[pressure[request[8]]] += 1
        else:
            waiting["awaitingApproval"].append(request[5])

    report = dict(asOf=as_of, staleAfterMinutes=minutes, closedUnclaimed=closed)
    for stage, starts in waiting.items():
        ages = [(end - timestamp(start)) // timedelta(milliseconds=1) for start in starts]
        report[stage] = dict(count=len(ages), stale=sum(age >= minutes * 60000 for age in ages),
                             oldestMs=max(ages, default=None))
    report["awaitingClaim"]["byCapacity"] = by_capacity
    return report


def usage_metrics(path, tenant, as_of=None, minutes=None):
    history, counts, pressure = inventory(path, tenant, include_controls=True, include_catalog=True,
                                         include_requests=True, include_receipts=True)
    requests = history["requests"]
    issued = {key: approval[4] for key, approval in history["approvals"].items()}
    states = dict(authorized=0, consumed=0, revoked=0)
    for events in history["lifecycles"].values():
        states[events[-1][0]] += 1
    by_cancellation = {source: dict(awaitingObservation=0, observationRequired=0, succeeded=0,
                                    failed57014=0, failed42501=0)
                       for source in ("notRequested", "byRequester", "byOwner")}
    successes, failures = [], 0
    for key, (_, observation, failure) in history["claims"].items():
        cancellation = history["cancellations"].get(key)
        source = "notRequested"
        if cancellation:
            source = "byRequester" if cancellation[1] == requests[key][0] else "byOwner"
        group = by_cancellation[source]
        # A terminal failure supersedes uncertainty, but does not establish causation.
        if failure:
            group["failed" + failure[0]] += 1
            failures += 1
        elif observation and observation[0] == "succeeded":
            group["succeeded"] += 1
            successes.append((requests[key][0], timestamp(observation[1])))
        else:
            group["observationRequired" if observation else "awaitingObservation"] += 1

    elapsed = None
    if successes:
        start = min(timestamp(request[5]) for request in requests.values())
        elapsed = (min(at for _, at in successes) - start) // timedelta(milliseconds=1)
    report = dict(requests=len(requests), referencedReleases=counts["releases"], retiredReleases=counts["retirements"],
                  unclaimed=len(requests) - counts["attempts"],
                  requestToApprovalMs=stage_delays_ms(len(requests), (
                      (requests[key][5], at) for key, at in issued.items())),
                  approvalToClaimMs=stage_delays_ms(len(issued), (
                      (issued[key], claim[4]) for key, (claim, _, _) in history["claims"].items())),
                  contractStates=states, unclaimedByApproval=unclaimed_by_approval(history),
                  claimedByCancellation=by_cancellation,
                  capacity=counts["capacity"], concurrencyHistory=counts["concurrencyHistory"],
                  successes=len(successes), failures=failures, unresolved=counts["unresolved"],
                  firstSuccessMs=elapsed, **weekly_usage(successes),
                  providerVerified=False, pilotAcceptance=False, retryAuthorized=False, servingAuthorized=False)
    if as_of is not None:
        report["backlog"] = request_backlog(history, pressure, as_of, minutes)
    return report


def changes(restored, reference):
    return dict(referenceOnly=len(reference.keys() - restored.keys()),
                restoredOnly=len(restored.keys() - reference.keys()),
                changed=sum(restored[k] != reference[k] for k in restored.keys() & reference.keys()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--restored", type=Path)
    mode.add_argument("--metrics-snapshot", type=Path, help="measure approval and claim delays, outcomes and weekly reuse")
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--include-controls", action="store_true",
                        help="also compare historical stops and cancellation requests (schema 0039+)")
    parser.add_argument("--include-catalog", action="store_true",
                        help="also compare retained PostgreSQL source versions and head activation")
    parser.add_argument("--include-requests", action="store_true",
                        help="also compare requests, delegations and issued approval bindings")
    parser.add_argument("--include-receipts", action="store_true",
                        help="also verify receipts, contract history and release retirements (includes controls and requests)")
    parser.add_argument("--as-of", action="append", help="snapshot capture time in UTC with milliseconds")
    parser.add_argument("--stale-after-minutes", action="append", type=int, help="inclusive wait threshold in whole minutes")
    args = parser.parse_args()
    if bool(args.restored) != bool(args.reference):
        parser.error("--restored and --reference must be supplied together")
    if args.metrics_snapshot and (args.include_controls or args.include_catalog or args.include_requests or args.include_receipts):
        parser.error("--metrics-snapshot always checks all PostgreSQL history; omit comparison flags")
    if args.include_receipts:
        args.include_controls = args.include_requests = True
    as_of = minutes = None
    if args.as_of or args.stale_after_minutes:
        if (not args.metrics_snapshot or len(args.as_of or []) != 1 or len(args.stale_after_minutes or []) != 1
                or not 1 <= args.stale_after_minutes[0] <= 2**53 - 1):
            parser.error("backlog requires --metrics-snapshot, one --as-of and one positive --stale-after-minutes")
        as_of, minutes = args.as_of[0], args.stale_after_minutes[0]
    try:
        identifier(args.tenant)
        if args.metrics_snapshot:
            print(json.dumps(usage_metrics(args.metrics_snapshot.resolve(strict=True), args.tenant, as_of, minutes)))
            return 0
        a, b = distinct_snapshots(args.restored, args.reference)
        options = (args.tenant, args.include_controls, args.include_catalog, args.include_requests, args.include_receipts)
        left, restored, _ = inventory(a, *options)
        right, reference, _ = inventory(b, *options)
    except (OSError, RuntimeError, ValueError, sqlite3.Error):
        print("No comparison: unusable PostgreSQL accounting snapshots or tenant.", file=sys.stderr)
        return 2
    differences = {key: changes(rows, right[key]) for key, rows in left.items()}
    different = any(any(group.values()) for group in differences.values())
    scope = "postgresql-attempt-accounting"
    if args.include_controls:
        scope += "-and-controls"
    if args.include_catalog:
        scope += "-and-catalog"
    if args.include_requests:
        scope += "-and-requests"
    if args.include_receipts:
        scope += "-and-receipts"
    if not (args.include_controls or args.include_catalog or args.include_requests):
        scope += "-only"
    print(json.dumps(dict(scope=scope, restored=restored, reference=reference,
                          differences=differences, comparison="different" if different else "equal",
                          providerVerified=False, retryAuthorized=False, servingAuthorized=False)))
    return int(different)


if __name__ == "__main__":
    sys.exit(main())
