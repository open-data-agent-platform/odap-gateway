"""Compare detached receipt annotations, never emitting their contents."""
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
        raise ValueError("invalid correction history")


def attribution(actor, at):
    require(isinstance(actor, str) and actor.strip() and isinstance(at, str)
            and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", at, re.ASCII))
    datetime.fromisoformat(at[:-1] + "+00:00")


def inventory(path, tenant):
    with open_snapshot(path, "control_tenants", "receipt_reason_corrections",
                       "evidence_receipts", "control_object_events") as db:
        require(db.execute("SELECT id FROM control_tenants WHERE id=? COLLATE BINARY",
                           (tenant,)).fetchmany(2) == [(tenant,)])
        rows = db.execute("""
            SELECT c.receipt_id,c.revision,c.corrected_reason,c.evidence_ref,c.actor,c.recorded_at,
                   json_array(c.receipt_id,c.revision),r.payload,r.created_by,r.created_at
            FROM receipt_reason_corrections c LEFT JOIN evidence_receipts r
              ON r.tenant_id COLLATE BINARY=c.tenant_id AND r.id COLLATE BINARY=c.receipt_id
            WHERE c.tenant_id=? COLLATE BINARY ORDER BY c.receipt_id COLLATE BINARY,c.revision
        """, (tenant,)).fetchmany(10001)
        require(len(rows) <= 10000)
        result, revisions, expected = {}, {}, {}
        for receipt, rev, reason, ref, actor, at, key, payload, creator, issued in rows:
            require(isinstance(receipt, str) and receipt.strip() and type(rev) is int
                    and rev == revisions.get(receipt, 0) + 1)
            require(isinstance(reason, str) and reason.strip() and "\0" not in reason
                    and len(reason.encode("utf-16-le")) <= 1024 and isinstance(ref, str)
                    and re.fullmatch(r"[a-zA-Z0-9:._-]{1,160}", ref))
            attribution(actor, at)
            attribution(creator, issued)
            require(isinstance(payload, str))
            original = json.loads(payload)
            require(isinstance(original, dict) and original.get("tenantId") == tenant
                    and original.get("id") == receipt)
            revisions[receipt] = rev
            expected["receipt", receipt] = (creator, issued)
            expected["receipt_reason_correction", key] = (actor, at)
            result[receipt, rev] = (reason, ref, actor, at, payload, creator, issued)

        # Include orphan correction events even when the restored history is empty.
        for kind, key, actor, at in db.execute("""
            SELECT object_kind,object_id,actor,recorded_at FROM control_object_events
            WHERE tenant_id=? COLLATE BINARY AND object_kind IN ('receipt','receipt_reason_correction')
        """, (tenant,)):
            if kind != "receipt" or key in revisions:
                require(expected.pop((kind, key), None) == (actor, at))
        require(not expected)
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
        print("No comparison: unusable snapshots, tenant or correction history.", file=sys.stderr)
        return 2
    differences = dict(restoredOnly=len(old.keys() - new.keys()), referenceOnly=len(new.keys() - old.keys()),
                       changed=sum(old[k] != new[k] for k in old.keys() & new.keys()))
    differs = any(differences.values())
    print(json.dumps(dict(correctionComparison="different" if differs else "equal",
                          servingAuthorized=False, **differences)))
    return int(differs)


if __name__ == "__main__":
    sys.exit(main())
