"""Offline Gateway auxiliary cost snapshots v1. Python 3.11+, stdlib only."""

import hashlib
import json
import os
import re
import stat
import sys
from datetime import datetime

USAGE = (
    "Usage: verify-auxiliary-cost-evidence.py [--explain] <bundle.json> <tenant> <intent> "
    "<expected.sha256> [--previous <previous.json> <previous.sha256>]"
)
PROFILE = "odap.gateway.local.auxiliary-costs.v1"
SCOPE = "recorded-auxiliary-components-only"
DIGEST = r"sha256:[a-f0-9]{64}"
# Match ECMAScript trim and UTF-16 string limits, including non-BMP characters.
SPACE = "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


class Rejected(ValueError):
    """Only fixed diagnostics may reach stderr."""


def read_file(path: str, limit: int) -> bytes:
    def nonblocking(name, flags):
        return os.open(name, flags | getattr(os, "O_NONBLOCK", 0))

    with open(path, "rb", opener=nonblocking) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError
        value = stream.read(limit + 1)
        if len(value) != info.st_size:
            raise ValueError
        return value


def fields(value: object, names: str) -> None:
    if not isinstance(value, dict) or value.keys() != set(names.split()):
        raise ValueError


def text(value: str) -> None:
    if (not isinstance(value, str) or not value.strip(SPACE) or re.search(r"[\x00-\x1f\x7f]", value)
            or len(value.encode("utf-16-le", "surrogatepass")) > 2048):
        raise ValueError


def reference(value: str, limit: int) -> None:
    if not re.fullmatch(r"[A-Za-z0-9:._/-]+", value) or len(value) > limit:
        raise ValueError


def natural(value: int, minimum: int) -> None:
    if type(value) is not int or not minimum <= value < 2**53:
        raise ValueError


def timestamp(value: str) -> None:
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z", value):
        raise ValueError
    # Validate year zero using another leap year; compare the original UTC strings.
    datetime.fromisoformat("0400" + value[4:] if value.startswith("0000") else value)


def canonical(value: dict) -> bytes:
    # The closed profile uses only ASCII keys, strings and safe integers.
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8", "backslashreplace")


def snapshot(path: str, pin_path: str, tenant: str, intent_id: str) -> tuple[dict, dict]:
    pin = read_file(pin_path, 128).decode("utf-8")
    if not re.fullmatch(DIGEST + r"(?:\r?\n)?", pin):
        raise Rejected("Invalid pin")
    raw = read_file(path, 4 * 1024 * 1024)
    data = json.loads(raw.decode("utf-8"))
    fields(data, "profile scope intent components")
    components = data["components"]
    if (data["profile"] != PROFILE or data["scope"] != SCOPE
            or not isinstance(components, list) or len(components) > 1024):
        raise ValueError
    intent = data["intent"]
    fields(intent, "tenantId intentId contractId budgetId principalId reservationId actionDigest")
    for key, value in intent.items():
        if key != "actionDigest":
            text(value)
    if not re.fullmatch(DIGEST, intent["actionDigest"]):
        raise ValueError
    if intent["tenantId"] != tenant or intent["intentId"] != intent_id:
        raise Rejected("Evidence scope mismatch")

    sequences: set[int] = set()
    operations: set[str] = set()
    bills: set[str] = set()

    def audit(records: list, component: str, kind: str, actor: str, at: str) -> int:
        if not isinstance(records, list) or len(records) != 1:
            raise ValueError
        event = records[0]
        fields(event, "sequence tenantId objectId kind actor recordedAt")
        seq = event["sequence"]
        natural(seq, 1)
        if (seq in sequences or event["tenantId"] != tenant or event["objectId"] != component
                or event["kind"] != kind or event["actor"] != actor or event["recordedAt"] != at):
            raise ValueError
        sequences.add(seq)
        return seq

    prior = ""
    actual = pending = 0
    for c in components:
        fields(c, "id kind operationRef operationDigest upperBoundMicroUsd reservedBy reservedAt "
                  "reservationEvents settlement settlementEvents")
        reference(c["id"], 128)
        reference(c["operationRef"], 256)
        if (c["id"] <= prior or c["kind"] not in ("model", "tool") or c["operationRef"] in operations
                or not re.fullmatch(DIGEST, c["operationDigest"])):
            raise ValueError
        prior = c["id"]
        operations.add(c["operationRef"])
        natural(c["upperBoundMicroUsd"], 1)
        text(c["reservedBy"])
        timestamp(c["reservedAt"])
        seq = audit(c["reservationEvents"], c["id"], "auxiliary_cost_reserved", c["reservedBy"], c["reservedAt"])
        bill = c["settlement"]
        if bill is None:
            if c["settlementEvents"] != []:
                raise ValueError
            pending += c["upperBoundMicroUsd"]
            continue
        fields(bill, "operationRef billingRef actualMicroUsd actor recordedAt")
        reference(bill["billingRef"], 256)
        natural(bill["actualMicroUsd"], 0)
        text(bill["actor"])
        timestamp(bill["recordedAt"])
        if (bill["billingRef"] in bills or bill["operationRef"] != c["operationRef"]
                or bill["recordedAt"] < c["reservedAt"]):
            raise ValueError
        if audit(c["settlementEvents"], c["id"], "auxiliary_cost_settled", bill["actor"], bill["recordedAt"]) <= seq:
            raise ValueError
        bills.add(bill["billingRef"])
        actual += bill["actualMicroUsd"]

    if canonical(data) != raw:
        raise ValueError
    digest = "sha256:" + hashlib.sha256(raw).hexdigest()
    if digest != pin.rstrip("\r\n"):
        raise Rejected("Evidence checksum mismatch")
    return data, {
        "consistent": True, "issuerAuthenticated": False, "completeWorkflowCost": False, "scope": SCOPE,
        "digest": digest, "recordedComponents": len(components), "settledComponents": len(bills),
        "pendingComponents": len(components) - len(bills), "allRecordedComponentsSettled": len(bills) == len(components),
        "settledActualMicroUsd": str(actual), "pendingReservedMicroUsd": str(pending),
    }


