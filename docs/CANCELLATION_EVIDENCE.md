# Recorded cancellation request evidence

This Gateway export preserves the recorded provenance of a delegated
cancellation request. It does not establish that a request was sent, received,
or caused a warehouse cancellation. It neither verifies a charge nor releases a
budget reservation. It is a local engineering profile, not an ODAP wire standard.

## Read an authorized snapshot

`exportCancellationEvidence(access, audience, intentId)` performs one parameterized
SELECT against a local database with migrations through 0034. The caller must
derive `ControlAccess` from its trusted authentication boundary; this function
is not itself an authentication endpoint. The statement checks active ownership
of the requested tenant and binds the expected audience and intent. It does not
apply migrations, retrieve credentials or call BigQuery.

Missing, inaccessible, legacy unattributed and mismatched requests return `null`.
That is not proof that no cancellation occurred. Read failures throw rather than
becoming an empty export. The source requires a matching pending receipt creation
event and the existing delegated claim/admission/job links. It does not rewrite
old rows to add attribution. Exporting after owner replacement preserves the
original requester; the reader must be a current owner, not the original actor.
Grant withdrawal does not erase history or permit execution again.

The result contains canonical JSON and its SHA-256 digest. The independent local
profile `odap.gateway.local.delegated-cancellation-request.v1` includes tenant,
intent, audience, contract and action references; the bounded job address and
pending receipt ID; the claim actor/time, body digest and byte cap; and the
request actor/time and matching job/audience/digest. It contains no query text,
parameters, result rows, tokens, provider diagnostics, terminal outcome or bill.
Identifiers and project metadata are still private and require appropriate handling.

## Authenticated HTTP read

`GET /api/control/{tenant}/cancellation-evidence/{intent}` uses the signed session
and current active tenant ownership, then rechecks ownership in the export
snapshot. Under a path-mounted deployment, prepend the configured base path.
The server supplies the delegation audience. Query parameters and other HTTP
methods are rejected; identity headers cannot grant access. Responses use
`Cache-Control: no-store`.

A successful response is `{ok:true,evidence:{tenantId,intentId,audience,json,digest,
scope,source,...}}`. The scope is `recorded-request-only` and the source is
`stored-evidence`. `issuerAuthenticated`, `cancellationConfirmed`,
`providerContacted`, `cancellationAuthorized`, `executionAuthorized` and
`settlementAuthorized` are all false. Later terminal observations do not change
the request evidence or turn it into confirmation of cancellation.

Invalid sessions receive 401. Non-owners, missing or inaccessible requests and
incomplete provenance receive the same 403 response. Missing audience configuration
or unavailable storage gives 503, never an empty or successful export. This read
requires schema 0034: older 0032/0033 databases remain unchanged and return a
sanitized storage-unavailable response after authentication and ownership checks.
Deployment does not authorize or apply a database upgrade.

## Local MCP cancellation evidence tool

`odap_cancellation_evidence` accepts exactly `{"tenantId":"...","intentId":"..."}`.
The host supplies a fresh signed request context and database binding on every
call; no cookie, role, audience, endpoint or action parameter is accepted.
It calls the same service as HTTP and returns the identical body as a text result,
with `isError` on denial or failure. The tool is read-only and cannot send a
cancellation, refresh provider status or settle a reservation.

