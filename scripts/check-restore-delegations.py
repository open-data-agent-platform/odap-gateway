"""Compare delegation history or measure recorded human grants, without restoring authority."""
import argparse
from datetime import datetime, timedelta
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys

from restore_snapshot import distinct_snapshots, open_snapshot


MAX_ROWS = 10000
TABLES = {
    "keys": ("agent_verification_keys", "agent_id,key_id,public_hex,active", ("agent_id", "key_id")),
    "requests": ("contract_requests", "principal_id,id,release_id,requested_agent_id,action_digest,requested_at", ("principal_id", "id")),
    "grants": ("contract_human_grants", "id,requester_id,request_id,granted_by,policy_revision,project_id,location,granted_at,expires_at", ("id",)),
    "delegations": ("agent_delegations", "id,grant_id,audience,agent_id,key_id,revoked_at", ("id",)),
    "proofs": ("agent_delegation_proofs", "delegation_id,verified_at", ("delegation_id",)),
}
ADMISSION_TABLES = ("delegated_contract_issuances", "delegated_admissions", "approval_contracts",
                    "semantic_release_promotions", "semantic_candidate_revisions", "semantic_releases", "contract_lifecycle",
                    "contract_lifecycle_events", "execution_intents", "delegated_budget_policies")


def text(value, maximum=1024):
    return (isinstance(value, str) and bool(value.strip()) and len(value) <= maximum
            and not re.search(r"[\x00-\x1f\x7f]", value))


def timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", value, re.ASCII):
        raise ValueError("invalid chronology")
    return datetime.fromisoformat(value[:-1] + "+00:00")


def inventory(db, table, columns, identity, tenant):
    # Only these fixed table/column names enter SQL. Tenant values are bound exactly.
    rows = db.execute(f"SELECT {columns} FROM main.{table} WHERE tenant_id=? COLLATE BINARY",
                      (tenant,)).fetchmany(MAX_ROWS + 1)
    if len(rows) > MAX_ROWS:
        raise ValueError("inventory limit")
    result = {}
    for values in rows:
        row = dict(zip(columns.split(","), values))
        for field, value in row.items():
            if field == "active":
                if type(value) is not int or value not in (0, 1):
                    raise ValueError("invalid key state")
            elif field == "revoked_at" and value is None:
                continue
            elif not text(value):
                raise ValueError("invalid binding")
        key = tuple(row[field] for field in identity)
        if key in result:
            raise ValueError("duplicate identity")
        result[key] = row
    return result


def unique(rows, fields):
    if len({tuple(row[field] for field in fields) for row in rows.values()}) != len(rows):
        raise ValueError("duplicate reference")


def validate_history(tables):
    keys, requests, grants, delegations, proofs = (tables[name] for name in TABLES)
    unique(keys, ("public_hex",))
    unique(grants, ("requester_id", "request_id"))
    unique(delegations, ("grant_id",))
    for row in keys.values():
        if not re.fullmatch(r"04[a-f0-9]{128}", row["public_hex"]):
            raise ValueError("invalid public point encoding")
    for row in requests.values():
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", row["action_digest"]):
            raise ValueError("invalid action digest")
        timestamp(row["requested_at"])
    for row in grants.values():
        request = requests.get((row["requester_id"], row["request_id"]))
        if (not request or row["requester_id"] == row["granted_by"]
                or not re.fullmatch(r"[a-z][a-z0-9:.-]{4,127}", row["project_id"], re.IGNORECASE | re.ASCII)
                or not re.fullmatch(r"[a-z0-9-]{1,64}", row["location"], re.IGNORECASE | re.ASCII)
                or timestamp(row["granted_at"]) < timestamp(request["requested_at"])
                or timestamp(row["expires_at"]) <= timestamp(row["granted_at"])):
            raise ValueError("invalid human grant binding")
    for row in delegations.values():
        grant = grants.get((row["grant_id"],))
        if (not grant or (row["agent_id"], row["key_id"]) not in keys
                or row["agent_id"] != requests[(grant["requester_id"], grant["request_id"])]["requested_agent_id"]):
            raise ValueError("invalid delegation binding")
        if row["revoked_at"] is not None and timestamp(row["revoked_at"]) < timestamp(grant["granted_at"]):
            raise ValueError("invalid revocation chronology")
    for row in proofs.values():
        delegation = delegations.get((row["delegation_id"],))
        if not delegation:
            raise ValueError("unbound proof")
        grant = grants[(delegation["grant_id"],)]
        at = timestamp(row["verified_at"])
        if (not timestamp(grant["granted_at"]) <= at < timestamp(grant["expires_at"])
                or (delegation["revoked_at"] is not None and at > timestamp(delegation["revoked_at"]))):
            raise ValueError("invalid proof chronology")


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate field")
    return fields


