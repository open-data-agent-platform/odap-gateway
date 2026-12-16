"""Compare recorded semantic approval withdrawals, without authorizing publication."""
import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, open_snapshot, pin_coverage, profile_digest, read_digest_pins


MAX_ROWS = 10000


def text(value, maximum=1024):
    return (isinstance(value, str) and bool(value.strip()) and len(value) <= maximum
            and not re.search(r"[\x00-\x1f\x7f]", value))


def timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", value, re.ASCII):
        raise ValueError("invalid time")
    return datetime.fromisoformat(value[:-1] + "+00:00")


def pairs(values):
    result = {}
    for key, value in values:
        if key in result:
            raise ValueError("duplicate field")
        result[key] = value
    return result


def invalid_constant(_):
    raise ValueError("invalid JSON constant")


def check_postgresql_source(db, tenant, owner, definition):
    # Heads can expire or be replaced after approval. Only the version is immutable.
    sources = db.execute("""
        SELECT owner_id,target,source_json FROM main.postgresql_source_versions
        WHERE tenant_id=? COLLATE BINARY AND id=? COLLATE BINARY
    """, (tenant, definition["sourceRevision"])).fetchmany(2)
    if (len(sources) != 1 or sources[0][:2] != (owner, definition["target"])
            or not isinstance(sources[0][2], str)):
        raise ValueError("invalid PostgreSQL source")
    physical = json.loads(sources[0][2], object_pairs_hook=pairs, parse_constant=invalid_constant)
    if (not isinstance(physical, dict) or set(physical) != {"database", "schema", "table", "tenantColumn"}
            or not all(isinstance(v, str) and re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]{0,62}", v)
                       for v in physical.values())
            or definition.get("table") != dict(database=physical["database"], schema=physical["schema"],
                                               name=physical["table"], tenantColumn=physical["tenantColumn"])):
        raise ValueError("invalid PostgreSQL table binding")


def withdrawals(path, tenant):
    # Historical bindings must survive current membership and catalog changes.
    query = """
      SELECT w.approval_id,w.revision_id,w.withdrawn_by,w.reason,w.withdrawn_at,
             a.revision_id,a.approved_by,a.approved_at,
             r.definition_json,r.definition_digest,r.owner_id,r.provenance_ref,r.proposed_by,r.proposed_at,
             v.definition_digest,v.validated_by,v.evidence_ref,v.validated_at,
             (SELECT count(*) FROM main.semantic_release_promotions p
              WHERE p.tenant_id COLLATE BINARY=w.tenant_id
                AND (p.approval_id COLLATE BINARY=w.approval_id OR p.revision_id COLLATE BINARY=w.revision_id))
      FROM main.semantic_approval_withdrawals w LEFT JOIN main.semantic_candidate_approvals a
        ON a.tenant_id COLLATE BINARY=w.tenant_id AND a.id COLLATE BINARY=w.approval_id
      LEFT JOIN main.semantic_candidate_revisions r
        ON r.tenant_id COLLATE BINARY=w.tenant_id AND r.id COLLATE BINARY=w.revision_id
      LEFT JOIN main.semantic_candidate_validations v
        ON v.tenant_id COLLATE BINARY=w.tenant_id AND v.revision_id COLLATE BINARY=w.revision_id
      WHERE w.tenant_id=? COLLATE BINARY
    """
    with open_snapshot(path, "control_tenants", "semantic_approval_withdrawals", "semantic_candidate_approvals",
                       "semantic_candidate_revisions", "semantic_candidate_validations", "semantic_release_promotions") as db:
        if db.execute("SELECT id FROM main.control_tenants WHERE id=? COLLATE BINARY", (tenant,)).fetchmany(2) != [(tenant,)]:
            raise ValueError("missing tenant")
        rows = db.execute(query, (tenant,)).fetchmany(MAX_ROWS + 1)
        return checked_withdrawals(db, tenant, rows)


