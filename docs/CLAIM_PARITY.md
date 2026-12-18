# Final claim parity: BigQuery and PostgreSQL

To compare two captured exports offline, see [REST and MCP responses](#rest-and-mcp-responses).

Can a prepared read still be claimed when its authorization changes? This
offline regression suite runs the Gateway's BigQuery delegated handoff and
PostgreSQL read claim against separate, temporary control databases. Both
paths approve the same synthetic action: SUM of net_amount for 2026 orders.

```json
{"metricId":"revenue","parameters":{"year":2026},"profile":"odap.metric-read.v1","target":"orders"}
```

Both stored approval contracts must bind action digest
`sha256:6bf52d94ef94d7ed93b16ba97cb4b195332fe45a46d60dec37f99b7c41997f3d`.
The release IDs, authorization mechanisms and compiled queries are platform-specific.

## Reproduce

From the repository root with Node.js **24.22.1** (the local store checks
the exact version) and Python 3.12 on PATH:

```sh
npm ci
node node_modules/vitest/vitest.mjs run --dir tests --environment node --pool=forks --maxWorkers=1 tests/claim-parity.test.ts --reporter=json --outputFile=claim-parity.json
```

Require process exit 0 and 68 passed tests with none skipped. Inspect the
individual names and statuses under `testResults[].assertionResults`.
After dependency installation the test uses no provider or production credentials.

| Situation | Local SQLite client(s) per adapter | Expected durable claims |
| --- | --- | --- |
| Valid authorization, then retry on a fresh connection | Node and Python separately | Exactly one |
| Same principal and role in another tenant | Node and Python separately | Zero for the peer; original tenant can still claim |
| Delegation (BigQuery) or contract (PostgreSQL) revoked after preparation | Node and Python separately | Zero |
| Semantic release retired after preparation | Node and Python separately | Zero |
| Reader membership deactivated after preparation | Node and Python separately | Zero |
| 1 ms before, exactly at, 1 ms after contract expiry | Python | One, zero, zero respectively |
| Two clients both reach the final insert before either can proceed | Python and Node together | Exactly one winner, no second claim on retry |

The tests pause the actual claim statement after preparation. For time cases
only, the Python connection substitutes the time seen by `julianday('now')`
at that statement, not the clock used for receipt timestamps. A fresh
connection checks persisted claim and receipt counts, tenant, approval,
release and intent links. BigQuery already has a pending receipt before the
claim, even when the claim fails. PostgreSQL records it at claim time.
Neither a pending receipt nor a claim proves execution.

BigQuery uses a counted local sender; PostgreSQL stops at the control claim.
No provider query runs. The clients are SQLite bindings for the control
store, not independent agent implementations. These checks do not establish
live service behavior, third-party reproduction, or protocol certification.

### While the claim is uncommitted

Eight cases hold the actual claim transaction open in Python
after the insert returns a row. A separate connection must see neither
the claim nor any new receipt, and must report `SQLITE_BUSY` on a write
attempt. The competing client uses Python for preflight reads and the
Node binding for its final insert. The binding must report a store error,
not a policy denial. The writer waits for that result before proceeding.

| Writer decision | Claims after reopening | Result of a separate claim attempt | Total local BigQuery sends |
| --- | ---: | --- | ---: |
| Commit, return confirmation | 1 | Refused | 1 |
| Commit, withhold confirmation | 1 | Refused | 0 |
| Roll back, authorization still valid | 0 | One new claim, then refusal | 1 |
| Roll back, then revoke | 0 | Refused | 0 |

Withholding the result models a lost acknowledgement, not a network
failure. The extra attempt is an explicit test of the durable guard, not
an automatic resend. For PostgreSQL, each retained claim uses one budget
attempt and remains pending observation. A rollback must leave no such
claim or receipt. The BigQuery preparation receipt survives either way.

### Recovery after writer exit

Six cases close the original connection and interrupt the sole Python
writer on a temporary SQLite control store. It exits without closing the
database, either before commit, after commit, or after also flushing the
complete result. The parent must **reject** the write in all three cases.
Only the injected writer uses exit code 79. A different exit, timeout,
signal or diagnostic fails the case. The test runner must still exit 0.

| Point of interruption | BigQuery recovery | PostgreSQL recovery |
| --- | --- | --- |
| Before commit | Preparation receipt only; no recoverable claim | Not submitted; no receipt or attempt used |
| After commit, with or without a reply | Original job and pending receipt; no observation or settlement | One attempt, one unresolved claim and its pending receipt |

The tests reopen the original database with its write-ahead log, check
foreign keys and inspect the stored state through the recovery APIs.
Even a discarded reply matching the durable record must not trigger a
send. A separate replay check must refuse any committed claim. These are
local process exits, not machine power loss or provider failures.

### Authorization changes before recovery

Eight cases apply a change after the writer exits but **before** the
first recovery API call. Each path tests both sides of the commit and
two separate changes: the owner retires the semantic release, or the
tenant deactivates the requesting reader. A fresh connection must refuse
another claim in every case, including when the original write rolled back.

| Writer exited | BigQuery operator | PostgreSQL source owner |
| --- | --- | --- |
| Before commit | Cannot recover a job from the preparation receipt | Sees no submission, attempt or export |
| After commit | Recovers the original job reference and pending receipt, without a settlement | Sees the original unresolved attempt and can export its pending evidence |

The inactive PostgreSQL requester cannot inspect the request. For a
committed claim, also disabling the operator or source owner must block
that principal's recovery or export. Restoring that membership must
return the same job reference and receipt or the same evidence bytes
and digest. The release stays retired or the reader stays inactive.
Receipt payloads must not change, and the local sender must never run.
Reading historical evidence does not renew permission to execute.

### Interrupted terminal writes

In 18 further cases the original claim **has** been acknowledged. The
BigQuery sender has run once locally; the PostgreSQL path has spent one
attempt. A new writer runs the actual observation or failure insert using
synthetic terminal metadata. It exits before commit, after commit or after
also flushing a complete reply. None of these exits is an acknowledgement.

| Synthetic input | BigQuery after commit | PostgreSQL after commit |
| --- | --- | --- |
| Success | Succeeded observation | Succeeded observation and receipt |
| Failure | Failed observation | Failed receipt with SQLSTATE 42501 |
| Interruption | Cancelled observation for reason `stopped` | Failed receipt with SQLSTATE 57014, not proof of cancellation |

Before commit, reopening must recover exactly the prior pending state.
After commit, the local record must survive even if the reply was lost.
BigQuery keeps the pending receipt and the full reservation: an observation
of zero billed bytes is not settlement. PostgreSQL keeps the pending receipt
and adds one terminal receipt, clears the unresolved count and still reports
unpriced cost. The attempt is never refunded.

Each case retries the claim **before** retiring the release. It must fail
without another send. After retirement, the operator must recover the same
BigQuery status or the owner must export identical PostgreSQL evidence.
This checks local storage and recovery, not a live provider outcome.

## PostgreSQL request and approval parity

Run the request path separately from the final claim suite:

```sh
node node_modules/vitest/vitest.mjs run --dir tests --environment node --pool=forks --maxWorkers=1 tests/postgresql-request-parity.test.ts
```

Expect exit 0 and 28 passing tests. Eight cover two submission directions
(REST to MCP review and MCP to REST review), two MCP negotiation modes and
two outcomes. The clients use the loopback HTTP host and distinct synthetic
reader and owner identities. The owner's expected action is fixed before
submission, not taken from the server's reply.

| Submitted request | Expected result after closing the host and reopening the local store |
| --- | --- |
| 2026, followed by a 2025 retry under the same ID | Original action retained. Wrong requester and year refused. One matching approval and contract despite a repeat approval. Prepared values bind tenant-a and 2026. |
| 2025, reviewed as 2026 | Request retained with its own digest. No approval or contract, and dispatch preparation refused. |

Eight more check how both clients see an unused approval after restarting
the host and reopening the store. Both changes leave the request
`not-submitted`, with no attempts or receipts. Both block fresh preparation
and a claim using the previously prepared request.

| Change before restart | Contract state | `sourceCurrent` | `expiryReached` |
| --- | --- | --- | --- |
| Replace the source in tenant-a while tenant-b still uses the original revision ID | `authorized` | false | false |
| Revoke the contract without changing the source | `revoked` | true | false |

The remaining 12 cover an interrupted owner stop after approval, in both
directions and both MCP modes. The test injects a storage error before the
stop insert or after it commits. REST returns a 409 or MCP returns a tool
error. After restarting the host and reopening the store, the other client
inspects the request before deciding whether to retry the stop.

| Interruption | Inspection after restart | Recovery and durable evidence |
| --- | --- | --- |
| Before insert, no claim | `not-submitted`, no stop | Retry the stop. The prepared claim is refused. No attempt or receipt. |
| After commit, before acknowledgement | `stopped-before-claim`, stop present | Do not resend. The original stop timestamp survives. No attempt or receipt. |
| Before insert, prepared claim wins before inspection | `observation-required`, no stop | Stop future claims only. The contract stays consumed, with one attempt and one pending receipt. Cancellation is not confirmed. |

In every case, the same identities with matching roles in another tenant
cannot inspect or stop the original request. Both clients see the final
stop, and a late claim is refused. These tests use one PostgreSQL control
implementation and never contact a query provider. They do not prove
execution, result equivalence across engines or independent reproduction.

## After a cancellation request

Run the companion history suite from the same checkout:

```sh
node node_modules/vitest/vitest.mjs run --dir tests --environment node --pool=forks --maxWorkers=1 tests/receipt-continuity.test.ts --reporter=json --outputFile=receipt-continuity.json
```

Require exit 0 and four passing cases without skips. Each case closes a
temporary control store after one claim and one cancellation request, then
copies it **before** recording either outcome. These are alternative local
histories of the same claim, not two submissions. The test exports through
the Gateway and runs the [portable verifier](EVIDENCE_VERIFIER.md) in fresh
processes with read access only to the recipient directory.

| Path | First recorded result | Alternative result | What remains unknown |
| --- | --- | --- | --- |
| BigQuery | Cancelled, 12 micro-USD | Succeeded, 12 micro-USD | Whether the request caused a cancellation |
| BigQuery | Cancelled, 12 micro-USD | Cancelled, 0 micro-USD | Cost before a final bill arrives |
| PostgreSQL | Failed, SQLSTATE 57014 | Succeeded | Whether the cancellation request took effect |
| PostgreSQL | Failed, SQLSTATE 57014 | Failed, SQLSTATE 42501 | Monetary cost; both remain unpriced |

The request alone never confirms cancellation. BigQuery withholds a settled
export while the bill is missing; zero requires an explicit final bill.
PostgreSQL exports the unresolved claim and never substitutes zero for an
unknown price. Each branch must verify against the common request and pass
its own history check. Substituting either terminal branch for the other must
exit 1 with a history mismatch and empty stdout, even when the outcomes have
the same label. BigQuery uses `--sql-history` with pinned inventories;
PostgreSQL uses `--previous` with pinned exports.

The test supplies synthetic pins. Two consistent snapshots cannot tell a
recipient which branch is authoritative. That requires a prior trusted
checkpoint outside the incoming files.

## REST and MCP responses

Use the [portable verifier](EVIDENCE_VERIFIER.md) from the same revision
to compare the **decoded evidence bytes**, not the transport wrappers.
Capture successful response bodies only, without headers, cookies, request
logs or credentials. Keep the files private. Obtain the expected scope,
JSON-RPC ID and a pin for the **inner export** independently of the responses.

| Export | REST body | MCP JSON-RPC reply |
| --- | --- | --- |
| Settled delegated BigQuery job | GET `/api/control/{tenant}/settled-evidence/{intent}` | `odap_settled_evidence` |
| Delegated BigQuery cancellation request | GET `/api/control/{tenant}/cancellation-evidence/{intent}` | `odap_cancellation_evidence` |
| PostgreSQL read | POST `/postgresql/{tenant}/export-evidence` | `postgresql_export_evidence` |
| PostgreSQL missing-release denial | POST `/postgresql/{tenant}/export-denial` | `postgresql_export_denial` |

Supply the Gateway's compact UTF-8 JSON as emitted (one optional final
newline), not a pretty-printed object, an SSE stream, or just the tool's
text block. Each MCP reply must be a single successful JSON-RPC 2.0 result
with one text block. The ID argument is a JSON literal: number `47` and
string `"47"` are different. These examples use numeric IDs:

