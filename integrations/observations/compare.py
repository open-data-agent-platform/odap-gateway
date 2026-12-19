"""Compare two independently pinned observation series against one registered mapping."""

import argparse
import json
import re
import sys
from hashlib import sha256
from io import BytesIO
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from integrations.snowflake import reconcile as snowflake
from integrations.trino import observe as trino

SIDES = ("snowflake", "trino")
COMMON = ("succeeded", "failed")
ACTION_MAPPING = "paired-observations-actions-1"


def report(status, **details):
    return dict(status=status, sourceVerified=False, executionVerified=False,
                authorizationGranted=False, sameWorkloadVerified=False, **details)


def read_mapping(path, pin):
    data = trino.load(path, pin)
    if data is None:
        return None
    trino.exact(data, "format", "tenantId", "accountId", "clusterId", "cases")
    trino.require(data["format"] in ("paired-observations-1", ACTION_MAPPING))
    trino.require(all(trino.alias(data[key]) for key in ("tenantId", "accountId", "clusterId")))
    cases = data["cases"]
    trino.require(isinstance(cases, list) and cases)
    for case in cases:
        if data["format"] == ACTION_MAPPING:
            trino.exact(case, *SIDES, "expected", "actionDigest")
            action_pin = case["actionDigest"]
            trino.require(isinstance(action_pin, str) and re.fullmatch("sha256:[0-9a-f]{64}", action_pin))
        else:
            trino.exact(case, *SIDES, "expected")
        trino.require(case["expected"] in COMMON)
        snowflake.validate(case["snowflake"], snowflake.REQUEST)
        binding = case["trino"]
        trino.exact(binding, "intentId", "traceToken", "user")
        trino.require(all(trino.alias(x) for x in binding.values()))
    return data


def correlate(side, files, pins):
    count, prior, current = pins
    trino.require(2 <= len(files) <= trino.MAX_BATCHES + 1)
    receiver, first, *extras = files
    # The readers re-check these exact bytes against the local digests, then
    # verify both independently supplied series pins. Never trust a saved report.
    raw = trino._read(receiver, trino.LIMIT)
    left = sha256(raw).hexdigest()
    right = sha256(trino._read(first, trino.LIMIT)).hexdigest()
    retained = [(count, prior)]
    if side == "snowflake":
        args = argparse.Namespace(requests=receiver, requests_sha256=left, observations=first,
                                  observations_sha256=right, supplement=extras, series_sha256=current)
        result = snowflake.reconcile_files(args, retain_series=retained)
    else:
        result = trino.observe_files(receiver, left, first, right, extras, current, retain_series=retained)
    return trino._decode(raw), result


def coverage(states):
    total = len(states)
    seen, new = states.count("retained"), states.count("new")
    return {
        "retained": [seen, total],
        "current": [seen + new, total],
        "recovered": [new, total - seen] if seen < total else None,
    }


def side_result(side, mapping, files, pins):
    receiver, result = correlate(side, files, pins)
    if result["status"] not in ("matched", "insufficient"):
        return {"status": result["status"], "reason": "series"}
    sf = side == "snowflake"
    for key in snowflake.SCOPE if sf else trino.SCOPE:
        if receiver[key] != mapping[key]:
            return {"status": "conflict", "reason": "scope"}

    rows = receiver["requests" if sf else "attempts"]
    by_intent = {row["intentId"]: i for i, row in enumerate(rows)}
    continuity = result["seriesContinuity"]
    retained = set(continuity["retainedMatches"])
    states = []
    for case in mapping["cases"]:
        binding = case[side]
        i = by_intent.pop(binding["intentId"], None)
        if i is None or any(rows[i][key] != value for key, value in binding.items()):
            return {"status": "conflict", "reason": "binding"}
        row = result["results"][i]
        outcome = row.get("recordedOutcome")
        if sf:
            outcome = {"success": "succeeded", "fail": "failed"}.get(outcome, outcome)
        if outcome in COMMON and outcome != case["expected"]:
            return {"status": "conflict", "reason": "outcome"}
        if outcome is not None and outcome not in COMMON:
            states.append("unsupported")
        elif row["status"] != "matched":
            states.append("pending")
        else:
            states.append("retained" if i in retained else "new")
    if by_intent:
        return {"status": "conflict", "reason": "binding"}
    summary = {
        "previousStatus": continuity["previousStatus"], "currentStatus": result["status"],
        "retainedBatches": continuity["retainedBatches"], "appendedBatches": continuity["appendedBatches"],
        "coverage": coverage(states),
    }
    return {"status": result["status"], "states": states, "summary": summary}


def validate_action(raw):
    # A narrow metric-read subset. ASCII keys make Python's sort order
    # identical to canonicalControlJson; never hash a re-serialized action.
    action = trino._decode(raw)
    trino.exact(action, "profile", "target", "metricId", "parameters")
    trino.require(action["profile"] == "odap.metric-read.v1")
    trino.require(trino.alias(action["metricId"]) and trino.alias(action["target"]))
    params = action["parameters"]
    trino.require(isinstance(params, dict) and len(params) <= 16)
    for key, value in params.items():
        trino.require(re.fullmatch("[A-Za-z_][A-Za-z0-9_]{0,62}", key))
        trino.require(type(value) is bool or (type(value) is int and abs(value) < 2**53) or trino.alias(value))
    trino.require(raw == json.dumps(action, sort_keys=True, separators=(",", ":")).encode("ascii"))


