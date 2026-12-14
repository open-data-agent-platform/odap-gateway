"""Compare claimed jobs in two detached Gateway databases. Not a dispatch or retry gate."""
import argparse
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, job_identity, open_snapshot


def positive_units(value):
    return type(value) is int and 0 < value <= 2**53 - 1


def claims(path):
    # Start from claims, not a live eligibility view: revocation cannot erase a historical handoff.
    query = """
      SELECT h.tenant_id,h.intent_id,h.claimed_by,h.claimed_at,h.maximum_bytes_billed,
             h.delegation_audience,h.compiled_body_digest,b.delegation_audience,
             b.project_id,b.location,b.job_id,b.action_tag,b.receipt_id,i.action_digest,i.contract_id,
             b.prepared_reserved_units,b.prepared_rate,b.prepared_byte_limit,i.reserved_units,i.principal_id,
             a.intent_id,a.audience,a.contract_id,a.requested_by
      FROM main.dispatch_claims h
      LEFT JOIN main.bigquery_job_bindings b ON b.tenant_id COLLATE BINARY=h.tenant_id AND b.intent_id COLLATE BINARY=h.intent_id
      LEFT JOIN main.execution_intents i ON i.tenant_id COLLATE BINARY=h.tenant_id AND i.id COLLATE BINARY=h.intent_id
      LEFT JOIN main.delegated_admissions a ON a.tenant_id COLLATE BINARY=h.tenant_id AND a.intent_id COLLATE BINARY=h.intent_id
    """
    result = {}
    with open_snapshot(path, "dispatch_claims", "bigquery_job_bindings", "execution_intents", "delegated_admissions") as db:
        for row in db.execute(query):
            (tenant, intent, actor, at, cap, audience, digest, binding_audience, project, loc, job, tag, receipt,
             action, contract, units, rate, limit, reserved, principal, admitted, scope, issued, requester) = row
            key = tenant, intent
            if (not all(isinstance(s, str) and s.strip() for s in
                        (tenant, intent, actor, at, project, loc, action, contract, principal))
                    or not re.fullmatch(r"sha256:[0-9a-f]{64}", action)
                    or (job, tag) != job_identity(tenant, intent, action)
                    or receipt != "pending_" + job or key in result
                    or (cap is not None and not positive_units(cap))
                    or audience != binding_audience):
                raise ValueError("inconsistent claim binding")
            if audience is None:
                if any(v is not None for v in (digest, units, rate, limit, admitted)):
                    raise ValueError("unexpected delegated terms")
            elif (not isinstance(audience, str) or not audience.strip() or cap is None
                  or (admitted, scope, issued, requester) != (intent, audience, contract, principal)
                  or not all(map(positive_units, (units, rate, limit, reserved))) or units != reserved
                  or not isinstance(digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest)):
                raise ValueError("incomplete delegated claim")
            # Use only the retained preparation, not a current policy or a view from the snapshot.
            elif cap != min(limit, (units << 40) // rate):
                raise ValueError("inconsistent delegated byte ceiling")
            result[key] = row[2:]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restored", required=True, type=Path)
    parser.add_argument("--reference", required=True, type=Path)
    args = parser.parse_args()
    try:
        restored, reference = distinct_snapshots(args.restored, args.reference)
        old, other = claims(restored), claims(reference)
    except (OSError, RuntimeError, ValueError, sqlite3.Error):
        print("No comparison: expected two distinct standalone snapshots with readable claim bindings.", file=sys.stderr)
        return 2
    counts = {"referenceOnly": len(other.keys() - old.keys()), "restoredOnly": len(old.keys() - other.keys()),
              "changed": sum(old[k] != other[k] for k in old.keys() & other.keys())}
    different = any(counts.values())
    print(json.dumps({"claimComparison": "different" if different else "equal", **counts,
                      "warehouseSubmission": "not_verified", "retryAuthorized": False}))
    return 1 if different else 0


if __name__ == "__main__":
    sys.exit(main())
