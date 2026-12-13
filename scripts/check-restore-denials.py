"""Compare pre-approval refusals and their receipt provenance without exposing identifiers."""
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
        raise ValueError("invalid denial history")


def timestamp(value):
    require(isinstance(value, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", value))
    datetime.fromisoformat(value[:-1] + "+00:00")


def inventory(path, tenant):
    with open_snapshot(path, "control_tenants", "missing_release_denials",
                       "evidence_receipts", "control_object_events") as db:
        require(db.execute("SELECT id FROM control_tenants WHERE id=? COLLATE BINARY",
                           (tenant,)).fetchmany(2) == [(tenant,)])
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
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restored", type=Path, required=True)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--tenant", required=True)
    args = parser.parse_args()
    try:
        require(args.tenant.strip())
        old, new = (inventory(p, args.tenant) for p in distinct_snapshots(args.restored, args.reference))
    except (OSError, ValueError, RuntimeError, sqlite3.Error):
        print("No comparison: unusable snapshots, tenant or denial history.", file=sys.stderr)
        return 2
    differences = dict(restoredOnly=len(old.keys() - new.keys()), referenceOnly=len(new.keys() - old.keys()),
                       changed=sum(old[k] != new[k] for k in old.keys() & new.keys()))
    differs = any(differences.values())
    print(json.dumps(dict(denialComparison="different" if differs else "equal",
                          servingAuthorized=False, **differences)))
    return int(differs)


if __name__ == "__main__":
    sys.exit(main())
