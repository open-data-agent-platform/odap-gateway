"""Classify a synthetic PR tree without importing or rendering any of its files."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from parse_pair import NEW, OLD, PROJECT, ROOT, generate_pair


def classify(checkout):
    # Go component by component so even a symlink replacing a parent is rejected.
    if checkout.is_symlink():
        return "unknown"
    incoming = checkout
    for component in PROJECT.relative_to(ROOT).parts:
        incoming = incoming / component
        if incoming.is_symlink() or not incoming.is_dir():
            return "unknown"
    stack = [(PROJECT, incoming)]
    version = "v1"
    while stack:
        trusted, candidate = stack.pop()
        if {p.name for p in trusted.iterdir()} != {p.name for p in candidate.iterdir()}:
            return "unknown"
        for original in trusted.iterdir():
            other = candidate / original.name
            if other.is_symlink():
                return "unknown"
            if original.is_dir() and other.is_dir():
                stack.append((original, other))
                continue
            if not original.is_file() or not other.is_file() or other.stat().st_size > 65536:
                return "unknown"
            before, after = original.read_bytes(), other.read_bytes()
            if before != after:
                if (original != PROJECT / "models/card_month.sql" or before.count(OLD.encode()) != 1
                        or before.replace(OLD.encode(), NEW.encode()) != after):
                    return "unknown"
                version = "v2"
    return version


def emit(checkout):
    try:
        selected = classify(checkout)
        # Only the base checkout's controlled one-step substitution enters dbt.
        pair = {} if selected == "unknown" else generate_pair(quiet=True)
    except Exception:
        # Keep raw parser diagnostics and private paths out of CI. The CLI also
        # treats absent JSON as an error, even if the shell lacks pipefail.
        raise SystemExit("Synthetic input unavailable") from None
    print(json.dumps({"selected": selected, **pair}))


if __name__ == "__main__":
    emit(Path(sys.argv[1]))
