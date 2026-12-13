"""Compare PostgreSQL attempt and concurrency accounting in detached SQLite backups."""
import argparse
import hashlib
from datetime import datetime
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, open_snapshot


def require(condition):
    if not condition:
        raise ValueError("invalid accounting")


def identifier(value):
    require(isinstance(value, str) and value.strip() and len(value) <= 1024)


def timestamp(value):
    require(isinstance(value, str) and re.fullmatch(
        r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", value, re.ASCII))
    datetime.fromisoformat(value[:-1] + "+00:00")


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


def inventory(path, tenant, include_controls, include_catalog):
    required = CONTROL_TABLES if include_controls else ()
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
        if include_catalog:
            controls.update(catalog_history(db, tenant, budgets))

    # Uncertainty and cancellation intent do not return an in-flight slot.
    history = {key: (row, observations.get(key), failures.get(key)) for key, row in claims.items()}
    unresolved = sum(key not in failures and observations.get(key, (None,))[0] != "succeeded" for key in claims)
    counts = dict(budgets=len(budgets), missingLimits=sum(limit is None for _, limit in budgets.values()),
                  attempts=len(history), unresolved=unresolved)
    counts.update({name: len(rows) for name, rows in controls.items()})
    if include_catalog:
        counts["activeHeads"] = sum(active for _, active in controls["heads"].values())
    return dict(budgets=budgets, claims=history, **controls), counts


def changes(restored, reference):
    return dict(referenceOnly=len(reference.keys() - restored.keys()),
                restoredOnly=len(restored.keys() - reference.keys()),
                changed=sum(restored[k] != reference[k] for k in restored.keys() & reference.keys()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restored", required=True, type=Path)
    parser.add_argument("--reference", required=True, type=Path)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--include-controls", action="store_true",
                        help="also compare historical stops and cancellation requests (schema 0039+)")
    parser.add_argument("--include-catalog", action="store_true",
                        help="also compare retained PostgreSQL source versions and head activation")
    args = parser.parse_args()
    try:
        identifier(args.tenant)
        a, b = distinct_snapshots(args.restored, args.reference)
        left, restored = inventory(a, args.tenant, args.include_controls, args.include_catalog)
        right, reference = inventory(b, args.tenant, args.include_controls, args.include_catalog)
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
    if not args.include_controls and not args.include_catalog:
        scope += "-only"
    print(json.dumps(dict(scope=scope, restored=restored, reference=reference,
                          differences=differences, comparison="different" if different else "equal",
                          providerVerified=False, retryAuthorized=False, servingAuthorized=False)))
    return int(different)


if __name__ == "__main__":
    sys.exit(main())
