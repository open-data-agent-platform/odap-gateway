# Offline Cost Restore Comparison

`scripts/check-restore-costs.py` compares recorded SQL/model/tool accounting in
two distinct, detached SQLite snapshots for one exact tenant. It is a local
operator diagnostic, not an execution, serving or migration gate. It requires
the accounting tables through migration 0033 in both inputs. An older schema is
an unsupported input, not evidence of zero auxiliary cost. Do not migrate an
existing production database just to run this check.

```sh
python -B scripts/check-restore-costs.py --restored restored.sqlite --reference retained-later.sqlite --tenant tenant-id
```

Use standalone, offline rollback-journal-mode copies. The existing snapshot
reader rejects a repeated file (including a hard link), missing files, WAL-mode
headers and journal/WAL/SHM sidecars. It opens with `mode=ro&immutable=1`, enables
`query_only`, and disables trusted schema functions. Never use it on a live
database or a file another process can modify. No credentials, remote databases,
warehouse jobs, model/tool calls or repair writes are used.

For each budget, the checker independently recomputes these two invariants:

- `reserved_units` equals the SQL intent holds with no SQL settlement plus the
  model/tool component holds with no component settlement.
- `spent_units + overrun_units` equals all recorded SQL and auxiliary final
  settlement amounts attributed to that budget.

The spent/overrun split is historical and is not redistributed when later holds
clear. An unexplained opening balance or out-of-band counter update is reported
as an inconsistent budget; the tool does not manufacture a balancing adjustment.
Unknown costs remain pending even when a SQL reservation is zero. Explicit final
zero bills are distinct from no bill. Python integers preserve exact sums, which
the JSON report emits as decimal micro-USD strings.

The comparison includes immutable intent, reservation and settlement columns,
budget counters, and auxiliary audit records, not only aggregate totals.
It also compares BigQuery job bindings, claim identities and delegation fields,
and billing evidence (including reference and timestamp). Lost evidence or
a renamed bill yields exit 1 even if the final SQL amounts still match.
The checker recomputes each job ID and action tag from the tenant, intent
and action digest, checks the pending receipt ID, and links each recorded
bill to its claim and final settlement by intent, receipt, actor and amount.
If present, delegated bill attribution must match the claim and job target.
Malformed bindings yield exit 2. Historical absence of evidence on both
sides is not proof of billing; use `--bigquery-bills` in metrics mode to
count unbound settlements. No external statement is needed for restore.

The comparison includes BigQuery terminal observations even before billing.
It preserves both an initial unknown byte count and a later known count
(including zero). Missing or changed observations appear under
`differences.bigquery_terminal_observations`. Conflicting outcomes, invalid
byte presence, claim attribution mismatches, or a bill without a matching
terminal outcome and final receipt make the snapshot unusable (exit 2).
Every job binding requires the pending receipt, even before dispatch. Every
identified job bill requires its final receipt. The checker links each to
the intent, requester, contract, release and source revision, verifies the
trigger-written payload and creator, and requires one matching creation
event, pending before final. `differences.bigquery_receipts` includes changes
to the original receipt bytes, creation time or event sequence. A missing
link invalidates even two identical copies. These checks also run with
`--bigquery-bills`, `--bigquery-backlog` and `--bigquery-usage`. A terminal
observation alone never settles a hold or establishes a monetary charge.

It also verifies same-tenant budget/intent/component links, SQL settlement receipt linkage,
unique attribution references, and exactly one matching auxiliary audit event
per recorded transition. A settled component's reservation audit must precede
its settlement audit. SQL receipt contents and the full audit stream require the
existing [settled evidence verification](SETTLED_EVIDENCE.md) and restore checks;
this is not a replacement for those verifiers.

Output contains counts and totals, never tenant/actor IDs, operation references,
receipt bodies or input paths. Inputs exceeding 10,000 rows in any selected
inventory are rejected, not truncated. Monetary counters must be nonnegative
safe integers individually. Malformed or incomplete bindings give a generic
diagnostic without a partial success report.

Exit codes:

- `0`: selected accounting rows match and both snapshots' counters reconcile.
- `1`: records differ, or at least one budget's counters do not reconcile.
- `2`: invalid CLI arguments, unsupported snapshots/schema/scope, oversized
  inventory or unusable attribution/audit bindings; no comparison was made.

Two individually consistent snapshots may differ because a hold or late bill was
recorded between them. Two identical snapshots can both contain the same counter
error and still exit 1. Inspect and retain these differences before choosing a
recovery point; do not automatically release holds, reapply bills or retry jobs.