def lifecycle_events(db, tenant):
    events = {}
    sequences = set()
    for contract, seq, state, actor, reason, at in db.execute("""
            SELECT contract_id,sequence,state,actor,reason,recorded_at FROM contract_lifecycle_events
            WHERE tenant_id=? COLLATE BINARY AND contract_id COLLATE BINARY IN (
              SELECT contract_id FROM delegated_contract_issuances WHERE tenant_id=? COLLATE BINARY)
            ORDER BY sequence""", (tenant, tenant)):
        rows = events.setdefault(contract, [])
        if (len(events) > MAX_ROWS or len(rows) >= 2 or type(seq) is not int or seq < 1 or seq in sequences
                or not text(actor) or not isinstance(reason, str) or not reason.strip()):
            raise ValueError("invalid lifecycle event")
        sequences.add(seq)
        rows.append((state, actor, reason, timestamp(at), seq))
    return events


def retained_revision(tenant, grant, release, raw_release, definition, digest):
    if not isinstance(raw_release, str) or not isinstance(definition, str):
        raise ValueError("missing release data")
    revision = json.loads(definition, object_pairs_hook=unique_fields)
    if (not isinstance(revision, dict) or revision.get("tenantId") != tenant or not text(revision.get("target"))
            or not text(revision.get("sourceRevision")) or not isinstance(revision.get("table"), dict)
            or revision["table"].get("project") != grant["project_id"]
            or digest != "sha256:" + hashlib.sha256(definition.encode()).hexdigest()
            or json.loads(raw_release, object_pairs_hook=unique_fields) != dict(
                schemaVersion="0.1", id=release, tenantId=tenant, definitionDigest=digest,
                owner=grant["granted_by"], sourceRevision=revision["sourceRevision"], state="released")):
        raise ValueError("invalid release binding")
    return revision


