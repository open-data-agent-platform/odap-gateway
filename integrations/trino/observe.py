"""Offline correlation of redacted Trino 483 completion events and probe attempts."""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

PROFILE = "odap-trino-probe/v1"
SCOPE = ("tenantId", "clusterId")
SOURCE = "odap-probe"
COUNTERS = (
    "physicalInputBytes",
    "physicalInputRows",
    "outputRows",
    "peakUserMemoryBytes",
)
LIMIT = 4 * 1024 * 1024
MAX_BATCHES = 64
EXIT = {"matched": 0, "conflict": 1, "insufficient": 2, "unsupported": 3}


def require(condition):
    if not condition:
        raise ValueError("unsupported projection")


def exact(obj, *fields):
    require(isinstance(obj, dict) and obj.keys() == set(fields))


def alias(value):
    return (
        isinstance(value, str)
        and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", value) is not None
    )


def record_probe(intent_id, trace_token, user, decision, submit):
    """Exercise an isolated host callback once, after an external decision.

    The host owns admission, durable single-use claims and transport. A call
    returning no usable ID is ambiguous; never retry it or assume no dispatch.
    """
    require(all(alias(value) for value in (intent_id, trace_token, user)))
    require(decision in ("denied", "admitted"))
    row = {
        "intentId": intent_id,
        "traceToken": trace_token,
        "user": user,
        "decision": decision,
        "calls": 0,
        "queryId": None,
    }
    if decision == "admitted":
        row["calls"] = 1
        try:
            response = submit(
                "SELECT 1",
                {"X-Trino-Trace-Token": trace_token, "X-Trino-Source": SOURCE},
            )
        except OSError:
            return row
        if isinstance(response, dict) and alias(response.get("id")):
            row["queryId"] = response["id"]
    return row


def unique(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs))
    return value


def _read(path, limit):
    with Path(path).open("rb") as stream:
        raw = stream.read(limit + 1)
    require(len(raw) <= limit)
    return raw


def _decode(raw):
    value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
    require(isinstance(value, dict))
    return value


def load(path, pin):
    raw = _read(path, LIMIT)
    if hashlib.sha256(raw).hexdigest() != pin:
        return None
    return _decode(raw)


def envelope(obj, key):
    exact(obj, "profile", *SCOPE, key)
    require(obj["profile"] == PROFILE and all(alias(obj[k]) for k in SCOPE))
    require(isinstance(obj[key], list))
    return obj[key]


def validate_attempt(row):
    exact(row, "intentId", "traceToken", "user", "decision", "calls", "queryId")
    require(all(alias(row[key]) for key in ("intentId", "traceToken", "user")))
    require(row["decision"] in ("denied", "admitted"))
    require(type(row["calls"]) is int and row["calls"] >= 0)
    require(row["queryId"] is None or alias(row["queryId"]))


def validate_event(event):
    exact(event, "metadata", "context", "statistics", "failureInfo")
    meta, ctx, stats = event["metadata"], event["context"], event["statistics"]
    exact(meta, "queryId", "queryState")
    require(alias(meta["queryId"]) and meta["queryState"] in ("FINISHED", "FAILED"))
    exact(ctx, "serverVersion", "source", "traceToken", "user", "queryType")
    require(
        ctx["serverVersion"] == "483" and all(alias(value) for value in ctx.values())
    )
    exact(stats, "complete", "writtenBytes", "writtenRows", *COUNTERS)
    require(type(stats["complete"]) is bool)
    for key in (*COUNTERS, "writtenBytes", "writtenRows"):
        require(type(stats[key]) is int and 0 <= stats[key] < 2**63)
    failure = event["failureInfo"]
    if failure is not None:
        exact(failure, "errorCode")
        code = failure["errorCode"]
        exact(code, "name", "code")
        require(
            alias(code["name"])
            and type(code["code"]) is int
            and 0 <= code["code"] < 2**31
        )


