"""Reconcile pinned, operator-normalized Snowflake metadata exports offline."""

import argparse
import hashlib
import json
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

PROFILE = "odap-snowflake-correlation/v1"
STAGES = "odap-snowflake-stages/v1"
LIMIT = 4 * 1024 * 1024
MAX_BATCHES = 64
SCOPE = ("tenantId", "accountId")
TURN = ("requestId", "agentId", "threadId", "traceId")
IDENTITY = ("principalId", "roleId")
VIEW = ("viewId", "definitionDigest")
REQUEST = (*TURN, *IDENTITY, *VIEW, "intentId", "issuedAt", "dueAt")
SPAN = (*TURN, *VIEW, "spanId", "queryId", "observedAt")
QUERY = (*IDENTITY, "queryId", "outcome", "endedAt", "observedAt")
TABLES = {"views": (*VIEW, "observedAt"), "spans": SPAN, "queries": QUERY}
STAGE_TABLES = {
    "generations": (*TURN, *VIEW, "intentId", "statementDigest", "generatedAt"),
    "admissions": ("requestId", "intentId", "statementDigest", "queryId", *IDENTITY, "acceptedAt"),
    "returns": ("requestId", "intentId", "queryId", "principalId", "returnedAt"),
}
EXIT = {"matched": 0, "conflict": 1, "insufficient": 2, "unsupported": 3}


def require(condition):
    if not condition:
        raise ValueError("invalid metadata")


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs))
    return obj


def _read(path, limit):
    with Path(path).open("rb") as stream:
        data = stream.read(limit + 1)
    require(len(data) <= limit)
    return data


def _decode(data):
    obj = json.loads(data.decode("utf-8"), object_pairs_hook=unique)
    require(isinstance(obj, dict))
    return obj


def load(path, pin):
    data = _read(path, LIMIT)
    return _decode(data) if hashlib.sha256(data).hexdigest() == pin else None


