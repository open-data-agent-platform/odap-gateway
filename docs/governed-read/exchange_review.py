"""Governed Read Profile 0.1 draft 1: historical control-exchange-review-1 projections, Python 3.11+."""

import hashlib
import json
import os
import re
import stat
import sys
from datetime import datetime

VERSION = "control-exchange-review-1"
USAGE = "Usage: exchange_review.py [--json] <projection.json> <receiver.json>"
EXIT = {"matched": 0, "conflict": 1, "insufficient": 2, "unsupported": 3}
LIMITS = {"issuerAuthenticated": False, "executionVerified": False, "authorizationGranted": False}
MAX_BYTES = 65536
PIN = re.compile(r"sha256:[0-9a-f]{64}")
# Match the control schema's ECMAScript whitespace, not Python str.strip().
TEXT = re.compile(r"[^\x09-\x0d \xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]")
UTC = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z")


def text(value):
    return isinstance(value, str) and TEXT.search(value) is not None


def timestamp(value):
    if not isinstance(value, str) or not UTC.fullmatch(value):
        return False
    # ISO year zero is a leap year but datetime starts at 0001.
    try:
        datetime.fromisoformat("0400" + value[4:] if value.startswith("0000") else value)
        return True
    except ValueError:
        return False


def fields(item, names, special):
    return (isinstance(item, dict) and item.keys() == set(names) | set(special)
            and all(text(item[name]) for name in names))


def shape(value):
    if not isinstance(value, dict) or value.keys() != {"version", "release", "contract", "receipt"}:
        return False
    release, contract, receipt = value["release"], value["contract"], value["receipt"]
    common = ("schemaVersion", "id", "tenantId")
    if not (value["version"] == VERSION
            and fields(receipt, (*common, "intentId", "reason"), ("outcome", "recordedAt", "contractId", "semanticReleaseId"))
            and receipt["schemaVersion"] == "0.1"
            and timestamp(receipt["recordedAt"])
            and receipt["outcome"] in ("pending", "denied", "succeeded", "failed", "cancelled")):
        return False
    if release is None:
        return (contract is None and receipt["outcome"] == "denied"
                and receipt["contractId"] is None and receipt["semanticReleaseId"] is None)
    if not (text(receipt["contractId"]) and text(receipt["semanticReleaseId"])
            and fields(release, (*common, "sourceRevision", "owner", "definitionDigest"), ("state",))
            and release["schemaVersion"] == "0.1" and PIN.fullmatch(release["definitionDigest"])
            and release["state"] in ("released", "deprecated", "revoked")):
        return False
    required = (*common, "semanticReleaseId", "principalId", "agentId", "actionDigest", "policyRevision",
                "sourceRevision", "target", "reservationId")
    return (fields(contract, required, ("state", "actionType", "expiresAt", "authority"))
            and contract["schemaVersion"] == "0.1" and PIN.fullmatch(contract["actionDigest"])
            and contract["actionType"] == "data.read" and timestamp(contract["expiresAt"])
            and contract["state"] in ("authorized", "consumed", "revoked")
            and fields(contract["authority"], ("reference",), ("mode",))
            and contract["authority"]["mode"] in ("human", "policy"))


def encode(item):
    # Closed shapes contain only ASCII keys, strings, and null.
    return json.dumps(item, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def digest(raw):
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def stop(decision, reason):
    return {**LIMITS, "decision": decision, "reason": reason}


def invalid_constant(_):
    raise ValueError


def _review_projection(raw, receiver):
    pin = receiver["digest"]
    if len(raw) > MAX_BYTES:
        return stop("conflict", "size")
    try:
        value = json.loads(raw.decode("utf-8"), parse_constant=invalid_constant)
    except (ValueError, RecursionError):
        return stop("conflict", "encoding")
    if digest(raw) != pin:
        return stop("conflict", "digest")
    if isinstance(value, dict):
        version = value.get("version")
        if isinstance(version, str) and version != VERSION:
            return stop("unsupported", "version")
        for name in ("release", "contract", "receipt"):
            item = value.get(name)
            if isinstance(item, dict) and isinstance(item.get("schemaVersion"), str) and item["schemaVersion"] != "0.1":
                return stop("unsupported", "version")
    if not shape(value):
        return stop("conflict", "shape")
    try:
        if encode(value) != raw:
            return stop("conflict", "bytes")
    except UnicodeEncodeError:
        return stop("conflict", "bytes")
    release, contract, receipt = value["release"], value["contract"], value["receipt"]
    if (receipt["intentId"] != receiver["intentId"]
            or any(item["tenantId"] != receiver["tenantId"] for item in (release, contract, receipt) if item is not None)):
        return stop("conflict", "scope")
    if release is not None and (
        contract["semanticReleaseId"] != release["id"] or release["sourceRevision"] != contract["sourceRevision"]
        or receipt["semanticReleaseId"] != release["id"] or receipt["contractId"] != contract["id"]
    ):
        return stop("conflict", "references")
    return {
        **LIMITS, "decision": "matched", "digest": pin, "recordedOutcome": receipt["outcome"],
        "objectDigests": {key: None if value[key] is None else digest(encode(value[key]))
                          for key in ("release", "contract", "receipt")},
    }


def read_file(path, limit):
    def nonblocking(name, flags):
        return os.open(name, flags | getattr(os, "O_NONBLOCK", 0))

    with open(path, "rb", opener=nonblocking) as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError
        return stream.read(limit + 1)


def unique_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def check_files(projection_path, receiver_path):
    try:
        config = read_file(receiver_path, MAX_BYTES)
        if len(config) > MAX_BYTES:
            raise ValueError
        receiver = json.loads(config.decode("utf-8"), object_pairs_hook=unique_fields, parse_constant=invalid_constant)
        if not isinstance(receiver, dict) or receiver.keys() - {"tenantId", "intentId", "digest"}:
            raise ValueError
    except (OSError, ValueError, RecursionError):
        return stop("insufficient", "receiver")
    if not all(text(receiver.get(key)) for key in ("tenantId", "intentId")):
        return stop("insufficient", "scope")
    pin = receiver.get("digest")
    if not isinstance(pin, str) or not PIN.fullmatch(pin):
        return stop("insufficient", "pin")
    try:
        raw = read_file(projection_path, MAX_BYTES)
    except (OSError, ValueError):
        return stop("insufficient", "projection")
    return _review_projection(raw, receiver)


def main(args):
    if args == ["--help"]:
        print(USAGE)
        return 0
    machine = args[:1] == ["--json"]
    if machine:
        args = args[1:]
    if len(args) != 2:
        print(USAGE, file=sys.stderr)
        return 2
    report = check_files(*args)
    if machine:
        print(json.dumps(report, separators=(",", ":")))
    else:
        detail = ("recorded outcome: " + report["recordedOutcome"]
                  if report["decision"] == "matched" else report["reason"])
        print("Historical projection: " + report["decision"] + " (" + detail + ").")
        print("No authorization granted. Issuer, execution, costs and complete history not verified.")
    return EXIT[report["decision"]]


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
