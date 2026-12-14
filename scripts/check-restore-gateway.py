"""Summarize detached Gateway comparisons. Never authorize serving or execution."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys

from restore_snapshot import distinct_snapshots


CHECKS = {
    "memberships": "membershipComparison",
    "dispatch": "claimComparison",
    "stops": "stopComparison",
    "costs": "costComparison",
    "delegations": "delegationComparison",
    "retirements": "retirementComparison",
    "withdrawals": "withdrawalComparison",
    "cancellations": "requestComparison",
    "corrections": "correctionComparison",
    "denials": "denialComparison",
    "objects": "objectComparison",
    "reviews": "reviewComparison",
}


def fingerprint(path):
    if not path.is_file():
        raise ValueError("snapshot required")
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.digest()


def compare(name, paths, tenant, result_key):
    script = Path(__file__).with_name("check-restore-" + name + ".py")
    command = [sys.executable, "-B", script, "--restored", paths[0], "--reference", paths[1]]
    if name not in ("memberships", "dispatch"):
        command.append("--tenant=" + tenant)
    if name == "postgresql":
        command.extend(["--include-catalog", "--include-receipts"])
    if name == "delegations":
        command.append("--include-admissions")
    try:
        result = subprocess.run(command, capture_output=True, timeout=120)
        if result.returncode not in (0, 1) or result.stderr:
            return "unavailable"
        report = json.loads(result.stdout)
        if not isinstance(report, dict) or report.get(result_key) not in ("equal", "different"):
            return "unavailable"
        if name == "delegations" and report.get("scope") != "recorded-tenant-delegation-and-admission-history":
            return "unavailable"
        if name == "postgresql" and report.get("scope") != (
                "postgresql-attempt-accounting-and-controls-and-catalog-and-requests-and-receipts"):
            return "unavailable"
        state = report[result_key]
        # Equal snapshots can still share an accounting inconsistency.
        if name == "costs":
            if type(report.get("countersConsistent")) is not bool:
                return "unavailable"
            if not report["countersConsistent"]:
                state = "inconsistent"
        return state if result.returncode == int(state != "equal") else "unavailable"
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return "unavailable"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restored", required=True, type=Path)
    parser.add_argument("--reference", required=True, type=Path)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--include-postgresql", action="store_true",
                        help="include tenant PostgreSQL accounting, controls, catalog, requests and receipts (0039+)")
    parser.add_argument("--include-audit", action="store_true",
                        help="include tenant outbox events and consumer checkpoints, not delivery sinks")
    args = parser.parse_args()
    try:
        paths = distinct_snapshots(args.restored, args.reference)
        before = tuple(map(fingerprint, paths))
        selected = CHECKS.copy()
        if args.include_audit:
            selected["audit"] = "auditComparison"
        if args.include_postgresql:
            selected["postgresql"] = "comparison"
        checks = {name: compare(name, paths, args.tenant, key) for name, key in selected.items()}
        if before != tuple(map(fingerprint, paths)):
            raise ValueError("snapshot changed")
    except (OSError, ValueError, RuntimeError):
        print("No comparison: inputs must be distinct and stable.", file=sys.stderr)
        return 2
    complete = "unavailable" not in checks.values()
    print(json.dumps(dict(checks=checks, complete=complete, servingAuthorized=False,
                          delegationAdmissionsCompared=checks["delegations"] != "unavailable",
                          executionAuthorized=False, retryAuthorized=False, settlementAuthorized=False)))
    return int(any(state != "equal" for state in checks.values())) if complete else 2


if __name__ == "__main__":
    sys.exit(main())
