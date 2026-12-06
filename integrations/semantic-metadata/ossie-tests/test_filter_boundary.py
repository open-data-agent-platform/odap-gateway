# SPDX-License-Identifier: Apache-2.0
"""ODAP-owned compatibility probes, not Databricks execution or conformance tests."""

import copy
import json
import os
import sqlite3
import subprocess
import sys

import pytest
import yaml
from ossie_databricks import (
    convert_ossie_model_from_databricks,
    convert_ossie_model_to_databricks,
    deploy_ossie_model_to_databricks,
    wrap_metric_view_in_ossie_model,
)
from ossie_databricks.result import ConversionError

SOURCE = "SELECT * FROM orders WHERE net_profit > 0"
VIEW_NAME = "synthetic.reviewed.orders"
FILTERS = [None, "", "source.net_profit > -10", "source.net_profit > 10"]
VERBS = {
    "to-databricks": convert_ossie_model_to_databricks,
    "from-databricks": convert_ossie_model_from_databricks,
}


def model(saved_filter, source=SOURCE):
    # The current schema carries structured nonportable_extensions, not the old
    # Java converter's JSON-encoded custom_extensions field. This is not a migration.
    data = {"_v": 1, "filter_source_table": "orders", "filter_source_query": SOURCE}
    if saved_filter is not None:
        data["filter"] = saved_filter
    return {
        "version": "0.3.0.dev0",
        "name": "orders",
        "datasets": [
            {
                "name": "orders",
                "source": source,
                "fields": [
                    {"name": "amount", "expression": {"sql": "amount"}},
                    {"name": "net_profit", "expression": {"sql": "net_profit"}},
                ],
                "metrics": [{"name": "revenue", "expression": {"sql": "SUM(amount)"}}],
            }
        ],
        "nonportable_extensions": [{"vendor_name": "DATABRICKS", "data": data}],
    }


def cli(tmp_path, verb, document, *extra, expected=0):
    input_path = tmp_path / "input.yaml"
    output_path = tmp_path / ("deployment" if verb == "deploy" else "output.yaml")
    input_path.write_text(yaml.safe_dump(document, sort_keys=False), encoding="utf-8")
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "ossie_databricks.cli",
            verb,
            str(input_path),
            "-o",
            str(output_path),
            *extra,
        ],
        env={**os.environ, "PYTHONUTF8": "1"},
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    assert result.returncode == expected, (result.stdout, result.stderr)
    if expected:
        assert not output_path.exists(), "Rejected input must not produce output"
        return result
    assert not result.stderr, result.stderr
    if verb == "deploy":
        return {
            p.relative_to(output_path).as_posix(): p.read_text(encoding="utf-8")
            for p in output_path.rglob("*.yaml")
        }
    return output_path.read_text(encoding="utf-8")


def witness(source):
    # Only our small, synthetic SQL source is evaluated. SQLite is not used to
    # assert Databricks syntax, permissions, metric-view execution or equivalence.
    assert source in {SOURCE, "SELECT * FROM orders WHERE net_profit > 10"}
    with sqlite3.connect(":memory:") as db:
        db.execute("CREATE TABLE orders(net_profit INTEGER, amount INTEGER)")
        db.executemany(
            "INSERT INTO orders VALUES (?, ?)", [(-5, 100), (5, 200), (15, 300)]
        )
        return db.execute(f"SELECT SUM(amount) FROM ({source})").fetchone()[0]


@pytest.mark.parametrize("mode", ["api", "cli"])
@pytest.mark.parametrize("verb", list(VERBS))
@pytest.mark.parametrize("saved_filter", FILTERS)
def test_interchange_preserves_filtered_source(tmp_path, mode, verb, saved_filter):
    original = model(saved_filter)
    before = copy.deepcopy(original)
    if mode == "api":
        result = VERBS[verb](original)
        assert not result.warnings
        output = result.value
    else:
        output = cli(tmp_path, verb, original)
    converted = yaml.safe_load(output)
    assert original == before
    assert converted == original
    assert witness(converted["datasets"][0]["source"]) == 500


@pytest.mark.parametrize("mode", ["api", "cli"])
@pytest.mark.parametrize("verb", list(VERBS))
def test_current_source_wins_over_stale_extension(tmp_path, mode, verb):
    source = "SELECT * FROM orders WHERE net_profit > 10"
    original = model("source.net_profit > -10", source=source)
    output = (
        VERBS[verb](original).value if mode == "api" else cli(tmp_path, verb, original)
    )
    converted = yaml.safe_load(output)
    assert converted["datasets"][0]["source"] == source
    assert converted["nonportable_extensions"] == original["nonportable_extensions"]
    assert witness(converted["datasets"][0]["source"]) == 300


