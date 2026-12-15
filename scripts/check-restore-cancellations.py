"""Compare recorded cancellation requests in two detached Gateway snapshots."""
import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, job_identity, open_snapshot


MAX_ROWS = 10000


def text(value):
    return (isinstance(value, str) and bool(value.strip()) and len(value) <= 1024
            and not re.search(r"[\x00-\x1f\x7f]", value))


def digest(value):
    return isinstance(value, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", value) is not None


def timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", value, re.ASCII):
        raise ValueError("invalid chronology")
    return datetime.fromisoformat(value[:-1] + "+00:00")


def read_request_pins(paths):
    if not paths:
        return set()
    if len(paths) != 1 or paths[0].is_symlink() or not paths[0].is_file():
        raise ValueError("invalid pin file")
    limit = MAX_ROWS * 73  # sha256: plus 64 hex digits and CRLF
    with paths[0].open("rb") as src:
        data = src.read(limit + 1)
    if len(data) > limit:
        raise ValueError("pin file too large")
    lines = data.decode("ascii").replace("\r\n", "\n").removesuffix("\n").split("\n")
    pins = set(lines)
    if len(lines) > MAX_ROWS or len(pins) != len(lines) or not all(digest(line) for line in lines):
        raise ValueError("invalid request pins")
    return pins


def request_digest(record):
    # The v1 export uses fixed ASCII keys, strings and one safe integer.
    raw = json.dumps(record, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(raw.encode("utf-8")).hexdigest()


def requests(path, tenant, pins=()):
    # Never start from current eligibility: revocation cannot erase an old request.
    query = """
      SELECT r.intent_id,r.job_id,r.requested_by,r.requested_at,r.delegation_audience,r.claim_body_digest,
             h.claimed_by,h.claimed_at,h.maximum_bytes_billed,h.delegation_audience,h.compiled_body_digest,
             b.delegation_audience,b.project_id,b.location,b.job_id,b.action_tag,b.receipt_id,
             i.action_digest,i.contract_id
      FROM main.bigquery_cancellation_requests r
      LEFT JOIN main.dispatch_claims h ON h.tenant_id COLLATE BINARY=r.tenant_id AND h.intent_id COLLATE BINARY=r.intent_id
      LEFT JOIN main.bigquery_job_bindings b ON b.tenant_id COLLATE BINARY=r.tenant_id AND b.intent_id COLLATE BINARY=r.intent_id
      LEFT JOIN main.execution_intents i ON i.tenant_id COLLATE BINARY=r.tenant_id AND i.id COLLATE BINARY=r.intent_id
      WHERE r.tenant_id=? COLLATE BINARY
    """
    with open_snapshot(path, "control_tenants", "bigquery_cancellation_requests", "dispatch_claims",
                       "bigquery_job_bindings", "execution_intents") as db:
        if db.execute("SELECT id FROM main.control_tenants WHERE id=? COLLATE BINARY", (tenant,)).fetchmany(2) != [(tenant,)]:
            raise ValueError("missing tenant")
        rows = db.execute(query, (tenant,)).fetchmany(MAX_ROWS + 1)
    if len(rows) > MAX_ROWS:
        raise ValueError("inventory limit")
    result = {}
    missing = set(pins)
    counts = dict(requests=0, attributedDelegatedRequests=0, unattributedDelegatedRequests=0, nonDelegatedRequests=0)
    for row in rows:
        (intent, requested_job, actor, at, audience, body, claimant, claimed_at, cap, claim_audience, claim_body,
         binding_audience, project, location, job, tag, receipt, action, contract) = row
        if (not all(text(v) for v in (intent, actor, claimant, project, location, contract))
                or not digest(action) or intent in result
                or type(cap) is not int or not 0 < cap <= 2**53 - 1
                or not re.fullmatch(r"[a-z][a-z0-9:.-]{4,127}", project, re.IGNORECASE | re.ASCII)
                or not re.fullmatch(r"[a-z0-9-]{1,64}", location, re.IGNORECASE | re.ASCII)
                or claim_audience != binding_audience):
            raise ValueError("inconsistent claim binding")
        expected_job, expected_tag = job_identity(tenant, intent, action)
        if (job != expected_job or requested_job != job or receipt != "pending_" + job
                or tag != expected_tag
                or timestamp(at) < timestamp(claimed_at)):
            raise ValueError("inconsistent request binding")
        if claim_audience is None:
            if claim_body is not None or audience is not None or body is not None:
                raise ValueError("unexpected delegated attribution")
            kind = "nonDelegatedRequests"
        else:
            if not text(claim_audience) or not digest(claim_body):
                raise ValueError("incomplete delegated claim")
            if audience is None and body is None:
                kind = "unattributedDelegatedRequests"
            elif audience == claim_audience and body == claim_body:
                kind = "attributedDelegatedRequests"
            else:
                raise ValueError("inconsistent request attribution")
        if missing and kind == "attributedDelegatedRequests":
            record = dict(
                profile="odap.gateway.local.delegated-cancellation-request.v1", scope="recorded-request-only",
                tenantId=tenant, intentId=intent, audience=audience, contractId=contract, actionDigest=action,
                job=dict(projectId=project, location=location, jobId=job, actionTag=tag, pendingReceiptId=receipt),
                claim=dict(audience=claim_audience, bodyDigest=claim_body, maximumBytesBilled=cap,
                           claimedBy=claimant, claimedAt=claimed_at),
                request=dict(jobId=requested_job, audience=audience, claimBodyDigest=body,
                             requestedBy=actor, requestedAt=at))
            missing.discard(request_digest(record))
        counts[kind] += 1
        counts["requests"] += 1
        result[intent] = row[1:]
    return result, counts, missing


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--restored", required=True, type=Path)
    parser.add_argument("--reference", required=True, type=Path)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--request-pins", type=Path, action="append", metavar="FILE",
                        help="One retained list of delegated cancellation request SHA-256 digests")
    args = parser.parse_args()
    try:
        if not text(args.tenant) or len(args.tenant) > 256:
            raise ValueError("invalid tenant")
        restored, reference = distinct_snapshots(args.restored, args.reference)
        pins = read_request_pins(args.request_pins)
        old, old_counts, old_missing = requests(restored, args.tenant, pins)
        other, other_counts, other_missing = requests(reference, args.tenant, pins)
    except (OSError, RuntimeError, ValueError, sqlite3.Error):
        print("No comparison: unusable standalone snapshots, tenant or cancellation bindings.", file=sys.stderr)
        return 2
    differences = dict(referenceOnly=len(other.keys() - old.keys()), restoredOnly=len(old.keys() - other.keys()),
                       changed=sum(old[k] != other[k] for k in old.keys() & other.keys()))
    different = any(differences.values())
    report = dict(requestComparison="different" if different else "equal", **differences,
                  restored=old_counts, reference=other_counts, scope="recorded-tenant-cancellation-requests-only",
                  issuerAuthenticated=False, cancellationConfirmed=False, retryAuthorized=False, servingAuthorized=False)
    all_present = not old_missing and not other_missing
    if pins:
        report["retainedPins"] = dict(expected=len(pins), missingFromRestored=len(old_missing),
                                      missingFromReference=len(other_missing),
                                      missingFromBoth=len(old_missing & other_missing), allPresent=all_present)
    print(json.dumps(report))
    return int(different or not all_present)


if __name__ == "__main__":
    sys.exit(main())
