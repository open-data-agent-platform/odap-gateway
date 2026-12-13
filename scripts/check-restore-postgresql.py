"""Compare PostgreSQL attempt and concurrency accounting in detached SQLite backups."""
import argparse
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


def inventory(path, tenant):
    with open_snapshot(path, "control_tenants", *TABLES) as db:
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

    # Uncertainty and cancellation intent do not return an in-flight slot.
    history = {key: (row, observations.get(key), failures.get(key)) for key, row in claims.items()}
    unresolved = sum(key not in failures and observations.get(key, (None,))[0] != "succeeded" for key in claims)
    counts = dict(budgets=len(budgets), missingLimits=sum(limit is None for _, limit in budgets.values()),
                  attempts=len(history), unresolved=unresolved)
    return budgets, history, counts


def changes(restored, reference):
    return dict(referenceOnly=len(reference.keys() - restored.keys()),
                restoredOnly=len(restored.keys() - reference.keys()),
                changed=sum(restored[k] != reference[k] for k in restored.keys() & reference.keys()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restored", required=True, type=Path)
    parser.add_argument("--reference", required=True, type=Path)
    parser.add_argument("--tenant", required=True)
    args = parser.parse_args()
    try:
        identifier(args.tenant)
        a, b = distinct_snapshots(args.restored, args.reference)
        budgets, claims, restored = inventory(a, args.tenant)
        limits, history, reference = inventory(b, args.tenant)
    except (OSError, RuntimeError, ValueError, sqlite3.Error):
        print("No comparison: unusable PostgreSQL accounting snapshots or tenant.", file=sys.stderr)
        return 2
    differences = dict(budgets=changes(budgets, limits), claims=changes(claims, history))
    different = any(any(group.values()) for group in differences.values())
    print(json.dumps(dict(scope="postgresql-attempt-accounting-only", restored=restored, reference=reference,
                          differences=differences, comparison="different" if different else "equal",
                          providerVerified=False, retryAuthorized=False, servingAuthorized=False)))
    return int(different)


if __name__ == "__main__":
    sys.exit(main())
