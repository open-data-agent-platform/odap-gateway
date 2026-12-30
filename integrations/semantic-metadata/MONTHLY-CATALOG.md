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

## Hand off a comparison for independent replay

The comparison above answers **do these scopes agree?** The separate replay
tool asks **does the recorded decision follow from the same inputs?** A
faithfully recorded filter difference passes replay and remains a difference.

### Prepare

1. In a trusted checkout with the locked dependencies run
   `node scripts/build-catalog-review.mjs`. Record the source revision, Node
   version and reported SHA-256 of `dist/catalog-review/review-monthly-catalog.cjs`.
   Verify the executable against an independently trusted build before running
   it. The reviewer needs only this file and Node 24.22.1, not a Gateway,
   installed packages, catalog account or warehouse.
2. Keep the exact authorized `input.json` described above as a **private**
   sidecar. The manifest and its model text can contain sensitive information.
   Use a private directory, regular single-link files, and no symlinks. Never
   attach the sidecar to a public issue or log. Do not transfer it if the
   reviewer lacks permission. The redacted packet by itself is insufficient.
3. Obtain the two review pins from the registry, one per file (`dbt.pin` and
   `catalog.pin`, UTF-8 without BOM, optional final LF or CRLF). Use the
   wrapper digest for **neither** source pin. Place the executable and private
   inputs in the working directory. Run in a POSIX shell, using new output files:

```sh
node review-monthly-catalog.cjs --authorized export input.json dbt.pin catalog.pin > handoff.json
```

Stop on nonzero exit or missing output. The envelope contains a versioned
packet and its digest over canonical packet JSON. It pins the exact bytes
of the input file, each capture and dependency, both review pins, the
format versions and the verdict with differing field names. No SQL, row,
tenant name, private path or difference value is included. Digests are
linkable; share only for the intended review.

### Replay

Deliver the trusted packet digest separately from the envelope. The reviewer
must authenticate its provenance, put it in `handoff.pin` (same pin format)
and obtain the original input and both registry pins independently. Do not
copy the digest from an untrusted handoff. Keep the original line endings
and whitespace in `input.json`; even a reformat changes the file digest.

```sh
node review-monthly-catalog.cjs --authorized replay input.json dbt.pin catalog.pin handoff.json handoff.pin > replay.json 2> gaps.json
```

For **these two commands** exit 0 indicates a complete export or consistent
replay. Check `decision.status` in the replay result for the actual verdict.
Exit 2 means blocked; read the fixed gap names on stderr. For example,
`handoff.packet.catalog.dependency:missing` means the packet omitted the
catalog dependency reference, while `input.catalog.dependency` means the
underlying evidence was not supplied. Additional fields, changed verdicts
and missing references fail even with a newly computed envelope digest.
Any other exit, crash or missing report is not a verification.

Keep the reviewer's own stdout, stderr, exit code, tool digest, input pins,
review date and notes on disagreements separately. Do not overwrite the
original decision or infer reviewer identity from a hash. Even a consistent
replay does not authenticate the issuer, check deployment, establish a job,
price or delivery, or approve a read.

### Preserve the reviewer's findings

To compare conclusions without overwriting the report under review, run
the same trusted executable with the same independently retained files.
Use fresh output paths. This is a diagnostic, not a replacement for strict
`replay`, a signature, or evidence that an independent person ran the tool.

```sh
node review-monthly-catalog.cjs --authorized findings input.json dbt.pin catalog.pin handoff.json handoff.pin > agreement.json 2> dispute-or-gaps.json
```

Read the exit code and the corresponding JSON together:

| Exit | Output | Meaning |
| --- | --- | --- |
| 0 | stdout, `comparison: agree` | The two conclusions match, including the exact axes of any differences. This does not imply equivalent metrics. |
| 2 | stderr, `comparison: disagree` | The registered and recomputed conclusions disagree on the same evidence. Preserve both for review; do not approve. |
| 2 | stderr, nonempty `gaps`, no `comparison` | Evidence cannot be compared. Resolve the missing, changed or invalid references first. |

Any other exit or missing output is not a completed comparison. Comparable
reports use `monthly-catalog-findings-v1`. They retain `recorded` and
`recomputed` decisions and their respective packet digests. For example,
if the original lists `zone` and `endExclusive` and the rerun lists
`endExclusive` and `filter`, both verdicts say `different`, yet the report
shows `shared: ["endExclusive"]`, `recordedOnly: ["zone"]` and
`recomputedOnly: ["filter"]`. No field values are reported.

Only the verdict may differ. The input bytes, source pins, dependencies,
format versions and verification limits must match exactly. The original
packet must still match its own trusted pin. A missing dependency,
unregistered edit, unknown field, duplicate or out-of-order axis, or a
status contradicting the listed differences blocks comparison. Keep both
packet digests and reports private to the authorized review.
