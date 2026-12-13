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


def compare(name, paths, tenant):
    script = Path(__file__).with_name("check-restore-" + name + ".py")
    command = [sys.executable, "-B", script, "--restored", paths[0], "--reference", paths[1]]
    if name not in ("memberships", "dispatch"):
        command.append("--tenant=" + tenant)
    try:
        result = subprocess.run(command, capture_output=True, timeout=120)
        if result.returncode not in (0, 1) or result.stderr:
            return "unavailable"
        report = json.loads(result.stdout)
        if not isinstance(report, dict) or report.get(CHECKS[name]) not in ("equal", "different"):
            return "unavailable"
        state = report[CHECKS[name]]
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
    args = parser.parse_args()
    try:
        paths = distinct_snapshots(args.restored, args.reference)
        before = tuple(map(fingerprint, paths))
        checks = {name: compare(name, paths, args.tenant) for name in CHECKS}
        if before != tuple(map(fingerprint, paths)):
            raise ValueError("snapshot changed")
    except (OSError, ValueError, RuntimeError):
        print("No comparison: inputs must be distinct and stable.", file=sys.stderr)
        return 2
    complete = "unavailable" not in checks.values()
    print(json.dumps(dict(checks=checks, complete=complete, servingAuthorized=False,
                          executionAuthorized=False, retryAuthorized=False, settlementAuthorized=False)))
    return int(any(state != "equal" for state in checks.values())) if complete else 2


if __name__ == "__main__":
    sys.exit(main())
