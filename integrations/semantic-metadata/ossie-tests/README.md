# Ossie Python converter boundary checks

ODAP-maintained, offline compatibility evidence for the replacement Databricks
converter in [Apache Ossie Converters](https://github.com/apache/ossie-converters).
This is a test harness, not an Ossie intake adapter, an upstream contribution
accepted by maintainers, or Databricks runtime certification.

## Pinned Scope

- Converter: `0180d94405ffeed669535b59641c73864f25893e` (current checkout tested
  on 2026-12-06), package `apache-ossie-databricks` `0.3.0.dev0`.
- Its unchanged Ossie submodule: `35a2ea37e0d852a4da142344f743e5e6981d0598`.
- Python 3.12.14 on Windows; dependencies resolved from the converter's unchanged
  `uv.lock`. Exact runtime versions and process results are in `VALIDATION.json`.
- [PR #218](https://github.com/apache/ossie-converters/pull/218) replaced the old
  Java implementation. These results concern the current commit above, not the
  original merge commit or every intermediate revision.

The upstream Databricks package suite passes 198 tests. This additional suite
passes 37 tests, including 18 actual CLI subprocess invocations:

| Boundary | Cases |
| --- | ---: |
| Interchange preserves a filtered source despite missing, blank, widened or narrowed saved extension predicates | 16 |
| An edited current source is not replaced by stale saved source metadata | 4 |
| Local deployment-file generation keeps the source predicate | 8 |
| Wrapping references the metric view, not its underlying physical table | 6 |
| A wrapped model alone is not a snapshot of the view's filter definition | 1 |
| The legacy Java-era model shape is rejected, not silently migrated | 2 |

The same 37 checks also pass against a built wheel installed in a fresh isolated
environment, with its bundled validator verified as the one actually loaded.
These are repeated executions of the same scenarios, not 37 more distinct cases.
The wheel build, upstream lint/format and harness lint/format checks pass.

## What The Checks Establish

The synthetic source `SELECT * FROM orders WHERE net_profit > 0` remains intact
through both interchange verbs and in generated metric-view YAML. Changing
opaque `nonportable_extensions` filter metadata does not replace this source
with a wider physical-table selection. When the current source explicitly
changes to `> 10`, that source remains authoritative.

`wrap` is a different contract from the historical Java import/export path: its
dataset reads the supplied metric-view name. Two otherwise identical metric
view definitions, filtered by `> 0` and `> -10`, produce identical wrapped models
when given the same view name. A small SQLite row witness produces 500 and 600
for those predicates. This characterizes a name-reference boundary; it is not
reported as an upstream defect, nor as a live Databricks query result.

Consequently, a digest of the wrapped model cannot by itself pin the underlying
metric-view definition. A consumer requiring that guarantee still needs an
authorized view-definition/version snapshot and a separately verified binding.
This suite does not implement or authenticate that binding. It does not prove
the referenced view exists or matches the YAML supplied to `wrap`.

The current schema uses structured `nonportable_extensions`. Test inputs using
that field are new synthetic current-schema inputs, not an automatic migration
of old `custom_extensions` JSON strings. The legacy shape is checked separately
and is rejected.

## Reproduce

Use a fresh checkout and an isolated environment. Do not use credentials or
point the test at a real Databricks workspace. The command named `deploy` here
only generates files in pytest temporary directories; it does not deploy them.

```sh
git clone https://github.com/apache/ossie-converters.git ossie-converters
git -C ossie-converters checkout --detach 0180d94405ffeed669535b59641c73864f25893e
git -C ossie-converters submodule update --init ossie
cd ossie-converters/databricks
uv sync --locked --python 3.12
uv run --no-sync pytest tests
uv run --no-sync ruff check
uv run --no-sync ruff format --check
uv run --no-sync pytest /absolute/path/to/odap-gateway/integrations/semantic-metadata/ossie-tests/test_filter_boundary.py
```

`VALIDATION.json` records dependency versions, the wheel digest and normal process
results. This is one Python/platform combination, not the
upstream CI matrix. No repository-wide interop suite, live database, catalog
authorization, row-level security, deployment acceptance, independently signed
evidence, or real pilot was tested. No ODAP or Ossie specification was changed.
The harness and this review were AI-assisted.