def outcome(event):
    meta, stats, ctx = event["metadata"], event["statistics"], event["context"]
    if (
        ctx["source"] != SOURCE
        or ctx["queryType"] != "SELECT"
        or stats["writtenBytes"]
        or stats["writtenRows"]
    ):
        return {"status": "conflict", "reason": "probe_scope"}
    failure = event["failureInfo"]
    if meta["queryState"] == "FINISHED":
        if failure is not None:
            return {"status": "conflict", "reason": "terminal"}
        terminal = "succeeded"
    else:
        if failure is None:
            return {"status": "insufficient", "reason": "failure_info"}
        code = failure["errorCode"]
        # Trino 483 represents cancellation as FAILED with USER_CANCELED (3).
        if (code["name"] == "USER_CANCELED") != (code["code"] == 3):
            return {"status": "conflict", "reason": "error_code"}
        terminal = "cancelled" if code["code"] == 3 else "failed"
    if not stats["complete"]:
        return {
            "status": "insufficient",
            "reason": "statistics",
            "recordedOutcome": terminal,
        }
    # Decimal strings preserve Java long precision for JSON consumers.
    return {
        "status": "matched",
        "recordedOutcome": terminal,
        "usage": {key: str(stats[key]) for key in COUNTERS},
    }


def compare(row, known_ids, by_trace, ambiguous):
    key, trace = row["queryId"], row["traceToken"]
    events = by_trace.get(trace, [])
    if row["decision"] == "denied":
        if row["calls"] or key is not None or events:
            return {"status": "conflict", "reason": "denied_activity"}
        return {"status": "matched", "recordedOutcome": "denied", "recordedCalls": 0}
    if row["calls"] > 1 or (not row["calls"] and key is not None):
        return {"status": "conflict", "reason": "dispatch_count"}
    if not row["calls"] and events:
        return {"status": "conflict", "reason": "unexpected_activity"}
    if len(events) > 1 or key in ambiguous:
        return {"status": "conflict", "reason": "ambiguous_completion"}
    if events:
        event = events[0]
        event_id = event["metadata"]["queryId"]
        if event_id in ambiguous or event["context"]["user"] != row["user"]:
            return {"status": "conflict", "reason": "binding"}
        if key is None:
            # An absent client reply cannot establish a match, but contradictory
            # evidence from the same trace still takes precedence over loss.
            result = outcome(event)
            if result["status"] == "conflict":
                return result
    if key is None:
        return {"status": "insufficient", "reason": "client_id"}
    if key not in known_ids and not events:
        return {"status": "insufficient", "reason": "missing_event"}
    if not events or events[0]["metadata"]["queryId"] != key:
        return {"status": "conflict", "reason": "binding"}
    return outcome(events[0])


def report(status, **details):
    return dict(
        profile=PROFILE,
        status=status,
        sourceVerified=False,
        authorizationGranted=False,
        executionVerified=False,
        costVerified=False,
        **details,
    )


def observe(client, listener):
    if client is None or listener is None:
        return report("conflict", reason="pin")
    attempts = envelope(client, "attempts")
    events = envelope(listener, "events")
    if any(client[key] != listener[key] for key in SCOPE):
        return report("conflict", reason="scope")
    require(attempts)
    for row in attempts:
        validate_attempt(row)
    for field in ("intentId", "traceToken", "queryId"):
        values = [row[field] for row in attempts if row[field] is not None]
        if len(values) != len(set(values)):
            return report("conflict", reason="reused_" + field)

    known_ids: set[str] = set()
    by_trace: dict[str, list[dict]] = {}
    ambiguous: set[str] = set()
    copies = 0
    seen = set()
    for event in events:
        validate_event(event)
        projection = json.dumps(event, sort_keys=True, separators=(",", ":"))
        if projection in seen:
            copies += 1
            continue
        seen.add(projection)
        key = event["metadata"]["queryId"]
        if key in known_ids:
            ambiguous.add(key)
        known_ids.add(key)
        by_trace.setdefault(event["context"]["traceToken"], []).append(event)

    # A collision affects every trace sharing the query, not just the last row.
    results = []
    for index, row in enumerate(attempts):
        result = compare(row, known_ids, by_trace, ambiguous)
        results.append(dict(index=index, **result))
    unexpected = len(by_trace.keys() - {row["traceToken"] for row in attempts})
    statuses = {result["status"] for result in results}
    if unexpected or ambiguous or "conflict" in statuses:
        status = "conflict"
    else:
        status = "insufficient" if "insufficient" in statuses else "matched"
    return report(
        status, results=results, duplicateEvents=copies, unexpectedTraces=unexpected
    )


