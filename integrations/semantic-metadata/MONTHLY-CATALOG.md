# Compare a monthly dbt metric with an offline catalog capture

This local review tool compares a narrowly defined count of active cards.
It never executes a query. The operator must have permission to review
the captures. Use redacted, isolated files. Do not include credentials,
results or personal data. The two expected digests come from a trusted
review registry, **not** from the submission being checked.

## Build and run

From the repository root with Node 24.22.1 and the locked npm dependencies
including development tools, in a POSIX shell:

```sh
node_modules/.bin/esbuild integrations/semantic-metadata/monthly-catalog-cli.ts \
  --bundle --platform=node --packages=external --outfile=.tmp/monthly-catalog.cjs
node .tmp/monthly-catalog.cjs --authorized "$DBT_PIN" "$CATALOG_PIN" < input.json
```

Keep the bundle under the checkout so that external dependencies resolve.
The flag records operator intent, not authentication. Input is one UTF-8
JSON object without BOM or duplicate keys, at most 20 MiB. The only keys
are `dbt` and `catalog`. Both contain exactly `capture`, `dependency` (the
two original strings, including line endings) and `review`; only `dbt`
also contains `field`. Do not round-trip a YAML or JSON capture through
a serializer before checking its digest.

- Both reviews use [MonthlyReview](monthly-scope.ts). Use the same tenant
  and metric name. Scope facts include a half-open local date interval,
  grain, unit, zone, filter and threshold. Set captureDigest and
  dependencyDigest to the respective SHA-256 digests of the UTF-8 strings.
- **dbt:** source `dbt`, dbt-core 1.12.7, Postgres manifest v12. Capture
  the reviewed manifest; supply its model raw_code as dependency. Use the
  pinned [FieldReview](../dbt/field-impact.ts) for this exact capture.
  The supported path counts card_id by report_month and is_active,
  derived from successful_txn_count under a reviewed minimum-N revision.
  Pin the canonical object `{review, field}`, not just the manifest.
- **Catalog:** pin the canonical `review` object. Its dependency string
  is a normalized JSON record (8 KiB maximum), profile `monthly-input-v1`,
  with exactly these additional fields: provider (the review source),
  tenantId, instance, view, revision, metric, relation, captureDigest,
  grain, uniqueRows (true), zone, start, endExclusive and
  minimumSuccessfulTransactions. Use pseudonymous instance and revision
  identifiers and three-part view and relation names. Unique rows and
  upstream derivation are reviewer attestations, not inferred from SQL.

All digests use `sha256:` followed by 64 lowercase hex digits. Canonical
objects use [canonicalControlJson](../../lib/control-objects.ts).
Catalog capture limit: 64 KiB. Choose **one** of:

| Review source | Capture format | Limitation |
| --- | --- | --- |
| `unity-catalog` | [Modeled metric view YAML 1.1](../unity-catalog/README.md), one matching COUNT(*) measure, tenant_id and report_month dimensions with identical column expressions, exact filter `is_active = true` optionally followed by ` AND is_closed = false` | No workspace request, deployment check, policy test or general SQL comparison |
| `snowflake` | Operator-normalized JSON with profile `snowflake-monthly-projection-v1`, account (instance), view, revision, relation, measure (metric), aggregate `COUNT_ROWS`, filter (review filter) | Not native DDL, a query log, role verification or proof of execution |

Exit 0 means same **within the pinned scope**. Exit 1 reports known
difference keys; exit 2 means unknown, including missing pins, evidence
gaps or unsupported inputs. A process failure or missing report is not
a comparison. No outcome grants authority. Retain the pins separately
and have a reviewer inspect the underlying sources before acting.

For synthetic reproduction, follow the [isolated dbt instructions](../../tests/cards-engine/README.md)
through the cards-dbt suite; no PostgreSQL server is required for this
comparison. [Cases](../../tests/cards-dbt/scope.integration.ts) cover a real
parsed dbt fixture and synthetic catalog encodings, not vendor acceptance.
