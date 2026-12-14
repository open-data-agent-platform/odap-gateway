"""Read detached rollback-mode SQLite snapshots without creating sidecars."""
from contextlib import closing, contextmanager
import hashlib
import json
from pathlib import Path
import sqlite3


def job_identity(tenant, intent, action):
    def digest(*fields):
        raw = json.dumps(fields, ensure_ascii=False, separators=(",", ":"))
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    job = "odap_" + digest("odap.job.v1", tenant, intent)
    return job, digest("odap.action.v1", job, action)[:48]


def weekly_usage(successes):
    active_weeks, requester_weeks = set(), {}
    for requester, at in successes:
        # Monday ordinals stay seven days apart across ISO year boundaries.
        week = at.toordinal() - at.weekday()
        active_weeks.add(week)
        requester_weeks.setdefault(requester, set()).add(week)

    def longest_streak(weeks):
        previous = None
        current = longest = 0
        for monday in sorted(weeks):
            current = current + 1 if previous is not None and monday - previous == 7 else 1
            longest = max(longest, current)
            previous = monday
        return longest

    streaks = [longest_streak(weeks) for weeks in requester_weeks.values()]
    return dict(activeWeeks=len(active_weeks), successfulRequesters=len(requester_weeks),
                repeatWeeklyRequesters=sum(len(weeks) >= 2 for weeks in requester_weeks.values()),
                consecutiveWeeklyRequesters=sum(length >= 2 for length in streaks),
                longestRequesterStreakWeeks=max(streaks, default=0))


def distinct_snapshots(restored, reference):
    paths = restored.resolve(strict=True), reference.resolve(strict=True)
    if paths[0].samefile(paths[1]):
        raise ValueError("same input")
    return paths


@contextmanager
def open_snapshot(path, *required_tables):
    # immutable=1 ignores journals. Only use it on standalone, offline rollback-mode copies.
    if not path.is_file() or any(Path(str(path) + suffix).exists()
                                 for suffix in ("-journal", "-wal", "-shm")):
        raise ValueError("not a standalone snapshot")
    with path.open("rb") as src:
        header = src.read(20)
    if header[:16] != b"SQLite format 3\0" or header[18:20] != b"\x01\x01":
        raise ValueError("unsupported snapshot format")
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        tables = {name for schema, name, kind, *_ in db.execute("PRAGMA main.table_list")
                  if schema == "main" and kind == "table"}
        if not tables.issuperset(required_tables):
            raise ValueError("missing snapshot table")
        yield db
