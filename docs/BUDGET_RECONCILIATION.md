# Combined Budget Reconciliation Read

`readBudgetReconciliation(access, budgetId)` is an internal, read-only inspection
of persisted SQL, model and tool accounting for one tenant budget. The caller
must supply an authenticated `ControlAccess`, not a principal ID from a request
body. The database statement checks current active `owner` membership in that
same tenant. A missing budget or ineligible principal returns `null`.

All counters, SQL intents, auxiliary components, settlements and audit checks are
read in one statement. There is no earlier membership result to cache, no second
read that can observe a different settlement state, and no provider access or
database write. Requester revocation does not erase liabilities; a still-current
owner may inspect them. The result contains budget/tenant scope and counts/totals,
not prompts, billing references or actor identities.

The response separates `sql`, `model` and `tool` buckets. Each reports recorded,
settled and pending component counts, recorded actual cost, and pending reserved
capacity. No bill is different from a final zero bill. All amounts are decimal
micro-USD strings computed using exact integer arithmetic. Individual stored
amounts must be nonnegative safe integers; totals can exceed that range.

`countersConsistent` checks that all pending SQL and auxiliary holds equal the
budget's reserved counter, that all recorded final liabilities equal spent plus
overrun, and that spent plus reserved does not exceed the budget limit. The
historical spent/overrun split is retained rather than redistributed. Signed
`difference` values are recomputed amounts minus recorded counters, not repair
instructions. A zero reservation without a bill still counts as pending.

`attributionConsistent` is separate. Invalid terminal SQL receipt linkage,
missing/duplicate/mismatched auxiliary audits, reversed auxiliary audit order or
a component bill bound to another operation makes it false. Unassignable records
anywhere in the selected tenant also block attribution consistency because their
budget cannot be inferred safely. Other tenants do not affect the result. These
flags do not replace full [SQL evidence verification](SETTLED_EVIDENCE.md),
[auxiliary evidence verification](AUXILIARY_COST_EVIDENCE.md), or provider bill
authentication. `consistent` is true only when both local checks pass.

The reader accepts at most 1,024 SQL intents and 1,024 auxiliary components per
budget, and bounds each serialized inventory to 4 MiB. Oversized inventories or
malformed/duplicate storage identities throw rather than returning truncated
totals. A database read failure produces a generic `Budget accounting unavailable`
error without propagating raw storage diagnostics. Missing migration 0033 is not
an empty auxiliary ledger and cannot produce a successful reconciliation.

Every result discloses `scope: "recorded-budget-accounting-only"`,
`completeWorkflowCost: false`, `issuerAuthenticated: false` and
`executionAuthorized: false`. Balanced recorded costs do not prove there were no
unrecorded operations, that records are current/authentic, or that any pending
operation may be retried. An empty inventory is not a total-cost certificate.

## Authenticated HTTP Read

`GET /api/control/{tenant}/budget-reconciliation/{id}` exposes this report through
`requestBudgetReconciliation`. A mounted installation prefixes the path with
`/gateway`. Only GET is accepted (`405`, `Allow: GET` otherwise); query parameters
are rejected (`400 invalid_budget_view`). Tenant and budget IDs must contain
1-128 ASCII letters, digits, underscores or hyphens. Responses are `no-store`.

The shared service verifies a signed, unexpired session and derives the principal
from its provider and provider ID. Email, global admin role and caller-supplied
headers cannot grant tenant access. Missing/invalid authentication returns
`401 unauthenticated`; inactive or non-owner membership returns
`403 tenant_access_denied`. Missing budgets use the same denial response.

After authorization, an owner-scoped compatibility read checks for both real
auxiliary accounting tables. Missing/partial installation, including schema 0032,
returns `503 budget_accounting_unavailable`, never a successful empty report.
Table presence is a compatibility check, not migration certification. Malformed
storage or a read failure returns `503 control_storage_unavailable` without raw
diagnostics. Membership and schema capability are not cached. The accounting
snapshot statement checks current ownership again; the three request reads are
not one transaction. A report with `consistent: false` still returns 200 so an
authorized owner can inspect discrepancies without acquiring repair authority.