def checked_withdrawals(db, tenant, rows):
    if len(rows) > MAX_ROWS:
        raise ValueError("inventory limit")
    # Older BigQuery-only snapshots predate the PostgreSQL catalog.
    has_sources = any(schema == "main" and name == "postgresql_source_versions" and kind == "table"
                      for schema, name, kind, *_ in db.execute("PRAGMA main.table_list"))
    result, revisions = {}, set()
    for row in rows:
        (approval, revision, actor, reason, at, approved_revision, approver, approved_at,
         raw, digest, owner, provenance, proposer, proposed_at, validated_digest, validator, evidence, validated_at, promotions) = row
        if (not all(text(v) for v in (approval, revision, actor, approved_revision, approver, owner, provenance, proposer, validator, evidence))
                or approval in result or revision in revisions or promotions != 0 or approved_revision != revision
                or not actor == approver == owner == validator
                or not isinstance(reason, str) or not reason.strip() or len(reason) > 1024 or "\0" in reason
                or not isinstance(raw, str) or len(raw) > 32768
                or not isinstance(digest, str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", digest)
                or digest != validated_digest):
            raise ValueError("invalid withdrawal binding")
        definition = json.loads(raw, object_pairs_hook=pairs, parse_constant=invalid_constant)
        if (not isinstance(definition, dict)
                or definition.get("profile") not in ("odap.bigquery-metric.v1", "odap.postgresql-metric.v1")
                or definition.get("tenantId") != tenant
                or not all(text(definition.get(k)) for k in ("sourceRevision", "target", "metricId"))
                or "sha256:" + hashlib.sha256(raw.encode("utf-8")).hexdigest() != digest
                or not timestamp(proposed_at) <= timestamp(validated_at) <= timestamp(approved_at) <= timestamp(at)):
            raise ValueError("invalid review history")
        if definition["profile"] == "odap.postgresql-metric.v1":
            if not has_sources:
                raise ValueError("missing PostgreSQL source table")
            check_postgresql_source(db, tenant, owner, definition)
        revisions.add(revision)
        # Keep raw bytes in pairwise equality. A pin binds them through the
        # checked digest; ownerId covers the four equal actor fields above.
        result[approval] = (raw, dict(
            profile="odap.gateway.withdrawal.v1", tenantId=tenant, approvalId=approval, revisionId=revision,
            definitionDigest=digest, ownerId=owner, provenanceRef=provenance, proposedBy=proposer,
            proposedAt=proposed_at, evidenceRef=evidence, validatedAt=validated_at,
            approvedAt=approved_at, reason=reason, withdrawnAt=at))
    return result


def withdrawal_digests(records):
    return {profile_digest(record) for _, record in records.values()}


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--restored", type=Path)
    mode.add_argument("--pin-snapshot", type=Path, action="append",
                      help="emit only withdrawal digests from one trusted, nonempty snapshot")
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--withdrawal-pins", type=Path, action="append", metavar="FILE",
                        help="also check separately retained approval withdrawals in both inputs")
    parser.add_argument("--tenant", required=True)
    args = parser.parse_args()
    if args.pin_snapshot:
        if len(args.pin_snapshot) != 1 or args.reference or args.withdrawal_pins:
            parser.error("pin export requires a single snapshot and no comparison options")
    elif not args.reference:
        parser.error("--restored requires --reference")
    try:
        if not text(args.tenant, 256):
            raise ValueError("invalid tenant")
        if args.pin_snapshot:
            records = withdrawals(args.pin_snapshot[0].resolve(strict=True), args.tenant)
            if not records:
                raise ValueError("empty withdrawal history")
            print("\n".join(sorted(withdrawal_digests(records))))
            return 0
        pins = read_digest_pins(args.withdrawal_pins, MAX_ROWS)
        restored, reference = distinct_snapshots(args.restored, args.reference)
        old, other = withdrawals(restored, args.tenant), withdrawals(reference, args.tenant)
        old_missing = pins - withdrawal_digests(old) if pins else set()
        other_missing = pins - withdrawal_digests(other) if pins else set()
    except (OSError, RuntimeError, ValueError, sqlite3.Error):
        if args.pin_snapshot:
            print("No pins: require a usable snapshot with recorded tenant withdrawals.", file=sys.stderr)
            return 2
        print("No comparison: unusable standalone snapshots, tenant or withdrawal bindings.", file=sys.stderr)
        return 2
    differences = dict(referenceOnly=len(other.keys() - old.keys()), restoredOnly=len(old.keys() - other.keys()),
                       changed=sum(old[k] != other[k] for k in old.keys() & other.keys()))
    different = any(differences.values())
    report = dict(withdrawalComparison="different" if different else "equal", **differences,
                  restored={"withdrawals": len(old)}, reference={"withdrawals": len(other)},
                  scope="recorded-tenant-approval-withdrawals-only", issuerAuthenticated=False,
                  definitionValidated=False, publicationAuthorized=False, executionAuthorized=False,
                  retryAuthorized=False, servingAuthorized=False)
    if pins:
        report["retainedPins"] = pin_coverage(pins, old_missing, other_missing)
    print(json.dumps(report))
    return int(different or bool(old_missing or other_missing))


if __name__ == "__main__":
    sys.exit(main())