def admission_history(db, tenant, tables):
    issues = inventory(db, "delegated_contract_issuances", "delegation_id,audience,requested_by,contract_id,reservation_id",
                       ("contract_id",), tenant)
    admissions = inventory(db, "delegated_admissions", "contract_id,intent_id,audience,requested_by",
                           ("contract_id",), tenant)
    unique(issues, ("delegation_id",))
    unique(issues, ("reservation_id",))
    unique(admissions, ("intent_id",))
    events = lifecycle_events(db, tenant)
    if not admissions.keys() <= issues.keys() or events.keys() != {key[0] for key in issues}:
        raise ValueError("unbound admission or lifecycle")

    # Start from issuance, not the current eligibility view: withdrawal must not hide a past use.
    seen = set()
    for row in db.execute("""
            SELECT i.contract_id,c.release_id,c.payload,c.created_by,c.created_at,s.payload,r.definition_json,r.definition_digest,
                   l.state,l.changed_by,l.reason,e.contract_id,e.id,e.reservation_id,e.principal_id,
                   e.action_digest,e.created_at,e.budget_id,e.reserved_units
            FROM delegated_contract_issuances i
            JOIN approval_contracts c ON c.tenant_id=i.tenant_id COLLATE BINARY AND c.id=i.contract_id COLLATE BINARY
            JOIN semantic_releases s ON s.tenant_id=i.tenant_id COLLATE BINARY AND s.id=c.release_id COLLATE BINARY
            JOIN semantic_release_promotions p ON p.tenant_id=i.tenant_id COLLATE BINARY AND p.release_id=c.release_id COLLATE BINARY
            JOIN semantic_candidate_revisions r ON r.tenant_id=i.tenant_id COLLATE BINARY AND r.id=p.revision_id COLLATE BINARY
            JOIN contract_lifecycle l ON l.tenant_id=i.tenant_id COLLATE BINARY AND l.contract_id=i.contract_id COLLATE BINARY
            LEFT JOIN execution_intents e ON e.tenant_id=i.tenant_id COLLATE BINARY AND e.contract_id=i.contract_id COLLATE BINARY
            WHERE i.tenant_id=? COLLATE BINARY""", (tenant,)):
        (contract, release, payload, creator, created, raw_release, definition, digest, state, actor, reason, intent_contract,
         intent, reservation, principal, action, admitted, budget, units) = row
        key = (contract,)
        if key in seen or key not in issues or not isinstance(payload, str):
            raise ValueError("invalid contract")
        seen.add(key)
        issue = issues[key]
        delegation_key = (issue["delegation_id"],)
        if delegation_key not in tables["proofs"]:
            raise ValueError("missing proof")
        delegation = tables["delegations"][delegation_key]
        grant = tables["grants"][(delegation["grant_id"],)]
        reader = grant["requester_id"]
        request = tables["requests"][reader, grant["request_id"]]
        revision = retained_revision(tenant, grant, release, raw_release, definition, digest)
        if (release != request["release_id"]
                or issue["audience"] != delegation["audience"] or issue["requested_by"] != reader or creator != reader):
            raise ValueError("invalid issuance binding")
        expected = dict(schemaVersion="0.1", id=contract, tenantId=tenant, semanticReleaseId=release,
                        principalId=reader, agentId=delegation["agent_id"], actionDigest=request["action_digest"],
                        policyRevision=grant["policy_revision"], sourceRevision=revision["sourceRevision"],
                        target=revision["target"], actionType="data.read", authority=dict(mode="human", reference=grant["id"]),
                        reservationId=issue["reservation_id"], expiresAt=grant["expires_at"], state="authorized")
        start = timestamp(created)
        history = events[contract]
        if (json.loads(payload, object_pairs_hook=unique_fields) != expected
                or timestamp(tables["proofs"][delegation_key]["verified_at"]) > start
                or history[0][:4] != ("authorized", reader, "initial snapshot", start)
                or history[-1][:3] != (state, actor, reason) or history[-1][3] < start
                or state not in ("authorized", "revoked", "consumed")
                or len(history) != (1 if state == "authorized" else 2)):
            raise ValueError("invalid issuance history")
        issue.update(created=created, definitionDigest=digest, payloadDigest=hashlib.sha256(payload.encode()).digest())
        if (state == "consumed") != (key in admissions) or (intent_contract is not None) != (key in admissions):
            raise ValueError("missing consumption or admission")
        last_use = start
        if key in admissions:
            admission = admissions[key]
            last_use = timestamp(admitted)
            policy = db.execute("""SELECT budget_id,per_read_micro_usd FROM delegated_budget_policies
                WHERE tenant_id=? COLLATE BINARY AND target=? COLLATE BINARY AND policy_revision=? COLLATE BINARY""",
                                (tenant, revision["target"], grant["policy_revision"])).fetchmany(2)
            if (admission["audience"] != issue["audience"] or admission["requested_by"] != reader
                    or intent != admission["intent_id"] or reservation != issue["reservation_id"]
                    or principal != reader or action != request["action_digest"]
                    or history[-1][:4] != ("consumed", reader, "execution intent admitted", last_use)
                    or not text(budget) or type(units) is not int or not 0 < units <= 9007199254740991
                    or policy != [(budget, units)] or type(policy[0][1]) is not int):
                raise ValueError("invalid admission binding")
            admission.update(created=admitted, budget=budget, reserved=units)
        if (last_use >= timestamp(grant["expires_at"]) or
                (delegation["revoked_at"] is not None and last_use > timestamp(delegation["revoked_at"]))):
            raise ValueError("invalid delegated use time")
    if seen != issues.keys():
        raise ValueError("missing contract history")
    tables.update(issuances=issues, admissions=admissions, lifecycles=events)


