"""Measure one consumer's unacknowledged events on a detached snapshot."""
import argparse
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import open_snapshot


def backlog(db, tenant, consumer):
    if db.execute("SELECT id FROM control_tenants WHERE id=? COLLATE BINARY",
                  (tenant,)).fetchmany(2) != [(tenant,)]:
        raise ValueError("unknown tenant")
    rows = db.execute("""SELECT sequence FROM control_audit_checkpoints
        WHERE tenant_id=? COLLATE BINARY AND consumer_id=? COLLATE BINARY""",
                      (tenant, consumer)).fetchmany(2)
    checkpoint = rows[0][0] if rows else None
    if rows and (len(rows) != 1 or type(checkpoint) is not int or
                 db.execute("""SELECT sequence FROM control_object_events
                     WHERE tenant_id=? COLLATE BINARY AND sequence=?""",
                            (tenant, checkpoint)).fetchmany(2) != rows):
        raise ValueError("invalid checkpoint")
    # Global sequences can have gaps and are shared across tenants.
    count, first, invalid = db.execute("""SELECT COUNT(*), MIN(sequence),
        MAX(typeof(sequence) != 'integer') FROM control_object_events
        WHERE tenant_id=? COLLATE BINARY AND (? IS NULL OR sequence>?)""",
                                      (tenant, checkpoint, checkpoint)).fetchone()
    if invalid:
        raise ValueError("invalid event")
    return dict(checkpoint=str(checkpoint) if rows else None, pending=count,
                nextSequence=str(first) if count else None, resumeAuthorized=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", type=Path, required=True)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--consumer", required=True)
    args = parser.parse_args()
    try:
        if not args.tenant.strip() or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", args.consumer):
            raise ValueError("invalid scope")
        with open_snapshot(args.snapshot.resolve(strict=True), "control_tenants",
                           "control_audit_checkpoints", "control_object_events") as db:
            report = backlog(db, args.tenant, args.consumer)
    except (OSError, ValueError, RuntimeError, sqlite3.Error):
        print("No backlog report: unusable snapshot, scope or checkpoint.", file=sys.stderr)
        return 2
    print(json.dumps(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
