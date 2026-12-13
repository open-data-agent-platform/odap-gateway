"""Compare tenant review history and BigQuery source heads without authorizing publication."""
import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, open_snapshot


TABLES = {
    "heads": ("semantic_source_heads", "target,project_id,dataset_id,table_id,source_revision"),
    "revisions": ("semantic_candidate_revisions",
                  "id,definition_json,definition_digest,owner_id,provenance_ref,proposed_by,proposed_at"),
    "validations": ("semantic_candidate_validations",
                    "revision_id,definition_digest,validated_by,evidence_ref,validated_at"),
    "approvals": ("semantic_candidate_approvals", "id,revision_id,approved_by,approved_at"),
    "promotions": ("semantic_release_promotions", "approval_id,revision_id,release_id,promoted_by"),
}


def require(condition):
    if not condition:
        raise ValueError("invalid review history")


def timestamp(value):
    require(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", value, re.ASCII))
    return datetime.fromisoformat(value[:-1] + "+00:00")


def unique(pairs):
    fields = dict(pairs)
    require(len(fields) == len(pairs))
    return fields


def inventory(path, tenant):
    with open_snapshot(path, "control_tenants", "semantic_releases", "semantic_approval_withdrawals",
                       *(table for table, _ in TABLES.values())) as db:
        require(db.execute("SELECT id FROM control_tenants WHERE id=? COLLATE BINARY",
                           (tenant,)).fetchmany(2) == [(tenant,)])
        result = {}
        for name, (table, columns) in TABLES.items():
            rows = result[name] = {}
            for key, *values in db.execute(
                    f"SELECT {columns} FROM {table} WHERE tenant_id=? COLLATE BINARY", (tenant,)):
                require(len(rows) < 10000 and key not in rows)
                require(all(isinstance(v, str) and v.strip() for v in (key, *values)))
                if name == "revisions":
                    raw, digest, *metadata = values
                    require("sha256:" + hashlib.sha256(raw.encode()).hexdigest() == digest)
                    definition = json.loads(raw, object_pairs_hook=unique)
                    require(isinstance(definition, dict) and definition.get("tenantId") == tenant)
                    source = definition.get("sourceRevision")
                    require(isinstance(source, str) and source.strip())
                    timestamp(metadata[-1])
                    values = [source, digest, *metadata]
                rows[key] = values

        revisions, validations, approvals = result["revisions"], result["validations"], result["approvals"]
        for rev, (digest, actor, _, at) in validations.items():
            require(rev in revisions and revisions[rev][1:3] == [digest, actor])
            require(timestamp(revisions[rev][-1]) <= timestamp(at))
        reviewed = set()
        for rev, actor, at in approvals.values():
            require(rev not in reviewed and rev in validations and validations[rev][1] == actor)
            require(timestamp(validations[rev][-1]) <= timestamp(at))
            reviewed.add(rev)

        # A later head change does not rewrite the source revision used at promotion.
        published = set()
        for approval, (rev, release, actor) in result["promotions"].items():
            require(approval in approvals and approvals[approval][:2] == [rev, actor] and release not in published)
            published.add(release)
            records = db.execute("""
                SELECT payload,created_by FROM semantic_releases
                WHERE tenant_id=? COLLATE BINARY AND id=? COLLATE BINARY
                  AND NOT EXISTS (SELECT 1 FROM semantic_approval_withdrawals
                                  WHERE tenant_id=? COLLATE BINARY AND approval_id=? COLLATE BINARY)
            """, (tenant, release, tenant, approval)).fetchmany(2)
            require(len(records) == 1 and records[0][1] == actor and isinstance(records[0][0], str))
            source, digest = revisions[rev][:2]
            require(json.loads(records[0][0], object_pairs_hook=unique) == dict(
                tenantId=tenant, id=release, schemaVersion="0.1", state="released",
                owner=actor, definitionDigest=digest, sourceRevision=source))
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
        print("No comparison: unusable snapshots, tenant or review history.", file=sys.stderr)
        return 2
    differences = {}
    for name in TABLES:
        a, b = old[name], new[name]
        differences[name] = dict(restoredOnly=len(a.keys() - b.keys()), referenceOnly=len(b.keys() - a.keys()),
                                 changed=sum(a[k] != b[k] for k in a.keys() & b.keys()))
    differs = old != new
    print(json.dumps(dict(reviewComparison="different" if differs else "equal",
                          publicationAuthorized=False, servingAuthorized=False, **differences)))
    return int(differs)


if __name__ == "__main__":
    sys.exit(main())
