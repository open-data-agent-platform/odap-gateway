# Evidence coverage of recorded attempts

`readEvidenceCoverage(access)` takes one read-only SQLite snapshot and
returns counts only. An active tenant owner receives zeroes for an empty
tenant. A missing tenant, non-owner or inactive membership returns `null`,
not a zero-activity report. The inventory does not contact a warehouse or
billing provider or perform migrations.

## Reading the counts

Open **Evidence coverage** in the local Gateway footer, enter the tenant ID,
and select **View coverage**. The page shows counts, not receipt records or
money. Only a valid, balanced report with zero recorded attempts is shown as
empty. An expired session offers sign-in; denied access, unavailable storage
and malformed reports never produce zeroes. Editing the tenant, refreshing or
hiding the page clears the previous report. No tenant or report is persisted
by the component. The static HTML contains no counts or signed sessions.

The local Worker implements `GET /api/control/{tenant}/evidence-coverage`.
The in-process MCP tool `odap_evidence_coverage` accepts only
`{"tenantId":"..."}`. The host supplies the signed session separately on
each call; tool arguments, client metadata and identity headers cannot assign
ownership. Both use the [same request handler](../lib/coverage-request.ts).

An active tenant owner receives `{ok:true,coverage:{...}}`, including zeroes
for an empty tenant. Without a valid session the REST response is 401; absent,
inactive or non-owner memberships give 403, including loss of ownership
between the session check and the inventory query. A storage failure gives
503, not a zero report. REST responses are not cacheable. The MCP tool returns
the same body in its text result and sets `isError` on denial or failure.