def validate(row, fields):
    require(isinstance(row, dict) and row.keys() == set(fields))
    for key, value in row.items():
        require(isinstance(value, str))
        if key.endswith("At"):
            require(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", value))
            datetime.fromisoformat(value[:-1])
        elif key in ("definitionDigest", "statementDigest"):
            require(re.fullmatch(r"[a-f0-9]{64}", value))
        elif key == "outcome":
            require(value in ("success", "fail", "incident"))
        else:
            require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", value))


def unpack(obj, tables):
    require(obj.keys() == {"profile", *SCOPE, "cutoffAt", *tables})
    require(obj["profile"] == PROFILE)
    validate({key: obj[key] for key in (*SCOPE, "cutoffAt")}, (*SCOPE, "cutoffAt"))
    for name, fields in tables.items():
        require(isinstance(obj[name], list))
        for row in obj[name]:
            validate(row, fields)
            if "observedAt" in row:
                require(row["observedAt"] <= obj["cutoffAt"])


def select(row, fields):
    return tuple(row[key] for key in fields)


def group(rows, fields):
    # Keep all distinct projections of each identity, never first/last wins.
    groups = defaultdict(list)
    duplicates = 0
    seen = set()
    for row in rows:
        projection = tuple(sorted(row.items()))
        if projection in seen:
            duplicates += 1
        else:
            seen.add(projection)
            groups[select(row, fields)].append(row)
    return groups, duplicates


def report(status, **details):
    return dict(profile=PROFILE, status=status, approvalVerified=False,
                costVerified=False, sourceVerified=False, **details)


def _extend(export, supplements):
    # A replay may carry an old capture time, but a new projection cannot
    # appear retroactively inside a window the receiver has already closed.
    merged = {**export, **{name: list(export[name]) for name in TABLES}}
    seen = {name: {tuple(sorted(row.items())) for row in export[name]} for name in TABLES}
    for batch in supplements:
        unpack(batch, TABLES)
        if select(batch, SCOPE) != select(export, SCOPE):
            return None, "scope"
        if batch["cutoffAt"] <= merged["cutoffAt"]:
            return None, "cutoff_order"
        for name in TABLES:
            for row in batch[name]:
                projection = tuple(sorted(row.items()))
                if projection not in seen[name] and row["observedAt"] <= merged["cutoffAt"]:
                    return None, "backdated_observation"
                seen[name].add(projection)
                merged[name].append(row)
        merged["cutoffAt"] = batch["cutoffAt"]
    return merged, None


def reconcile(expected, export, *, supplements=(), stages=None):
    if expected is None or export is None:
        return report("conflict", reason="pin")
    unpack(expected, {"requests": REQUEST})
    unpack(export, TABLES)
    if select(expected, SCOPE) != select(export, SCOPE):
        return report("conflict", reason="scope")
    cutoff = expected["cutoffAt"]
    if cutoff != export["cutoffAt"]:
        return report("conflict", reason="cutoff")

    requests = expected["requests"]
    require(requests)
    for key in ("intentId", "requestId", "traceId"):
        require(len({row[key] for row in requests}) == len(requests))
    for row in requests:
        require(row["issuedAt"] <= row["dueAt"] and row["issuedAt"] <= cutoff)

    # Freeze the original receiver set and deadlines. Only the horizon for
    # deciding whether missing evidence is overdue may advance.
    if supplements:
        export, reason = _extend(export, supplements)
        if reason:
            return report("conflict", reason=reason)
        cutoff = export["cutoffAt"]

    views, dv = group(export["views"], VIEW)
    spans, ds = group(export["spans"], ("requestId",))
    queries, dq = group(export["queries"], ("queryId",))
    uses = Counter(span["queryId"] for rows in spans.values() for span in rows)
    known = {select(r, ("requestId",)) for r in requests}
    extra = len(spans.keys() - known)
    unexpected_views = len(views.keys() - {select(r, VIEW) for r in requests})
    orphans = len(queries.keys() - {(key,) for key in uses})
    conflict = bool(extra or unexpected_views) or any(len(rows) > 1 for rows in queries.values())
    results = []
    for index, row in enumerate(requests):
        errors, missing = [], []
        observations = []
        snapshots = views.get(select(row, VIEW), [])
        if not snapshots:
            missing.append("view")
        elif len(snapshots) > 1:
            errors.append("ambiguous_view")
        else:
            observations.append(snapshots[0]["observedAt"])

        candidates = spans.get((row["requestId"],), [])
        outcome = None
        if not candidates:
            missing.append("span")
        elif len(candidates) > 1:
            errors.append("ambiguous_span")
        else:
            span = candidates[0]
            if select(span, TURN) != select(row, TURN):
                errors.append("turn")
            if select(span, VIEW) != select(row, VIEW):
                errors.append("view_version")
            if span["observedAt"] < row["issuedAt"]:
                errors.append("span_time")
            observations.append(span["observedAt"])
            if uses[span["queryId"]] != 1:
                errors.append("reused_query")
            history = queries.get((span["queryId"],), [])
            if not history:
                missing.append("query")
            elif len(history) > 1:
                errors.append("ambiguous_query")
            else:
                query = history[0]
                for key in IDENTITY:
                    if query[key] != row[key]:
                        errors.append(key)
                if not row["issuedAt"] <= query["endedAt"] <= query["observedAt"]:
                    errors.append("query_time")
                observations.append(query["observedAt"])
                outcome = query["outcome"]

        if errors:
            conflict = True
            results.append({"index": index, "status": "conflict", "errors": errors, "missing": missing})
        elif missing:
            results.append({"index": index, "status": "insufficient", "missing": missing,
                            "overdue": cutoff > row["dueAt"]})
        else:
            results.append({"index": index, "status": "matched", "recordedOutcome": outcome,
                            "late": max(observations) > row["dueAt"]})

    incomplete = orphans or any(r["status"] == "insufficient" for r in results)
    status = "conflict" if conflict else "insufficient" if incomplete else "matched"
    base = report(status, results=results, duplicates={"views": dv, "spans": ds, "queries": dq},
                  unexpectedRequests=extra, unexpectedViews=unexpected_views, unlinkedQueries=orphans)
    return base if stages is None else _check_stages(expected, export, stages, base)


def stage_report(status, **details):
    return report(status, **details, deliveryVerified=False, stageProfile=STAGES)


def reconcile_stages(args):
    follow = args.follow_stages is not None
    path = args.follow_stages if follow else args.stages
    if not path or not args.stages_sha256:
        return stage_report("unsupported", reason="stage_options")
    if follow:
        if (args.stages is not None or not args.supplement or not args.series_sha256
                or not args.retain_series):
            return stage_report("unsupported", reason="stage_options")
    elif args.supplement or args.series_sha256 is not None or args.retain_series:
        return stage_report("unsupported", reason="stage_options")

    stages = load(path, args.stages_sha256)
    if stages is None:
        return stage_report("conflict", reason="pin")
    require(stages.keys() == {"profile", *SCOPE, "cutoffAt", "requestsSha256",
                              "observationsSha256", *STAGE_TABLES} and stages["profile"] == STAGES)
    if (stages["requestsSha256"] != args.requests_sha256
            or stages["observationsSha256"] != args.observations_sha256):
        return stage_report("conflict", reason="stage_binding")
    result = reconcile_files(args, retain_series=args.retain_series, stages=stages)
    return dict(result, deliveryVerified=False, stageProfile=STAGES)


def _check_stages(expected, export, stages, base):
    if base["status"] == "conflict":
        return stage_report("conflict", reason=base.get("reason", "correlation"))

    # Only the export horizon advances. Never admit new client events into
    # the previously pinned sidecar when late history becomes available.
    horizon = (*SCOPE, "cutoffAt")
    validate({key: stages[key] for key in horizon}, horizon)
    if select(stages, horizon) != select(expected, horizon):
        return stage_report("conflict", reason="stage_binding")

    receivers = {row["requestId"]: row for row in expected["requests"]}
    events = defaultdict(dict)
    for name, fields in STAGE_TABLES.items():
        require(isinstance(stages[name], list))
        for event in stages[name]:
            validate(event, fields)
            if any(event[k] > stages["cutoffAt"] for k in fields if k.endswith("At")):
                return stage_report("conflict", reason="stage_time")
            key = event["requestId"]
            if key not in receivers or name in events[key]:
                return stage_report("conflict", reason="stage_identity")
            request = receivers[key]
            if any(event[k] != request[k] for k in event.keys() & request.keys()):
                return stage_report("conflict", reason="stage_request")
            events[key][name] = event

    # Base reconciliation has already rejected distinct spans/history rows
    # sharing an identity. Check the remaining links even across missing stages.
    spans = {row["requestId"]: row for row in export["spans"]}
    history = {row["queryId"]: row for row in export["queries"]}
    used_jobs = set()
    results = []
    for request, prior in zip(expected["requests"], base["results"], strict=True):
        key = request["requestId"]
        turn = events[key]
        generated = turn.get("generations", {})
        admitted = turn.get("admissions", {})
        returned = turn.get("returns", {})
        if generated and admitted and generated["statementDigest"] != admitted["statementDigest"]:
            return stage_report("conflict", reason="statement")
        span = spans.get(key, {})
        jobs = {row["queryId"] for row in (span, admitted, returned) if row}
        query = {}
        if len(jobs) > 1 or jobs & used_jobs:
            return stage_report("conflict", reason="stage_query")
        if jobs:
            job, = jobs
            used_jobs.add(job)
            query = history.get(job, {})
            if query and select(query, IDENTITY) != select(request, IDENTITY):
                return stage_report("conflict", reason="query_identity")
        times = [request["issuedAt"], generated.get("generatedAt"), admitted.get("acceptedAt"),
                 query.get("endedAt"), returned.get("returnedAt"), export["cutoffAt"]]
        known = [time for time in times if time is not None]
        if (known != sorted(known) or (query and query["endedAt"] > query["observedAt"])
                or (generated and span and generated["generatedAt"] > span["observedAt"])):
            return stage_report("conflict", reason="stage_time")
        if returned and query and query["outcome"] != "success":
            return stage_report("conflict", reason="failed_return")

        missing = list(prior.get("missing", ()))
        if not generated:
            missing.append("generation")
        if not admitted:
            missing.append("admission")
        if not returned and query.get("outcome") not in ("fail", "incident"):
            missing.append("client_return")
        results.append(dict(index=prior["index"], status="insufficient" if missing else "matched",
                            missing=missing, generationRecorded=bool(generated),
                            admissionRecorded=bool(admitted), clientReturnRecorded=bool(returned),
                            recordedOutcome=query["outcome"] if span and query else "unknown",
                            resultReturnCorrelated=not missing and bool(returned)))
    incomplete = base["unlinkedQueries"] or any(row["missing"] for row in results)
    return stage_report("insufficient" if incomplete else "matched", results=results,
                        unlinkedQueries=base["unlinkedQueries"])


def reconcile_files(args, *, retain_series=None, stages=None):
    require(len(args.supplement) < MAX_BATCHES)
    if (args.supplement or retain_series) and args.series_sha256 is None:
        return report("unsupported", reason="series_pin_required")
    expected = load(args.requests, args.requests_sha256)
    first = _read(args.observations, LIMIT)
    if expected is None or hashlib.sha256(first).hexdigest() != args.observations_sha256:
        return report("conflict", reason="pin")
    if args.series_sha256 is None:
        return reconcile(expected, _decode(first), stages=stages)

    remaining = LIMIT - len(first)
    extras = []
    pins = [args.observations_sha256]
    for path in args.supplement:
        data = _read(path, remaining)
        remaining -= len(data)
        extras.append(data)
        pins.append(hashlib.sha256(data).hexdigest())

    def series_pin(batch_pins):
        frame = ["odap-snowflake-exports/v1", args.requests_sha256, batch_pins]
        return hashlib.sha256(json.dumps(frame, separators=(",", ":")).encode("ascii")).hexdigest()

    if series_pin(pins) != args.series_sha256:
        return report("conflict", reason="series_pin")
    retained = 0
    if retain_series:
        require(len(retain_series) == 1)
        count, previous_pin = retain_series[0]
        require(re.fullmatch(r"[1-9][0-9]?", count) and int(count) <= MAX_BATCHES)
        require(re.fullmatch(r"[0-9a-f]{64}", previous_pin))
        retained = int(count)
        if retained > len(pins) or series_pin(pins[:retained]) != previous_pin:
            return report("conflict", reason="retained_series")
        if stages is not None and retained == len(pins):
            return report("unsupported", reason="stage_options")

    initial = _decode(first)
    supplements = [_decode(data) for data in extras]
    result = reconcile(expected, initial, supplements=supplements, stages=stages)
    result["observationBatches"] = len(pins)
    if retained and result["status"] != "conflict":
        # Re-evaluate at the old cutoff, without reopening any export.
        prior = reconcile(expected, initial, supplements=supplements[:retained - 1], stages=stages)
        if prior["status"] == "conflict":
            return report("conflict", reason="retained_series")
        groups: dict[str, list[int]] = {
            "retainedMatches": [], "newMatches": [], "unresolved": [], "denied": []
        }
        for before, after in zip(prior["results"], result["results"], strict=True):
            if after["status"] == "insufficient":
                group = "unresolved"
            else:
                group = "retainedMatches" if before["status"] == "matched" else "newMatches"
            groups[group].append(after["index"])
        result["seriesContinuity"] = dict(retainedBatches=retained, appendedBatches=len(pins) - retained,
                                          previousStatus=prior["status"], **groups)
    return result


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # Default diagnostics can include private input paths.
        raise ValueError("arguments")


class Once(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        require(getattr(namespace, self.dest) is None)
        setattr(namespace, self.dest, values)


def main():
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("requests")
    parser.add_argument("observations")
    parser.add_argument("--requests-sha256", action=Once, required=True)
    parser.add_argument("--observations-sha256", action=Once, required=True)
    parser.add_argument("--stages", action=Once, metavar="FILE",
                        help="correlate generation, admission and client return for a single pair")
    parser.add_argument("--follow-stages", action=Once, metavar="FILE",
                        help="check the original stages against a retained series and later exports")
    parser.add_argument("--stages-sha256", action=Once, metavar="SHA256")
    parser.add_argument("--supplement", action="append", default=[], metavar="FILE",
                        help="append a later metadata export in cutoff order (repeatable)")
    parser.add_argument("--series-sha256", action=Once, help="trusted receiver and ordered export series pin")
    parser.add_argument("--retain-series", nargs=2, action="append", metavar=("COUNT", "SHA256"),
                        help="check a prior series count and pin against the start of this series")
    staged = False
    try:
        args = parser.parse_args()
        staged = args.stages is not None or args.follow_stages is not None or args.stages_sha256 is not None
        result = reconcile_stages(args) if staged else reconcile_files(args, retain_series=args.retain_series)
    except (OSError, ValueError, RecursionError):
        result = (stage_report if staged else report)("unsupported", reason="input")
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return EXIT[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