```sh
node odap-evidence.cjs verify-settled-evidence --compare-responses rest.json mcp.json 47 TENANT INTENT AUDIENCE expected.sha256
node odap-evidence.cjs verify-postgresql-evidence --compare-responses rest.json mcp.json 18 TENANT REQUEST INTENT expected.sha256
node odap-evidence.cjs verify-postgresql-denial --compare-responses denial-rest.json denial-mcp.json 19 TENANT ATTEMPT denial.sha256
```

The tool checks the wrappers, equality of both export strings and digests,
and the platform's original scope, checksum and evidence rules. An exit of
0 with `consistent: true` and `matchingExportBytes: true` means the two
captures agree within that scope. It does not attest how either was
obtained (`transportAuthenticated: false`), authenticate the issuer or
prove freshness. A pending PostgreSQL read can match and remain unpriced.
Only `verify-postgresql-evidence` accepts `--previous earlier.json earlier.sha256`
to check continuity against a retained earlier **export**, not its REST wrapper.

For a missing-release denial, use the server-assigned **attempt ID**, not
the requested read ID. The verifier checks the recorded denial and its
creation event. It does not grant approval, verify the omitted action values,
or prove that no execution took place elsewhere.

For a cancellation request, use the first command below. To also reconcile
a later settlement, provide a second pair of responses with its own RPC ID
and pin:

