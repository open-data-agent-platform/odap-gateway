"""Compare two independently pinned observation series against one registered mapping."""

import argparse
import json
import re
import sys
from hashlib import sha256
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from integrations.snowflake import reconcile as snowflake
from integrations.trino import observe as trino

SIDES = ("snowflake", "trino")
COMMON = ("succeeded", "failed")


def report(status, **details):
    return dict(status=status, sourceVerified=False, executionVerified=False,
                authorizationGranted=False, sameWorkloadVerified=False, **details)


def read_mapping(path, pin):
    data = trino.load(path, pin)
    if data is None:
        return None
    trino.exact(data, "format", "tenantId", "accountId", "clusterId", "cases")
    trino.require(data["format"] == "paired-observations-1")
    trino.require(all(trino.alias(data[key]) for key in ("tenantId", "accountId", "clusterId")))
    cases = data["cases"]
    trino.require(isinstance(cases, list) and cases)
    for case in cases:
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


def compare(args):
    for field in vars(args).values():
        trino.require(len(field) == 1)
    path, digest = args.mapping[0]
    pins = [digest, *args.snowflake_pins[0][1:], *args.trino_pins[0][1:]]
    if "-" in pins:
        return report("insufficient", reason="missing_pin")
    trino.require(all(re.fullmatch("[0-9a-f]{64}", value) for value in pins))
    mapping = read_mapping(path, digest)
    if mapping is None:
        return report("conflict", reason="mapping_pin")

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
    return report(status, coverage=coverage(states), cases=cases,
                  platforms={key: value["summary"] for key, value in sides.items()})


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
    try:
        result = compare(parser.parse_args())
    except (OSError, ValueError, RecursionError):
        result = report("unsupported", reason="input")
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return trino.EXIT[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
