"""Read detached rollback-mode SQLite snapshots without creating sidecars."""
from contextlib import closing, contextmanager
import hashlib
import json
from pathlib import Path
import re
import sqlite3


def read_digest_pins(paths, max_rows=10000):
    if not paths:
        return set()
    if len(paths) != 1 or paths[0].is_symlink() or not paths[0].is_file():
        raise ValueError("invalid pin file")
    limit = max_rows * 73  # sha256: plus 64 hex digits and CRLF
    with paths[0].open("rb") as src:
        data = src.read(limit + 1)
    if len(data) > limit:
        raise ValueError("pin file too large")
    lines = data.decode("ascii").replace("\r\n", "\n").removesuffix("\n").split("\n")
    pins = set(lines)
    if len(lines) > max_rows or len(pins) != len(lines) or not all(re.fullmatch(r"sha256:[0-9a-f]{64}", line) for line in lines):
        raise ValueError("invalid digest pins")
    return pins


def profile_digest(record):
    # The cancellation and denial profiles use fixed ASCII keys and only safe integer numbers.
    raw = json.dumps(record, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(raw.encode("utf-8")).hexdigest()


def pin_coverage(pins, restored_missing, reference_missing):
    return dict(expected=len(pins), missingFromRestored=len(restored_missing),
                missingFromReference=len(reference_missing), missingFromBoth=len(restored_missing & reference_missing),
                allPresent=not restored_missing and not reference_missing)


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