Every report fixes `scope` to `recorded-tenant-accounting-only` and sets
`issuerAuthenticated`, `completeWorkflowCost`, `retryAuthorized` and
`servingAuthorized` to false. Matching files cannot prove provider authenticity,
freshness, absence of omitted operations, or total workflow cost. An empty
inventory is not proof of no incurred costs. Current authority, SQL dispatch
history, retained evidence pins and external bills remain separate recovery
requirements. No independent review or production recovery is claimed.

## Single-snapshot settlement coverage

```sh
python -B scripts/check-restore-costs.py --metrics-snapshot retained.sqlite --tenant tenant-id
```

Use the same detached-copy precautions and schema as above. Each SQL intent
and each recorded model or tool reservation counts as one operation. A missing
settlement counts as pending even for a zero hold; an explicit zero bill counts
as settled. Per-kind pending amounts are holds, not estimates of actual spend.
An intent with any pending operation counts once in `pendingIntents`, even
after SQL settlement. `settledIntentRate` is the fraction of all recorded
intents with no pending operations, or null for an empty denominator.

For pending hold ages, add `--as-of 2026-12-14T00:00:00.000Z --stale-after-hours 24`
using the actual snapshot time (UTC with milliseconds) and a positive whole
hour threshold. This does not reconstruct a historical snapshot. The optional
`backlog` reports each kind's oldest pending age in milliseconds (null if none),
count at or above the threshold, and sum of those holds in micro-USD as a
decimal string. SQL waits from intent creation; model and tool waits start at
their own reservations. `staleIntents` counts each affected intent once.
Invalid timestamps, reversed accounting chronology or records later than
the supplied snapshot time give exit 2 with no report. Age alone neither
proves a missing bill nor authorizes releasing a hold.

Add `--hold-variance` to the metrics command to compare each recorded bill
with its original hold. For SQL, model and tool operations, `holdVariance`
counts settlements and bills above the hold. It sums excess and unused
amounts separately, without offsetting them. A zero bill leaves the full
hold unused; pending operations contribute neither amount. Amounts are
decimal micro-USD strings. `aboveHoldIntents` counts affected intents once.
`recordedBudgetOverrunMicroUsd` sums the historical budget counters, not
the excesses: a bill can exceed its own hold while the budget has room.
Check `countersConsistent` before relying on the recorded total.

Exit 0 means counters reconcile, not that all bills have arrived. Exit 1
reports inconsistent budgets alongside the recorded counts; exit 2 gives no
metrics for invalid inputs. This is not a pilot acceptance result.

### Locate pending SQL holds

Add `--bigquery-backlog` to the metrics command. Each pending SQL intent
counts once in `bigQueryBacklog`, including zero holds. Each stage reports
`intents` and `heldMicroUsd` (a decimal string), not incurred charges.

- `noJobBinding`: no BigQuery binding, possibly another SQL source.
- `prepared`: bound but no dispatch claim.
- `awaitingOutcome`: claimed, with neither terminal evidence nor a cancellation request.
- `cancelRequested`: a local request exists without a terminal observation.
  This does not establish delivery or cancellation.
- `succeededAwaitingBill`, `failedAwaitingBill`, `cancelledAwaitingBill`:
  the observed outcome takes precedence over a request. A later byte count
  does not create a second hold.

A final SQL settlement, including a zero charge, removes the intent from
these counts even if model/tool costs remain open. This breakdown alone
does not change the exit status for pending holds. Invalid job links or
conflicting request attribution yield exit 2. It does not contact BigQuery,
authorize retries or release funds.

### Measure receipt-backed BigQuery usage

```sh
python -B scripts/check-restore-costs.py --metrics-snapshot retained.sqlite --tenant tenant-id --bigquery-usage
```

`bigQueryUsage.boundJobs` counts the tenant's retained job bindings.
`unboundIntents` are excluded, not assumed to be BigQuery traffic. Each
bound job counts once in `byStage`: a settlement without identified job
billing evidence is `unlinkedSettlement`; otherwise jobs without bills are
`unclaimed`, `awaitingOutcome` or `terminalWithoutBill`. Only bill-linked
settlements with matching receipts count as `succeeded`, `failed` or
`cancelled`. An explicit zero bill counts. Pending auxiliary costs remain
visible in the surrounding report.

`firstSuccessMs` measures from the earliest bound intent creation to the
first recorded successful observation with a linked final bill (null if
none). It excludes setup before admission and is not warehouse run time.
The first observation fixes the week, even if byte enrichment or the bill
arrives later. Weeks start Monday at 00:00 UTC. `activeWeeks` counts distinct
successful weeks across requesters. `successfulRequesters` counts distinct
intent principals; `repeatWeeklyRequesters` requires two or more weeks and
`consecutiveWeeklyRequesters` requires adjacent weeks for the same principal.
`longestRequesterStreakWeeks` is zero without successes.