def snapshot(path, tenant, include_admissions=False):
    required = ADMISSION_TABLES if include_admissions else ()
    with open_snapshot(path, "control_tenants", *(entry[0] for entry in TABLES.values()), *required) as db:
        if db.execute("SELECT id FROM main.control_tenants WHERE id=? COLLATE BINARY", (tenant,)).fetchmany(2) != [(tenant,)]:
            raise ValueError("missing tenant")
        tables = {name: inventory(db, *entry, tenant) for name, entry in TABLES.items()}
        validate_history(tables)
        if include_admissions:
            admission_history(db, tenant, tables)
    counts = {name: len(rows) for name, rows in tables.items()}
    counts.update(disabledKeys=sum(row["active"] == 0 for row in tables["keys"].values()),
                  revokedDelegations=sum(row["revoked_at"] is not None for row in tables["delegations"].values()))
    return tables, counts


def latency_ms(durations):
    values = sorted(durations)
    n = len(values)
    return dict(samples=n, p50=values[(n - 1) // 2], p95=values[(95 * n - 1) // 100]) if n else None


def admission_stages(history, end, hours):
    # The validated history has at most one delegation per grant and one contract per delegation.
    delegations = {d["grant_id"]: d for d in history["delegations"].values()}
    contracts = {issue["delegation_id"]: issue["contract_id"] for issue in history["issuances"].values()}
    stages = dict.fromkeys(("admitted", "contractRevoked", "delegationRevoked", "keyDisabled", "expired",
                            "noDelegation", "noProof", "noContract", "issuedUnused"), 0)
    ages, delays = [], []
    for grant in history["grants"].values():
        start = timestamp(grant["granted_at"])
        delegation = delegations.get(grant["id"])
        contract = contracts.get(delegation["id"]) if delegation else None
        if contract:
            state, _, _, at, _ = history["lifecycles"][contract][-1]
            if at > end:
                raise ValueError("contract event after capture")
            if state == "consumed":
                stages["admitted"] += 1
                delays.append((at - start) // timedelta(milliseconds=1))
                continue
            if state == "revoked":
                stages["contractRevoked"] += 1
                continue
        if delegation and delegation["revoked_at"] is not None:
            stages["delegationRevoked"] += 1
        elif delegation and not history["keys"][delegation["agent_id"], delegation["key_id"]]["active"]:
            stages["keyDisabled"] += 1
        elif timestamp(grant["expires_at"]) <= end:
            stages["expired"] += 1
        else:
            ages.append((end - start) // timedelta(milliseconds=1))
            if not delegation:
                stages["noDelegation"] += 1
            elif (delegation["id"],) not in history["proofs"]:
                stages["noProof"] += 1
            else:
                stages["issuedUnused" if contract else "noContract"] += 1
    return dict(grants=len(history["grants"]), byStage=stages, waiting=len(ages), oldestWaitMs=max(ages, default=None),
                stale=sum(age >= hours * 3600000 for age in ages), grantToAdmissionMs=latency_ms(delays))


def grant_metrics(history, as_of, hours):
    requests = {key: timestamp(row["requested_at"]) for key, row in history["requests"].items()}
    # Request IDs can repeat across principals in the same tenant.
    grants = {(row["requester_id"], row["request_id"]): timestamp(row["granted_at"])
              for row in history["grants"].values()}
    durations = ((at - requests[key]) // timedelta(milliseconds=1) for key, at in grants.items())
    waiting = requests.keys() - grants.keys()
    report = dict(scope="recorded-tenant-human-grants-only", requests=len(requests), grants=len(grants),
                  withoutGrant=len(waiting), executionAuthorized=False, pilotAcceptance=False,
                  withoutGrantShare=dict(numerator=len(waiting), denominator=len(requests)) if requests else None,
                  grantLatencyMs=latency_ms(durations))
    if as_of is not None:
        end = timestamp(as_of)
        # Expiry is a deadline, not an observed event. Do not replay a later snapshot as an earlier one.
        if (any(at > end for at in requests.values()) or any(at > end for at in grants.values())
                or any(timestamp(row["verified_at"]) > end for row in history["proofs"].values())
                or any(row["revoked_at"] and timestamp(row["revoked_at"]) > end
                       for row in history["delegations"].values())):
            raise ValueError("inconsistent capture time")
        ages = [(end - requests[key]) // timedelta(milliseconds=1) for key in waiting]
        report["backlog"] = dict(asOf=as_of, staleAfterHours=hours, oldestMs=max(ages, default=None),
                                 stale=sum(age >= hours * 3600000 for age in ages))
        if "admissions" in history:
            report["scope"] = "recorded-tenant-grants-and-admissions"
            report["admissionStages"] = admission_stages(history, end, hours)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--restored", type=Path)
    mode.add_argument("--metrics-snapshot", type=Path, help="summarize recorded requests and grant latency")
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--include-admissions", action="store_true",
                        help="also compare delegated issuance, lifecycle and admission history (0022+)")
    parser.add_argument("--admission-stages", action="store_true",
                        help="measure post-grant stages at capture time (0022+)")
    parser.add_argument("--as-of", help="snapshot capture time in UTC with milliseconds")
    parser.add_argument("--stale-after-hours", type=int, help="inclusive wait threshold in whole hours")
    args = parser.parse_args()
    if bool(args.restored) != bool(args.reference):
        parser.error("--restored and --reference must be supplied together")
    if args.include_admissions and not args.restored:
        parser.error("--include-admissions requires a snapshot comparison")
    if args.admission_stages or args.as_of is not None or args.stale_after_hours is not None:
        if not args.metrics_snapshot or not args.as_of or (args.stale_after_hours or 0) < 1:
            parser.error("backlog requires --metrics-snapshot, --as-of and positive --stale-after-hours")
    try:
        if not text(args.tenant, 256):
            raise ValueError("invalid tenant")
        if args.metrics_snapshot:
            history, _ = snapshot(args.metrics_snapshot.resolve(strict=True), args.tenant, args.admission_stages)
            print(json.dumps(grant_metrics(history, args.as_of, args.stale_after_hours)))
            return 0
        restored, reference = distinct_snapshots(args.restored, args.reference)
        old, old_counts = snapshot(restored, args.tenant, args.include_admissions)
        other, other_counts = snapshot(reference, args.tenant, args.include_admissions)
    except (OSError, RuntimeError, ValueError, sqlite3.Error):
        print("No comparison: unusable standalone snapshots, tenant or delegation bindings.", file=sys.stderr)
        return 2
    differences = {name: dict(referenceOnly=len(other[name].keys() - rows.keys()),
                              restoredOnly=len(rows.keys() - other[name].keys()),
                              changed=sum(rows[k] != other[name][k] for k in rows.keys() & other[name].keys()))
                   for name, rows in old.items()}
    different = any(value for counts in differences.values() for value in counts.values())
    scope = "recorded-tenant-delegation-and-admission-history" if args.include_admissions else "recorded-tenant-delegation-history-only"
    print(json.dumps(dict(delegationComparison="different" if different else "equal", differences=differences,
                          restored=old_counts, reference=other_counts, scope=scope,
                          issuerAuthenticated=False, signatureVerified=False, executionAuthorized=False,
                          retryAuthorized=False, servingAuthorized=False)))
    return int(different)


if __name__ == "__main__":
    sys.exit(main())