There is no public MCP endpoint, provider dispatch or production
migration in this delivery. Production installations at migration 0032 remain
unchanged and cannot return a successful combined report. Do not enable demo mode
or bypass migration approval.
The [offline restore checker](COST_RESTORE.md) remains a separate operator tool
for comparing two detached snapshots, not a live authorization mechanism.

Tests use disposable synthetic SQLite and native D1 databases with the same
accounting cases. No real model, tool, warehouse or production database is used.

## Owner Inspection Page

The Cost page at `/cost` (or `/gateway/cost` when mounted) replaces the earlier
static spending example with an explicit tenant/budget lookup against the same
read-only HTTP service. It sends no role, principal, bill or execution request.
There are no automatic lookups, sample balances, forecasts or repair controls.

The page separates final charges from pending reserves for SQL, model and tool
components, and shows ledger counters and signed differences. USD display keeps
all six decimal places without converting amount strings to floating point.
An inconsistent report remains inspectable; a zero final bill is settled while
an unknown bill remains pending. The report's limited scope and lack of issuer
authentication or execution authority remain visible.

Malformed scope, amounts, counts, totals or boundary claims fail closed in the
browser. Authentication, missing owner access, unavailable schema and other
read failures are distinct states, never successful empty results. Changing
either ID, hiding or leaving the page clears the private result and cancels the
pending lookup. A late response cannot restore a cleared report. No report or
scope is stored in browser persistence or URL parameters. Production OAuth and
schema approval requirements are unchanged.

## Offline comparison

Capture the successful REST response body and the decoded MCP tool's
`content[0].text` during the same quiet interval. Use compact UTF-8 JSON
(optional final newline, up to 16 KiB each), without headers or credentials.

~~~sh
npm run evidence:build
node dist/evidence/scripts/compare-budget.js tenant-id budget-id rest.json mcp.json --require-settled
~~~

Exit 0 means the supplied reports match and are internally consistent.
Exit 1 flags differences or inconsistencies, even when both clients show
the same ledger error. The optional `--require-settled` flag requires at least one
recorded component and no pending components on either side, including
zero-value holds. Exit 2 means invalid input or scope; no partial report
is emitted. Digests include any final newline. Equal reports do not prove
capture time, independent clients, provider charges or complete workflow cost.

Each side includes the SQL, model and tool breakdown under `components`, the
`ledger` counters and `hasRecordedOverrun`. Add `--reject-overrun` to exit 1
when either ledger records nonzero overrun, even if both agree and all bills
are final. A later release of reserved capacity can leave actual cost below
the limit without erasing an earlier overrun. This check reads the recorded
counter; it does not predict future costs or recompute historical allocation.
The flags work independently or together.

### Check the retained receipts

