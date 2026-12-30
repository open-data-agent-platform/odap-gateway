"""Run against a local generated pair. Mutations are in memory only."""
import json
from pathlib import Path
import sys
import unittest
from copy import deepcopy

sys.path.insert(0, str(Path(__file__).resolve().parent))
from parse_pair import ROOT, check_pair


class ManifestPair(unittest.TestCase):
    def setUp(self):
        self.after = deepcopy(second)

    def test_actual_pair(self):
        check_pair(first, self.after)

    def test_source_missing_despite_intact_maps(self):
        del self.after["sources"]["source.odap_cards.synthetic.card_totals"]
        with self.assertRaisesRegex(ValueError, "missing resource"):
            check_pair(first, self.after)

    def test_swapped_source(self):
        self.after["nodes"]["model.odap_cards.card_month"]["depends_on"]["nodes"] = [
            "source.odap_cards.synthetic.card_issues"]
        with self.assertRaisesRegex(ValueError, "dependency"):
            check_pair(first, self.after)

    def test_filter_removed(self):
        self.after["metrics"]["metric.odap_cards.monthly_active_cards"]["filter"] = None
        with self.assertRaisesRegex(ValueError, "downstream metric"):
            check_pair(first, self.after)

    def test_other_model_changed(self):
        self.after["nodes"]["model.odap_cards.issuance_events"]["raw_code"] += " where false"
        with self.assertRaisesRegex(ValueError, "model changes"):
            check_pair(first, self.after)

    def test_unexpected_threshold(self):
        node = self.after["nodes"]["model.odap_cards.card_month"]
        node["raw_code"] = node["raw_code"].replace(">= 3", ">= 2")
        with self.assertRaisesRegex(ValueError, "activity change"):
            check_pair(first, self.after)


if __name__ == "__main__":
    directory = (ROOT / ".tmp" / sys.argv.pop(1)).resolve()
    if directory.parent != (ROOT / ".tmp").resolve() or not directory.name.startswith("cards-dbt-"):
        raise ValueError("Expected a local generated pair")
    first, second = (json.loads((directory / rev / "target/manifest.json").read_bytes()) for rev in ("v1", "v2"))
    unittest.main()
