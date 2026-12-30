"""Exercise the PR input boundary in an isolated synthetic checkout."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pr_input import classify, emit, PROJECT, ROOT, OLD, NEW


class ProposedProject(unittest.TestCase):
    def setUp(self):
        tmp = ROOT / ".tmp"
        tmp.mkdir(exist_ok=True)
        directory = tempfile.TemporaryDirectory(dir=tmp)
        self.addCleanup(directory.cleanup)
        self.checkout = Path(directory.name)
        self.project = shutil.copytree(PROJECT, self.checkout / PROJECT.relative_to(ROOT))
        self.model = self.project / "models/card_month.sql"

    def change(self, replacement):
        self.model.write_bytes(self.model.read_bytes().replace(OLD.encode(), replacement.encode()))

    def test_reviewed_versions(self):
        self.assertEqual(classify(self.checkout), "v1")
        self.change(NEW)
        self.assertEqual(classify(self.checkout), "v2")

    def test_other_change(self):
        self.change(NEW)
        (self.project / "profiles.yml").write_bytes(b"private-name")
        self.assertEqual(classify(self.checkout), "unknown")

    def test_missing(self):
        self.model.unlink()
        self.assertEqual(classify(self.checkout), "unknown")

    def test_extra_macro(self):
        (self.project / "macro.sql").write_bytes(b"not reviewed")
        self.assertEqual(classify(self.checkout), "unknown")

    def test_parser_error_stops_with_fixed_diagnostic(self):
        with patch("pr_input.generate_pair", side_effect=ValueError("private-name")):
            with self.assertRaisesRegex(SystemExit, "^Synthetic input unavailable$"):
                emit(self.checkout)

    def test_unapproved_template_never_parsed(self):
        self.change("{{ private_name() }}")
        result = subprocess.run([sys.executable, "-I", "-B", "tests/cards-dbt/pr_input.py", self.checkout],
                                cwd=ROOT, capture_output=True, check=True, timeout=10)
        self.assertEqual(json.loads(result.stdout), {"selected": "unknown"})
        self.assertEqual(result.stderr, b"")


if __name__ == "__main__":
    if sys.argv[1:] == ["--emit-reviewed-change"]:
        case = ProposedProject()
        case.setUp()
        try:
            case.change(NEW)
            emit(case.checkout)
        finally:
            case.doCleanups()
    else:
        unittest.main()