def history(previous: dict, current: dict) -> dict:
    old = {c["id"]: c for c in previous["components"]}
    cutoff = [e for c in old.values() for e in c["reservationEvents"] + c["settlementEvents"]]
    last = max((e["sequence"] for e in cutoff), default=0)
    latest = max((e["recordedAt"] for e in cutoff), default="")
    retained = []
    late = late_actual = added = settled = added_actual = 0
    for c in current["components"]:
        before = old.get(c["id"])
        if before is None:
            events = c["reservationEvents"] + c["settlementEvents"]
            added += 1
            if c["settlement"] is not None:
                settled += 1
                added_actual += c["settlement"]["actualMicroUsd"]
        elif before["settlement"] is None and c["settlement"] is not None:
            events = c["settlementEvents"]
            late += 1
            late_actual += c["settlement"]["actualMicroUsd"]
            retained.append(dict(c, settlement=None, settlementEvents=[]))
        else:
            retained.append(c)
            continue
        if any(e["sequence"] <= last or e["recordedAt"] < latest for e in events):
            raise Rejected("Evidence history mismatch")

    # Removing just the new components and late bills must restore the pinned snapshot.
    if canonical(dict(current, components=retained)) != canonical(previous):
        raise Rejected("Evidence history mismatch")
    return {
        "history": "extended" if added or late else "unchanged",
        "lateSettlements": {"components": late, "actualMicroUsd": str(late_actual)},
        "addedComponents": {"recorded": added, "settled": settled, "settledActualMicroUsd": str(added_actual)},
    }


def explain(r: dict) -> None:
    print("ODAP evidence consistency check", file=sys.stderr)
    print("Format, evidence checksums, supplied scope and record links match.", file=sys.stderr)
    print("Auxiliary costs. Timing: recorded settlements checked against reservations.", file=sys.stderr)
    print(f"Components: {r['settledComponents']} settled, {r['pendingComponents']} pending.", file=sys.stderr)
    print(f"Costs: {r['settledActualMicroUsd']} micro-USD settled; {r['pendingReservedMicroUsd']} micro-USD "
          "reserved for pending components. Not the full workflow cost.", file=sys.stderr)
    if "history" in r:
        print(f"History: {r['history']}.", file=sys.stderr)
    print("Issuer not authenticated. No independent provider check or current authorization.", file=sys.stderr)


def main(args: list[str]) -> int:
    verbose = args[:1] == ["--explain"]
    if verbose:
        args = args[1:]
    if args == ["--help"]:
        print(USAGE)
        return 0
    if (len(args) != 4 and not (len(args) == 7 and args[4] == "--previous")) or not all(a.strip(SPACE) for a in args):
        print(USAGE, file=sys.stderr)
        return 2
    path, tenant, intent, pin = args[:4]
    try:
        data, report = snapshot(path, pin, tenant, intent)
        if len(args) == 7:
            old, before = snapshot(args[5], args[6], tenant, intent)
            report.update(previousDigest=before["digest"], **history(old, data))
    except Rejected as error:
        print(error, file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        print("Unreadable or invalid evidence input", file=sys.stderr)
        return 1
    if verbose:
        explain(report)
    print(json.dumps(report, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
