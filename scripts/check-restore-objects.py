"""Compare immutable Gateway objects and their creation events in offline snapshots."""
import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, open_snapshot


TABLES = {
    "release": ("semantic_releases", "NULL,NULL"),
    "contract": ("approval_contracts", "release_id,NULL"),
    "receipt": ("evidence_receipts", "release_id,contract_id"),
}


def require(condition):
    if not condition:
        raise ValueError("invalid object inventory")


def unique_fields(pairs):
    fields = dict(pairs)
    require(len(fields) == len(pairs))
    return fields


def inventory(path, tenant):
    with open_snapshot(path, "control_tenants", "control_object_events",
                       *(table for table, _ in TABLES.values())) as db:
        require(db.execute("SELECT id FROM control_tenants WHERE id=? COLLATE BINARY",
                           (tenant,)).fetchmany(2) == [(tenant,)])
        events = {}
        for kind, key, actor, issued, seq in db.execute("""
            SELECT object_kind,object_id,actor,recorded_at,sequence FROM control_object_events
            WHERE tenant_id=? COLLATE BINARY AND object_kind COLLATE BINARY IN ('release','contract','receipt')
        """, (tenant,)):
            require(len(events) < 100000 and (kind, key) not in events and type(seq) is int and seq > 0)
            events[kind, key] = (actor, issued, seq)

        # Parents precede children. Keep payload digests rather than the full archive in memory.
        result = {}
        for kind, (table, links) in TABLES.items():
            result[kind] = {}
            for key, actor, issued, raw, release, contract in db.execute(
                    f"SELECT id,created_by,created_at,payload,{links} FROM {table} WHERE tenant_id=? COLLATE BINARY",
                    (tenant,)):
                require(all(isinstance(v, str) and v.strip() for v in (key, actor, issued, raw)))
                event = events.pop((kind, key), None)
                require(event is not None and event[:2] == (actor, issued))
                data = json.loads(raw, object_pairs_hook=unique_fields)
                require(isinstance(data, dict) and data.get("tenantId") == tenant and data.get("id") == key)
                if kind != "release":
                    require("semanticReleaseId" in data and data["semanticReleaseId"] == release)
                    if kind == "contract" or release is not None:
                        require(release in result["release"])
                if kind == "receipt":
                    require("contractId" in data and data["contractId"] == contract)
                    require(data.get("outcome") == "denied" or (contract is not None and release is not None))
                    if contract is not None:
                        require(contract in result["contract"] and result["contract"][contract][0] == release)
                result[kind][key] = (release, contract, event, hashlib.sha256(raw.encode()).digest())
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
        print("No comparison: unusable snapshots, tenant or object history.", file=sys.stderr)
        return 2
    differences = {}
    for kind in TABLES:
        a, b = old[kind], new[kind]
        differences[kind] = dict(restoredOnly=len(a.keys() - b.keys()), referenceOnly=len(b.keys() - a.keys()),
                                 changed=sum(a[k] != b[k] for k in a.keys() & b.keys()))
    differs = old != new
    print(json.dumps(dict(objectComparison="different" if differs else "equal",
                          servingAuthorized=False, **differences)))
    return int(differs)


if __name__ == "__main__":
    sys.exit(main())