The existing local [stdio transport](EVIDENCE_COVERAGE.md#local-stdio-transport)
requires initialization before calls. This integration creates no public MCP
listener, OAuth configuration or independent client acceptance claim.

## Verify without a database

The **Cancellation request** page is linked from job recovery, evidence receipts
and settled evidence. It reads only the current owner's stored request and checks
the exact profile, scope and checksum before showing requester/time/job references.
It displays **Request recorded**, never a terminal outcome or a charge. The page
does not send cancellations, refresh provider status or upgrade storage.

**Download JSON** preserves the exported canonical bytes; **Download checksum**
contains the SHA-256 pin plus one newline. File names use only the checksum.
Editing the tenant/intent, rereading, hiding or leaving the page clears the old
result; late responses cannot restore it. No evidence or identity is persisted in
browser storage. Authentication, authorization and unavailable/legacy-storage
responses withhold the bundle rather than presenting empty or successful evidence.
Browser-side consistency checking is not issuer authentication or independent custody.

`verifyCancellationEvidence(json, { tenantId, intentId, audience }, expectedDigest)`
checks the exact profile/fields, canonical representation, scope, deterministic
job identity, attribution pins and nondecreasing claim/request times. Its input
limit is 64 KiB in UTF-8. A new request owner may differ from the claim owner.
Expected scope must come from outside the file. The existing settled-evidence
profiles and bytes are unchanged; inspect outcomes and billing separately.

Build with the existing `npm run evidence:build`, then run the generated tool
outside the checkout with Node and independently supplied scope and pin:

```sh
node dist/evidence/scripts/verify-cancellation-evidence.js request.json tenant intent audience expected.sha256
```

The pin file is mandatory for this CLI and contains `sha256:` plus 64 lowercase
hex digits, optionally followed by one line ending. Regular-file and strict UTF-8
checks reject BOM, malformed and oversized input. Exit 0 prints a report with
`consistent: true`, `issuerAuthenticated: false`, `cancellationConfirmed: false`
and scope `recorded-request-only`. Exit 1 rejects input; exit 2 indicates invalid
usage. Diagnostics do not echo private file names or evidence excerpts.

A matching digest is not issuer authentication. An attacker who can replace the
whole history can create another consistent bundle and checksum. Independent pin
custody can detect later replacement, but cannot prove the original actor's
authority, a truthful source database or the warehouse's behavior. The portable
profile also cannot verify that source audit rows still exist. No result grants
permission to send a cancellation, replay a query, serve a restored database,
refund a charge or claim independent acceptance.

The [offline cancellation restore comparison](CANCELLATION_RESTORE.md) checks
two retained database snapshots for lost or changed request provenance, including
legacy unattributed requests. Matching backups do not authorize any retry.

## Match a request to a settlement

To check what was recorded after a request, retain the original request and
its checksum. Once the job has a final charge, obtain the separate
[delegated settlement](SETTLED_EVIDENCE.md) and its independently retained
checksum. Use the same expected tenant, intent and audience:

```sh
node dist/evidence/scripts/verify-cancellation-evidence.js request.json tenant intent audience request.sha256 --settled settled.json settled.sha256
```

Both files must pass their own checks (64 KiB request, 4 MiB settlement).
The verifier rejects non-delegated settlements. It compares the contract,
action digest, full job address, action tag, pending receipt, claim actor,
claim time, byte cap and compiled body digest. The request must be recorded
between the claim and the terminal observation, inclusive. The requester
need not be the claimant. A mismatch exits 1 without a partial report.

On success the scope is `recorded-request-and-settlement-only`. The report
includes `requestDigest`, `settlementDigest`, `recordedOutcome` and
`actualMicroUsd`, without names or job references. A request can precede
`succeeded`, `failed` or `cancelled`, and even a cancelled job can cost money.
`cancellationConfirmed` and `issuerAuthenticated` stay false. Matching records
do not prove request delivery, causality, provider timing or invoice accuracy.
Before settlement, use the request-only command; a missing settlement does
not mean that the job was cancelled or free.

## Reconcile multiple requests

Use one tenant and separately retained digests for the request list and
the [SQL settlement list](SETTLED_EVIDENCE.md). Each request list line is
a JSON array `[intentId,requestDigest,audience]`. The audience is mandatory.
Each digest covers the exact bytes of its export. Each list's pin file
contains the digest of the full list, including line endings. This is not
the digest-only list used for [two-copy restore](CANCELLATION_RESTORE.md).

```sh
node dist/evidence/scripts/verify-cancellation-evidence.js \
  --pinned-inventory requests.sha256 requests.jsonl TENANT first.request.json second.request.json \
  --settled sql.sha256 sql.jsonl second.sql.json other.sql.json --require-settled
```

Give each list's files in its own order. The two lists can differ in order
and size. The verifier checks every listed file, then matches by intent in
the selected tenant, applying the same dispatch and chronology checks as
for a single pair. A broader SQL list is allowed. Unrelated settlements
must still be valid but contribute no outcomes or charges. Repeated intents
within a list, a contract reused for different intents, duplicate SQL
reservations or bill references, or conflicting pairs invalidate the run.

For up to 100 files per list (64 KiB of JSON Lines), supply explicit paths.
For either side independently, use a [pinned batch index](SETTLED_EVIDENCE.md#verify-detached-batches)
and replace the file paths with `--batches LIST ... --bundles DIR`.
Supply at most ten lists per index. Files are numbered from one across
that side's lists: `1.request.json`, `2.request.json`, etc. for requests,
and `1.sql.json`, `2.sql.json`, etc. for settlements.

- Without `--settled`, the tool checks only the requests and reports
  `settlements: null`. No settlement status is inferred.
- With `--settled`, `settlements.unmatchedRequestLines` gives one-based
  request positions without a matching settlement in the supplied list.
  In the example, if only the second request has a match, this is `[1]`.
  A bill may be pending or its evidence may simply be absent.
- `outcomes` and `totalMicroUsd` count only matched SQL jobs.
  `chargedCancellations` counts cancelled outcomes with nonzero charges;
  `cancelledMicroUsd` sums all matched cancelled jobs. Amounts are exact
  decimal strings: `"0"` means a verified zero total, `null` means no
  matching jobs for that total. Model and tool costs are outside this check.

By default unmatched requests are reported without failing the comparison.
Add `--require-settled` after the SQL files to require a match for every
request. Unmatched requests then yield the report with `requiresReview: true`
and exit 1. Invalid evidence exits 1 without a partial report; invalid
arguments exit 2. A match proves neither archive completeness nor that
the recorded request caused the outcome.

## Compare two settlement inventories

Keep the request list fixed. Replace `--settled` and its inputs with
`--sql-history`, giving the current SQL list and pin first, the earlier
list and pin second, then **only the current SQL files** in current order:

```sh
node dist/evidence/scripts/verify-cancellation-evidence.js \
  --pinned-inventory requests.sha256 requests.jsonl TENANT first.request.json second.request.json \
  --sql-history current.sha256 current.jsonl earlier.sha256 earlier.jsonl \
  second.sql.json first.sql.json --require-settled
```

All earlier SQL intents must still appear with the same digest and audience,
including jobs outside the request list. A single verified current export
then satisfies both pins. Reordering and additional jobs are allowed. Dropped
or replaced receipts invalidate the comparison even without `--require-settled`.
For indexed SQL lists, replace the SQL paths with `--batches LIST ...` for
the current index and/or `--earlier-batches OLD_LIST ...` for the earlier
index, in that order, then `--bundles DIR` with current numbered SQL files.

`settlements.continuity` identifies the previous inventory digest and
splits matched outcomes and charges into `retained` and `added`. If only
the second job appeared in the earlier list, `added.requestLines` is
`[1]`, even though its SQL file comes second. Empty groups have null
amounts. The top-level settlement totals already include both groups.
`--require-settled` applies to current matches only. Newly listed receipts
are not proof of when a provider billed a job or when evidence was collected.

## Retain earlier requests

A current list can omit a previously unmatched request and still have a
settlement for every remaining row. To guard against this, replace
`--pinned-inventory` with `--request-history`. Supply the current request
pin and list, the earlier request pin and list, the tenant, then **only
the current request exports**. Retain each pin independently of its list.

```sh
node odap-evidence.cjs verify-cancellation-evidence --explain \
  --request-history now.sha256 now.jsonl old.sha256 old.jsonl TENANT \
  second.request.json first.request.json third.request.json \
  --sql-history bills.sha256 bills.jsonl old-bills.sha256 old-bills.jsonl \
  first.sql.json second.sql.json --require-settled
```

Every earlier request must still appear with the same intent, export
digest and audience. Reordering, regrouping and new requests are allowed.
An omitted or changed request fails with exit 1 and no report, even if
the remaining requests all match. For indexed requests, replace the
request paths with `--batches LIST ...` and/or `--earlier-batches LIST ...`
in that order, then `--bundles DIR` containing current `N.request.json`
files. Supply SQL batch arguments separately after the SQL pins and lists.

`requestContinuity` reports the previous inventory digest, retained count
and `addedRequestLines`. Request history works alone or with `--settled`.
Only with **both** histories does `settlements.continuity.byRequest` split
the current requests into `retained` and `added`. Each group lists requests
whose matching receipt was already listed (`earlierSettlementLines`), is
new to the SQL list (`addedSettlementLines`) or is absent (`unmatchedLines`).
These are one-based **current request positions**, not additional charges.

For example, if the old requests were first and second and the old bills
listed only first, the command above reports newly matched retained line
1 (second), earlier match 2 (first) and unmatched added line 3 (third).
It prints the report but exits 1 because of `--require-settled`. The check
compares list membership, not collection times or provider actions.

## Check intermediate handoffs

An earlier and a current list cannot show whether a row disappeared in
between and was restored later. With both histories, append one to eight
`--checkpoint` pairs in delivery order **between** those endpoints. Each
pair supplies separately pinned request and SQL lists, not export paths.
Only the current exports are needed. Put `--require-settled` last.

```sh
node odap-evidence.cjs verify-cancellation-evidence --explain \
  --request-history now.sha256 now.jsonl old.sha256 old.jsonl TENANT \
  second.request.json first.request.json third.request.json \
  --sql-history bills.sha256 bills.jsonl old-bills.sha256 old-bills.jsonl \
  first.sql.json second.sql.json \
  --checkpoint mid.sha256 mid.jsonl --bills mid-bills.sha256 mid-bills.jsonl \
  --require-settled
```

For an intermediate index, put `--batches LIST ...` immediately after
that index, before the next flag. Both sides can change order or batch
boundaries. Across **each adjacent pair**, every request and every SQL
entry (including unrelated jobs) must retain its digest and audience.
Any gap or replacement fails with exit 1 and no partial report.

`checkpoints` includes both endpoints in the supplied order. Each step
reports the two inventory digests, list sizes and `unmatchedRequestLines`.
`firstMatched` groups outcomes and exact charges at the first step listing
both sides, even if the bill appeared before the request. All line numbers
refer to the **current request list**. Repeated snapshots add no matches.
The per-step amounts partition the final total; do not add them to it.

For example, if the middle list already includes all three requests but
still lists only the first bill, unmatched lines are `[1]`, `[1,3]`, then
`[3]`. Only the last step determines strict review. Without a separate
record of the expected sequence, an entire checkpoint could be left out.

## Require the registered handoffs

Keep an independent register of expected handoffs, **including both
endpoints**, in delivery order. Record each row when its two list pins
are retained, not by copying the verifier's own output. Each JSON Lines
row is an array of three strings:
`[tenantId,requestInventoryDigest,sqlInventoryDigest]`. Use the full
`sha256:` digests of the two lists (or their indexes), not export or
batch digests. Pin the exact register bytes, including line endings,
separately from the deliveries. Use 2 to 10 rows, at most 64 KiB.

```sh
node odap-evidence.cjs verify-cancellation-evidence --explain \
  --request-history now.sha256 now.jsonl old.sha256 old.jsonl TENANT \
  second.request.json first.request.json third.request.json \
  --sql-history bills.sha256 bills.jsonl old-bills.sha256 old-bills.jsonl \
  first.sql.json second.sql.json \
  --checkpoint mid.sha256 mid.jsonl --bills mid-bills.sha256 mid-bills.jsonl \
  --checkpoint-order order.sha256 order.jsonl \
  --previous-order prior.sha256 prior.jsonl --require-settled
```

Here the request and SQL lists pair up as `old / old-bills`,
`mid / mid-bills`, then `now / bills`. For two endpoints only, omit
`--checkpoint` and its `--bills` inputs. Repeated pairs count as separate
rounds. Equal pairs cannot be distinguished from each other.

Omit `--previous-order` for the first check. On later checks, supply a
separately pinned prior register to require its rows to remain an exact
prefix. The prior file may use different line endings. A register mismatch,
including an omitted, inserted or substituted pair, exits 1 with no report.
When all pairs match, `checkpointOrder` reports `digest` and `listed`, plus
`previousDigest`, `retained` and `appended` when comparing registers. A
missing final settlement under `--require-settled` still produces a review
report and exit 1.

This checks the sequence against the supplied register only. It cannot
establish real capture order (`captureOrderVerified: false`), detect rounds
never registered, authenticate the issuer or prove cancellation.

## Check a tenant snapshot

Use a trusted, quiescent [standalone SQLite copy](SETTLED_EVIDENCE.md#recover-listed-receipts-from-a-sqlite-snapshot)
with migration 0034 or later, never the live database. After `npm run evidence:build`
with Node 24.22.1, supply the independently retained request inventory and
the **tenant-wide** SQL inventory from the same checkpoint:

```sh
node dist/evidence/scripts/check-settled-snapshot.js --cancellations restored.db \
  requests.sha256 requests.jsonl TENANT OWNER --settled sql.sha256 sql.jsonl
```

Use an active owner as recorded in that copy. For either pinned index, put
`--batches LIST ...` just after its inventory, except that the request
batches go after `OWNER`. No bundle paths are needed: a single read-only
transaction reproduces the exports. Before any bills exist, omit
`--settled` to compare against zero listed SQL receipts. This still checks
for settlements in the copy.

On a pin match, `coverage` groups one-based **request** positions:

- `pendingOutcomeLines`: no recorded terminal observation.
- `pendingBillingLines`: terminal observation but no final bill or receipt.
- `settledLines`: reproduced settlement listed in the supplied SQL inventory.
- `omittedSettlementLines`: reproducible settlement absent from that list,
  even if the bill was zero.

`recordedRequests` includes direct requests, which are counted separately
as `excludedDirect`. Unlisted delegated requests include legacy requests
without a witness (`unattributedDelegated`). `unlistedSettlements` compares
against all attributed SQL settlements in the tenant, including unrelated
jobs. `counts` describes all recorded tenant attempts, not just requests.

Exit 1 means review: unlisted requests or settlements, missing or unattributed
tenant evidence, or a mismatch with a listed export. In the last case only
inventory diagnostics are given, with `mismatchLines` in each list's own
order and no coverage breakdown. Append `--require-settled` to also require
every listed request to have a listed settlement. Invalid inputs, incompatible
copies or inconsistent records abort with exit 2 and no partial report.
Exit 0 applies only to this copy and policy. It does not authenticate the
owner, prove the copy complete, confirm cancellation or authorize a retry.

### When no delegated requests are expected

Use an explicit expectation **instead of** the request pin and list:

```sh
node dist/evidence/scripts/check-settled-snapshot.js --cancellations restored.db \
  --expect-no-delegated-requests TENANT OWNER --settled sql.sha256 sql.jsonl
```

The report sets `requests.expectedNone: true` and `requests.inventoryDigest: null`.
An empty or truncated request file is still invalid. Do not supply request
batches or `--require-settled` with this option. The same snapshot, tenant,
owner and schema checks apply, including when there are no admitted jobs.

Any delegated request, even a legacy request with no attribution, counts
as unlisted and requires review. Direct requests remain in `excludedDirect`.
All tenant SQL settlements still need pins, including direct jobs with zero
charges. SQL batches are supported after the SQL list. Omitting `--settled`
asserts zero listed settlements, not an exemption from comparison. A pass
does not mean all jobs have finished: check `coverage.counts` for pending work.