def observe_files(
    client_path, client_pin, listener_path, listener_pin, extras, series_pin, *, retain_series=None
):
    require(len(extras) < MAX_BATCHES)
    if (extras or retain_series) and series_pin is None:
        return report("unsupported", reason="series_pin_required")
    client = load(client_path, client_pin)
    if client is None:
        return report("conflict", reason="pin")

    # Hash and parse the same bytes. Bound the entire listener series, not
    # each file independently, and never publish a result for just a prefix.
    batches = [_read(listener_path, LIMIT)]
    if hashlib.sha256(batches[0]).hexdigest() != listener_pin:
        return report("conflict", reason="pin")
    retained = 0
    if series_pin is not None:
        remaining = LIMIT - len(batches[0])
        pins = [listener_pin]
        for path in extras:
            raw = _read(path, remaining)
            remaining -= len(raw)
            batches.append(raw)
            pins.append(hashlib.sha256(raw).hexdigest())
        def digest(batch_pins):
            frame = ["odap-trino-listeners/v1", client_pin, batch_pins]
            encoded = json.dumps(frame, separators=(",", ":")).encode("ascii")
            return hashlib.sha256(encoded).hexdigest()

        if digest(pins) != series_pin:
            return report("conflict", reason="series_pin")
        if retain_series:
            require(len(retain_series) == 1)
            count, previous_pin = retain_series[0]
            require(re.fullmatch(r"[1-9][0-9]?", count) and int(count) <= MAX_BATCHES)
            require(re.fullmatch(r"[0-9a-f]{64}", previous_pin))
            retained = int(count)
            if retained > len(pins) or digest(pins[:retained]) != previous_pin:
                return report("conflict", reason="retained_series")

    listener = _decode(batches[0])
    events = envelope(listener, "events")
    # Remember the boundary before deduplication, including empty deliveries.
    boundary = len(events)
    for number, raw in enumerate(batches[1:], 2):
        extra = _decode(raw)
        more = envelope(extra, "events")
        if any(listener[key] != extra[key] for key in SCOPE):
            return report("conflict", reason="scope")
        events.extend(more)
        if number == retained:
            boundary = len(events)
    result = observe(client, listener)
    if series_pin is not None:
        result["listenerBatches"] = len(batches)
    if retained and result["status"] != "conflict":
        prior = observe(client, {**listener, "events": events[:boundary]})
        if prior["status"] == "conflict":
            return report("conflict", reason="retained_series")
        groups: dict[str, list[int]] = {
            "retainedMatches": [], "newMatches": [], "unresolved": [], "denied": []
        }
        for before, after in zip(prior["results"], result["results"], strict=True):
            if after.get("recordedOutcome") == "denied":
                group = "denied"
            elif after["status"] == "insufficient":
                group = "unresolved"
            else:
                group = "retainedMatches" if before["status"] == "matched" else "newMatches"
            groups[group].append(after["index"])
        result["seriesContinuity"] = dict(
            retainedBatches=retained, appendedBatches=len(batches) - retained,
            previousStatus=prior["status"], **groups,
        )
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("client")
    parser.add_argument("listener")
    parser.add_argument("--client-sha256", required=True)
    parser.add_argument("--listener-sha256", required=True)
    parser.add_argument(
        "--supplement",
        action="append",
        default=[],
        metavar="FILE",
        help="append a listener export in retained order (repeatable)",
    )
    parser.add_argument(
        "--series-sha256", help="trusted client and listener series pin"
    )
    parser.add_argument(
        "--retain-series", nargs=2, action="append", metavar=("COUNT", "SHA256"),
        help="check a prior series count and pin against the start of this series",
    )
    args = parser.parse_args()
    try:
        result = observe_files(
            args.client,
            args.client_sha256,
            args.listener,
            args.listener_sha256,
            args.supplement,
            args.series_sha256,
            retain_series=args.retain_series,
        )
    except (OSError, ValueError, RecursionError):
        result = report("unsupported", reason="input")
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return EXIT[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
