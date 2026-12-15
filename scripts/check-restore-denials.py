"""Compare pre-approval refusals and their receipt provenance without exposing identifiers."""
import argparse
from datetime import datetime
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, open_snapshot, pin_coverage, profile_digest, read_digest_pins


def require(condition):
    if not condition:
        raise ValueError("invalid denial history")


def timestamp(value):
    require(isinstance(value, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", value))
    datetime.fromisoformat(value[:-1] + "+00:00")


def postgres_digest(tenant, row, receipt, issued):
    attempt, principal, agent, release, action, _, recorded = row
    # Match the v1 owner export, not the original SQL text or any later annotations.
    require(recorded == issued)
    for value in (tenant, principal):
        require(not re.search(r"[\x00-\x1f\x7f]|^[\s\ufeff]|[\s\ufeff]$", value)
                and len(value.encode("utf-16-le")) <= 2048)
    return profile_digest(dict(
        profile="odap.gateway.local.postgresql-denial-evidence.v1", tenantId=tenant, attemptId=attempt,
        denial=dict(principalId=principal, agentId=agent, requestedRelease=release,
                    actionDigest=action, recordedAt=recorded),
        receipt=receipt, receiptCreatedAt=issued, creationEvent=dict(actor=principal, recordedAt=issued)))


def inventory(path, tenant, pins):
    missing = set(pins)
    tables = ["control_tenants", "missing_release_denials", "evidence_receipts", "control_object_events"]
    if pins:
        tables.append("execution_intents")
    with open_snapshot(path, *tables) as db:
        require(db.execute("SELECT id FROM control_tenants WHERE id=? COLLATE BINARY",
                           (tenant,)).fetchmany(2) == [(tenant,)])
        if pins:
            require(db.execute("""
                SELECT 1 FROM missing_release_denials d JOIN execution_intents i
                  ON i.tenant_id COLLATE BINARY=d.tenant_id AND i.id COLLATE BINARY=d.attempt_id
                WHERE d.tenant_id=? COLLATE BINARY LIMIT 1
            """, (tenant,)).fetchone() is None)
        result, receipts = {}, {}
        for row in db.execute("""
            SELECT attempt_id, principal_id, agent_id, requested_release, action_digest, receipt_id, recorded_at
            FROM missing_release_denials WHERE tenant_id=? COLLATE BINARY
        """, (tenant,)):
            attempt, principal, agent, release, digest, receipt, recorded = row
            require(len(result) < 10000 and attempt not in result)
            require(all(isinstance(v, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}", v)
                        for v in (attempt, agent, release)))
            require(isinstance(principal, str) and principal.strip() and receipt == "denied_preapproval_" + attempt)
            require(isinstance(digest, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", digest))
            timestamp(recorded)
            receipts[receipt] = attempt
            result[attempt] = row

        # Scan the reserved namespace separately so a lost decision cannot hide its surviving receipt or event.
        events = {}
        for receipt, contract, release, payload, actor, issued in db.execute("""
            SELECT id, contract_id, release_id, payload, created_by, created_at FROM evidence_receipts
            WHERE tenant_id=? COLLATE BINARY AND id GLOB 'denied_preapproval_*'
        """, (tenant,)):
            attempt = receipts.pop(receipt, None)
            require(attempt is not None and contract is None and release is None)
            row = result[attempt]
            timestamp(issued)
            require(actor == row[1] and isinstance(payload, str))
            expected = dict(schemaVersion="0.1", id=receipt, tenantId=tenant, intentId=attempt,
                            contractId=None, semanticReleaseId=None, outcome="denied",
                            reason="Requested semantic release not found in tenant; no approval issued",
                            recordedAt=row[-1])
            pairs = json.loads(payload, object_pairs_hook=list)
            require(isinstance(pairs, list) and len(pairs) == len(expected)
                    and all(isinstance(pair, tuple) for pair in pairs) and dict(pairs) == expected)
            if pins and row[2] == "postgresql-session" and re.fullmatch(
                    r"pg-missing-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", attempt):
                missing.discard(postgres_digest(tenant, row, expected, issued))
            events[receipt] = (actor, issued)
            result[attempt] = (*row, payload, issued)
        require(not receipts)
        for receipt, actor, issued in db.execute("""
            SELECT object_id, actor, recorded_at FROM control_object_events
            WHERE tenant_id=? COLLATE BINARY AND object_kind='receipt' COLLATE BINARY
              AND object_id GLOB 'denied_preapproval_*'
        """, (tenant,)):
            require(events.pop(receipt, None) == (actor, issued))
        require(not events)
        return result, missing


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--restored", type=Path, required=True)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--postgresql-denial-pins", type=Path, action="append", metavar="FILE",
                        help="One retained list of PostgreSQL missing-release denial export digests")
    args = parser.parse_args()
    try:
        require(args.tenant.strip())
        pins = read_digest_pins(args.postgresql_denial_pins)
        restored, reference = distinct_snapshots(args.restored, args.reference)
        old, old_missing = inventory(restored, args.tenant, pins)
        new, new_missing = inventory(reference, args.tenant, pins)
    except (OSError, ValueError, RuntimeError, sqlite3.Error):
        print("No comparison: unusable snapshots, tenant or denial history.", file=sys.stderr)
        return 2
    differences = dict(restoredOnly=len(old.keys() - new.keys()), referenceOnly=len(new.keys() - old.keys()),
                       changed=sum(old[k] != new[k] for k in old.keys() & new.keys()))
    differs = any(differences.values())
    report = dict(denialComparison="different" if differs else "equal", servingAuthorized=False, **differences)
    if pins:
        report["retainedPins"] = pin_coverage(pins, old_missing, new_missing)
    print(json.dumps(report))
    return int(differs or bool(old_missing or new_missing))


if __name__ == "__main__":
    sys.exit(main())