To compare both captures with the original exports, put any policy flags
first, then supply a separately retained pin, the
[paired inventory](SETTLED_EVIDENCE.md#check-paired-cost-exports) and
1 to 100 SQL/auxiliary file pairs in inventory order:

~~~sh
node dist/evidence/scripts/compare-budget.js tenant-id budget-id rest.json mcp.json \
  --paired-inventory pairs.sha256 pairs.jsonl sql1.json aux1.json sql2.json aux2.json
~~~

For up to 1,000 pairs, use the [numbered detached layout](SETTLED_EVIDENCE.md#verify-detached-batches).
The same policies and totals apply across all lists together:

~~~sh
node dist/evidence/scripts/compare-budget.js tenant-id budget-id rest.json mcp.json --require-settled \
  --paired-inventory pairs.sha256 pairs.index --batches a.jsonl b.jsonl --bundles exports
~~~

Use one tenant, budget and quiet capture interval. The verifier checks the
inventory bytes, both profiles, attribution and cross-pair uniqueness.
The auxiliary export supplies the budget ID for its matched SQL intent,
even if it lists no components. A different budget, invalid pin, missing
file or malformed pair exits 2 without a report.

`reportsMatch` still compares REST with MCP only. The additional `inventory`
section reports the inventory digest, verified pair count and separate SQL,
model and tool counts, final amounts and pending reserves. Its
`restDifferences` and `mcpDifferences` identify mismatched fields, for
example `model.pendingReservedMicroUsd`. Any difference sets
`requiresReview` and exits 1, even if the two captures agree. The amounts
are alternative views of the same records; do not add them together.

The SQL profile covers settled intents only. A pending SQL hold, even one
worth zero, cannot be covered by these exports. A valid subset can also
leave a gap. Investigate the capture interval and inventory scope before
interpreting differences as accounting errors. Matching aggregates cannot
prove row identity, simultaneous capture or archive completeness.

### Reconcile a budget at two boundaries

To check late model or tool charges, capture both clients at the start
and end of a quiet interval for the **same budget and settled SQL intents**.
Retain a separate pin for each [paired manifest](SETTLED_EVIDENCE.md#check-paired-cost-exports).
Supply closing captures first, then policy flags, then the opening captures
and both manifests:

~~~sh
node dist/evidence/scripts/compare-budget.js tenant-id budget-id end-rest.json end-mcp.json \
  --baseline start-rest.json start-mcp.json \
  --paired-history end.sha256 end.jsonl start.sha256 start.jsonl \
  sql1.json end-aux1.json start-aux1.json sql2.json end-aux2.json start-aux2.json
~~~

Use triples in closing order even if the opening manifest was reordered.
SQL pins and audiences must be unchanged. For [indexed batches](SETTLED_EVIDENCE.md#verify-detached-batches)
replace the corresponding manifests with indexes and the triples with
`--batches end1.jsonl end2.jsonl --earlier-batches start1.jsonl start2.jsonl --bundles exports`.
Each side is reconciled separately. Do not add the two totals: a pending
reserve can become a final bill, including a zero bill.

If the closing inventory can include **additional** SQL settlements for
the same budget, replace `--paired-history` with
[`--paired-growth`](SETTLED_EVIDENCE.md#check-a-growing-paired-inventory).
For example, if only the second triple is new, end it with
`sql2.json end-aux2.json -`. No opening file is read for that row. Its
charges count only at closing. On success `continuity.growth` separates
the retained count from newly listed SQL counts, outcomes and actuals.
An opening SQL hold still causes a difference against a settled-only
inventory, even if the closing receipt proves final payment.

The top-level `reportsMatch`, `differences`, `inventory`, `rest` and `mcp`
describe closing. Inspect `earlier` for the same opening checks. The
overall `requiresReview` combines `closingRequiresReview`, `earlier.requiresReview`
and any `regressedBudgetCounters` on either transport. A decrease in
cumulative `spent` or `overrun` merits review even when both totals
balance; a decrease in reserves alone does not. Both optional policies
apply at **each** boundary. To allow pending opening holds but require
final closing bills, run history without `--require-settled` and apply it
in a separate closing `--paired-inventory` check.

Only exit 0 reports `continuity`, separating newly settled holds from
newly recorded components. Exit 1 retains the comparison for review.
Invalid captures, pin failures, altered final bills and non-append-only
changes exit 2 without output. This cannot prove capture order, archive
custody or the absence of intervening changes.

### Check a restored budget

A correctly pinned subset can omit an entire intent. To compare every
listed pair to the recorded budget in the **same read transaction**, use
the [standalone SQLite snapshot rules](SETTLED_EVIDENCE.md#recover-listed-receipts-from-a-sqlite-snapshot)
with schema 0033 or later. Use independently retained four-field inventories
and pins. No REST/MCP captures or detached bundles are needed.

~~~sh
node dist/evidence/scripts/check-settled-snapshot.js --paired-inventory restored.db pairs.sha256 pairs.jsonl TENANT OWNER --budget BUDGET_ID
node dist/evidence/scripts/check-settled-snapshot.js --paired-history current.db current.sha256 current.jsonl \
  earlier.db earlier.sha256 earlier.jsonl TENANT OWNER --budget BUDGET_ID --reject-overrun
~~~

For a growing set of settlements use `--paired-growth` in the second
command with the same snapshot arguments. No bundle paths are needed.
`matched` counts reproduced pairs. `budget.differences` lists the SQL,
model and tool fields that disagree with the budget, including counts,
final charges and pending reserves. A missing zero-value SQL hold changes
`sql.recorded` and `sql.pending` even if no monetary field changed.
`budget.consistent` checks the ledger's own counters and attribution, not
the manifest. See `budget.issues` for audit and linkage findings. The
snapshot report emits field names, counts and flags, not amounts or IDs.

- Exit 0 requires all pairs to match, no budget differences, consistent
  accounting and satisfied policies. This does not establish external
  charges, issuer identity or archive completeness.
- Exit 1 requests review for any discrepancy, including a partial list
  or an unlisted pending SQL intent. A copy with mismatching pins has no
  budget comparison. In history mode inspect `earlier.budget` as well as
  `budget`; either copy requiring review suppresses `continuity`.
  When both budgets can be compared, `regressedBudgetCounters` lists
  any falling `spent` or `overrun` counters without disclosing amounts.
  A regression also requires review and suppresses `continuity`.
- Exit 2 without a report covers invalid input, missing or mixed budgets,
  unavailable owner scope and unsupported snapshots. The ledger reader
  accepts at most 1,024 SQL and 1,024 auxiliary records per budget, and
  each inventory still has a separate limit of 100 settled pairs. Use
  [indexed snapshot batches](SETTLED_EVIDENCE.md#verify-multiple-snapshot-batches)
  before `--budget` to reconcile up to 1,000 pairs in the same budget.

Append `--require-settled` to flag pending components and/or
`--reject-overrun` to flag recorded overruns. Both policies apply to
**each** copy. To allow earlier pending bills but require a final closing
balance, run history without the finality flag and separately check the
current copy with `--paired-inventory` and `--budget BUDGET_ID --require-settled`.

## Local MCP Read

The local [read-only MCP handler](../lib/coverage-mcp.ts) lists
`odap_budget_reconciliation` alongside `odap_evidence_coverage`. Its arguments
are exactly `{"tenantId":"...","budgetId":"..."}`. IDs have the same limits
as the HTTP read. Additional arguments, identity fields, arbitrary tools and
write methods are rejected before storage access. Client `_meta` cannot supply
identity or authority. The host provides a fresh signed request independently
of the message, and each call uses `requestBudgetReconciliation`, the same
authorization and schema-capability service as REST.

The text result contains the same application body as REST, with `isError: true`
for denied or unavailable reads. Malformed RPC or structurally invalid tool
arguments use JSON-RPC errors; malformed string IDs retain the shared service's
`invalid_control_path` application result. An authorized report with
`consistent: false` is still a successful
read, not an RPC failure or permission to repair. Unknown costs, exact decimal
amounts and the incomplete-workflow and non-authority disclosures are unchanged.

The existing [local stdio profile](EVIDENCE_COVERAGE.md#local-stdio-transport)
exposes both tools after its initialize/initialized handshake. It keeps the
existing server/function names, frame limits, host-supplied context and current
ownership checks. No network listener, credential loader or deployment command
is introduced. Synthetic SQLite/native D1 parity and a real subprocess pipe
exercise this implementation; they are not two independent client integrations,
OAuth enrollment, production schema approval or pilot acceptance.
