"""Offline Gateway PostgreSQL missing-release evidence v1. Python 3.11+, stdlib only."""

import hashlib
import json
import os
import re
import stat
import sys
from datetime import datetime

USAGE = (
    "Usage: verify-postgresql-denial.py [--explain] <bundle.json> <tenant> <attempt> <expected.sha256>\n"
    "   or: verify-postgresql-denial.py [--explain] --compare-responses "
    "<rest.json> <mcp.json> <rpc-id-json> <tenant> <attempt> <expected.sha256>"
)
MAX_BYTES = 16384
PROFILE = "odap.gateway.local.postgresql-denial-evidence.v1"
ATTEMPT = r"pg-missing-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
DIGEST = r"sha256:[a-f0-9]{64}"
# Gateway uses ECMAScript trim(), not Python's broader default whitespace set.
SPACE = "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


class Rejected(ValueError):
    """Only fixed, non-sensitive diagnostics may be sent to stderr."""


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


def identity(value: object) -> bool:
    return (
        isinstance(value, str) and bool(value) and value.strip(SPACE) == value
        and not re.search(r"[\x00-\x1f\x7f]", value)
        and len(value.encode("utf-16-le", "surrogatepass")) <= 2048
    )


def check_timestamp(value: str) -> None:
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z", value):
        raise ValueError
    # ECMAScript year 0000 has the same leap-year rules as 0400.
    datetime.fromisoformat("0400" + value[4:] if value.startswith("0000") else value)


def compact(text: str) -> object:
    # Round-trip the compact wire form, not a sorted canonical export. This
    # rejects duplicate keys and escape variants before comparing the payloads.
    value = json.loads(text)
    rendered = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    if rendered.encode("utf-8", "backslashreplace") != text.encode("utf-8"):
        raise ValueError
    return value


def fields(value: object, *keys: str) -> dict:
    if not isinstance(value, dict) or value.keys() != set(keys):
        raise ValueError
    return value


def response(path: str, limit: int) -> object:
    text = read_file(path, limit).decode("utf-8")
    return compact(text.removesuffix("\r\n") if text.endswith("\r\n") else text.removesuffix("\n"))


def matching_export(rest: str, mcp: str, rpc_id: str, pin: str) -> bytes:
    expected = compact(rpc_id)
    if not ((type(expected) is int and abs(expected) < 2**53)
            or (isinstance(expected, str) and expected.strip(SPACE))):
        raise ValueError

    # REST embeds the export as JSON text; MCP wraps that text one more time.
    limit = 2 * MAX_BYTES + 4096
    body = fields(response(rest, limit), "ok", "result")
    rpc = fields(response(mcp, 2 * limit + 4096), "jsonrpc", "id", "result")
    if (body["ok"] is not True or rpc["jsonrpc"] != "2.0"
            or type(rpc["id"]) is not type(expected) or rpc["id"] != expected):
        raise ValueError
    result = fields(rpc["result"], "isError", "content")
    blocks = result["content"]
    if result["isError"] is not False or not isinstance(blocks, list) or len(blocks) != 1:
        raise ValueError
    block = fields(blocks[0], "type", "text")
    if block["type"] != "text" or not isinstance(block["text"], str):
        raise ValueError
    left = fields(body["result"], "json", "digest")
    right = fields(compact(block["text"]), "json", "digest")
    if not isinstance(left["json"], str) or not isinstance(left["digest"], str) or left != right:
        raise ValueError
    if left["digest"] != pin:
        raise Rejected("Evidence checksum mismatch")
    return left["json"].encode("utf-8")


def verify(raw: bytes, tenant: str, attempt: str, pin: str) -> dict:
    if len(raw) > MAX_BYTES:
        raise ValueError
    data = json.loads(raw.decode("utf-8"))
    if not identity(tenant) or not re.fullmatch(ATTEMPT, attempt) or (
        data["tenantId"] != tenant or data["attemptId"] != attempt
    ):
        raise Rejected("Evidence scope mismatch")

    denial = data["denial"]
    principal, recorded = denial["principalId"], denial["recordedAt"]
    release, action = denial["requestedRelease"], denial["actionDigest"]
    if not identity(principal) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9:._-]{0,127}", release):
        raise ValueError
    if not re.fullmatch(DIGEST, action):
        raise ValueError
    check_timestamp(recorded)

    # Reconstruct the entire closed profile, including all four time references.
    # Its keys are fixed ASCII and its only leaf types are strings and null.
    expected = {
        "profile": PROFILE, "tenantId": tenant, "attemptId": attempt,
        "denial": {
            "principalId": principal, "agentId": "postgresql-session",
            "requestedRelease": release, "actionDigest": action, "recordedAt": recorded,
        },
        "receipt": {
            "schemaVersion": "0.1", "id": "denied_preapproval_" + attempt,
            "tenantId": tenant, "intentId": attempt, "contractId": None,
            "semanticReleaseId": None, "outcome": "denied", "recordedAt": recorded,
            "reason": "Requested semantic release not found in tenant; no approval issued",
        },
        "receiptCreatedAt": recorded,
        "creationEvent": {"actor": principal, "recordedAt": recorded},
    }
    # Like JSON.stringify, escape lone surrogates but preserve other Unicode.
    canonical = json.dumps(expected, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    if canonical.encode("utf-8", "backslashreplace") != raw:
        raise ValueError
    digest = "sha256:" + hashlib.sha256(raw).hexdigest()
    if digest != pin:
        raise Rejected("Evidence checksum mismatch")
    return {
        "consistent": True, "recordedDecision": "denied", "digest": digest,
        "issuerAuthenticated": False, "executionVerified": False,
        "actionValuesVerified": False, "authorizationGranted": False,
    }


def main(args: list[str]) -> int:
    explain = args[:1] == ["--explain"]
    if explain:
        args = args[1:]
    if args == ["--help"]:
        print(USAGE)
        return 0
    paired = args[:1] == ["--compare-responses"]
    if len(args) != (7 if paired else 4) or not all(arg.strip(SPACE) for arg in args):
        print(USAGE, file=sys.stderr)
        return 2
    tenant, attempt, pin_path = args[-3:]
    try:
        pin = read_file(pin_path, 128).decode("utf-8")
        if not re.fullmatch(DIGEST + r"(?:\r?\n)?", pin):
            raise Rejected("Invalid pin")
        pin = pin.rstrip("\r\n")
        raw = matching_export(args[1], args[2], args[3], pin) if paired else read_file(args[0], MAX_BYTES)
        report = verify(raw, tenant, attempt, pin)
        if paired:
            report.update(matchingExportBytes=True, transportAuthenticated=False)
    except Rejected as error:
        print(error, file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        print("Unreadable or invalid evidence input", file=sys.stderr)
        return 1
    if explain:
        print("ODAP evidence consistency check", file=sys.stderr)
        print("Format, evidence checksums, supplied scope and record links match.", file=sys.stderr)
        print("PostgreSQL: missing release; denial recorded, no approval issued.", file=sys.stderr)
        print("Timing: denial and receipt creation times agree. Non-execution not proven.", file=sys.stderr)
        if paired:
            print("REST and MCP export bytes match. Transport not authenticated.", file=sys.stderr)
        print("Issuer not authenticated. No independent provider check or current authorization.", file=sys.stderr)
    print(json.dumps(report, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