@pytest.mark.parametrize("mode", ["api", "cli"])
@pytest.mark.parametrize("saved_filter", FILTERS)
def test_local_deployment_files_keep_source_predicate(tmp_path, mode, saved_filter):
    original = model(saved_filter)
    before = copy.deepcopy(original)
    if mode == "api":
        result = deploy_ossie_model_to_databricks(
            original, catalog="synthetic", schema="reviewed"
        )
        assert not result.warnings
        files = result.value
    else:
        files = cli(
            tmp_path,
            "deploy",
            original,
            "--catalog",
            "synthetic",
            "--schema",
            "reviewed",
        )
    assert original == before
    assert set(files) == {"metric_views/orders.yaml", "orders.ossie.yaml"}
    view = yaml.safe_load(files["metric_views/orders.yaml"])
    rewritten = yaml.safe_load(files["orders.ossie.yaml"])
    assert view["source"] == SOURCE
    assert "filter" not in view
    assert witness(view["source"]) == 500
    assert rewritten["datasets"][0]["source"] == VIEW_NAME
    assert rewritten["nonportable_extensions"] == original["nonportable_extensions"]


def metric_view(predicate):
    return {
        "version": "1.1",
        "source": "synthetic.raw.orders",
        "filter": predicate,
        "dimensions": [{"name": "amount", "expr": "amount"}],
        "measures": [{"name": "revenue", "expr": "SUM(amount)"}],
    }


@pytest.mark.parametrize("mode", ["api", "cli"])
@pytest.mark.parametrize(
    "predicate",
    ["source.net_profit > 0", "source.net_profit > -10", "source.net_profit > 10"],
)
def test_wrap_references_metric_view_not_underlying_table(tmp_path, mode, predicate):
    definition = metric_view(predicate)
    before = copy.deepcopy(definition)
    if mode == "api":
        result = wrap_metric_view_in_ossie_model(VIEW_NAME, definition)
        assert not result.warnings
        output = result.value
    else:
        output = cli(tmp_path, "wrap", definition, "--name", VIEW_NAME)
    wrapped = yaml.safe_load(output)
    assert definition == before
    assert wrapped["datasets"][0]["source"] == VIEW_NAME
    assert wrapped["datasets"][0]["source"] != definition["source"]
    assert wrapped["datasets"][0]["metrics"][0]["expression"][
        "nonportable_dialects"
    ] == [{"dialect": "DATABRICKS", "expression": "MEASURE(source.revenue)"}]


def test_wrap_is_not_a_filter_definition_snapshot():
    first = metric_view("source.net_profit > 0")
    second = metric_view("source.net_profit > -10")
    assert first != second
    a = wrap_metric_view_in_ossie_model(VIEW_NAME, first)
    b = wrap_metric_view_in_ossie_model(VIEW_NAME, second)
    # Characterization of the documented name-reference contract, not acceptance
    # of view-definition pinning and not an assertion that the converter is faulty.
    assert a.value == b.value
    with sqlite3.connect(":memory:") as db:
        db.execute("CREATE TABLE orders(net_profit INTEGER, amount INTEGER)")
        db.executemany(
            "INSERT INTO orders VALUES (?, ?)", [(-5, 100), (5, 200), (15, 300)]
        )
        assert (
            db.execute(
                "SELECT SUM(amount) FROM orders WHERE net_profit > 0"
            ).fetchone()[0]
            == 500
        )
        assert (
            db.execute(
                "SELECT SUM(amount) FROM orders WHERE net_profit > -10"
            ).fetchone()[0]
            == 600
        )


@pytest.mark.parametrize("mode", ["api", "cli"])
def test_legacy_java_shape_is_not_silently_migrated(tmp_path, mode):
    legacy = {
        "version": "0.2.0.dev0",
        "name": "orders",
        "datasets": [{"name": "orders", "source": SOURCE}],
        "metrics": [
            {
                "name": "revenue",
                "expression": {
                    "dialects": [{"dialect": "DATABRICKS", "expression": "SUM(amount)"}]
                },
            }
        ],
        "custom_extensions": [
            {
                "vendor_name": "DATABRICKS",
                "data": json.dumps(
                    {
                        "_v": 1,
                        "filter": "source.net_profit > -10",
                        "filter_source_table": "orders",
                        "filter_source_query": SOURCE,
                    }
                ),
            }
        ],
    }
    if mode == "api":
        with pytest.raises(ConversionError, match="not a valid Ossie model"):
            convert_ossie_model_to_databricks(legacy)
    else:
        result = cli(tmp_path, "to-databricks", legacy, expected=1)
        assert "not a valid Ossie model" in result.stderr