def check_actions(side, mapping, digest, journal):
    if not journal or journal[0][1] == "-":
        return report("insufficient", platform=side, reason="missing_actions")
    path, pin = journal[0]
    trino.require(re.fullmatch("[0-9a-f]{64}", pin))
    raw = trino._read(path, trino.LIMIT)
    if sha256(raw).hexdigest() != pin:
        return report("conflict", platform=side, reason="action_pin")

    # Both receiver rosters have already been checked against the mapping.
    # A capture can satisfy one intent only, regardless of journal order.
    pending = {case[side]["intentId"]: case for case in mapping["cases"]}
    for line in BytesIO(raw):
        trino.require(line.endswith(b"\n") and len(line) <= 65536)
        row = trino._decode(line)
        trino.exact(row, "mappingSha256", "binding", "actionUtf8")
        if row["mappingSha256"] != digest:
            return report("conflict", platform=side, reason="action_mapping")
        binding = row["binding"]
        trino.require(isinstance(binding, dict) and isinstance(binding.get("intentId"), str))
        case = pending.pop(binding["intentId"], None)
        if case is None:
            return report("conflict", platform=side, reason="action_roster")
        if binding != case[side]:
            return report("conflict", platform=side, reason="action_binding")
        trino.require(isinstance(row["actionUtf8"], str))
        action = row["actionUtf8"].encode("utf-8")
        if "sha256:" + sha256(action).hexdigest() != case["actionDigest"]:
            return report("conflict", platform=side, reason="action_digest")
        validate_action(action)
    if pending:
        return report("insufficient", platform=side, reason="missing_actions")
    return None


def check_journals(args, mapping, digest):
    errors = []
    for side in SIDES:
        try:
            error = check_actions(side, mapping, digest, getattr(args, side + "_actions"))
        except FileNotFoundError:
            error = report("insufficient", platform=side, reason="missing_actions")
        except (OSError, ValueError, RecursionError):
            error = report("unsupported", platform=side, reason="action_input")
        if error:
            errors.append(error)
    # A missing journal cannot excuse a contradiction on the other side.
    priority = ("conflict", "unsupported", "insufficient")
    return min(errors, key=lambda item: priority.index(item["status"]), default=None)


def compare(args):
    for field in vars(args).values():
        trino.require(field is None or len(field) == 1)
    path, digest = args.mapping[0]
    pins = [digest, *args.snowflake_pins[0][1:], *args.trino_pins[0][1:]]
    if "-" in pins:
        return report("insufficient", reason="missing_pin")
    trino.require(all(re.fullmatch("[0-9a-f]{64}", value) for value in pins))
    mapping = read_mapping(path, digest)
    if mapping is None:
        return report("conflict", reason="mapping_pin")
    with_actions = mapping["format"] == ACTION_MAPPING
    if not with_actions and (args.snowflake_actions or args.trino_actions):
        return report("unsupported", reason="action_mapping_required")

    # Never downgrade a conflict just because the other reader failed.
    sides = {}
    for side in SIDES:
        try:
            sides[side] = side_result(side, mapping, getattr(args, side)[0], getattr(args, side + "_pins")[0])
        except (OSError, ValueError, RecursionError):
            sides[side] = {"status": "unsupported", "reason": "input"}
    for status in ("conflict", "unsupported"):
        for side, result in sides.items():
            if result["status"] == status:
                return report(status, platform=side, reason=result["reason"])

    if with_actions:
        error = check_journals(args, mapping, digest)
        if error:
            return error

    cases = []
    for index in range(len(mapping["cases"])):
        pair = {side: value["states"][index] for side, value in sides.items()}
        state = next(s for s in ("unsupported", "pending", "new", "retained") if s in pair.values())
        cases.append(dict(index=index, status=state, **pair))
    states = [case["status"] for case in cases]
    status = "matched"
    if "unsupported" in states:
        status = "unsupported"
    elif "pending" in states or any(v["status"] == "insufficient" for v in sides.values()):
        status = "insufficient"
    result = report(status, coverage=coverage(states), cases=cases,
                    platforms={key: value["summary"] for key, value in sides.items()})
    if with_actions:
        result["clientActionsMatched"] = {side: len(cases) for side in SIDES}
    return result


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse's default diagnostics may echo private input filenames.
        raise ValueError("arguments")


def main():
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--mapping", nargs=2, metavar=("FILE", "SHA256"), action="append", required=True)
    for side in SIDES:
        parser.add_argument("--" + side, nargs="+", metavar="FILE", action="append", required=True,
                            help="receiver, initial delivery and optional ordered supplements")
        parser.add_argument("--" + side + "-pins", nargs=3, metavar=("COUNT", "PRIOR", "CURRENT"),
                            action="append", required=True)
        parser.add_argument("--" + side + "-actions", nargs=2, metavar=("JSONL", "SHA256"),
                            action="append", help="pinned pre-dispatch journal for an action mapping")
    try:
        result = compare(parser.parse_args())
    except (OSError, ValueError, RecursionError):
        result = report("unsupported", reason="input")
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return trino.EXIT[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
