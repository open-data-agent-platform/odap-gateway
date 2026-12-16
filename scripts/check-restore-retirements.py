"""Compare recorded release retirements in detached snapshots. Never restore authority."""
import argparse
from datetime import datetime
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, open_snapshot, pin_coverage, profile_digest, read_digest_pins


MAX_ROWS = 10000
RELEASE_FIELDS = {"id", "tenantId", "schemaVersion", "state", "owner", "definitionDigest", "sourceRevision"}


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


def retirements(path, tenant):
    # Read durable history, not the current-owner or current-release eligibility views.
    query = """
      SELECT d.release_id,d.reason,d.retired_by,d.retired_at,r.payload,r.created_by,r.created_at
      FROM main.dispatch_retired_releases d LEFT JOIN main.semantic_releases r
        ON r.tenant_id COLLATE BINARY=d.tenant_id AND r.id COLLATE BINARY=d.release_id
      WHERE d.tenant_id=? COLLATE BINARY
    """
    with open_snapshot(path, "control_tenants", "dispatch_retired_releases", "semantic_releases") as db:
        if db.execute("SELECT id FROM main.control_tenants WHERE id=? COLLATE BINARY", (tenant,)).fetchmany(2) != [(tenant,)]:
            raise ValueError("missing tenant")
        rows = db.execute(query, (tenant,)).fetchmany(MAX_ROWS + 1)
    if len(rows) > MAX_ROWS:
        raise ValueError("inventory limit")
    result, counts = {}, dict(retirements=0, attributedRetirements=0, legacyRetirements=0)
    for release_id, reason, actor, at, payload, creator, created in rows:
        if (not all(text(v) for v in (release_id, creator)) or release_id in result
                or not isinstance(reason, str) or not reason.strip() or len(reason) > 1024 or "\0" in reason
                or not isinstance(payload, str) or len(payload) > 65536):
            raise ValueError("invalid retirement binding")
        release = json.loads(payload, object_pairs_hook=pairs, parse_constant=invalid_constant)
        if (not isinstance(release, dict) or set(release) != RELEASE_FIELDS
                or not all(text(v) for v in release.values())
                or release["schemaVersion"] != "0.1" or release["state"] not in ("released", "deprecated", "revoked")
                or release["id"] != release_id or release["tenantId"] != tenant
                or not re.fullmatch(r"sha256:[a-f0-9]{64}", release["definitionDigest"])):
            raise ValueError("invalid release binding")
        created_at = timestamp(created)
        if actor is None and at is None:
            kind = "legacyRetirements"
        else:
            if (not text(actor, 512) or actor != release["owner"] or release["state"] != "released"
                    or timestamp(at) < created_at):
                raise ValueError("invalid retirement attribution")
            kind = "attributedRetirements"
        counts[kind] += 1
        counts["retirements"] += 1
        result[release_id] = (reason, actor, at, release, creator, created)
    return result, counts


def retirement_digests(rows):
    # The validated release carries both tenant and release ID. Preserve null
    # legacy attribution instead of substituting today's principal or clock.
    return {profile_digest(dict(profile="odap.gateway.retirement.v1", release=release,
                                releaseCreatedBy=creator, releaseCreatedAt=created,
                                reason=reason, retiredBy=actor, retiredAt=at))
            for reason, actor, at, release, creator, created in rows.values()}


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--restored", type=Path)
    mode.add_argument("--pin-snapshot", type=Path, action="append",
                      help="emit only retirement digests from one trusted, nonempty snapshot")
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--retirement-pins", type=Path, action="append", metavar="FILE",
                        help="also check separately retained retirement digests in both inputs")
    parser.add_argument("--tenant", required=True)
    args = parser.parse_args()
    if args.pin_snapshot:
        if len(args.pin_snapshot) != 1 or args.reference or args.retirement_pins:
            parser.error("pin export requires a single snapshot and no comparison options")
    elif not args.reference:
        parser.error("--restored requires --reference")
    try:
        if not text(args.tenant, 256):
            raise ValueError("invalid tenant")
        if args.pin_snapshot:
            records, _ = retirements(args.pin_snapshot[0].resolve(strict=True), args.tenant)
            if not records:
                raise ValueError("empty retirement history")
            print("\n".join(sorted(retirement_digests(records))))
            return 0
        pins = read_digest_pins(args.retirement_pins, MAX_ROWS)
        restored, reference = distinct_snapshots(args.restored, args.reference)
        old, old_counts = retirements(restored, args.tenant)
        other, other_counts = retirements(reference, args.tenant)
        old_missing = pins - retirement_digests(old) if pins else set()
        other_missing = pins - retirement_digests(other) if pins else set()
    except (OSError, RuntimeError, ValueError, RecursionError, sqlite3.Error):
        if args.pin_snapshot:
            print("No pins: require a usable snapshot with recorded tenant retirements.", file=sys.stderr)
            return 2
        print("No comparison: unusable standalone snapshots, tenant or retirement bindings.", file=sys.stderr)
        return 2
    differences = dict(referenceOnly=len(other.keys() - old.keys()), restoredOnly=len(old.keys() - other.keys()),
                       changed=sum(old[k] != other[k] for k in old.keys() & other.keys()))
    different = any(differences.values())
    report = dict(retirementComparison="different" if different else "equal", **differences,
                  restored=old_counts, reference=other_counts, scope="recorded-tenant-release-retirements-only",
                  issuerAuthenticated=False, cancellationConfirmed=False, executionAuthorized=False,
                  retryAuthorized=False, settlementAuthorized=False, servingAuthorized=False)
    if pins:
        report["retainedPins"] = pin_coverage(pins, old_missing, other_missing)
    print(json.dumps(report))
    return int(different or bool(old_missing or other_missing))


if __name__ == "__main__":
    sys.exit(main())
