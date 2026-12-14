"""Compare tenant review history and BigQuery source heads without authorizing publication."""
import argparse
from datetime import datetime, timedelta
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


def backlog(history, withdrawn, as_of, hours):
    end = timestamp(as_of)
    for stage in ("revisions", "validations", "approvals"):
        require(all(timestamp(row[-1]) <= end for row in history[stage].values()))
    require(all(at <= end for at in withdrawn.values()))

    def stage_age(rows, completed):
        ages = [(end - timestamp(row[-1])) // timedelta(milliseconds=1)
                for key, row in rows.items() if key not in completed]
        return dict(count=len(ages), stale=sum(age >= hours * 3600000 for age in ages),
                    oldestMs=max(ages, default=None))

    approved = {row[0] for row in history["approvals"].values()}
    closed = history["promotions"].keys() | withdrawn.keys()
    return dict(asOf=as_of, staleAfterHours=hours,
                awaitingValidation=stage_age(history["revisions"], history["validations"]),
                awaitingApproval=stage_age(history["validations"], approved),
                awaitingPromotion=stage_age(history["approvals"], closed))


def latency_ms(starts, completions):
    durations = sorted((timestamp(at) - timestamp(starts[rev][-1])) // timedelta(milliseconds=1)
                       for rev, at in completions)
    total = len(durations)
    if not total:
        return None
    return dict(samples=total, p50=durations[(total - 1) // 2],
                p95=durations[(95 * total - 1) // 100])


def review_metrics(db, tenant, history, as_of, hours):
    revisions, approvals = history["revisions"], history["approvals"]
    validated, promoted = len(history["validations"]), len(history["promotions"])
    withdrawn = {}
    for key, rev, actor, at, reason in db.execute("""
            SELECT approval_id,revision_id,withdrawn_by,withdrawn_at,reason
            FROM semantic_approval_withdrawals WHERE tenant_id=? COLLATE BINARY
            LIMIT 10001""", (tenant,)):
        require(key in approvals and key not in withdrawn and key not in history["promotions"])
        require(approvals[key][:2] == [rev, actor] and isinstance(at, str))
        require(isinstance(reason, str) and reason.strip() and len(reason) <= 1024 and "\0" not in reason)
        withdrawn[key] = timestamp(at)
        require(timestamp(approvals[key][-1]) <= withdrawn[key])

    # Historical approvals remain observations even after withdrawal.
    validations = history["validations"]
    approved = [(rev, at) for rev, _, at in approvals.values()]
    total = len(approved)
    report = dict(proposals=len(revisions), awaitingValidation=len(revisions) - validated,
                  awaitingApproval=validated - total, approvals=total, promotions=promoted,
                  awaitingPromotion=total - promoted - len(withdrawn), withdrawals=len(withdrawn),
                  withdrawalShare=dict(numerator=len(withdrawn), denominator=total) if total else None,
                  approvalLatencyMs=latency_ms(revisions, approved),
                  validationLatencyMs=latency_ms(revisions, ((rev, row[-1]) for rev, row in validations.items())),
                  validationToApprovalMs=latency_ms(validations, approved),
                  pilotAcceptance=False, publicationAuthorized=False)
    if as_of is not None:
        report["backlog"] = backlog(history, withdrawn, as_of, hours)
    return report


def inventory(path, tenant, *, metrics=False, as_of=None, hours=None):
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
        return review_metrics(db, tenant, result, as_of, hours) if metrics else result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--restored", type=Path)
    mode.add_argument("--metrics-snapshot", type=Path, help="summarize approval latency and withdrawals")
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--as-of", help="snapshot time in UTC with milliseconds")
    parser.add_argument("--stale-after-hours", type=int, help="inclusive stage age threshold in whole hours")
    args = parser.parse_args()
    if args.as_of is not None or args.stale_after_hours is not None:
        if not args.metrics_snapshot or not args.as_of or (args.stale_after_hours or 0) < 1:
            parser.error("backlog requires --metrics-snapshot, --as-of and positive --stale-after-hours")
    if bool(args.restored) != bool(args.reference):
        parser.error("--restored and --reference must be supplied together")
    try:
        require(args.tenant.strip())
        if args.metrics_snapshot:
            print(json.dumps(inventory(args.metrics_snapshot.resolve(strict=True), args.tenant, metrics=True,
                                       as_of=args.as_of, hours=args.stale_after_hours)))
            return 0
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
