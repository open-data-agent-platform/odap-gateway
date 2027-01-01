# Snowflake request correlation (offline)

Use this when a receiver already has an expected ODAP intent per SQL turn
and an authorized operator can supply a sanitized metadata export. It checks
whether the two records agree, **not** whether a query was approved or whether
the source is genuine. It is not a Snowflake execution connector.

| Surface | Supported | Outside this check |
| --- | --- | --- |
| Reader | Python 3.11+ standard library, tested on 3.12 | No Gateway installation, SDK, credential or network access |
| Input | `odap-snowflake-correlation/v1`, operator-normalized, one tenant and account per pair | No native event dump, DDL, SQL, result data or credentials |
| Correlation | One expected request and SQL span per trace, one query per span | No inferred joins, fan-out, role inheritance, secondary-role checks or completeness proof |

## Prepare the pair

Retain a receiver manifest independently of the export. Do not derive the
expected role from the query being checked. Both files are UTF-8 JSON objects
(maximum 4 MiB each, exact keys, no duplicate keys). Use these common fields:

- `profile`: the literal version above.
- `tenantId`, `accountId`: stable opaque aliases. Isolate each scope **before**
  aliasing, use the same mapping on both sides, and do not mix accounts.
- `cutoffAt`: shared observation horizon. All times use UTC, exactly
  `YYYY-MM-DDTHH:mm:ss.sssZ`. For later arrivals, retain the original
  pair and pin the [ordered supplements](#late-exports) separately.

Add these arrays to the indicated file. Every listed field is required.
IDs are case-sensitive pseudonyms, 1–128 ASCII letters, digits, underscores
or hyphens, starting with a letter or digit. Never send names or free text.

| File / array | Record fields |
| --- | --- |
| Receiver / `requests` | `intentId`, `requestId`, `agentId`, `threadId`, `traceId`, `principalId`, `roleId`, `viewId`, `definitionDigest`, `issuedAt`, `dueAt` |
| Export / `views` | `viewId`, `definitionDigest`, `observedAt` |
| Export / `spans` | `requestId`, `agentId`, `threadId`, `traceId`, `viewId`, `definitionDigest`, `spanId`, `queryId`, `observedAt` |
| Export / `queries` | `queryId`, `principalId`, `roleId`, `endedAt`, `outcome`, `observedAt` |

Use unique intent, request and trace IDs in the nonempty receiver set.
`dueAt` is the receiver's observation deadline, not an authorization expiry.
`observedAt` is the first capture time of the specific projection, not a replay time.

1. Bind the view alias to a specific [semantic view](https://docs.snowflake.com/en/user-guide/views-semantic/sql).
   Use lowercase SHA-256 of the exact privately retained definition bytes
   for `definitionDigest` (for example an authorized [GET_DDL](https://docs.snowflake.com/en/sql-reference/functions/get_ddl)
   snapshot encoded as UTF-8). Keep extraction settings stable. A byte match
   does not prove semantic equivalence or which revision actually ran.
2. Use [Cortex Agent monitoring](https://docs.snowflake.com/en/user-guide/snowflake-cortex/cortex-agents-monitor)
   for turn and span context. Require explicit mappings from the request
   to the trace, SQL span, view revision and query ID. These are **not**
   guaranteed native fields. Never substitute a thread ID or nearest timestamp.
3. From [Account Usage query history](https://docs.snowflake.com/en/sql-reference/account-usage/query_history)
   map query ID, user, active role, end time and execution status
   (`success`, `fail`, `incident`). The reader's role is not the query role.
   Exclude unrelated history. Omit unavailable observations rather than inventing
   IDs or outcomes. If there is no independent expectation, do not claim a match.

## Run and interpret

Supply previously retained, lowercase SHA-256 pins of both exact files.
Hashing untrusted files upon arrival is not an independent integrity check.

```sh
python3 -I -B -S integrations/snowflake/reconcile.py requests.json observations.json \
  --requests-sha256 "$REQUESTS_SHA256" --observations-sha256 "$OBSERVATIONS_SHA256"
```

Read the **batch** status and process exit code before using any row.
The one-line JSON report uses zero-based receiver indexes, not source identifiers.

| Exit | Status | Meaning |
| --- | --- | --- |
| 0 | `matched` | All observations correlate. Check `recordedOutcome` separately; even a failed query can match. `late` means some evidence arrived after the deadline. |
| 1 | `conflict` | Pin, scope, cutoff, binding, chronology or uniqueness conflict; also covers unexpected requests and view revisions. Takes precedence over incomplete observations. |
| 2 | `insufficient` | Missing view, span or query, or unlinked history. `overdue` means the cutoff has passed the deadline, not that a query failed. |
| 3 | `unsupported` | Unreadable or malformed input, unknown version, future observation or invalid receiver set. |

Identical rows count once, even with reordered keys. Different captures
under one identity are not silently merged. No cost is inferred from a
duplicate or absent event; credits, currency and hard budget enforcement
are outside this profile. This report is not a signed receipt.

## Check SQL generation, admission and client return separately

For one initial pair, optionally pin a third file. A [Cortex Analyst SQL
generation](https://docs.snowflake.com/en/user-guide/snowflake-cortex/cortex-agents-mcp)
does not establish submission. A [SQL API 202 response](https://docs.snowflake.com/en/developer-guide/sql-api/handling-responses)
does not establish completion. A successful history row alone cannot tell
you whether the client received the result.

Use the same JSON, size, alias and timestamp rules as above. Set
`profile` to `odap-snowflake-stages/v1`, repeat `tenantId`, `accountId`,
`cutoffAt`, and bind `requestsSha256` and `observationsSha256` to the exact
two original files. Include all three arrays below. Use an empty array
for an unavailable stage; never synthesize later records from earlier ones.
These are operator projections, not native response fields.

| Array | Required fields |
| --- | --- |
| `generations` | `requestId`, `agentId`, `threadId`, `traceId`, `viewId`, `definitionDigest`, `intentId`, `statementDigest`, `generatedAt` |
| `admissions` | `requestId`, `intentId`, `statementDigest`, `queryId`, `principalId`, `roleId`, `acceptedAt` |
| `returns` | `requestId`, `intentId`, `queryId`, `principalId`, `returnedAt` |

Use lowercase SHA-256 over the exact UTF-8 statement bytes at generation
and submission; never include SQL or result rows. Record admission only
with independent acceptance evidence and an explicit job mapping to the
span and history. Do not assume an API handle is a history ID. Record
return only for successful, complete result receipt at the calling client,
not a polling response, partial fetch or downstream delivery. Use event
times from issue through generation, acceptance, query end and return,
in that order, up to the cutoff. Generation must not postdate the SQL
span observation. History **capture** can occur after client return.
This mode supports at most one event per stage per request. Duplicates,
cross-request job reuse and contradictory records are conflicts even when
other stages are missing. Do not combine `--stages` with series or supplement
options. For late history, use [the follow-up check](#follow-up-with-the-original-stages).

```sh
python3 -I -B -S integrations/snowflake/reconcile.py requests.json observations.json \
  --requests-sha256 "$REQUESTS_SHA256" --observations-sha256 "$OBSERVATIONS_SHA256" \
  --stages stages.json --stages-sha256 "$STAGES_SHA256"
```

Check the batch status first and require `stageProfile` on stage reports.
`generationRecorded`, `admissionRecorded` and `clientReturnRecorded` indicate
record presence only. False means unknown, not zero activity. For example,
history success without a client receipt gives exit 2,
`recordedOutcome: success`, `missing: ["client_return"]`, and `resultReturnCorrelated: false`.
Only a complete success chain can set the last flag to true. Failure or
incident history can match without a return; a positive return then
conflicts. Even a full match cannot authenticate the exports, authorize
a read, prove live execution, establish cost or verify end-user delivery.
Omit both stage options to run the original pair check. Supplying only
one is unsupported. Spell out each pin once.

## Late exports

If query history arrives after the spans, keep both initial files intact.
Each supplement uses the same export envelope, including empty arrays for
tables with no additions. Use the same tenant, account and alias mapping.
Supply a strictly later `cutoffAt` for each delivery. Do not add requests
or change their deadlines; start a separate batch for a new cohort.

```sh
python3 -I -B -S integrations/snowflake/reconcile.py requests.json observations.json \
  --requests-sha256 "$REQUESTS_SHA256" --observations-sha256 "$OBSERVATIONS_SHA256" \
  --supplement late-1.json --supplement late-2.json --series-sha256 "$SERIES_SHA256"
```

For this example, compute the series pin from the independently retained
lowercase SHA-256 digests of the exact bytes, in delivery order:

```python
import hashlib
import json

frame = [
    "odap-snowflake-exports/v1",
    requests_sha256,
    [observations_sha256, late_1_sha256, late_2_sha256],
]
series_sha256 = hashlib.sha256(
    json.dumps(frame, separators=(",", ":")).encode("ascii")
).hexdigest()
```

Always pass the latest trusted series pin when reviewing a series, even
when no supplements arrived. It detects omission, replacement and reordering
relative to that list. Without either option the command checks only the
initial pair. A supplement without a series pin is unsupported. Allow at
most 64 exports totaling 4 MiB before deduplication, including the first
export, plus the original 4 MiB receiver limit.

- A new row must have `observedAt` **after** the preceding cutoff and no
  later than its own cutoff. A query may have ended earlier. Exact replays
  keep their first capture time and count as duplicates even across files.
- The report uses the original request indexes and the final cutoff for
  `overdue`. Check the batch status before reading results.
  `observationBatches` counts the pinned files, not successful queries.
- The reader rechecks every link across all files. A late span can link
  an earlier orphan query or reveal that two turns shared a query ID.
  A changed outcome is a conflict, not a correction. The reader never
  submits a query or rewrites the original files.

### Compare with a retained delivery

Keep the export count and series digest from the last review separately
from the next delivery. A replacement history with its own new digest
can match the current check alone. For example, if the earlier review
covered the first export and one supplement, run:

```sh
python3 -I -B -S integrations/snowflake/reconcile.py requests.json observations.json \
  --requests-sha256 "$REQUESTS_SHA256" --observations-sha256 "$OBSERVATIONS_SHA256" \
  --supplement late-1.json --supplement late-2.json --series-sha256 "$SERIES_SHA256" \
  --retain-series 2 "$PRIOR_SERIES_SHA256"
```

The earlier pin uses the same frame and request bytes with just the first
two export digests. Count all exports, including empty ones, not requests
or observations. Supply this option once (1 to 64 files). Both pins must
match. A shortened or rewritten prefix yields `conflict` with reason
`retained_series` and no rows. A retained pin cannot replace the current pin.

For comparable batches (`matched` or `insufficient`), `seriesContinuity`
reports `previousStatus`, `retainedBatches`, `appendedBatches` and four
lists of zero-based receiver indexes: `retainedMatches`, `newMatches`,
`unresolved` and `denied`. The last is always empty here: Snowflake
correlation cannot establish pre-dispatch denial. Matches include failed
queries. The previous review uses its original cutoff; the current result
uses the latest one. Unlinked queries can still make the batch insufficient.
These are evidence changes, not new executions or proof of archive completeness.

The [Trino reader](../trino/README.md#compare-with-a-retained-delivery)
uses the same grouping rule, not the same digest or row identities.
Run the shared cases with `npx vitest run --dir tests tests/snowflake-reconciliation.test.ts tests/trino-observation.test.ts -t "retained delivery series"`.

For independently registered Snowflake and Trino requests, use
[paired observation coverage](../observations/README.md) to check both series together.

### Follow up with the original stages

When the client recorded a return but query history was missing at the first
cutoff, keep the original three files and their trusted pins. To check a new
delivery against that same receipt, use `--follow-stages` **instead of** `--stages`:

```sh
python3 -I -B -S integrations/snowflake/reconcile.py requests.json observations.json \
  --requests-sha256 "$REQUESTS_SHA256" --observations-sha256 "$OBSERVATIONS_SHA256" \
  --follow-stages stages.json --stages-sha256 "$STAGES_SHA256" \
  --supplement late-1.json --series-sha256 "$SERIES_SHA256" \
  --retain-series 1 "$PRIOR_SERIES_SHA256"
```

Here the prior series contains only the first export; the current series
contains both. Use the frame above for each. The series pins do **not**
cover the stages file: supply its separately retained original pin, not
a fresh digest of a replacement file. At least one export must follow
the retained prefix. Only the export cutoff advances; generation, admission
and client return must still fall within the original window.

Both sides of `seriesContinuity` now require the stage checks. A late
success can corroborate an earlier return only if the job and identity
agree and the query ended by the return time. A success with no receipt
stays unresolved. A failed query can match without a return but contradicts
a positive receipt. No match verifies downstream delivery or cost.

To reproduce the synthetic checks from a checkout with test dependencies
installed, run `npx vitest run tests/snowflake-reconciliation.test.ts tests/snowflake-stages.test.ts`.
The suite runs the script alone in a temporary directory with isolated
Python. Set `ODAP_TEST_PYTHON` to override the interpreter.
