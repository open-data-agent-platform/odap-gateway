"""Compare tenant outboxes and acknowledgments in two detached Gateway snapshots."""
import argparse
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, open_snapshot


TABLES = ("control_tenants", "control_object_events", "control_audit_checkpoints")


def events(db, tenant):
    if db.execute("SELECT id FROM control_tenants WHERE id=? COLLATE BINARY",
                  (tenant,)).fetchmany(2) != [(tenant,)]:
        raise ValueError("unknown tenant")
    previous = None
    for row in db.execute("""
        SELECT sequence,object_kind,object_id,actor,recorded_at FROM control_object_events
        WHERE tenant_id=? COLLATE BINARY ORDER BY sequence
    """, (tenant,)):
        if (type(row[0]) is not int or (previous is not None and row[0] <= previous)
                or not all(isinstance(v, str) and v for v in row[1:])):
            raise ValueError("invalid event")
        previous = row[0]
        yield row


def checkpoints(db, tenant):
    previous = None
    for consumer, seq, actor, linked in db.execute("""
        SELECT p.consumer_id,p.sequence,p.acknowledged_by,e.sequence
        FROM control_audit_checkpoints p LEFT JOIN control_object_events e
          ON e.sequence=p.sequence AND e.tenant_id=? COLLATE BINARY
        WHERE p.tenant_id=? COLLATE BINARY ORDER BY p.consumer_id COLLATE BINARY
    """, (tenant, tenant)):
        if (not isinstance(consumer, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", consumer)
                or (previous is not None and consumer <= previous) or type(seq) is not int
                or linked != seq or not isinstance(actor, str) or not actor.strip()):
            raise ValueError("invalid checkpoint")
        previous = consumer
        yield consumer, seq, actor


def differences(left, right, *, cursors=False):
    # Merge by actual tenant keys: global event sequence gaps are normal.
    counts = dict(restoredOnly=0, referenceOnly=0, matching=0)
    counts.update(dict(behind=0, ahead=0, changedActor=0) if cursors else dict(changed=0))
    a, b = next(left, None), next(right, None)
    while a is not None or b is not None:
        if b is None or (a is not None and a[0] < b[0]):
            counts["restoredOnly"] += 1
            a = next(left, None)
        elif a is None or b[0] < a[0]:
            counts["referenceOnly"] += 1
            b = next(right, None)
        else:
            if a == b:
                counts["matching"] += 1
            elif not cursors:
                counts["changed"] += 1
            elif a[1] == b[1]:
                counts["changedActor"] += 1
            else:
                counts["behind" if a[1] < b[1] else "ahead"] += 1
            a, b = next(left, None), next(right, None)
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restored", required=True, type=Path)
    parser.add_argument("--reference", required=True, type=Path)
    parser.add_argument("--tenant", required=True)
    args = parser.parse_args()
    try:
        if not args.tenant.strip():
            raise ValueError("missing tenant")
        a, b = distinct_snapshots(args.restored, args.reference)
        with open_snapshot(a, *TABLES) as left, open_snapshot(b, *TABLES) as right:
            log = differences(events(left, args.tenant), events(right, args.tenant))
            positions = differences(checkpoints(left, args.tenant), checkpoints(right, args.tenant), cursors=True)
    except (OSError, RuntimeError, ValueError, sqlite3.Error):
        print("No comparison: unusable snapshots, tenant or audit history.", file=sys.stderr)
        return 2
    differs = any(n for group in (log, positions) for key, n in group.items() if key != "matching")
    print(json.dumps(dict(auditComparison="different" if differs else "equal", events=log,
                          checkpoints=positions, sinkVerified=False, replayAuthorized=False)))
    return int(differs)


if __name__ == "__main__":
    sys.exit(main())