```sh
node odap-evidence.cjs verify-cancellation-evidence --compare-responses request-rest.json request-mcp.json 46 TENANT INTENT AUDIENCE request.sha256

node odap-evidence.cjs verify-cancellation-evidence --compare-responses request-rest.json request-mcp.json 46 TENANT INTENT AUDIENCE request.sha256 \
  --settled-responses final-rest.json final-mcp.json 47 final.sha256
```

The first command reports only a recorded request. The second checks
both pairs and their shared dispatch, including the claim and chronology.
It reports `matchingSettlementBytes: true`, `recordedOutcome` and
`actualMicroUsd` only after all checks pass. An invalid second pair fails
the entire check. The request is never proof of cancellation
(`cancellationConfirmed: false`), even when the recorded outcome is
`cancelled`. That outcome can still incur a charge.

If the export changed between captures, `--compare-responses` rejects the
mismatch. Preserve both captures. Do not retry the original execution.
Exit 1 means the inputs could not be verified; exit 2 means invalid usage.

### Ordered PostgreSQL responses

When two clients read the same PostgreSQL execution at different times,
use `--response-history` with the capture order recorded independently.
Keep the REST file and its inner-export pin first, then the MCP file and
its own pin, **regardless of order**. Use only the command that matches
your capture record, not whichever succeeds:

```sh
# REST captured first
node odap-evidence.cjs verify-postgresql-evidence --response-history rest-then-mcp rest.json rest.sha256 mcp.json mcp.sha256 18 TENANT REQUEST INTENT
# MCP captured first
node odap-evidence.cjs verify-postgresql-evidence --response-history mcp-then-rest rest.json rest.sha256 mcp.json mcp.sha256 18 TENANT REQUEST INTENT
```

Both exports must pass verification for the same scope. The later record
must preserve the earlier history. A rollback or conflicting record fails.
`history: extended` can coexist with `matchingExportBytes: false` and the
same pending state: a cancellation request adds a record without confirming
cancellation. An identical pair reports `history: unchanged`. Neither result
authenticates the transport, proves the supplied order or freshness, or
verifies the provider. PostgreSQL costs remain unpriced. This mode takes
exactly two responses; do not combine it with `--previous`.

### Pinned PostgreSQL response series

For **3 to 32** captures of one read, check the whole sequence in a
single invocation. Comparing just the endpoints can miss a cancellation
request that disappeared from an intermediate response and later returned.

```sh
node odap-evidence.cjs verify-postgresql-evidence --explain --response-series list.json list.sha256 TENANT REQUEST INTENT first-rest.json second-mcp.json third-rest.json
```