Malformed or reversed job times invalidate usage metrics. With both backlog
timing flags, job evidence later than capture is also rejected. These are
local records, not proof of provider execution, historical eligibility,
independent user identities or pilot acceptance.

### Measure recorded BigQuery receipt delays

```sh
python -B scripts/check-restore-costs.py --metrics-snapshot retained.sqlite --tenant tenant-id \
  --bigquery-usage --bigquery-receipt-timing --as-of 2026-01-31T23:59:59.999Z --stale-after-hours 24
```

Supply the actual detached capture time, not the time of analysis. The
timing option requires usage and both backlog flags. In
`bigQueryUsage.receiptTiming`, `finalized` measures milliseconds from the
first terminal observation to the creation of the matching final receipt
(also checked against its audit event). The payload's `recordedAt` is the
bill time, not the end of this interval. Later byte enrichment does not
restart the clock. Each bill-linked job contributes once, including zero
charges. `byOutcome` splits these same samples by success, failure and
cancellation. Each group reports `samples`, nearest-rank `p50Ms` and
`p95Ms`, `maxMs` (all three null without samples) and `above5000Ms` (strictly
over five seconds). The backlog's hour threshold does not change this count.

`awaitingBill` covers only `byStage.terminalWithoutBill`: job count, oldest
wait at capture (null when empty) and count already over five seconds.
These unfinished waits, unlinked settlements and jobs without a terminal
observation never enter the percentiles. Pending receipt creation must
fall between preparation and claim (or capture if unclaimed), and final
receipt creation between billing and settlement. Reversed clocks or
post-capture records invalidate the report (exit 2).

This interval includes waiting for billing. It excludes the time from
warehouse completion to observation and from receipt creation to client
visibility. It cannot establish end-to-end latency or a service-level pass.

### Compare a detached model/tool statement

Add `--auxiliary-bills statement.json` to the metrics command. Supply a
private, normalized UTF-8 JSON file for the same tenant and retained period
(at most 8 MiB and 10,000 bills). Use exactly these fields:

```json
{"tenantId":"tenant-id","bills":[{"operationRef":"model:1","reference":"bill:1","status":"final","unit":"micro-USD","actualMicroUsd":12}]}
```

Operation and bill references must each be unique, 1–256 characters
from `A-Z a-z 0-9 : . _ / -`. Amounts are integers from 0 to 9007199254740991.
Duplicate fields, ambiguous references or invalid input yield exit 2.

`auxiliaryBills` counts matches by operation reference. A different bill
reference or amount is `changed`. A settlement without a statement row is
`ledgerOnly`; a statement row without a reservation is `statementOnly`.
Open reservations are `pendingWithBill` or `pendingWithoutBill`, with an
explicit zero bill counting as present. Any non-match, including pending,
also triggers exit 1. No identifiers are printed and no ledger is changed.
This option alone does not authenticate the issuer, compare SQL bills or detect
operations absent from both inputs.

### Compare detached BigQuery charges

Add `--bigquery-bills jobs.json` to the metrics command, alone or together
with `--auxiliary-bills`. Use the same tenant, retained period and file limits
as above. Each normalized final charge has the shape used by the job adapter:

```json
{"tenantId":"tenant-id","bills":[{"tenantId":"tenant-id","jobReference":{"projectId":"demo-project","location":"US","jobId":"odap_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"},"reference":"bill:1","amount":0,"unit":"micro-USD","status":"final"}]}
```

`bigQueryBills` matches exact project, location and job ID within the tenant.
Both that tuple and the charge reference must be unique. References start
with an ASCII letter or digit, followed by up to 127 letters, digits or
`: . _ -`. Amounts use the same integer range as above. Invalid statements
or inconsistent local evidence (including receipt, actor or amount) exit 2.

Prepared jobs without a dispatch claim are `unclaimed` and do not by
themselves fail comparison. Claimed jobs awaiting settlement count as
`pendingWithBill` or `pendingWithoutBill`. SQL settlements without BigQuery
evidence count as `unboundSettlements`, including other SQL sources in a
mixed snapshot. Neither unclaimed jobs nor unbound settlements consume
statement rows. Pending, unbound, `ledgerOnly`, `statementOnly` or `changed`
(reference or amount) counts trigger exit 1. A match does not authenticate
the issuer or prove completeness. This check never fetches or settles bills.

Regression coverage: `tests/restore-cost-accounting.test.ts` creates actual
migrated synthetic SQLite databases, takes point-in-time copies across pending,
SQL-settled and auxiliary-settled phases, and verifies unchanged snapshot bytes
and exported auxiliary evidence after restoration. Adversarial copies exercise
lost rows, changed attribution, counter drift, audit damage and input boundaries.
