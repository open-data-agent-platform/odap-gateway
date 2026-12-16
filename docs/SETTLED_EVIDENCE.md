# Settled BigQuery evidence (local engineering)

This internal export answers one question: do the records for a particular
settled intent agree? It is not an ODAP standard, a signed attestation, a
warehouse lookup or a grant to execute the job again.

## Export

`exportSettledEvidence(access, intentId)` runs one parameterized SELECT. It
requires an active owner of the requested tenant in the same database snapshot.
Missing, incomplete, legacy unattributed and inaccessible chains return
`null`; an inconsistent returned chain raises an error, not a partial export.
Read from a local database with migrations through 0026 applied. The reader
does not run migrations, require a new role or call a provider.

The database reader requires a matching [creation event](EVIDENCE_COVERAGE.md#interpreting-the-counts)
for **both** the pending and final receipt. Missing, duplicate or mismatched
events withhold the export; the reader does not append a replacement event.
Migration 0028 indexes this lookup without changing any historical row.
Event rows are not part of the portable profile: a detached verifier cannot
determine from the JSON alone whether those rows exist in the source database.

The result contains `json` (canonical UTF-8 JSON text with no BOM or trailing
newline) and `digest` (SHA-256 of that exact text). It includes the release,
approval, admitted intent, bounded dispatch identity, pending and final
receipts, terminal observation, billing reference and matching settlement.
The observation is the **first** terminal sample: if its bytes were unknown,
they remain null in this snapshot. Later usage enrichment does not change the
export or turn a byte count into money. Costs are integer micro-USD.

The projection does not fetch query text, parameters, rows, tokens or raw
invoices. It **does** include tenant and actor identifiers, project, business
metadata and control-object text. Treat even a verified export as private.

### Authenticated export read

GET `/api/control/{tenant}/settled-evidence/{intentId}` (under `/gateway`
on a mounted deployment) exposes the existing delegated settled export.
It derives the principal from the signed session, requires current tenant-owner
membership, and takes the expected audience only from the server's
`ODAP_DELEGATION_AUDIENCE`. Ownership and evidence links are checked again in
the export statement. Query parameters and non-GET methods are rejected.
No warehouse lookup, billing retrieval, settlement, retry or migration occurs.

The uncached JSON response is `{ ok: true, evidence }`. The evidence envelope
contains tenant/intent/audience, the exact canonical `json` string, its `digest`,
`source: "stored-evidence"`, and false flags for `issuerAuthenticated`,
`providerContacted`, `executionAuthorized` and `settlementAuthorized`.
Decode the envelope once: verify the bytes of its `json` field, not the outer
response or a pretty-printed copy. Both the export and detached verifier enforce
the same 4 MiB UTF-8 evidence limit.

Unauthenticated callers receive 401. Missing ownership, an inaccessible intent,
an incomplete chain, conflicting outcomes or a legacy/unattributed settlement
receive the same 403 response without a partial bundle. Invalid paths or query
parameters receive 400; unconfigured audience, unsupported storage or an invalid
returned chain receive sanitized 503 responses. A refusal is not evidence that
no job ran, no charge remains, or a retry is safe.

Historical withdrawal of an execution delegation does not erase the export;
current owner access is still required. The digest delivered alongside the
bundle checks consistency, not independent custody or issuer authenticity.
Retain a digest independently for later tamper comparison. No public MCP
transport, production billing integration or independent acceptance
is implied by this read endpoint.

### Owner download page

Open **Settled evidence** from Evidence receipt or Job recovery, enter the
tenant and intent, and explicitly read the stored export. The page checks the
envelope, expected scope, delegated reference chain, canonical bytes and digest
before showing an outcome or enabling downloads. It applies the same 4 MiB
evidence bound, a separate escaped-envelope bound and a bounded body-read time.
Errors withhold the bundle; they do not establish a safe retry or absent charge.

**Download JSON** saves the exact canonical UTF-8 bytes. **Download checksum**
saves the accompanying `sha256:` digest plus one newline. Filenames use the
digest rather than tenant identifiers. These two files share a source: saving
them together is not independent custody or issuer authentication. The page
shows that limitation even after consistency checks pass.

Changing scope, starting another read, hiding evidence or hiding the page clears
the displayed bundle and cancels an outstanding read. Nothing is written to
browser storage, and no download starts until requested. A saved file remains
the user's private copy; hiding the page cannot retract it. Every reread uses
the authenticated owner endpoint, with no provider contact or accounting write.

If a read is interrupted, discard the partial response. Read the stored
export again for the same tenant and intent. Do not resubmit the job or
repeat billing. A new read still requires current owner access. Compare
the result to the original independently retained pin when recovering a
specific historical export.

### Local MCP settled evidence tool

The existing local MCP profile also exposes `odap_settled_evidence` with only
`tenantId` and `intentId`. It calls the same `requestSettledEvidence` service
as the HTTP route. The host supplies a fresh authenticated request and configured
audience independently of tool arguments; metadata cannot assign identity,
membership or audience. Extra parameters, including refresh, settlement and
caller-provided digest, are rejected. The read-only annotations are descriptive;
the shared service and owner-scoped snapshot enforce access.

The result's text contains the same JSON envelope as HTTP. Parse that text once,
then use `evidence.json` and `evidence.digest` without reformatting the bundle.
The 4 MiB UTF-8 limit applies to the canonical evidence, not the escaped outer
RPC envelope. Missing or refused chains return `isError: true` with the same
sanitized code and no partial bundle. That result does not establish that no
job ran or that retrying is safe.

`serveCoverageStdio` requires initialization and checks the host session and
current ownership on every call, including repeated calls on one pipe. This
addition creates no public MCP endpoint, default process, credentials or
database. Synthetic SQLite/native D1 and pipe checks are engineering evidence,
not independent client adoption, issuer authentication or production custody.

### Correcting an explanation

With migration 0030, an active tenant owner can append a corrected explanation
to an issued receipt. The local Gateway exposes this separately from the
issued receipt at `/api/control/{tenant}/receipt-corrections/{receiptId}`.
The HTTP handler derives `ControlAccess` from a signed session. The original receipt and any
exported bundle still contain the original reason; inspect corrections
separately. A note cannot change the outcome, adjust a charge, authorize a
refund or dispatch a job.

```ts
const latest = await readReceiptReasonCorrection(access, receiptId);
const saved = await appendReceiptReasonCorrection(access, receiptId, {
  expectedRevision: latest?.revision ?? 0,
  correctedReason: "The charge covers this job only.",
  evidenceRef: "ticket:42",
});
```

The caller supplies a short explanation and an opaque evidence reference,
not credentials, raw customer data or a new receipt payload. The service
records the owner and database time. Revision 1 corrects the issued reason;
each subsequent revision supersedes the preceding explanation. Pass a revision
to the read function to inspect it. After a conflict, reread and consider the
new version before resubmitting. Retrying the identical command as the same
owner returns its original version. Loss of access is not an empty history.

Use GET for the latest correction or add `?revision=1` to inspect a specific
version. A successful response contains `{ ok: true, correction }`. Only
the latest view returns a null correction for an eligible, unannotated
receipt. A missing version or unavailable receipt returns 404, not an empty
history. Responses are not cached.

POST to the same path with no query string, a same-origin session request
and an `application/json` body containing only `expectedRevision`,
`correctedReason` and `evidenceRef`. Use 0 for the first revision.
A conflicting command returns 409; reread before deciding whether to submit
again. Unauthenticated callers receive 401; a session without the required
membership or role receives 403. Storage faults return 503 without driver
diagnostics. Never infer from a 503 that no write occurred.

On the local Evidence receipt page, look up the receipt, then select **View
reasons**. The ordinary summary does not request reason text. This separate
owner-only GET (`/api/control/{tenant}/receipt-explanations/{receiptId}`)
returns the issued reason and latest recorded correction in one database
snapshot. It does not return audit identities, evidence references or the
full receipt. A null latest correction means no annotation was recorded;
missing audit evidence or a failed read does not. Switching lookups or
hiding the page clears the displayed details.

To append a note, select **Add correction** after viewing the reasons. Enter
the corrected reason and an opaque evidence reference, then select **Submit
correction**. The form submits the version on screen (zero when there is no
correction); it does not fetch a newer version and silently reuse the draft.
Cancel sends nothing. The confirmation names the acknowledged revision,
not necessarily the latest revision. After a conflict or unconfirmed
response, **Read latest reasons** performs a GET, never a retry. If another
revision has since superseded the attempted one, use **Inspect revision**.
After a lost response the revision number is prefilled, but nothing is read
until requested. Compare the recorded actor, reason, evidence reference and
time; equal reason text alone does not identify your write. An unavailable
revision is not proof that the request failed. Historical inspection is
read-only. To submit a new correction, first use **Read latest reasons**.

Each appended revision and its audit event commit in one statement. Missing
or mismatched audit evidence for the source receipt or a stored revision blocks
the correction service. This is not independent custody or detection of a
wholly removed history. A detached verifier sees no corrections in the
existing portable profile.

For trusted, offline standalone snapshots with migration 0030 applied, compare
the tenant's full correction history alone for detailed counts. The combined
Gateway recovery command also checks this history by default:

~~~sh
python -B scripts/check-restore-corrections.py --restored restored.sqlite --reference later.sqlite --tenant tenant-id
~~~

Exit 0 means matching revisions and annotated receipt payloads. Exit 1 reports
missing or changed revisions by count. Exit 2 means comparison was unavailable,
including revision gaps, unmatched creation events or over 10,000 revisions
per tenant per snapshot. This cannot detect history removed from both copies
along with its events, verify unannotated receipts or authorize serving.

### Delegated settlements

Nondelegated exports keep their original profile and bytes. A delegated
settlement uses the separate local profile
`odap.gateway.local.settled-delegated-bigquery.v1`. Its `delegation` section
copies the audience from admission, claim, observation and bill; the compiled
request digest from claim, observation and bill; and the project and location
from the bill. The final receipt links it to the exported job ID. No compiled
SQL or credentials are exported. The three control-object wire schemas do not
change.

Supply the expected audience to `exportSettledEvidence(access, intentId, audience)`
or to `verifySettledEvidence(json, {tenantId, intentId, audience}, digest)` when
delegated evidence for that audience is required. A legacy export cannot meet
this constraint. Without an audience, a current tenant owner can inspect
either kind of settlement; revoked execution authority is not needed to read
historical evidence. Older delegated bills without pins and mixed-source
chains yield no export. These comparisons do not authenticate the original
issuer or establish that a provider actually invoiced the reported amount.

## Verify offline

```ts
import { verifySettledEvidence } from "../lib/settled-evidence";

const report = await verifySettledEvidence(
  json, { tenantId, intentId }, independentlyRetainedDigest
);
// report: consistent, issuerAuthenticated, digest, receiptId, outcome, actualMicroUsd
```

Supply the expected tenant and intent from outside the document. The verifier
checks the original object shapes and reference chain, recomputes the job ID
and action tag, and checks outcome, receipt IDs, monetary units and settlement
actor. It does not consult a database or require credentials. The optional
digest must match if provided; reformatting the file is not supported.

Both local settled profiles also require nondecreasing recorded times: pending
receipt, dispatch claim, terminal observation, then final receipt/billing. Equal
timestamps are allowed because the records have millisecond precision. The claim
must precede the contract's expiry strictly; observation and billing may follow
expiry. Verification does not compare with today's clock or require a historical
contract to remain active. Reversed times, including clock-regression artifacts,
are inconsistent evidence, not repaired or reordered records. A matching checksum
does not excuse an inconsistent chain. This checks the declared database times;
it neither authenticates a clock nor proves when the warehouse executed a job.

**A match is not issuer authentication.** Someone can rewrite an entire
consistent bundle and recompute its digest. Retaining the digest independently
can detect that later replacement, but cannot establish that the original
warehouse observation or invoice was truthful. This checker neither evaluates
current permissions nor proves the metric definition from its digest alone.

The local integration suite is `tests/settled-evidence.test.ts`. It uses a
temporary migrated SQLite database, simulated dispatch and billing, and opens
the export connection in read-only mode. No real data is needed.

## Verify a file

From the Gateway checkout with its development dependencies already available,
build once locally. The generated verifier in `dist/evidence/` then needs only
Node.js (20.11 or later), the bundle, its expected scope and a separate pin
file. It does not open SQLite or contact a provider.

```sh
npm run evidence:build
node dist/evidence/scripts/verify-settled-evidence.js tests/fixtures/settled-job.json t i tests/pins/settled-job.sha256
```

The synthetic example reports `consistent: true`, `issuerAuthenticated: false`,
`outcome: "cancelled"` and `actualMicroUsd: 0`. Its tenant is `t` and its
intent is `i`. Using an unrelated expected tenant must fail:

```sh
node dist/evidence/scripts/verify-settled-evidence.js tests/fixtures/settled-job.json other i tests/pins/settled-job.sha256
# stderr: Evidence scope mismatch; exit 1
```

The fourth argument is mandatory: a local file containing `sha256:` plus 64
lowercase hex digits, optionally followed by one line ending. Append
`--audience <expected-audience>` to require delegated evidence for a known
audience. Supply that value from outside the bundle; a legacy bundle or a
different audience then fails the scope check even with the correct pin. For real
checks, obtain that pin independently; the adjacent repository fixtures are
test vectors, not an independent trust source. The CLI accepts regular files
only (bundle up to 4 MiB), rejects invalid UTF-8 and does not trim or repair
the JSON. A successful check writes one JSON report to stdout (exit 0);
rejection writes a diagnostic to stderr (exit 1); invalid usage exits 2.

The SQLite test regenerates the canonical sample with fixed synthetic
timestamps and compares it to the committed file. Updating that snapshot
does **not** update the pin. Review changes before deliberately replacing a
test pin. Never use a tenant export as a fixture.

### Check a retained set

Run `npm run --silent evidence:verify -- --inventory pins.jsonl TENANT first.json second.json`
after building the verifier. Supply 1 to 100 bundle paths in inventory order.
Keep the inventory separately from the archive. It is UTF-8 JSON Lines (64 KiB
maximum), one array per file: `["intent-id","sha256:<64 lowercase hex digits>",null]`.
Replace null with the expected audience string for delegated evidence. Each
intent may appear only once. All inventory modes require one tenant ledger:
different intents may not reuse a contract ID, SQL reservation ID or BigQuery
bill reference, even when each file matches its own pin. The inventory never
supplies filesystem paths.

Missing, extra, reordered or repeated inputs, mismatched scopes and invalid
bundles fail the entire check without a partial report. Success reports outcome
counts and the exact sum of recorded micro-USD as a decimal string, even above
the JavaScript safe integer limit. This checks only the listed settlements.
The ordinary check cannot detect a matching omission from both the list and archive.

To detect changes since backup, keep a SHA-256 digest of the original inventory
separately from the restore set. Use `sha256:` followed by 64 lowercase hex
digits and an optional final newline. Do not derive the expected digest from
the restored files. After restoring, run:

```sh
npm run --silent evidence:verify -- --pinned-inventory inventory.sha256 pins.jsonl TENANT first.json second.json
```

This checks the exact UTF-8 inventory bytes (including line endings) before
checking the bundles. A mismatch exits 1 without a report. Success adds
`inventoryDigest` to the counts. Neither mode proves the original list was
complete, authenticates the issuer, establishes retention duration or
reconciles a provider invoice.

### Verify detached batches

Use the [same pinned index format](#verify-multiple-snapshot-batches) for
detached exports when you have no SQLite copy. Each independent index
pin covers up to ten ordered manifests of at most 100 rows each. Supply
the index in place of the manifest, and replace the bundle paths with
the list paths and **one** trusted, stationary local directory:

~~~sh
npm run --silent evidence:verify -- --pinned-inventory end.sha256 end.index TENANT \
  --batches a.jsonl b.jsonl --bundles exports
npm run --silent evidence:verify -- --paired-history end-pairs.sha256 end-pairs.index start-pairs.sha256 start-pairs.index TENANT \
  --batches now1.jsonl now2.jsonl --earlier-batches old1.jsonl old2.jsonl --bundles pairs
~~~

For each row **N** in the concatenated current lists, starting at 1
without leading zeros or a reset between lists, supply:

| Filename | Contents |
| --- | --- |
| `N.sql.json` | Current SQL export in all modes |
| `N.aux.json` | Current auxiliary export in paired modes |
| `N.previous.json` | Earlier auxiliary export for retained intents in either paired history mode |

For example, after a 100-row list the next file is `101.sql.json`.
Number earlier auxiliary files by **current** position even when the
opening order differs. Use separate regular files, not links. No paths
are taken from receipt data or manifests. Unlisted files are ignored;
this is not a directory completeness check.

History accepts one indexed side and one ordinary pinned manifest:
omit the corresponding list flag on the ordinary side. With no index,
keep using explicit paths. Unpinned `--inventory` cannot select a directory.
The SQL retention, pair uniqueness and append-only checks run across
the entire set, not once per batch. Each indexed side reports the index
digest and its `batches` or `earlierBatches` ranges (`firstLine`, `listed`).
Transfer diagnostics for a pinned current set use global row numbers.
All list pins must match before any missing-file positions are reported.

### Recover listed receipts from a SQLite snapshot

When the detached bundles are missing, compare a trusted, isolated Gateway
control snapshot against an **independently retained** three-field inventory
and its separate digest. Use Node.js 24.22.1 with built-in SQLite after
`npm run evidence:build`:

```sh
node dist/evidence/scripts/check-settled-snapshot.js restored.db inventory.sha256 pins.jsonl TENANT OWNER
```

Use a quiescent local rollback-mode copy (schema 0026 or later), never the
live store. WAL headers, journal/WAL/SHM sidecars and linked database files
are rejected. Obtain a consistent backup; do not discard sidecars to make a
copy pass. Keep the directory private and unchanged throughout the check.
Supply an active owner principal **as recorded in that tenant's snapshot**.
This is a scope check, not authentication or a check of current permissions.

One read-only transaction covers the entire list (1 to 100 intents) or
[indexed set of lists](#verify-multiple-snapshot-batches). For each,
the command runs the normal settled export and checks the canonical digest,
exact audience (including null) and unique contract, reservation and bill
bindings. It does not write bundles, migrate, repair, dispatch or contact a
provider. The report contains the inventory digest, counts and one-based
`mismatchLines`, not receipt data or identifiers.

- Exit 0: every listed receipt was reproduced. Unlisted rows are not checked.
- Exit 1: review the indicated lines. A missing eligible export (including a
  pending bill or ambiguous creation event), a different audience or a changed
  digest need not mean data loss. Check the snapshot time and scope first.
- Exit 2: invalid input, unavailable owner scope, incompatible storage or
  inconsistent evidence. No partial report is emitted.

This checks listed SQL evidence only, not backup completeness, issuer
identity, retention duration, auxiliary costs or authorization to execute.

### Check SQL retention across two snapshots

To test whether **both backups** can reproduce their listed SQL receipts,
use two distinct standalone copies and the three-field inventory and pin
retained independently for each. Pass the closing copy first:

```sh
node dist/evidence/scripts/check-settled-snapshot.js --sql-history current.db current.sha256 current.jsonl \
  earlier.db earlier.sha256 earlier.jsonl TENANT OWNER
```

The same owner must be active in both copies. The current list may grow
or change order. Each earlier intent must retain its original digest and
audience. A dropped or rebound intent, an invalid inventory pin or using
the same database file twice exits 2 without a report.

On exit 0, `continuity.retained` and `continuity.added.count` count
previously listed and newly listed receipts. Newly listed does not mean
newly billed. The earlier copy is checked only for its own listed rows.
On exit 1 there is no continuity claim. Read `earlier.mismatchLines`
against the earlier list. The closing `mismatchLines` are also split into
`retainedMismatchLines` and `addedMismatchLines`, both in closing list order.
For example, if line 1 is a new receipt and line 2 was retained, a missing
line 2 is reported in `retainedMismatchLines` even if it was line 1 earlier.
This mode does not require model or tool tables and accepts no budget flags.

### Verify multiple snapshot batches

For more than 100 receipts, give the snapshot command a pinned **index**
and the ordered paths to its lists. The command checks the whole set in
one transaction per copy. Do not add up independent per-list coverage
or budget results.

1. At capture time, retain 1 to 10 ordinary inventories. Each contains
   1 to 100 distinct intents and is at most 65,536 bytes. Use three fields
   for SQL or four for paired evidence throughout the set.
2. Write an index with one inventory digest per line, in order. Each line
   is `sha256:` followed by the 64 lowercase hex digits of the SHA-256 of
   that inventory's exact bytes. Use UTF-8 without a BOM, LF or CRLF, an
   optional final newline and no paths, spaces or empty lines.
3. Retain the SHA-256 of the **exact index bytes** in an independent
   pin file, using the same `sha256:` format. Never reconstruct the
   expected pin from restored data.

```sh
node dist/evidence/scripts/check-settled-snapshot.js restored.db set.sha256 set.index TENANT OWNER \
  --batches first.jsonl second.jsonl --coverage
node dist/evidence/scripts/check-settled-snapshot.js --sql-history end.db end.sha256 end.index \
  start.db start.sha256 start.index TENANT OWNER \
  --batches a.jsonl b.jsonl c.jsonl --earlier-batches old-a.jsonl old-b.jsonl --coverage
```

Use either batch option independently. A side without its batch option
still takes an ordinary inventory and pin. Supply current files first,
then earlier files (history only), then any coverage or budget policy.
All snapshot modes accept current batches. SQL history and
[`--paired-growth`](#check-a-growing-paired-inventory) allow additions;
`--paired-history` requires the same intents. Batch boundaries and order may change
between copies. A duplicate intent across lists, an omitted file or a
digest mismatch in the index or its lists exits 2 without a partial report.

For a batched copy, `inventoryDigest` covers the index. Top-level line
numbers refer to the concatenated lists in index order. Each entry in
`batches` gives its global `firstLine`, its `listed` count and its own
one-based `mismatchLines`. For example, line 101 after a 100-row first
list is line 1 of the second. A receipt mismatch still exits 1.

### Check tenant settlement coverage

Two manifests can agree while both omit the same receipt. Append
`--coverage` to any snapshot command to compare the verified list against
**all budgets in the tenant**, using the same read transaction and
[attribution rules as REST and MCP](EVIDENCE_COVERAGE.md#reading-the-counts).
For example:

```sh
node dist/evidence/scripts/check-settled-snapshot.js restored.db inventory.sha256 pins.jsonl TENANT OWNER --coverage
node dist/evidence/scripts/check-settled-snapshot.js --sql-history current.db current.sha256 current.jsonl \
  earlier.db earlier.sha256 earlier.jsonl TENANT OWNER --coverage --require-attribution
```

`coverage.counts` contains the recorded attempt counts. The command
subtracts `attributedSettlements` from the number of verified SQL receipts.
For example, a `coverage.settlementDelta` of -1 means the list has one
fewer receipt than the tenant's attributed total, even if the omitted bill
was zero. Equal counts do not establish archive completeness. The maximum
is 100 entries per list or 1,000 per indexed set.

For an open period, inspect `coverage.attributionGaps` for pending outcomes
or bills, missing evidence and unattributed settlements. These are not
attributed receipts. Append `--require-attribution` after `--coverage`
to require a nonempty, fully attributed **closing** set of admissions.
An opening bill may settle later. Refusals are not admissions. This option
does not check model or tool settlement status. Run a separate
[budget check](BUDGET_RECONCILIATION.md#check-a-restored-budget) for that;
`--coverage` and `--budget` cannot be combined.

In history mode check `earlier.coverage` as well as `coverage`. A nonzero
delta in either copy, a failed closing policy, or a decrease in admissions
or missing-release refusals (`regressedCounters`) exits 1 and suppresses
`continuity`. If any pin fails to reproduce, that copy has no coverage
comparison and no counter regression check runs. Invalid inputs or an
unavailable coverage table exit 2 without a report.

### Recover model and tool costs alongside SQL

For schema 0033 or later, use the same offline precautions with a
[four-field inventory](#check-paired-cost-exports). Supply the pin and
inventory kept outside the backup, not digests derived from the restore:

```sh
node dist/evidence/scripts/check-settled-snapshot.js --paired-inventory current.db current.sha256 current.jsonl TENANT OWNER
node dist/evidence/scripts/check-settled-snapshot.js --paired-history current.db current.sha256 current.jsonl \
  earlier.db earlier.sha256 earlier.jsonl TENANT OWNER
```

The first command reproduces **both** exports in one read-only transaction.
The second checks two distinct copies from one tenant ledger, newest first,
with an active owner in each. List the same intents with unchanged SQL
digests and audiences, in either order. To allow more settled intents in
the current copy, substitute `--paired-growth` for `--paired-history`.
Neither command needs bundle files.

On exit 0, `auxiliary` counts recorded, settled and pending components.
Pending is not a zero bill. History mode also returns `earlier` and
`continuity`. The latter reports `unchanged` or `extended`, the number of
changed intents, and three counts: `lateSettlements` for prior holds now
billed (even at zero), `addedComponents` for new reservations and
`addedSettled` for the already billed subset of those new reservations.
For example, a tool charge absent at the earlier capture and final at the
current one increments both added counts but not `lateSettlements`.
All counts cover only the listed evidence, not total workflow cost.

To detect records omitted from the list, append `--budget BUDGET_ID` to
either paired command. The [snapshot budget check](BUDGET_RECONCILIATION.md#check-a-restored-budget)
compares each verified set against its own recorded budget. A matching
list can still require review. The optional policies `--require-settled`
and `--reject-overrun` follow the budget ID and apply to both copies.

On exit 1, inspect `sqlMismatchLines` and `auxiliaryMismatchLines` in each
copy's own inventory order. `mismatchLines` counts each affected row once.
The top-level `requiresReview` covers both copies. A mismatching copy has
no component totals and either mismatch suppresses `continuity`. Even a
legitimate later bill will differ from an old pin. Do not replace that
pin; compare separately captured copies with their original inventories.

Invalid inputs, mismatched SQL bindings between inventories and conflicts
with the [append-only history rules](#reconcile-a-batch-after-late-bills)
exit 2 without a report. In particular, reversing a recorded settlement or
backfilling an event below another intent's earlier cutoff is not an extension.

### Check a growing SQL inventory

To check that previously pinned settlements are still present after a
restore or a later export, retain a separate digest for **each** SQL
inventory. Supply the current files once, in current manifest order:

```sh
npm run --silent evidence:verify -- --sql-history current.sha256 current.jsonl earlier.sha256 earlier.jsonl TENANT first.json second.json
```

Each inventory uses the [three-field format](#check-a-retained-set) above
and must contain 1 to 100 distinct intents per list, or up to 1,000
with [detached batches](#verify-detached-batches). Use the same tenant ledger.
Earlier rows may move, but each intent must still have its original digest
and audience. The verifier checks every current bundle and checks unique
contracts, reservations and bill references across retained and new rows.
A missing or changed row, even in a larger set with matching totals,
fails with exit 1 and no report. Do not combine with `--diagnose-transfers`.

The main totals cover the current inventory. `continuity` reports the
previous inventory digest, the number of retained rows and the new subset
under `added` (count, outcomes and exact `totalMicroUsd`). For instance,
if one older row is retained and one zero bill is added, the new count is
one even though the added amount is zero. Do not add these amounts again.

This checks the earlier pins against current files, not the availability
of a second physical copy. Use `--pinned-inventory` on that copy separately
or [check two SQLite backups](#check-sql-retention-across-two-snapshots).
Newly listed does not imply newly admitted, newly billed or billed within
a particular time window. To reconcile both counts with captured reports,
see [coverage at two boundaries](EVIDENCE_COVERAGE.md#check-coverage-at-two-boundaries).

### Check paired cost exports

To check both profiles without a running Gateway, retain a separate inventory
pin as above. Supply 1 to 100 ordered pairs of settled SQL and
[auxiliary cost](AUXILIARY_COST_EVIDENCE.md) bundles from the same tenant
ledger, even when an auxiliary bundle records zero components:

```sh
npm run --silent evidence:verify -- --paired-inventory inventory.sha256 pairs.jsonl TENANT sql1.json aux1.json sql2.json aux2.json
```

Each line is `[intentId,sqlDigest,audienceOrNull,auxiliaryDigest]` with the
same SQL audience rules as above and both digests required. Pin the exact
JSON Lines bytes, not a reserialization. The same 64 KiB inventory and 4 MiB
per-file limits apply. The CLI verifies each profile, matches tenant, intent,
contract, principal, SQL reservation and action digest, then checks that
auxiliary reservation IDs, operation references, auxiliary billing references
and audit sequence numbers are unique across the set. A mismatch rejects
the batch without emitting partial totals. Do not mix deployments.

Success reports SQL outcomes and `sqlActualMicroUsd` separately from
`auxiliary.settledActualMicroUsd`, pending holds (`pendingReservedMicroUsd`),
component counts and `intentsWithPendingComponents`. Pending is not zero cost;
a valid pinned snapshot may still have pending holds. The two profiles do
not establish disjoint provider charges, a common capture time, or complete
workflow cost. A later auxiliary settlement needs a newly retained bundle
and inventory pin; preserve the original pair for historical verification.

### Reconcile a batch after late bills

Use `--paired-history` to compare **the same settled intents** (1 to 100
per list, up to 1,000 with [detached batches](#verify-detached-batches)) in
two independently pinned paired inventories from one tenant ledger:

```sh
npm run --silent evidence:verify -- --paired-history current.sha256 current.jsonl earlier.sha256 earlier.jsonl TENANT \
  sql1.json current-aux1.json earlier-aux1.json \
  sql2.json current-aux2.json earlier-aux2.json
```

Supply one triple per **current** line: the shared SQL file, the current
auxiliary file, then the earlier auxiliary file for that intent. The older
inventory may list the intents in a different order. Each intent must have
the same SQL digest and audience in both inventories. A missing, additional,
duplicate or substituted intent fails the comparison. To check two
physical copies of the SQL archive, run
`--paired-inventory` separately on each copy.

The [single-intent history rules](AUXILIARY_COST_EVIDENCE.md#compare-retained-snapshots)
apply across the batch. Every added auxiliary event must have a sequence
above **all** earlier auxiliary sequences and a database time at least as
late as the latest earlier event, even on another intent. Overlapping
captures or a clock rollback can therefore fail the check. Preserve both
original inventories; do not change their pins to make them agree.

Success returns current paired totals plus `previousInventoryDigest`,
`history` (`unchanged` or `extended`), and `extendedIntents` (number of
intents with appended records). `lateSettlements` covers earlier holds
now billed; `addedComponents` covers only new IDs. Their amounts are
already included in the current auxiliary totals. Reordering alone is
unchanged. This does not establish completeness, simultaneous capture,
issuer identity or total workflow cost. A conflict exits 1 without partial
totals. Incomplete triples or combining this mode with
`--diagnose-transfers` exits 2.

### Check a growing paired inventory

Use `--paired-growth` when additional SQL receipts can appear alongside
late model or tool bills. Keep both independently pinned four-field
manifests. Supply triples in **current** order. Use a literal `-` as the
third argument only for a newly listed intent, never for a missing file
on a retained intent. For example, if only the second row was present
in the earlier manifest:

```sh
npm run --silent evidence:verify -- --paired-growth current.sha256 current.jsonl earlier.sha256 earlier.jsonl TENANT \
  sql2.json current-aux2.json - \
  sql1.json current-aux1.json earlier-aux1.json
```

For indexed batches omit `N.previous.json` for new rows. Each earlier
intent must still match by ID, SQL digest and audience. All auxiliary
events on newly listed intents must pass the same ledger-wide sequence
and time cutoffs as additions on retained intents. A previously unlisted
hold can therefore prevent a continuity claim even if SQL settled later.

`growth.retained` counts earlier rows. `growth.added` gives the new SQL
count, outcomes and exact `totalMicroUsd` already included in SQL totals.
A new receipt alone makes history `extended`. Only changed retained pairs
increment `extendedIntents`. New auxiliary components on either group
count toward `addedComponents`, not `lateSettlements`.

The snapshot command returns just the counts in `continuity.growth`.
On review it omits continuity and splits current mismatches into
`retainedMismatchLines` and `addedMismatchLines`. Use `--coverage` to
check settlement counts or `--budget ID` to compare each recorded budget.
New here means newly listed, not proof of when a job ran or that all
receipts were captured.

### Locate incomplete transfers

Prefix either pinned inventory command with `--diagnose-transfers`. Keep
all paths in their original positions, including the intended local paths
for missing files. Use the original inventory and its independent pin.

```sh
npm run --silent evidence:verify -- --diagnose-transfers --pinned-inventory inventory.sha256 pins.jsonl TENANT first.json second.json
npm run --silent evidence:verify -- --diagnose-transfers --paired-inventory inventory.sha256 pairs.jsonl TENANT sql1.json aux1.json sql2.json aux2.json
```

After checking the inventory pin, row format, unique intents and argument
count, the verifier checks each supplied file against its digest. Unreadable,
oversized, invalid UTF-8 or nonmatching files produce exit 1, empty stdout
and a single diagnostic on stderr, for example:

```json
{"error":"transfer_mismatch","sqlLines":[2],"auxiliaryLines":[1,2]}
```

Both arrays use **one-based inventory line numbers**, not argument offsets.
Here the second SQL file and both auxiliary files need attention. A mismatch
can also mean the wrong order or a different export version. Check the
order and recover exact copies from the original source. Do not replace
the pins to match the files. The command never fetches or repairs data.

With no transfer mismatch the verifier reads the files again and runs the
full inventory checks, including scope, chronology and cross-file bindings.
Only full success emits the normal report. A bad inventory or a failed
evidence check is not a list of files to download.

## Cancellation with a nonzero bill

The end-to-end case in `tests/bigquery-terminal-observations.test.ts` starts
with one pending receipt, a bounded claim and 20 micro-USD reserved. The
owner's request does not establish a cancellation. A simulated, matched job
lookup reports `cancelled` and 47 billed bytes; no settled export is available
and all 20 units remain reserved. Only the synthetic final bill sets the cost:
two concurrent reconciliations for 7 micro-USD produce one settlement, 7 spent
and 0 reserved. A later cancellation retry returns the original request.

The detached CLI reads the resulting bundle and a separately retained test
digest and reports `cancelled` and 7 micro-USD. It verifies the settled
evidence, not the request's provenance or whether the request caused the
cancellation. No cancellation was sent to a warehouse.

Recorded delegated request provenance has a separate
[owner-scoped export and detached verifier](CANCELLATION_EVIDENCE.md).
Use the request verifier's [`--settled` mode](CANCELLATION_EVIDENCE.md#match-a-request-to-a-settlement)
to match both pinned exports to one delegated dispatch. It does not change
either settled profile or add a cancellation-success claim.

## Recover from a synthetic snapshot

`tests/settled-evidence.test.ts` takes two SQLite `VACUUM INTO` snapshots
of the same fixture: one after terminal observation but before billing, and
one after settlement and export. It restores each to a separate new file,
checks SQLite integrity and foreign keys, and exports through a read-only
connection to that file. The expected digest comes from the settled export
**before** backup, not from the restored database.

The earlier copy contains one pending receipt, keeps the reservation and
cannot yield a settled export. The later copy exports identical canonical
bytes and passes verification against the retained digest. This is a local
point-in-time restore test, not a production backup procedure, a retention
policy or issuer authentication.

### Delegated restore drill

The [delegated drill](../tests/delegated-snapshot-restore.test.ts) restores a
cancelled, revoked delegation at two points. The operator's simulated job
observation is the same in both; only the second copy has a final bill.

| Restored state | Held in shared budget (micro-USD) | Spent | Receipts for this job | Coverage |
| --- | ---: | ---: | ---: | --- |
| Pending bill | 100 (80 for this job, 20 for another) | 0 | 1 pending | Pending billing; no final export |
| Settled | 20 for the other job | 12 | 1 pending, 1 final | One attributed settlement |

Before each snapshot, the drill saves the owner-scoped recovery state and
coverage outside the SQLite file. For the settled snapshot it also saves
the canonical bytes and a separately computed SHA-256 pin. Each recovery
opens a fresh copy read-only, checks SQLite integrity and foreign keys,
compares the retained state and verifies that the database bytes did not
change. The detached CLI checks the settled export against the retained
pin and expected audience, and rejects the wrong audience. No warehouse or
billing source is consulted during restore. This does not test production
backup storage, retention duration or an independent custodian.

### Restore evidence without restoring access

A matching evidence digest says nothing about membership changes after
the backup. In the [isolated receipt-read drill](../tests/restore-membership-boundary.test.ts),
the same signed fixture session received 403 from the post-revocation
database and 200 from the older snapshot despite identical receipt bytes.
Read-only SQLite prevents writes, not disclosure. Do not bind a restored
database to a serving Worker or use its old memberships as current authority.

For isolated recovery, obtain a separate, current, trusted reference with
the complete `control_memberships` table for the same Gateway. The
[offline comparison](../scripts/check-restore-memberships.py) requires two
quiescent standalone SQLite copies, with rollback-mode headers and no
journal sidecars (Python 3 with SQLite 3.37 or later). Do not remove journal
files to make a live database pass. Run from the Gateway directory:

```sh
python scripts/check-restore-memberships.py --restored restored.sqlite --reference current-memberships.sqlite
```

| Exit | Interpretation |
|---|---|
| 0 | The active sets and role values match. No authorization to serve. |
| 1 | Active grants appear only on the restored side, only on the reference side, or in both with a different role. Keep isolated. |
| 2 | No usable comparison, including missing files, same-file inputs, or invalid rows. Keep isolated. |

The tool compares exact tenant/principal pairs, reads neither receipt
payloads nor session secrets, and emits counts without identifiers. It
does not authenticate the reference, detect two stale copies of the same
history, check post-backup delegations or dispatch claims, or reconcile
permissions. A reference with unknown freshness or provenance is unusable.
Reopening any API is a separate decision with other recovery checks.

### Delegation history is separate from membership

An older snapshot can retain the same members while losing a delegation
revocation, public verification key disablement or already-used proof record.
The [offline regression](../tests/restore-delegation-authority.test.ts) reproduces
acceptance of the same synthetic proof on the older isolated copy and refusal
on the later copy for each of these three changes. It does not issue a contract,
prepare or dispatch a job, or contact an external provider.

For separately obtained trusted snapshots from the same Gateway, schema 0020 or
later, use the same standalone-copy requirements:

```sh
python -B scripts/check-restore-delegations.py --restored restored.sqlite --reference later-ledger.sqlite --tenant tenant-id
```

The tool compares all recorded tenant verification public keys, requests, human
grants, delegations and proof markers, including disabled, revoked and expired
history. It checks exact reference bindings, public-point encoding, action digests,
grant/proof/revocation chronology and uniqueness; each table is bounded to 10,000
rows. It never reads private signing keys, session secrets or result payloads.
Counts alone are emitted, not identifiers, public points, digests or timestamps.
Exit 0 means equal stored sets (possibly equally stale); exit 1 reports per-table
missing/extra/changed counts; exit 2 means no usable comparison. None authorizes
serving, execution or proof replay. A proof marker is not a signature verification,
and public-point encoding is not curve validation or issuer authentication.
This does not check the entire semantic/policy graph, current expiry/eligibility,
dispatch claims or independently establish reference freshness. Keep copies isolated;
do not erase proof/revocation history or reenable keys to repair a discrepancy.

### Compare delegated issuance and admission

For schema 0022 or later, extend the delegation comparison through BigQuery
budget admission:

```sh
python -B scripts/check-restore-delegations.py --restored restored.sqlite --reference later-ledger.sqlite --tenant tenant-id --include-admissions
```

This adds three count comparisons: `issuances`, `lifecycles` and `admissions`.
The checker follows the historical proof, grant and request to the promoted
definition and issued contract, including the original owner, action, audience,
reservation and expiry. An authorized contract can remain unused or be revoked.
A consumed contract must have a matching admission, execution intent, original
budget policy amount and lifecycle transition. Later delegation withdrawal
or key disablement does not hide that use. The checker compares lifecycle event
sequences, times, actors and reasons without printing those values.

Exit 1 includes a lost revocation even when both copies have identical proof
records. Exit 2 withholds comparison for broken links or conflicting histories,
even in two identical copies. This check starts with retained issuance and
admission rows; it cannot reconstruct history omitted from both snapshots.
It does not determine current eligibility, prove dispatch or reconcile bills.
Without the flag, the original schema 0020 comparison still ends at proof.
The flag cannot be combined with grant timing metrics.

### Measure BigQuery request and grant delays

For one detached snapshot, use the same tenant and delegation history checks:

```sh
python -B scripts/check-restore-delegations.py --metrics-snapshot snapshot.sqlite --tenant tenant-id
python -B scripts/check-restore-delegations.py --metrics-snapshot snapshot.sqlite --tenant tenant-id --as-of 2026-01-02T12:00:00.000Z --stale-after-hours 24
```

`withoutGrant` counts retained requests without a recorded human grant,
matching both requester and request ID within the tenant. `withoutGrantShare`
uses all retained requests as its denominator (null for an empty cohort).
`grantLatencyMs` reports sample count and nearest-rank P50/P95 from request
to grant, or null without grants. Expiry, later delegation revocation and
membership changes do not erase the original decision.

Supply both optional flags to measure the oldest wait and the number waiting
at least the given positive whole hours. Use the actual snapshot capture
time in UTC with milliseconds. A later recorded request, grant, proof or
revocation makes this report invalid (exit 2); future expiry alone does not.
The capture time is supplied, not verified. A long wait does not establish
abandonment or current eligibility. Grant latency is not contract issuance
or query latency. No report authorizes execution or establishes pilot acceptance.

To distinguish a delay **after** a human grant, add `--admission-stages`
to the timed report (schema 0022+, both timing flags required):

```sh
python -B scripts/check-restore-delegations.py --metrics-snapshot snapshot.sqlite --tenant tenant-id --as-of 2026-01-02T12:00:00.000Z --stale-after-hours 24 --admission-stages
```

`admissionStages.byStage` counts each grant once. Recorded admission takes
precedence over later changes, followed by contract revocation, delegation
revocation, a disabled key, then grant expiry (including the deadline).
The remaining grants count toward `waiting`: no delegation, no proof,
no issuance after proof, or an unused issued contract. `oldestWaitMs` and
`stale` use age since grant, not time in the latest stage. The separate
top-level backlog still covers only requests without a grant.

`grantToAdmissionMs` gives nearest-rank P50/P95 for admitted grants only
(null without samples). A missing link or a recorded contract event later
than capture invalidates the report. Key state has no change timestamp;
use the actual snapshot, not a reconstructed earlier date. Waiting does
not imply eligibility or abandonment. Admission does not prove a query ran.

### Retain release retirement history

An older snapshot can lose a release retirement while membership, delegation,
stop and claim comparisons still match. The [isolated regression](../tests/restore-retirement-provenance.test.ts)
shows that the later copy's actual database guard refuses a new claim while the
older copy accepts that same claim. It does not submit a job or call a provider.

For separately trusted snapshots from the same Gateway, schema 0017 or later:

```sh
python -B scripts/check-restore-retirements.py --restored restored.sqlite --reference later-ledger.sqlite --tenant tenant-id
```

The same standalone-copy requirements apply. This read-only tool compares each
recorded tenant retirement's reason, original actor/time and exact linked release
content and creation metadata. It checks v0.1 release bindings, digest encoding,
attribution and chronology; JSON formatting does not change the comparison.
Multiline reasons are preserved. Legacy records without both actor and time remain
explicitly unattributed, including after a prior claim; current membership changes
do not hide them. It neither assigns missing history nor infers cancellation.

Comparison emits only counts and status, never reasons, identities, release content
or timestamps. Without separate pins, exit 0 means equal recorded sets, possibly
equally stale; exit 1 reports missing, extra or changed records; exit 2 refuses
malformed, unbound, duplicate, unsupported
or journal-dependent inputs. The inventory is bounded to 10,000 retirement rows.
Comparison does not authenticate provenance, validate every definition or review,
establish freshness, cancel running jobs, release budget, or authorize serving,
execution or replay. Unretired releases and approval-withdrawal history are outside
this check. Do not remove retirement markers to repair a discrepancy.

#### Detect retirement loss shared by both copies

Before recovery, export digests from a trusted, detached snapshot with
retirements. Keep the resulting list separately from both backups. Use a
new destination each time: shell redirection can truncate an existing file
even when the command fails. Check exit status before retaining the list.
For example, in a POSIX shell:

```sh
python -B scripts/check-restore-retirements.py --tenant tenant-id --pin-snapshot trusted.sqlite > retirements.sha256
```

Only this export mode emits digests. An empty inventory or invalid snapshot
exits 2 without a list. Each sorted line is `sha256:` plus 64 lowercase hex
digits. The digest covers the parsed release (including tenant and ID),
creation actor and time, exact reason, retirement actor and time, including
legacy nulls. These fingerprints are sensitive, not signatures. Generating
them from the two copies under investigation cannot establish prior history.

```sh
python -B scripts/check-restore-retirements.py --restored restored.sqlite --reference later-ledger.sqlite \
  --tenant tenant-id --retirement-pins retirements.sha256
```

Supply one ASCII file with 1 to 10,000 unique lines. A subset checks only
the listed records. `retainedPins` reports the expected count, losses in each
copy, losses in both and `allPresent`. Missing pins return 1 even when
`retirementComparison` is `equal`; an invalid list returns 2. The comparison
does not print the digests. Pins cannot establish freshness or rule out
loss of unlisted records.

### Retain approval withdrawals before publication

An older snapshot can lose an approval withdrawal even when its memberships,
delegations, retirement markers, stops and claims match the later snapshot.
The [isolated regression](../tests/restore-withdrawal-provenance.test.ts) shows
one local release and audit event created from the old synthetic copy, while
the later copy rejects the same promotion and creates neither. It does not
execute a query, contact a provider or publish any production release.

For separately obtained trusted standalone snapshots from the same Gateway,
schema 0016 or later, compare recorded withdrawals for an explicit tenant:

```sh
python -B scripts/check-restore-withdrawals.py --restored restored.sqlite --reference later-ledger.sqlite --tenant tenant-id
```

The tool binds each withdrawal to its original approval, revision and validation,
including the owner, reviewer, proposer, evidence references and chronology. It
checks the digest of the stored definition bytes and refuses conflicting recorded
promotions for the approval or revision. For a [PostgreSQL withdrawal](POSTGRESQL_CONNECTOR.md#governed-lifecycle)
it also requires the original source version (0035+) in that tenant, matching
the owner, target and physical table including its tenant column. BigQuery-only
snapshots do not require PostgreSQL tables. Current membership and source head
changes do not hide history. Definition whitespace changes without a matching digest are
unusable; this is not structural JSON equivalence. Reasons can retain line breaks.

Only counts are emitted. Exit 0 means equal recorded sets, possibly equally stale;
exit 1 reports missing, extra or changed withdrawals; exit 2 gives no comparison.
The same standalone-copy requirements apply, with at most 10,000 selected rows.
This does not authenticate issuers or evidence, establish freshness, run the full
definition compiler, check all approvals or authorize publication, serving,
execution or replay. Keep copies isolated; never erase withdrawals, recreate
approvals or infer permission from an absent marker to repair a discrepancy.

#### Detect withdrawal loss shared by both copies

Two backups can both predate a withdrawal and its audit event. Before
recovery, export a list from a trusted, detached snapshot with withdrawals.
Use a fresh destination and retain it separately only after a successful exit.
Example in a POSIX shell:

```sh
python -B scripts/check-restore-withdrawals.py --tenant tenant-id --pin-snapshot trusted.sqlite > withdrawals.sha256
python -B scripts/check-restore-withdrawals.py --restored restored.sqlite --reference later-ledger.sqlite \
  --tenant tenant-id --withdrawal-pins withdrawals.sha256
```

Export emits sorted digests only. Empty or invalid histories exit 2 without
a list. Each digest binds the tenant, approval and revision IDs, verified
definition digest, owner, proposer, provenance and evidence references, exact
withdrawal reason and proposal, validation, approval and withdrawal times.
Use one ASCII file containing 1 to 10,000 unique `sha256:` lines with 64
lowercase hex digits each. These are sensitive fingerprints, not signatures.

Comparison reports coverage counts in `retainedPins`, not the digests.
Missing entries exit 1 even when `withdrawalComparison` is `equal`; invalid
input exits 2. A subset checks only those entries. Regenerating the list from
the copies under investigation cannot establish their completeness or freshness.

### A missing dispatch claim is not permission to retry

Job preparation creates the job address and a pending receipt **before**
the one-time dispatch claim. The local sender is called only after claim
insertion is confirmed. Losing that database acknowledgement can leave a
claim without a send; losing the sender acknowledgement leaves the warehouse
outcome unknown. A backup taken before either event cannot distinguish them
from a job that stayed parked. Do not start a sender against a restored copy.

With a separately retained, trustworthy later ledger from the same Gateway,
compare the *recorded claims* across all tenants (schema through 0024 or
later). Use the same standalone-copy requirements as the membership check.

```sh
python -B scripts/check-restore-dispatch.py --restored restored.sqlite --reference later-ledger.sqlite
```

Exit 1 reports counts of claims found only in the reference, only in the
restore, or with different recorded values for the same tenant and intent.
Comparison includes the recorded actor/time, byte cap, delegation audience
and body digest, job address, action tag, pending receipt ID, action digest
and contract ID. It recomputes the job ID and action tag. For delegated
claims it also checks the admission against the intent, compares the
retained reservation, rate and job limit, and recomputes the byte ceiling
as `min(job limit, floor(reserved micro-USD * 2^40 / micro-USD per TiB))`.
An inconsistent ceiling invalidates the comparison even if both copies
agree. This does not establish the original price or verify the compiled
body. Older non-delegated claims may retain an unknown ceiling.
The tool does not emit those values. Exit 0 means only that
these rows match, including two empty ledgers. Exit 2 gives no comparison.
No exit code establishes reference freshness, verifies a warehouse submission
or authorizes replay, cancellation, a budget refund or API traffic.

The [offline drill](../tests/delegated-snapshot-restore.test.ts) keeps the
same pre-claim bytes for two histories. The parked reference matches; the
post-attempt reference adds one claim for the same job and pending receipt.
Drift in just the compiled-body digest is detected despite equal claim counts.
Keep the restored copy isolated; reconcile against independent job evidence
through an authorized observation process, never by resubmitting the job.

### Compare Gateway recovery records together

For two trusted, quiescent standalone Gateway snapshots (schema 0034 or
later), run:

```sh
python -B scripts/check-restore-gateway.py --restored restored.sqlite --reference later-ledger.sqlite --tenant tenant-id
```

Membership and dispatch claim comparisons cover **all tenants**. The
delegation check includes issuance and admission history by default.
`delegationAdmissionsCompared: true` means that comparison ran; inspect
`checks.delegations` for its result. A missing or false flag does not
establish coverage of these links. Stops,
costs, delegations, retirements, withdrawals, cancellation requests,
receipt corrections and missing-release denials use the selected tenant. Older reports without a
`checks.corrections` entry do not establish that annotations survived.
Reports without `checks.denials` do not cover pre-approval refusals.
Reports without `checks.objects` do not compare the full release, contract
and receipt inventory. Reports without `checks.reviews` do not cover unpublished
reviews or BigQuery catalog heads. Exit 0 means all selected comparisons matched,
budget counters were consistent and all supplied pins were present. Exit 1
means a difference, inconsistent counters or a missing pin.
Exit 2 means incomplete verification, including a missing table, timeout,
unusable input or changing file. Check the individual tools for details.
The summary omits identifiers and does not check the separate audit sink,
provider state or the freshness of the reference.
Matching snapshots do not authorize serving, retries, execution or settlement.

**Independently retained records.** Two copies can agree and still omit
the same refusal, cancellation, retirement or approval withdrawal. Supply any of these optional
lists from separate custody when running the Gateway comparison:

```sh
python -B scripts/check-restore-gateway.py --restored restored.sqlite --reference later-ledger.sqlite \
  --tenant tenant-id --postgresql-denial-pins denials.sha256 --request-pins requests.sha256 \
  --retirement-pins retirements.sha256 --withdrawal-pins withdrawals.sha256
```

`retainedPins.denials`, `retainedPins.cancellations`,
`retainedPins.retirements` and `retainedPins.withdrawals` appear only for
requested checks. Each is `present` (all listed digests in both copies),
`missing` (exit 1 even if both inventories are equal) or `unavailable`
(incomplete, exit 2). `complete: true` means the checks ran, not that they
passed. These options are independent of `--include-postgresql` and do not
enable engine-specific accounting. For details on delegated request pins,
see [cancellation recovery](CANCELLATION_RESTORE.md).

Add `--include-audit` to compare the selected tenant's source event log and
every consumer checkpoint under `checks.audit`. For counts, run
`scripts/check-restore-audit.py` with the same paths and tenant. Positions
are relative to the reference: `behind` and `ahead` count consumers, not
events. `changedActor` counts different acknowledgers at the same sequence.
Missing consumers and event differences are counted separately. Gaps between
tenant events are normal; a checkpoint without a corresponding tenant event
makes the comparison unavailable. This does not verify delivery or authorize
replay. Use `scripts/check-restore-audit-prefix.py` for a separate sink.

With `--include-audit`, `semanticEventsChecked: true` means each snapshot
also passed a two-way check inside the selected tenant. Each approval
withdrawal and attributed release retirement needs exactly one matching
event with the same object kind, ID, actor and time. A missing, duplicate
or orphan event makes `checks.audit` unavailable (exit 2), even if the
copies agree. Other comparison results remain visible. Without this flag,
the default marker comparisons alone do not establish audit coverage.

The standalone audit report shows `semanticEvents.restored` and
`semanticEvents.reference` counts for withdrawals, attributed retirements
and legacy retirements. Only retirement markers lacking both actor and
time qualify as legacy, and they must have no retirement event. Each
marker inventory is limited to 10,000 rows per tenant. This check does
not replace the full withdrawal and retirement comparisons. A marker
and event missing together from both copies leave nothing to match;
use separately retained evidence to detect such losses.

The default twelve checks omit both audit checkpoint and PostgreSQL-specific
history. For snapshots with migration 0039 or later, add `--include-postgresql`
independently or alongside `--include-audit` to require an additional
check for the selected tenant. `checks.postgresql` covers attempt accounting,
stops and cancellations, source versions and heads, requests, approvals,
delegations and original execution receipts with creation events. A missing
required table or incomplete receipt chain yields `unavailable` and exit 2;
other checks remain visible. For counts, run `scripts/check-restore-postgresql.py`
with the same paths and tenant plus `--include-catalog --include-receipts`.

Run `scripts/check-restore-reviews.py` with the same arguments to separate
tenant revision, validation, approval, promotion and BigQuery source head
differences. Each group is limited to 10,000 records. A later catalog change
does not invalidate an earlier promotion: the tool checks its release against
the reviewed definition digest and source revision. Broken review links or
out-of-order review timestamps make the comparison unavailable. This does
not validate the metric itself, confirm live catalog freshness, check the
separate PostgreSQL source registry or authorize publication.

### Measure definition review time

For a single trusted, detached Gateway snapshot, run:

```sh
python -B scripts/check-restore-reviews.py --metrics-snapshot ledger.sqlite --tenant tenant-id
```

This summarizes the selected tenant's retained semantic revisions, not
execution grants. `approvalLatencyMs` uses elapsed time from proposal to
approval, including validation time, with nearest-rank P50 and P95. Each
approved revision counts once, even after promotion or withdrawal.
`withdrawalShare` divides recorded approval withdrawals by historical approvals.
Both metrics are null when there are no approvals.
`validationLatencyMs` covers proposal to validation, including revisions still
awaiting approval. `validationToApprovalMs` covers validation to approval for
approved revisions only. Each stage reports its own sample count and nearest-rank
P50/P95 in milliseconds, or null without completed samples. Do not add stage
percentiles to estimate total latency. Unvalidated, validated
but unapproved, and approved but neither withdrawn nor promoted revisions
are counted separately. These are recorded stages, not proof of abandonment
or current eligibility. No IDs or reasons are printed. Invalid review links
or withdrawal chronology yield exit 2 without a partial report. Results
do not verify retention completeness or pilot acceptance.

To measure open review queues, provide the actual capture time of the
detached snapshot and a positive threshold in whole hours:

```sh
python -B scripts/check-restore-reviews.py --metrics-snapshot ledger.sqlite --tenant tenant-id --as-of 2026-12-01T12:00:00.000Z --stale-after-hours 48
```

`backlog` reports each queue's count, number waiting at least the threshold,
and longest wait in milliseconds (null for an empty queue). Waiting starts
at proposal for validation, validation for approval and approval for promotion.
Withdrawn and promoted approvals leave the queue. Stale does not mean abandoned.
Use UTC with exactly three fractional digits. Proposal, validation, approval
or withdrawal times after capture invalidate the report. This does not replay
history: promotions have no timestamp in this inventory, and the tool cannot
independently verify capture time. Omit both flags for the original report.

Run `scripts/check-restore-objects.py` with the same arguments for counts
by object kind in the selected tenant, including unused releases and contracts.
It compares stored payload bytes, parent links and creation events (including
sequence). A formatting change alone can count as a change. Missing parents,
missing or duplicate creation events, orphan events or more than 100,000
combined creation events make the check unavailable. This comparison does
not validate business rules or prove that either snapshot is complete.

For refusal details run `scripts/check-restore-denials.py` with the same
arguments. It counts restored-only, reference-only and changed attempts
without printing identifiers. Each decision must have its original denial
receipt and matching creation event. Orphaned records in the reserved
`denied_preapproval_` namespace or more than 10,000 decisions per tenant
make the check unavailable. This checks recorded history, not whether a
release remains absent today or whether every request was recorded.

Add `--postgresql-denial-pins denials.sha256` to that refusal command to
check digests from [PostgreSQL denial exports](POSTGRESQL_CONNECTOR.md).
Use one nonempty ASCII file of up to 10,000 unique lowercase
`sha256:<64 hex digits>` lines, LF or CRLF, no surrounding whitespace.
The comparison reconstructs the v1 owner export from the recorded decision,
receipt and creation event, even after the requester leaves. A conflicting
execution intent or an inconsistent PostgreSQL creation time invalidates
the comparison. Other engines' denials are compared but cannot match these pins.

`retainedPins` then reports `expected`, `missingFromRestored`,
`missingFromReference`, `missingFromBoth` and `allPresent`. A list may
cover only a subset; matching it does not excuse other inventory differences,
authenticate the issuer, establish completeness or prove non-execution.

### Retain pre-dispatch stops during recovery

Matching memberships and dispatch claims can still omit an owner's later stop.
With a separately retained, trusted later snapshot from the same Gateway, compare
the recorded stops for an explicit tenant (schema 0011 or later):

```sh
python -B scripts/check-restore-stops.py --restored restored.sqlite --reference later-ledger.sqlite --tenant tenant-id
```

The same standalone-copy requirements apply. Exit 0 means only the recorded sets
match, including two empty or equally stale sets. Exit 1 reports counts of stops
only on either side or changed for the same intent. Exit 2 gives no comparison;
malformed/partial attribution, orphan intent references, duplicate markers,
missing schema and more than 10,000 selected rows fail closed. Output contains
counts, not tenant, actor, intent, reason or action values.

Comparison includes the original reason, actor/time and the stored intent's
contract, principal, action digest, budget, reservation and reserved units.
Unattributed historical markers remain separate, even when a prior claim exists.
Current owner or release withdrawal cannot hide history. This is a stored-reference
comparison, not validation of all linked objects, issuer authentication, proof
of reference freshness, a retention policy or evidence of warehouse cancellation.
No result authorizes serving, dispatch, retry, settlement or a budget refund.
Keep the copy isolated; never recreate missing stops or infer permission from
their absence. The [offline regression](../tests/restore-stop-provenance.test.ts)
demonstrates a lost stop that the membership and claim comparators do not detect.

### Conflicting outcomes block settlement

Two observations for the same tenant and intent can legitimately agree on
the outcome while the later one adds billed bytes. If their outcomes differ,
neither observation takes precedence. Both billing adapters refuse to look
up a charge for a known conflict and recheck the stored evidence before
writing or returning a billing state. A missing charge does not turn a
conflict into "pending". Migration 0027 also rejects direct bill inserts
for that intent; it does not reverse a prior debit or repair historical data.
Keep the copy isolated and reconcile the competing observations against an
independent source before trusting a receipt. Do not retry dispatch or
release the reservation to clear the error.

Delegated recovery also refuses to report an outcome or start an observer
lookup when the stored samples already disagree. If a conflict appears
during lookup, neither a missing job nor a terminal response resolves it.
Cancellation status and cancellation retries likewise return an error, not
an inferred warehouse outcome. Any previously recorded cancellation request
remains a request; its presence is not proof that cancellation succeeded.