Supply the response files in capture order. The list is a compact UTF-8
JSON array (maximum 65,536 bytes, one optional final LF or CRLF). Replace
each placeholder below with the independently retained **inner export**
digest, including its `sha256:` prefix. Use the original JSON type for
each MCP request ID; here it is a string.

```json
[{"transport":"rest","digest":"FIRST"},{"transport":"mcp","id":"47","digest":"SECOND"},{"transport":"rest","digest":"THIRD"}]
```

Include both transports, in any recorded order. Do not add paths or
other fields. Keep the SHA-256 of the **exact list bytes**, including any
final newline, in a separate trusted record. Supply that value in
`list.sha256` as `sha256:` followed by 64 lowercase hex digits. Rebuilding
the list and its pin solely from the files being checked is not evidence
of their original order or coverage.

Each response must match its entry, scope and evidence rules. Each
adjacent pair must retain the earlier history. A missing file, altered
middle response, rollback or fork fails the entire check without a
partial report. On success, `captures` lists the transport, inner digest,
recorded state and change at each step. `extensions` counts transitions
that added receipts, even when the state remained pending.
`matchingExportBytes` compares **all** exports. The top-level state and
digest refer to the last one. This checks only the supplied list, not
real-world chronology, completeness, current permission or execution.

### Compare two retained PostgreSQL lists

When a later delivery is meant to include earlier captures, checking
each list separately can miss a deletion. For example, both
`pending, cancellation requested, succeeded` and
`pending, succeeded, succeeded` can pass alone. The second list cannot
replace the first one in an append-only record.

```sh
node odap-evidence.cjs verify-postgresql-evidence --explain --series-history current.json current.sha256 earlier.json earlier.sha256 TENANT REQUEST INTENT first-rest.json second-mcp.json third-rest.json fourth-mcp.json
```

Supply the **current list first**, then the earlier list, each with its
own independently retained checksum. Both follow the 3 to 32 capture
rules above. Supply the response files for the **whole current list**
once, not just the additions. The verifier checks each list's exact
bytes against its pin, then compares entries by position. The current
list must begin with every earlier transport, typed MCP ID and inner
export digest. Object key order and the optional final line ending
can differ between lists. The full response and transition checks
still apply, including across the boundary.

On success, `seriesContinuity` gives the earlier list digest
(`previousSeriesDigest`), `retainedCaptures` and `appendedCaptures`.
Repeating the same list is valid and appends zero captures. An extra
capture need not contain new receipts: `extensions` counts changes in
receipt history across the whole current list. This comparison does
not authenticate the responses or establish that the earlier list was
complete. A single-list check omits `seriesContinuity`.

### Reproduce the client checks

Reproduce locally with the repository's pinned
Node runtime, installed dependencies, Python 3.12 (standard library only)
and permission to bind ephemeral loopback ports:

```sh
node node_modules/vitest/vitest.mjs run --dir tests --environment node --pool=forks --maxWorkers=1 tests/evidence-responses.test.ts
```

The regression runs separate Node REST and Python MCP clients against
the same synthetic records. Neither client gets a database path, export
or expected digest. The Node client reads the mounted Worker through a
test HTTP bridge or the PostgreSQL HTTP host. The Python client negotiates
MCP, lists tools and requests each export over coverage stdio (2025-06-18)
or the PostgreSQL host's stateless Streamable HTTP endpoint (2025-11-25).
For a single SSE message it preserves the JSON-RPC data, not the event
framing. The offline verifier runs separately on the captured replies.

| Evidence read | Matching responses | Same owner in another tenant |
| --- | --- | --- |
| BigQuery cancellation request and final settlement | Two pairs for one dispatch | HTTP 403 and MCP tool error for each |
| PostgreSQL read pending, cancellation requested, then observed success | Three pairs, checked for continuity | HTTP 409 and MCP tool error for the final read |
| PostgreSQL missing-release denial | One pair for the recorded attempt | HTTP 409 and MCP tool error |

### Membership changes during retrieval