The [MCP handler](../lib/coverage-mcp.ts) supports post-initialization
`tools/list` and `tools/call` in memory; listing reveals only static descriptions
of the coverage tool, the [budget reconciliation tool](BUDGET_RECONCILIATION.md#local-mcp-read),
the [stored job recovery tool](BIGQUERY_JOB_RECOVERY.md#local-mcp-stored-recovery-tool),
the [settled evidence tool](SETTLED_EVIDENCE.md#local-mcp-settled-evidence-tool)
and the [cancellation request evidence tool](CANCELLATION_EVIDENCE.md#local-mcp-cancellation-evidence-tool).
It is not a listening server, an OAuth integration or an
independently tested MCP client. There is no tool to execute SQL.

### Compare REST and MCP inventories offline

Capture the raw successful REST body and the MCP tool's decoded
`content[0].text` for the same tenant during a quiet interval. Save each as
compact UTF-8 JSON without headers, credentials or the RPC envelope. Each
file may have one trailing newline and must be at most 16 KiB.

```sh
npm run evidence:build
node dist/evidence/scripts/compare-coverage.js rest.json mcp.json
```

Exit 0 means all eight counts agree. Exit 1 emits both inventories and names
the differing counters; check capture timing and tenant selection before
investigating a policy discrepancy. Exit 2 means invalid usage or input, with
no partial report. The tool rejects unbalanced counts and reformatted JSON.

Each input digest covers the exact file bytes, including any newline. Pending
combines outstanding outcomes and bills. The attributed settlement fraction
uses admitted attempts only, excluding missing-release refusals; it is null
without admissions. Missing evidence and unattributed settlements stay separate.
Keep capture times and tenant provenance independently: neither response
identifies its tenant or observation time. Equal counts cannot prove identical
records, independent clients, policy parity or pilot acceptance. Bypass attempts
are unknown, not zero, without separate traffic records.

For a closed accounting period, append `--require-attribution` as the last
argument (after any traffic and inventory files). Matching counts alone normally exit 0
even when both clients report missing evidence. This option also exits 1
if either capture has no admissions or any admission lacks an attributed
settlement. Inspect `attributionGaps.rest` and `attributionGaps.mcp` for
`noAdmissions` or the affected bucket names. A pending bill is still pending,
not a confirmed loss. Refusals are not admissions. Empty gap lists do not
override traffic discrepancies or establish complete traffic or pilot acceptance.

### Check a pinned settlement inventory

Compare both closing captures with the settled SQL files for **all budgets**
of that tenant. Use the [separately retained inventory digest and manifest](SETTLED_EVIDENCE.md#check-a-retained-set)
and 1 to 100 bundles in manifest order. Place this option after any traffic
arguments and before the optional final `--require-attribution`.

```sh
node dist/evidence/scripts/compare-coverage.js rest.json mcp.json --pinned-inventory inventory.sha256 pins.jsonl TENANT first.json second.json
```

For up to 1,000 files use [detached batches](SETTLED_EVIDENCE.md#verify-detached-batches):

~~~sh
node dist/evidence/scripts/compare-coverage.js rest.json mcp.json --pinned-inventory end.sha256 end.index TENANT \
  --batches a.jsonl b.jsonl --bundles exports --require-attribution
~~~

With any history mode, put `--earlier-batches` after the current lists
and before `--bundles`. Compare both captures once against the combined
inventory, not separately against each part.

`inventory.restDelta` and `inventory.mcpDelta` each subtract the capture's
`attributedSettlements` from the verified file count. For example, two files
against three attributed settlements give -1. Refusals, pending work,
unattributed settlements and missing evidence stay in the capture reports
but outside this comparison. Even with `--baseline`, use the **entire closing
inventory**: older admissions can settle inside the window.

`inventory.outcomes` comes from the verified files, not the captures.
With cumulative `--timed-traffic` or `--timed-client-traffic`, the tool
compares the outcome mix when both captures are fully attributed and both
admission counts, observed admissions and verified file count agree.
Then `inventory.timedOutcomeScope` is `cumulative`. An observed pending
admission conflicts with the closed set. `inventory.timedOutcomeDifferences`
lists differing outcomes, is empty on agreement and is null along with
the scope when not comparable.

Either nonzero delta or a differing outcome sets `inventory.requiresReview`
and exits 1. In this mode the top-level `requiresReview` also includes
capture, traffic and requested attribution checks. `countsMatch` still
compares only the two captures. Invalid pins, scope or files exit 2 with
no partial output. The tenant argument checks the bundles only. Equal
aggregates cannot establish record identity, capture provenance, issuer
authenticity or archive completeness.

### Check coverage at two boundaries

For two standalone SQLite backups, the [snapshot coverage check](SETTLED_EVIDENCE.md#check-tenant-settlement-coverage)
reads each tenant inventory from its own backup alongside the receipts.
It does not require saved REST or MCP responses or detached bundles.

Combine `--baseline` with [two pinned SQL inventories](SETTLED_EVIDENCE.md#check-a-growing-sql-inventory)
to check both snapshots and the retention of every earlier settlement:

```sh
node dist/evidence/scripts/compare-coverage.js end-rest.json end-mcp.json --baseline start-rest.json start-mcp.json \
  --sql-history current.sha256 current.jsonl earlier.sha256 earlier.jsonl TENANT first.json second.json
```

Use the complete tenant-wide inventory for each boundary and supply only
the closing files, in closing order. The opening counts must agree and
cumulative admissions and missing-release refusals cannot regress.
`inventory.continuity.openingDelta` subtracts the opening attributed count
from the number of retained files. A nonzero opening or closing delta
requires review (exit 1), even if the other boundary agrees. Invalid
inputs or a changed or omitted earlier row exit 2 without a report.

`inventory.continuity.added` shows the count and outcomes of newly listed
settlements, not charges or new admissions. Two pending jobs can settle
without any new traffic. Omit traffic to leave bypass attempts unknown,
or insert a windowed traffic option and its file before `--sql-history`.
The optional final `--require-attribution` applies to the closing reports only.

With timed observations and `--sql-history` or `--paired-growth`, the tool
compares the observed outcomes to **additions only** when both boundaries
are fully attributed, both pinned inventories match their capture counts,
and at least one new admission was observed with as many new settlements.
The scope is then `window-additions`. For example, with ten existing and
two new settlements, reporting two successes when one new receipt records
a cancellation gives `["succeeded","cancelled"]` and exit 1.

An opening job still awaiting its bill can settle inside the window.
In that case the tool leaves the outcome comparison null, even if totals
coincide. A closing inventory alone also cannot establish which settlements
are new. A null comparison is not agreement. Traffic and archive checks
still run independently.

### Reuse paired SQL and cost inventories

To check coverage with the **same pins** used for budget reconciliation,
use a [paired inventory](SETTLED_EVIDENCE.md#check-paired-cost-exports).
Coverage is tenant-wide. A single budget's inventory may be a valid subset
but still fall short of a tenant's attributed count.

~~~sh
node dist/evidence/scripts/compare-coverage.js rest.json mcp.json \
  --paired-inventory end.sha256 end.jsonl TENANT first.sql.json first.aux.json

node dist/evidence/scripts/compare-coverage.js end-rest.json end-mcp.json \
  --baseline start-rest.json start-mcp.json --client-traffic window.jsonl \
  --paired-growth end.sha256 end.jsonl start.sha256 start.jsonl TENANT \
  first.sql.json first.aux.json first.previous.json second.sql.json second.aux.json - \
  --require-attribution
~~~

Use `--paired-history` when the two lists must contain exactly the same
intents. Use [`--paired-growth`](SETTLED_EVIDENCE.md#check-a-growing-paired-inventory)
to allow additions. Both require a baseline; traffic is optional.
The example adds the second receipt. With indexed inputs, use the same
numbered files and batch options as the paired verifier. Any invalid
auxiliary file or history conflict exits 2 without partial counts.

`inventory.auxiliary` shows closing component counts and how many listed
intents have pending charges. In history modes, `inventory.continuity.auxiliary`
includes the earlier counts, changed retained intent count, late bills and
new component counts. No charge amounts are printed. These counts come
from the verified exports, not from the coverage endpoints. SQL attribution
does not imply final model or tool bills: use the [budget check](BUDGET_RECONCILIATION.md#reconcile-a-budget-at-two-boundaries)
with `--require-settled` for that decision. Always check the top-level
`requiresReview`: a valid archive cannot resolve a discrepancy in traffic
or captured counts.

### Reconcile independent observations

Run the two-file comparison first. For the same tenant and **entire** recorded
history represented by the captures, obtain a separately reviewed traffic
inventory. Do not compare a recent log window to cumulative Gateway counts.
Supply one observation per distinct logical attempt, not per retry. Use opaque
random 64-character lowercase hex identifiers, never raw requests or user IDs.
The first JSON Lines record is the ordered pair of REST and MCP input digests
from the comparison. Each remaining record pairs an identifier with a class:

```jsonl
["sha256:<rest digest>","sha256:<mcp digest>"]
["0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","admitted"]
```

Run `node dist/evidence/scripts/compare-coverage.js rest.json mcp.json --traffic observations.jsonl`.
Use `admitted` and `missingReleaseRefusals` as defined below. Use `otherRefusals`
for known refusals outside those counters, `bypassAttempts` for independently
identified attempts outside the governed path (not necessarily successful),
and `unclassified` for unresolved observations. The CLI never infers bypasses
from missing evidence. A zero counts only what was explicitly classified in
this file. The report includes aggregate counts and file digests, not IDs.

`countsMatch` still compares REST against MCP. Each traffic delta is observed
minus recorded. Any nonzero delta, reported bypass or unresolved observation
also produces exit 1 for review. Invalid pins, duplicate identifiers, unknown
classes or inputs outside 1-10,000 observations and 1 MiB fail with exit 2
and no report. Capture binding does not authenticate the source, classifications,
tenant or time range, prove complete traffic coverage, or establish pilot acceptance.

### Reconcile a shorter traffic window

Capture the same tenant through both clients at two quiet boundaries. Compare
each pair separately to get its digests. Put four digests in the first JSON
Lines array in this order: opening REST, opening MCP, closing REST, closing MCP.
Include only attempts first recorded between those snapshots.

```sh
node dist/evidence/scripts/compare-coverage.js end-rest.json end-mcp.json --baseline start-rest.json start-mcp.json --traffic window.jsonl
```

The opening counts must agree. A drop in either cumulative admissions or
missing-release refusals on either client invalidates the comparison (exit 2).
For each client, the delta is observed minus (closing minus opening). For
example, 51 admissions after 50 means one new admission, even if ten older
bills settled. The report includes opening counters and digests under
`traffic.baseline`. Closing differences still require review (exit 1).
`--require-attribution` checks the entire closing snapshot, not a cohort:
outcome buckets can change for older attempts. Verify tenant, capture order
and continuity separately; counts cannot rule out a reset followed by growth.

### Measure observed timings

Replace `--traffic` with `--timed-traffic` for either cumulative or windowed
comparisons. Keep the same digest header and unique observation hashes. Write
each row in compact JSON.stringify form:

```text
[observationHash,classification,outcome,controlMs,receiptMs,concurrent]
```

For `admitted` use `succeeded`, `failed`, `cancelled` or `pending`; otherwise use
`notAdmitted` (no Gateway admission claimed). Measure Gateway control time
excluding warehouse, model and human waits. Measure receipt time from job
finalization to first availability of its terminal receipt, not from dispatch.
Use nonnegative safe integer milliseconds, or null for missing measurements.
Pending and non-admitted rows must have null receipt time. Supply a positive
safe integer count of concurrent requests including this one at entry.

`traffic.timings` reports outcome counts, maximum observed concurrency and
nearest-rank P95 (null without samples). Control time covers all observations;
receipt time covers only terminal admissions, including failures. Missing
eligible measurements are counted separately and require review (exit 1).
Counts at or above 300 ms control time and above 5000 ms receipt time are
descriptive, not exit conditions. Exit 0 does not certify performance.
The `byOutcome` field in each timing report, including each client report,
gives the same duration and concurrency measures for `succeeded`, `failed`,
`cancelled`, `pending` and `notAdmitted` separately. For the last two,
receipt samples and missing counts are both zero. A slow failure can thus
remain visible even when successes dominate the overall P95. These groups
use the observed labels; verified files can corroborate aggregate outcome
counts, not individual durations or client assignments.

Retain hardware, workload, timing methodology and raw observations separately:
the tool cannot verify clocks, outcomes or completeness from aggregate captures.

### Time the local delegated BigQuery path

From the repository root with Node 24.22.1 and development dependencies:

```sh
node node_modules/vitest/vitest.mjs run --environment node --pool=forks --maxWorkers=1 --reporter=verbose --silent=false tests/bigquery-control-timing.test.ts
```

The `local-bq-timing` cases use an independently admitted synthetic metric
read and a fresh SQLite control store per attempt. The local Node
binding is shared with the PostgreSQL tests. One process starts batches of
one or four promises, each with its own writer and read-only connection.
This measures event-loop overlap, not contention for one shared database.
No model, warehouse, credential service or billing API is called.

Control time runs from job preparation through compilation, one local
handoff, terminal observation, immediate synthetic bill reconciliation and
the first committed read of both settlement and final receipt. Receipt time
starts at the injected terminal signal. Missing or mismatched receipts and
amounts fail the test. Excluded: setup, approval, admission, HTTP, provider
execution, polling delay and waiting for a final charge. Use the output only
after normal process exit with all cases passing.

Standalone Windows x64 runs, Intel Core i7-1065G7, 8 logical processors,
16 GB RAM, Node 24.22.1, SQLite 3.53.4 (WAL, FULL). Each row covers 40
attempts: 24 successes, 8 failures and 8 cancellations with explicit zero
charges. Values are nearest-rank P95 milliseconds, not additive.

| Schema | Batch width | Prepare | Handoff | Observe | Settle and read | Control | Receipt |
|---|---:|---:|---:|---:|---:|---:|---:|
| 0039 | 1 | 234.05 | 273.03 | 10.31 | 15.19 | 490.53 | 23.66 |
| 0039 | 4 | 660.12 | 913.68 | 496.59 | 49.42 | 1725.98 | 516.51 |
| 0040 | 1 | 23.00 | 31.33 | 9.78 | 15.31 | 72.54 | 23.76 |
| 0040 | 4 | 59.44 | 109.97 | 90.56 | 47.97 | 256.26 | 114.41 |

Control measurements at or above 300 ms: 80/80 on 0039 and 0/80 on 0040
in these runs. All receipts matched and were visible within five seconds
under immediate synthetic billing. These local observations do not establish
D1, BigQuery or production performance. CI does not assert timing thresholds.

[Migration 0040](../db/migrations/0040_scoped_delegable_grants.sql) replaces
only the `current_delegable_grants` view. It looks up the request by tenant,
requester and request ID, then checks live eligibility using a correlated
`EXISTS`. This limits SQLite query planning work without caching an earlier
decision. No rows are backfilled. Apply the two statements together in one
transaction only on an authorized schema 0039 target after backup and
restore verification. The Worker does not run this migration.

### Measure shared SQLite writer contention

The same test file also prints `shared-bq-timing`. By default two Node
worker threads run five rounds. Set `ODAP_TIMING_STRESS=1` for the command
above to run four threads for 60 rounds instead. Each thread opens its own
control connection and read-only receipt connection on one temporary WAL
file. One tenant, budget and release are shared throughout the run. Each
round admits distinct contracts sequentially, checks the reservations, then
releases all writers together. Timers span the same operations as above,
excluding worker startup, admissions and the start barrier. The test checks
claims, receipts, settlements and balances after every round and requires
normal worker exits. There are no automatic retries.

Paired local runs on the hardware above, schema 0040, 240 attempts per run:
144 synthetic successes, 48 failures and 48 cancellations. The baseline
used the control binding from `1d1d4c3` with the same timing harness.

| First statement compiled | Control P95 (ms) | Control >=300 ms | Receipt P95 (ms) | Receipt >5 s |
|---|---:|---:|---:|---:|
| After acquiring the writer lock | 340.50 | 44/240 | 79.67 | 0/240 |
| Before acquiring the writer lock | 179.93 | 0/240 | 87.69 | 0/240 |

Both runs ended with 240 claims, 480 receipts, 240 settlements, 2304
synthetic micro-USD spent, no overrun and no outstanding reservation.
Control time improved in this comparison, while receipt P95 increased.
These are single-run observations about local SQLite contention, not
Cloudflare D1 or warehouse latency measurements.

### Compare two client cohorts

Replace `--traffic` with `--client-traffic` for cumulative or windowed reports.
Keep the same digest header. Each observation is now
`[observationHash, classification, client]`, where the last field is exactly
`"clientA"`, `"clientB"` or `"unknown"`. Assign stable labels outside the tool;
do not submit client identities. A hash must be unique across all three groups.

`traffic.clients` breaks down the five classifications by label. The aggregate
still includes unknown traffic and is compared to both inventories. Exit 1
also applies if any client label is unknown or either named cohort has no
admissions in the supplied observations (`withoutAdmissions`). A refusal or
a settlement of an earlier admission is not a new admission.

Labels describe reported clients, not the REST and MCP capture channels.
The tool cannot verify independence, assign ledger rows to clients, establish
policy parity or certify pilot acceptance. Keep the client mapping and
independent review evidence separately.

### Compare timings by client

Use `--timed-client-traffic` instead of two separate observation files.
Keep the same two-digest header for cumulative measurements, or four
digests with `--baseline`. Each following row is a compact JSON array:

```text
[observationHash,classification,client,outcome,controlMs,receiptMs,concurrent]
```

```sh
node dist/evidence/scripts/compare-coverage.js end-rest.json end-mcp.json \
  --baseline start-rest.json start-mcp.json --timed-client-traffic observations.jsonl
```

The [timing rules](#measure-observed-timings), unique hashes across all
labels and both input limits (10,000 rows and 1 MiB) still apply.
Do not mix row formats. `traffic.timings` includes every observation.
`traffic.clients.timings` reports the same measures separately for
`clientA`, `clientB` and `unknown`. Each P95 is calculated from that
group's own samples. The overall P95 is not an average of client P95s.
Concurrency is the maximum observed at entry for requests in the group,
not a count of simultaneous requests from that client alone.

For example, if 19 requests from A took 100 ms each and one from B took
900 ms, the overall control P95 is 100 ms but B's is 900 ms. No samples
means a null P95, not zero. An empty group also has null peak concurrency.
Pending and refused requests count toward control observations but do not
need a receipt measurement. Missing eligible timings, unknown labels or
either named client without admissions set `traffic.requiresReview` and
exit 1, even when both captures agree. The report does not verify clocks
or prove which client produced a particular receipt.

### Local stdio transport

A Node host can attach the [coverage transport](../scripts/coverage-stdio.ts)
to its private input/output pipes with
`serveCoverageStdio(input, output, env, sessionRequest)`. It does not open a
socket or read process credentials. The host supplies the database binding and
signed request context; nothing in the initialize message grants tenant access.
The existing function and server names are retained for compatibility. The same
negotiated session can call all five read-only tools. Recovery, settled evidence and cancellation evidence
use the host-configured delegation audience and cannot refresh provider status. No tool
grants access to another tenant or authorizes migration, retry or query execution.

1. Send a newline-delimited UTF-8 JSON-RPC `initialize` request. Inspect the
   offered local protocol version (`2025-06-18`) and tools capability.
2. If compatible, send `notifications/initialized`, then `tools/list` or
   `tools/call`. For an incompatible version, close the pipe instead.
3. End stdin to close the session. A new pipe must negotiate independently.

Each frame is limited to 64 KiB excluding the newline. A malformed complete
JSON frame receives a parse error without its contents; an oversized frame
terminates the transport. An unterminated final frame is discarded. The
[subprocess test](../tests/coverage-stdio.test.ts) uses a synthetic session
and read-only SQLite; its fixture host is not a deployment command. It tests
this single tools profile, not general MCP conformance or external adoption.

## Interpreting the counts

There are two denominators. **Recorded attempts** are the sum of durable
missing-release refusals and admitted execution intents. **Admitted** counts
only execution intents; a pre-approval refusal is not an admission. Requests
that never reached durable storage and other classes of pre-approval refusal
are outside both counts. This is not a fraction of all inbound traffic.

Each admitted intent belongs to exactly one bucket:

| Field | Evidence present in the same tenant |
|---|---|
| `pendingOutcome` | Bound pending receipt, no recorded terminal observation, bill or settlement. A prepared job need not have been dispatched. |
| `pendingBilling` | Bound pending receipt and terminal observation on a bounded claim, but no final bill or settlement. Zero measured bytes is not a zero charge. |
| `attributedSettlements` | Bounded claim, linked pending and final receipts, matching job outcome, bill reference record and matching ledger settlement (including an explicit zero). Delegated attempts also require matching audience and claim digest across observation and bill, plus matching billed project, location and job. |
| `unattributedSettlements` | Settlement with a linked terminal receipt but no per-job bill record. This includes legacy data; it does not establish when the settlement was created. |
| `missingEvidence` | No qualifying chain, including a newly admitted intent not yet prepared or conflicting monetary links. This is a gap to inspect, not a claim of data loss. |

The five buckets sum to `admitted`. The observation lookup chooses at most
one immutable sample per intent, so byte-count enrichment, repeated
reconciliation and refusal retries do not change the denominators. A standalone
receipt or job identifier is not counted as a new attempt.

On databases migrated through 0026, an existing delegated bill with absent
or contradictory provenance is a `missingEvidence` gap, not an attributed
settlement. It differs from a settlement with **no bill row**. A second
terminal sample from a different audience also disqualifies the chain; a
second active owner or a matching byte-count enrichment does not add a job.

The first terminal sample may lack a byte count. A later count (including
zero) enriches it only if the outcome agrees. If a restored database has
both `cancelled` and `failed` for the same tenant and intent, neither
sample takes precedence. The inventory keeps the admission in its
denominator but classifies it as `missingEvidence`, before or after billing.
Settled export returns no bundle. The delegated requester-by-intent lookup
returns 503 rather than a misleading pending or final receipt. These reads
do not reverse a charge or rewrite the original receipts. The normal
insertion trigger already rejects conflicting samples.

Each linked pending or terminal receipt used for classification needs exactly
one creation event for its tenant, receipt ID and object kind `receipt`.
The actor and event time must match the receipt row's creator and database
creation time (not the timestamp inside its payload). A missing, duplicate or
mismatched event makes the admission `missingEvidence`. A legacy settlement
with no prepared job need only have the event for its linked terminal receipt.
These checks neither change the denominators nor recreate missing events.

Migration 0029 protects new ordinary SQL writes to `control_object_events`.
Existing entries cannot be updated, deleted or replaced at the same sequence.
A new receipt event must be unique for its tenant and receipt, and must
match a receipt created on the same database clock tick. The normal receipt
insert trigger does this in the same statement. Upgrading does not remove
duplicates or fill old gaps; keep a damaged copy isolated. These constraints
do not authenticate the database or prevent a privileged schema or file edit.

The attributed bucket checks relational linkage, not a signed invoice, an
independently pinned checksum, the full receipt wire shape or the presence of
every audit event. Use the [settled evidence verifier](SETTLED_EVIDENCE.md)
for a specific exported bundle. No monetary totals or tenant identifiers
are returned by this inventory.
