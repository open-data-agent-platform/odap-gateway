"""Reconcile two pinned, operator-normalized Snowflake metadata files offline."""

import argparse
from collections import Counter, defaultdict
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import sys


PROFILE = "odap-snowflake-correlation/v1"
LIMIT = 4 * 1024 * 1024
SCOPE = ("tenantId", "accountId")
TURN = ("requestId", "agentId", "threadId", "traceId")
IDENTITY = ("principalId", "roleId")
VIEW = ("viewId", "definitionDigest")
REQUEST = (*TURN, *IDENTITY, *VIEW, "intentId", "issuedAt", "dueAt")
SPAN = (*TURN, *VIEW, "spanId", "queryId", "observedAt")
QUERY = (*IDENTITY, "queryId", "outcome", "endedAt", "observedAt")
EXIT = {"matched": 0, "conflict": 1, "insufficient": 2, "unsupported": 3}


def require(condition):
    if not condition:
        raise ValueError("invalid metadata")


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs))
    return obj


def load(path, pin):
    with Path(path).open("rb") as stream:
        data = stream.read(LIMIT + 1)
    require(len(data) <= LIMIT)
    if hashlib.sha256(data).hexdigest() != pin:
        return None
    obj = json.loads(data.decode("utf-8"), object_pairs_hook=unique)
    require(isinstance(obj, dict))
    return obj


def validate(row, fields):
    require(isinstance(row, dict) and row.keys() == set(fields))
    for key, value in row.items():
        require(isinstance(value, str))
        if key.endswith("At"):
            require(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", value))
            datetime.fromisoformat(value[:-1])
        elif key == "definitionDigest":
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


def reconcile(expected, export):
    if expected is None or export is None:
        return report("conflict", reason="pin")
    unpack(expected, {"requests": REQUEST})
    unpack(export, {"views": (*VIEW, "observedAt"), "spans": SPAN, "queries": QUERY})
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
            results.append(dict(index=index, status="conflict", errors=errors, missing=missing))
        elif missing:
            results.append(dict(index=index, status="insufficient", missing=missing,
                                overdue=cutoff > row["dueAt"]))
        else:
            results.append(dict(index=index, status="matched", recordedOutcome=outcome,
                                late=max(observations) > row["dueAt"]))

    incomplete = orphans or any(r["status"] == "insufficient" for r in results)
    status = "conflict" if conflict else "insufficient" if incomplete else "matched"
    return report(status, results=results, duplicates=dict(views=dv, spans=ds, queries=dq),
                  unexpectedRequests=extra, unexpectedViews=unexpected_views, unlinkedQueries=orphans)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("requests")
    parser.add_argument("observations")
    parser.add_argument("--requests-sha256", required=True)
    parser.add_argument("--observations-sha256", required=True)
    args = parser.parse_args()
    try:
        result = reconcile(load(args.requests, args.requests_sha256),
                           load(args.observations, args.observations_sha256))
    except (OSError, ValueError, RecursionError):
        result = report("unsupported", reason="input")
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return EXIT[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
