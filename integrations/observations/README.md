# Paired observation coverage

Compare [Snowflake metadata](../snowflake/README.md#late-exports) with
[Trino 483 probe observations](../trino/README.md#compare-with-a-retained-delivery)
offline. This checks the **same registered pairs** at two checkpoints.
A match is evidence for the expected outcome, which may be failure.
It does not establish identical SQL, data, execution, authorization, cost,
or the authenticity or completeness of either source.

Use Python 3.12 (standard library only). Keep these three files together
under a trusted directory, separate from the redacted input files:

- `integrations/observations/compare.py`
- `integrations/snowflake/reconcile.py`
- `integrations/trino/observe.py`

## Register the cases

Before examining outcomes, retain the SHA-256 of the exact UTF-8 bytes
of a local mapping file through an independent channel. Its closed JSON
shape is specific to this tool, not an ODAP receipt or an approval.

| Field | Value |
| --- | --- |
| `format` | `paired-observations-1` |
| `tenantId` | Same tenant alias on both sides |
| `accountId`, `clusterId` | Respective receiver scope aliases |
| `cases` | Nonempty array, one entry per paired request, in reporting order |

Each entry has exactly three fields:

- `snowflake`: the complete predeclared `requests` row, including role, view revision, issue time and deadline.
- `trino`: only `intentId`, `traceToken` and `user` from the planned attempt. Do not include a query ID or decision.
- `expected`: `succeeded` or `failed`. The reader maps Snowflake `success` and `fail` to these outcomes.

Cover each receiver exactly once. Order and intent IDs may differ across
platforms. Do not derive the mapping from the observed outcomes. Use the
existing readers' normalized projections, not live exports or saved reports.

## Compare checkpoints

Supply each option once. Each platform takes its fixed receiver file, the
initial delivery, then any ordered supplements. Each pins option takes
the retained file count (excluding the receiver), the retained series
digest, then the current series digest. Use the respective reader's series
formula with independently retained lowercase SHA-256 values. Empty and
replayed deliveries count. The checkpoints need not be simultaneous.

```sh
python3 -I -B -S integrations/observations/compare.py \
  --mapping mapping.json "$MAPPING_SHA256" \
  --snowflake requests.json observations.json sf-late.json \
  --snowflake-pins 1 "$SF_PRIOR" "$SF_CURRENT" \
  --trino client.json listener.json tr-repeat.json tr-late.json \
  --trino-pins 2 "$TR_PRIOR" "$TR_CURRENT"
```

Allow up to 4 MiB for the mapping, 4 MiB per receiver and 4 MiB total
for each platform's 1 to 64 deliveries. Use immutable regular files.
The reader rechecks the receiver and first delivery under the same byte
digests. Do not recompute trusted pins from an untrusted delivery.

## Check client requests as well

To check the action sent for each request, use the local mapping format
`paired-observations-actions-1` **before collecting observations**. Keep
the same top-level fields and add one `actionDigest` to every case. Use
the Gateway digest (`sha256:` followed by 64 lowercase hex digits) of
the planned canonical metric-read bytes. Cases may have different actions.
Pin this mapping independently before dispatch.

Capture the actual pre-dispatch action bytes separately at each client.
Write one UTF-8 JSON object per line, with a final newline, one line per
intent. Each line has exactly these fields:

| Field | Value |
| --- | --- |
| `mappingSha256` | Lowercase SHA-256 of the exact mapping file, without a prefix |
| `binding` | The case's full `snowflake` or `trino` object, respectively |
| `actionUtf8` | Original UTF-8 request text as a JSON string, not a digest or a reconstructed object |

Use only redacted aliases and synthetic parameters. Do not log credentials,
raw SQL or result data. The supported subset of `odap.metric-read.v1` is
canonical JSON with exactly `profile`, `target`, `metricId` and `parameters`.
Use sorted keys, no whitespace, and up to 16 parameters with ASCII names
matching `[A-Za-z_][A-Za-z0-9_]{0,62}`. Values must be booleans, safe
integers or aliases. Targets, metric IDs and string parameters are aliases
matching `[A-Za-z0-9][A-Za-z0-9_.-]{0,127}`. The tool hashes the original
text, not a normalized copy. Each journal is limited to 4 MiB, each line
to 64 KiB including its newline.

Retain both journal digests independently. Add these two options to the
comparison command above, using the new mapping file and its digest:

```sh
  --snowflake-actions sf-actions.jsonl "$SF_ACTIONS_SHA256" \
  --trino-actions tr-actions.jsonl "$TR_ACTIONS_SHA256"
```

The tool checks by intent, not journal order. Missing files, pins or
entries give `insufficient`. Duplicates, substitutions and digest conflicts
give `conflict`, even when both clients made the same mistake. Malformed
journals or requests outside the subset give `unsupported`. These journal
errors suppress coverage. The original mapping rejects action flags.

Only a complete comparison adds `clientActionsMatched`, with separate
Snowflake and Trino counts. Matching captured requests cannot fill a
missing observation or turn a cancellation into a common outcome. It
does not authenticate the clients, establish when they captured the
requests or prove the platform executed them. `sameWorkloadVerified`
therefore remains false.

## Read the report

`cases` uses zero-based mapping indexes, never private identifiers.
`retained` means both matches already existed, `new` means the pair just
became complete, and `pending` includes missing events or incomplete
usage. A Snowflake incident, Trino cancellation or no-dispatch denial is
`unsupported` for this common comparison, not a failure match.

`coverage.retained` and `coverage.current` are [matching pairs, registered
pairs]. `coverage.recovered` is [newly complete pairs, previously incomplete
pairs], or `null` for an empty denominator. Pending and unsupported cases
stay in the denominator. The per-platform summaries apply the same rule
to individual sides. If each side initially covers a different one of
two requests, paired coverage starts at [0, 2], not [1, 2].

| Exit | Status | Meaning |
| --- | --- | --- |
| 0 | matched | All registered outcomes and both current batches match. |
| 1 | conflict | Pin, scope, binding, series or common outcome conflicts. No partial counts, even if both report the same wrong outcome. |
| 2 | insufficient | A pending case or incomplete batch, including an unlinked Snowflake query even at full case coverage. A literal `-` for a missing digest gives no counts. |
| 3 | unsupported | A non-comparable outcome, or malformed/unsupported input. Only well-formed comparisons can include counts. |

Reproduce the synthetic checks from the repository root after `npm ci`:
`npx vitest run --dir tests tests/observation-coverage.test.ts`.
No server, Gateway instance or data platform login is used.