The same command runs 88 tests in one file. Require exit 0 with no skips.
Restrict discovery to `tests` so archived checkouts cannot inflate the count.
Eight cases change the exporting owner's membership in a **copy** of the
closed local store. They cover both changes below for each export, using
the final successful read for PostgreSQL read evidence.

| Change in the resource tenant | BigQuery | PostgreSQL |
| --- | --- | --- |
| Deactivate the owner | REST 403; MCP tool error | REST 403; MCP initialization refused with HTTP 403 |
| Change the active owner to reader | REST 403; MCP tool error | REST 409; MCP tool error |

The fixture withdraws access after REST and before MCP, then restores it
between the next two reads. Both mixed pairs must fail offline verification
without a report. A pair saved **before** withdrawal still verifies while
access is inactive: checking saved bytes cannot authorize a fresh read.
After restoration a fresh pair must match the original export pin. Only
the test host changes membership; the clients make no execution requests.
An unexpected response, timeout or client failure fails the test.

### Historical attribution after departure

Eight more cases deactivate the original requester before either client
reads the history. For each export, one case keeps the original exporter;
the other uses a different active owner in the same tenant and deactivates
the original exporter between REST and MCP. The two clients must agree:

| Historical evidence | Original exporter | Another owner in the same tenant |
| --- | --- | --- |
| BigQuery cancellation request or settlement | Unchanged | Unchanged |
| PostgreSQL completed read | Unchanged | REST 409 and MCP tool error |
| PostgreSQL missing-release denial | Unchanged | Unchanged |

The PostgreSQL read belongs to a named source owner. Another owner cannot
inherit that binding, even after the named owner leaves. A missing-release
denial has no source owner. Every successful pair must reproduce the
original responses byte for byte, preserve the recorded actors and verify
against the pre-departure digest. A refusal must yield no offline report.

### Interrupted receipt archives

Ten cases cover partial storage **after successful transport**, not a
network timeout. The recipient saves only half of one response, first
testing loss on REST and then on MCP. The verifier must reject each
partial pair with no report. Keep the intact response and the independent
pin. Reopen the control store and request only the missing **export** from
a fresh client. Never resubmit the read or the cancellation.

| Snapshot at recovery | Expected result |
| --- | --- |
| BigQuery before settlement | Only the recorded cancellation request; no final cost |
| BigQuery after settlement | Linked recorded outcome `cancelled`, 12 micro-USD; no provider confirmation |
| PostgreSQL after a cancellation request | Still awaiting observation; unpriced |
| PostgreSQL after the observation | Recorded success; unpriced |

These eight recoveries must reproduce the missing bytes. In the other two
cases a PostgreSQL success arrives between captures. The old and new
responses cannot form a matching pair under either pin. Check them as
[ordered history](#ordered-postgresql-responses) with both pins, preserving
the known order. To obtain a matching final pair, request the other client's
export separately and verify continuity with the earlier record.

The test uses local SQLite backups and read-only export handlers. It checks
that each reread leaves the claim, cancellation, outcome and receipt counts
unchanged, along with recorded BigQuery spend.

### Interrupted transfers

Eight more cases interrupt the response **before archiving**. They use
the same local handlers and clients, once halfway through a response and
once with all JSON present but the transport incomplete.

| Export | REST | MCP |
| --- | --- | --- |
| Settled BigQuery job | Short HTTP body | Missing stdio bytes or final newline |
| Completed PostgreSQL read | Short HTTP body | Short HTTP body or missing SSE event boundary |

For the HTTP ending case the declared body includes a trailing newline
that never arrives. For the SSE ending case HTTP is complete but the event
is not. Even parseable JSON must not become a stored response. The client
must exit cleanly and leave only the transport name and exact byte count,
not an export. A timeout, signal or diagnostic fails the test. A new client
then reads only that export and verifies it with the intact peer response
and the original pin. These are controlled local interruptions, not tests
of cloud network reliability.

Only receipt retrieval uses these two clients. Setup and provider observations
are synthetic, not part of a networked execution benchmark. The clients
share a test operator and do not constitute independent external replication,
production authentication or two third-party Agent integrations.
