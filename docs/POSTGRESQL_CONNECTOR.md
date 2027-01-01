# PostgreSQL governed host integration

`integrations/postgresql/index.ts` implements the restricted Node.js read connector.
`control.ts` connects it to persisted Gateway authority, and `gateway.ts` supplies
authenticated REST and post-initialization MCP command hooks. `server.ts` supplies
an optional bounded loopback HTTP listener. This is a **Node host
integration**, not a deployed Cloudflare Worker query endpoint or full PostgreSQL
SQL/type coverage. The offline inspector still refuses production Gateway dispatch.
Migrations `0035_postgresql_control.sql`, `0036_postgresql_agent_delegations.sql`,
`0037_postgresql_terminal_failures.sql`, `0038_postgresql_concurrency.sql` and
`0039_postgresql_cancellation.sql`
are opt-in and have not been applied to the production D1 database. Existing
production migration restrictions still apply.

## Supported slice

- Exact PostgreSQL 15.20, 16.16, 17.12 and 18.7 with `pg` 8.23.1.
  Other server builds fail closed; a major-version match alone is insufficient.
- One ordinary, non-inherited, non-partitioned table with active RLS.
- Released single-table `COUNT_ROWS` or `SUM` of `smallint`/`integer`/`bigint`/`numeric`.
- Equality filters for built-in `text`, `boolean`, `smallint`, `integer`, `bigint`,
  `numeric`, `uuid`, `date`, `time`, `timestamp`, `timestamptz` only.
  NULL matches NULL using `IS NOT DISTINCT FROM`; false is not NULL.
  Text and tenant parameters reject NUL and ill-formed Unicode before UTF-8 encoding.
- Tenant predicate is mandatory, uses a bound parameter and `C` collation,
  and supplements rather than replaces database RLS.
- Aggregates return exact decimal strings or null, never floating-point numbers.
  Empty COUNT is `"0"`; empty SUM is null. Nonfinite/over-256-character results
  fail closed. Arrays, JSON, floating-point, binary, domains, custom types, joins, arbitrary SQL,
  functions, views, foreign tables and pagination are not supported.

Successful connector results report the actual checked server version. The CI
matrix pins an official Linux amd64 image digest for every listed build and runs
the same complete synthetic engine suite, including RLS, exact types, configured
TLS/MCP, cancellation and eight process-crash cases. These observations do not
certify a managed service, fork, replica topology or untested patch release.
[PostgreSQL version policy](https://www.postgresql.org/support/versioning/).

Referenced columns must be ordinary or stored generated columns with the exact
built-in type. Virtual generated columns (introduced in PostgreSQL 18) are
computed on reads and are refused before claim, whether used as a measure, filter
or tenant discriminator. Unknown generation kinds also fail closed. Stored
generated values are verified with the same numeric result rules. Database owners,
generation expressions at write time and RLS policy functions remain trusted;
this is not a sandbox for administrator-controlled database behavior.
[Generated-column semantics](https://www.postgresql.org/docs/18/ddl-generated-columns.html).

The local `odap.postgresql-metric.v1` definition contains `tenantId`,
`sourceRevision`, `target`, `metricId`, `table`, `measure` and `filters`.
`table` binds `database`, `schema`, `name`, `tenantColumn`.
`measure` is `{aggregate:"COUNT_ROWS"}` or
`{aggregate:"SUM",column:"amount",type:"INT64"}` (also `INT16`, `INT32`, `DECIMAL`).
Each filter binds `{column,type}`. Identifiers are strict ASCII, at most 63 bytes.
The release digest and `odap.metric-read.v1` action are checked before connecting.
These are local engineering formats, not changes to the ODAP specification.

### Exact parameter types

The compiler and live metadata checks share one immutable built-in cast/OID
registry. A column with a domain, extension or merely compatible representation
does not inherit support. Parameter strings are bound, never interpolated.

| Definition type | Accepted non-null input |
| --- | --- |
| `INT16`, `INT32`, `INT64` | Safe JavaScript integer or canonical integer string within the exact signed width; no negative zero, leading zeros or exponents |
| `DECIMAL` | Plain decimal string, at most 128 characters; no exponent, NaN or Infinity |
| `BOOL`, `STRING` | Boolean, or well-formed Unicode text of at most 4096 UTF-16 code units without NUL |
| `UUID` | Lowercase canonical `8-4-4-4-12` hexadecimal string |
| `DATE` | Valid Gregorian `YYYY-MM-DD`, years 0001-9999 |
| `TIME` | `HH:MM:SS` with optional 1-6 fractional digits, no time zone |
| `TIMESTAMP` | Valid date, `T`, and the supported time; wall time without a zone |
| `TIMESTAMPTZ` | Valid timestamp plus `Z` or explicit offset through +/-14:00; `-00:00` (unknown offset) rejected |

Every supported type accepts null as a distinct value. Temporal inputs are not
converted to JavaScript `Date`: microseconds and explicit offsets reach PostgreSQL
unchanged. Locale formats, relative dates, year zero, 24:00, leap seconds, named
zones and extra precision fail closed. Timestamp equality uses PostgreSQL's
instant semantics; different offsets can denote the same instant. The action
and statement digests still bind the exact supplied representation.
[PostgreSQL date/time types](https://www.postgresql.org/docs/17/datatype-datetime.html),
[UUID type](https://www.postgresql.org/docs/17/datatype-uuid.html).

## Build and operate the host module

With the repository's locked dependencies and supported Node runtime:

```sh
npm ci
npm run postgresql:build
```

This emits CommonJS JavaScript and TypeScript declarations under
`dist/postgresql/`. It does not start a server, read environment credentials,
create a database or apply migrations. The standalone smoke test loads these
files in a new Node process, outside Vitest's TypeScript loader. Use the whole
output tree, not an individual file, and retain the pinned runtime dependencies.
The CI fixture runtime is Node 24.22.1; other runtime/provider combinations need
their own verification.

```js
const { createPostgresGateway } = require('./dist/postgresql/integrations/postgresql/gateway.js');
// env and resolve come from the authenticated host's trusted configuration.
const handler = createPostgresGateway({
  origin: 'https://your-approved-host.example', env, resolve,
  maxConcurrentExecutions: 8,
});
```

Mount this single long-lived handler in the host's existing Request/Response
bridge, or use the loopback listener below; do not instantiate a new handler per
request. No OAuth provider or public deployment is provisioned by this module.
Use an explicitly authorized deployment, trusted durable control binding and
secret resolver; the example is not authorization to configure production.

### Local durable control binding

`sqlite-control.ts` supplies `openPostgresSqliteControl(absolutePath)` for a trusted
Node host. Its `{db, close}` result implements the control-plane D1 interface;
it is **not** an adapter for querying SQLite business data. Pass `db` to the
host's existing `env.DB` binding and close it after in-flight handlers have drained.
Only Node **24.22.1** is accepted. The built-in `node:sqlite` API is release-candidate
software; other versions need separate compatibility verification.
[Node SQLite API](https://nodejs.org/download/release/v24.22.1/docs/api/sqlite.html).

The opener requires an existing, nonempty regular local file with one of two
exact schema fingerprints: migrations 0001-0039 or 0001-0040. Migration
[0040](EVIDENCE_COVERAGE.md#time-the-local-delegated-bigquery-path) changes
a BigQuery grant view; PostgreSQL does not require that upgrade. Older
0039-only builds cannot open a 0040 file. Missing, symbolic-link or drifted
files fail closed. It never creates, migrates or seeds a control database, reads
credentials, or configures an administrator. Provisioning and schema upgrades
still require their own approval. No production database has been migrated.

Transactions use WAL, FULL synchronization and foreign keys, with a 250 ms busy
timeout and no automatic retries. The binding compiles the first statement
before acquiring the writer lock. It executes and closes each statement inside
one immediate transaction, including reads, and compiles later statements
in order so they can use earlier changes. A failed lock attempt discards the
compiled statement; a close failure before commit rolls back the operation.
This synchronous binding is for bounded control queries, not analytic scans.
Batches are atomic, limited to 100 owned
statements, 10,000 output rows and 8 MiB of output across the batch. SQL is bounded
to 65,536 characters, individual text/blob bindings to 1 MiB. Bound data stays
separate from SQL. Unsafe integer results, transaction/connection escape commands,
trailing statements, invalid result columns and limit failures roll back the
whole operation. Errors omit SQL, data and file paths.

Protect the parent directory and SQLite WAL/SHM sidecars with host filesystem
permissions; only trusted host code may use the binding. It is not an untrusted
SQL sandbox, high-availability service or network-filesystem deployment. Use a
SQLite-aware backup of the database and committed WAL, not a copy of the main file
while writers are active. Restart/recovery preserves unresolved claims and never
rearms them. Tests cover process termination, not power loss or damaged storage.

### Compare attempt accounting after restore

Use two distinct, offline, SQLite-aware backups of the host control ledger
at the same intended checkpoint. Prepare standalone rollback-journal copies
without sidecars, never the running WAL database. With Python 3.11+ and SQLite
3.37+ run:

```sh
python3 -B scripts/check-restore-postgresql.py --tenant TENANT --restored restored.sqlite --reference retained.sqlite
```

Exit 0 means equal recorded accounting, not readiness to serve. Exit 1 reports
differences by budget and request, including changed bindings even if totals
match. Exit 2 means no comparison (including malformed inputs or over 10,000
rows per selected table per tenant). Only aggregate counts are printed.
Missing concurrency limits are counted separately. Unconfirmed observations
and cancellation requests do not free a slot. Success and acknowledged failure
release capacity without refunding the attempt.

Each comparison side and the single-snapshot metrics report include
`capacity`. Both `attempts` and `concurrency` count **budgets**, not
requests. Each breakdown sums to `capacity.budgets`, including unused
budgets. Only budgets strictly below both recorded limits count toward
`withinBothLimits`. Spare capacity does not transfer between budgets.

- More claims than the immutable attempt quota invalidates the snapshot
  (exit 2), even when both copies agree.
- A concurrency limit can be introduced after claims exist. `overLimit`
  counts those above their recorded limit separately from `atLimit`.
  `missingLimit` counts budgets without a concurrency limit;
  `unresolvedWithoutLimit` counts unresolved **claims** on those budgets.

By default only limits, claims, observations and terminal failures are compared.
Add `--include-controls` on two schema 0039+ backups to also compare stops and
cancellation requests by original request, actor, timestamp and source bindings.
This can reveal lost controls even when attempt counts and capacity agree.
Stops may exist before or after a claim; cancellation requests require the
matching claim and cannot postdate a recorded terminal result. A missing
control table rejects this mode rather than silently reducing its scope.
Add `--include-catalog` independently or alongside `--include-controls` to
compare all retained source versions and target heads for the selected tenant.
This detects a changed role, budget, connection binding, expiry, source JSON
or head activation even if no attempts were recorded. Source JSON is compared
byte for byte. The report gives counts under `versions`, `heads` and
`activeHeads`; the last counts recorded flags, not current eligibility.
Missing tables, unknown budgets or heads pointing outside their target's
versions prevent comparison. No connection reference is resolved or printed.

Use `--include-requests` to compare requests before dispatch, requester
delegations (including revocation) and owner approvals. This mode checks
stored action digests, issued contract terms and claim bindings. The
`releases` group counts distinct Semantic Releases referenced by requests,
including requests still awaiting approval. It does not count unused releases.
For each one the verifier checks:

- The original source version, physical table and tenant column, target,
  metric ID and parameter names. Changing the active head or retiring the
  release later does not erase an earlier request.
- A proposal, validation, non-withdrawn approval and promotion bound to
  the same revision and owner. The SHA-256 digest of the stored definition
  must match the revision, validation and published release.
- The review timestamps, release creation event and order of subsequent
  approvals. A request cannot predate its release.

Changed provenance or validation evidence counts as a changed release.
Missing links prevent a report even if both copies have the same omission.
The verifier does not fetch evidence references or certify their contents.
Each linked approval contract must have exactly one
creation event matching its issuer and issue time, with a positive sequence.
A sequence change counts as a changed approval. The raw approval deadline
must be ten minutes after issuance; earlier delegation expiry still limits
the effective contract. Unrelated contract events are out of scope.
A claim without its approval prevents comparison, even
if both copies have the same gap. A pending request needs no approval.
Only counts are printed. The check does not recompile SQL, validate current
permissions or compare verification keys. Combine with `--include-catalog`
and `--include-controls` to cover source activation, stops and cancellation.

Use `--include-receipts` (includes controls and requests) to reconcile the
original PostgreSQL claim, cancellation, observation and terminal failure
receipts with their history and unique creation events. The four execution
ID prefixes (`pg-pending-`, `pg-cancel-`, `pg-observed-`, `pg-failed-`) are
checked within the selected tenant. The verifier reads the event log
independently of the receipts. An orphan event, a missing or duplicate
event, a nonpositive event sequence, or a receipt inconsistent with its
history prevents comparison and usage reporting, even if both copies
share the defect. If a sequence changes but the order remains valid, the
comparison counts the receipt as changed. Sequence gaps are normal because
other objects and tenants share the log. Receipt counts
exclude denials and later reason corrections. Add `--include-catalog`
separately for source head comparison.

This mode also checks `lifecycles` for the contracts linked to PostgreSQL
approvals. Each must start with the recorded issuer and creation time.
Consumption must match a dispatch claim in both directions, including the
reader, reason and time. Without a claim, the contract may remain authorized
or have a recorded revocation. The current row must match its last event.
The comparison includes lifecycle event sequences, which are independent
of receipt creation sequences. An unrelated contract is outside this scope.
`--include-requests` alone compares issuance, not subsequent transitions.

The `retirements` group covers only releases referenced by this tenant's
PostgreSQL requests. A retirement marker and its audit event must agree on
owner and time. Either one alone prevents a report. The comparison detects
changes to the reason or sequence without printing them. A request, approval
or claim cannot postdate retirement. When timestamps tie, the approval and
claim events must precede retirement in the shared log. A later cancellation
or outcome is valid for an already claimed read. If both copies lost both
records, the verifier cannot detect the retirement or infer live availability.

Receipt comparisons and single-snapshot metrics also report
`concurrencyHistory`. The verifier replays creation sequences, including
events sharing a millisecond. Each approval must precede its claim. A
cancellation or an uncertain observation can appear in either order while
the claim is open. Only a success or acknowledged failure closes it.
Reversed dependencies or reused sequences among the selected releases,
retirements, approvals and receipts prevent the report.

- `tenantPeak` is the largest number of simultaneously open claims across
  the tenant, not the sum of the individual budget peaks.
- `largestBudgetPeak` is the highest peak on any one budget, zero without
  claims. `budgetsWithOverlap` counts budgets that reached two or more.
- `budgetPeaks` compares each budget's peak with its limit **at capture**,
  using the same categories as `capacity.concurrency`. These are retained
  reservations, not concurrent server queries. A high peak does not prove
  the limit was in force at the time.

No mode authenticates backups or establishes provider
state. Reconcile discrepancies against retained evidence;
never retry a read or reopen service based on this comparison alone.

### Measure local control and receipt visibility

From the repository root with development dependencies installed, run:

```sh
node node_modules/vitest/vitest.mjs run --environment node --pool=forks --maxWorkers=1 --reporter=verbose --silent=false tests/postgresql-control-timing.test.ts
```

Each batch width starts with a fresh synthetic SQLite control store. The
test prepares approved metric reads outside the timer, then measures from
dispatch preparation through claim, synthetic terminal observation and a
committed receipt read on a second, read-only connection. Receipt time is
the subset starting at the injected terminal signal. Missing, malformed or
misbound receipts fail the run. Only use results from a successful process.

One local run on Windows x64, Intel Core i7-1065G7 (8 logical processors),
Node 24.22.1 and SQLite 3.53.4 yielded the following nearest-rank P95 and
maximum times in milliseconds. Each row includes 32 simulated successes and
8 injected SQLSTATE 42501 failures, with no missing receipts or test errors.

| Batch width | Attempts | Control P95 | Control max | Receipt P95 | Receipt max |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 40 | 8.07 | 8.68 | 2.19 | 4.23 |
| 4 | 40 | 21.32 | 24.21 | 1.91 | 1.96 |

Batch width is the number of concurrent promises sharing one writer in one
process, not parallel database workers. These observations exclude HTTP,
human approval, provider execution and detection of job completion. They
are not PostgreSQL server, D1 or production latency guarantees. No timing
threshold is asserted in CI.

### Measure retained PostgreSQL usage

For one detached, trusted control snapshot (0039 or later), run:

```sh
python -B scripts/check-restore-postgresql.py --metrics-snapshot control.sqlite --tenant tenant-id
```

This read-only mode requires the catalog, request, approval, control and
execution receipt checks. It reports no identifiers. Each retained request
counts once as unclaimed, unresolved, failed or successful. An uncertain
observation followed by a terminal failure counts only as a failure.
`referencedReleases` is the distinct release count across those requests.
`retiredReleases` counts the subset with a recorded retirement, not the
number of requests affected.
`contractStates` counts linked approvals by their final recorded state
(`authorized`, `consumed` or `revoked`). An authorized row does not establish
that the approval is unexpired or that its delegation is still active.

Two timing summaries use recorded UTC timestamps:

| Field | Denominator | Included pairs |
| --- | --- | --- |
| `requestToApprovalMs` | All retained requests | Request to contract creation, even if never claimed or later stopped or revoked |
| `approvalToClaimMs` | All retained approvals | Contract creation to dispatch claim, including failed and unresolved attempts |

Each reports `denominator`, completed pairs (`samples`), missing endpoints
(`excluded`) and nearest-rank `p50` and `p95` in milliseconds. Equal
timestamps count as zero. With no pairs both percentiles are null. Missing
endpoints do not establish abandonment. These intervals are not semantic
definition review time, provider latency or Gateway processing benchmarks.

`unclaimedByApproval` splits requests without a dispatch claim into `approved`
and `notApproved` by the presence of a retained approval. Within each group,
`requesterStopped` and `ownerStopped` count explicit stops by actor. A stop
takes precedence over revocation, regardless of event order.
`revokedOnly` counts each request with a revoked contract or delegation
once, provided there was no explicit stop. All others count as
`noStopOrRevocation`. The eight counts sum to `unclaimed`; stops on claimed
requests are excluded. These are historical records, not a check of expiry,
current eligibility, cancellation or abandonment.

`claimedByCancellation` groups dispatch claims by the first retained
cancellation request: `byRequester`, `byOwner` or `notRequested`. A stop
alone is not a cancellation request. Each claim counts once:

- `awaitingObservation` (no observation yet) and `observationRequired`
  (explicit uncertainty) sum across groups to `unresolved`.
- `succeeded` counts toward `successes`, even after a cancellation request.
- `failed57014` and `failed42501` sum across groups to `failures`. The
  SQLSTATE records the failure, not who or what caused it.

The group totals sum to `requests` minus `unclaimed`. These counts do not
confirm cancellation delivery, release capacity or authorize a retry.

`firstSuccessMs` runs from the tenant's earliest retained request to the
earliest recorded successful observation, or is null without a success.
It is neither onboarding time nor query latency. `activeWeeks` counts distinct
UTC ISO weeks (Monday start) with successes. `repeatWeeklyRequesters` counts
requester principals with successes in at least two distinct weeks, not
necessarily consecutive, out of `successfulRequesters`.
`consecutiveWeeklyRequesters` counts those with at least one pair of
adjacent successful weeks. `longestRequesterStreakWeeks` is the longest
run for any one requester, zero without successes. A week counts once
per requester; missing weeks break the run, but a year boundary does not.
These are historical streaks, not necessarily current. Delegated reads count
toward the requester, not a separate agent. These figures do not establish
unique people, complete retention, live provider results or pilot acceptance.

#### Measure the backlog at capture

Add both `--as-of 2026-12-16T12:00:00.000Z` and `--stale-after-minutes 5`
to the metrics command, substituting the actual UTC snapshot time and a
positive whole-minute threshold. Neither option is used for comparisons.
An event in the checked request history later than capture prevents the
report. This does not reconstruct an earlier snapshot.

Each waiting stage in `backlog` reports `count`, `stale` (at or above the
threshold) and `oldestMs` (null when empty):

| Stage | Age measured from |
| --- | --- |
| `awaitingApproval` | Request creation |
| `awaitingClaim` | Approval contract creation |
| `awaitingOutcome` | Dispatch claim, including explicitly uncertain outcomes |
| `cancellationRequested` | First recorded cancellation request on an unresolved claim |

`awaitingClaim.byCapacity` counts each waiting approval once, using the
budget bound to its source version. The first applicable category wins:
`attemptLimit` (quota exhausted), `missingConcurrencyLimit`,
`concurrencyLimit` (at or above the limit), then `withinBothLimits`.
These counts describe the snapshot, not the cause of the wait. Several
requests can see the same free slot; none reserves it until claimed.

The first two counts plus `closedUnclaimed` sum to `unclaimed`. The first
applicable category wins: explicit stop (`stopped`), contract or delegation
revocation (`revoked`), release retirement (`retired`), then expiry at the
earlier approval or delegation deadline (`expired`). Retirement removes
both pending and approved requests from the waiting counts, but leaves
the historical `unclaimedByApproval` breakdown intact. The last two stages
sum to `unresolved`: none of these closures finishes a claimed attempt.
The report measures retained evidence only, not live eligibility,
abandonment or a reason to retry.

### Loopback HTTP service

```js
const { startPostgresHttpHost } = require('./dist/postgresql/integrations/postgresql/server.js');
// env already contains the approved control DB and authentication configuration.
// resolve is the trusted source registry's credential resolver, not request input.
const host = await startPostgresHttpHost({
  origin: 'https://your-approved-host.example', port: 8080,
  env, resolve, maxConcurrentExecutions: 8, maxRequests: 64,
  requestDeadlineMs: 30000,
});
// On operator-requested shutdown, stop acceptance and await in-flight work.
const state = await host.close(5000);
// Close the control store only when state.drained is true. If false, retain it
// until work settles and call close again; do not infer a query's terminal state.
```

Use this example inside an async entry point. The service always binds
`127.0.0.1`, never a public interface. A separately approved TLS reverse proxy must
preserve the configured canonical Host and authenticate clients through the
existing session/signed-Agent boundary. HTTPS origin is required even though this
internal hop is HTTP. Do not expose the loopback port through an unauthenticated
tunnel or reuse a main-site proxy without reviewing its routing and cookie scope.
Forwarded headers do not establish identity, origin or authorization. No proxy,
DNS, certificate, credentials or production route is created by this library.

HTTP/1.1 POST requests retain the `/postgresql/{tenant}/{command}` paths. The
listener rejects ambiguous duplicate headers, mismatched Host, compression,
trailers, expectation handshakes, upgrades and CONNECT. Request headers are bounded
to 16 KiB/128 fields, bodies to 64 KiB and responses to 1 MiB. Connections carry
one request; header/body receipt timeouts and a total request deadline are bounded.
Transport admission includes body receipt and handler work, separately from the
execution admission limit. Client disconnect or deadline signals cancellation to
the existing executor, without asserting provider cancellation or freeing durable
capacity. A timed-out handler retains its transport slot until it actually settles.
[Node HTTP lifecycle](https://nodejs.org/download/release/v24.22.1/docs/api/http.html).

`close(graceMs)` is idempotent, stops accepting work, waits for admitted work and
responses, then aborts overdue work and closes remaining sockets. `drained: false`
means host work remains; it is not permission to close its ledger, refund a claim
or retry a query. Even `drained: true` describes only host work, not a provider
terminal outcome. Existing post-initialization MCP hooks remain compatible; the
additional standard transport below supplies initialization/discovery. Neither
path provisions OAuth issuance or a public production deployment.

### Standard MCP transport

The loopback host additionally serves POST `/postgresql/{tenant}/mcp-stream` for
current browser-session identities and `/postgresql/{tenant}/agent-mcp-stream`
for scoped signed Agents. These use official `@modelcontextprotocol/server` 2.4.0
and are tested with `@modelcontextprotocol/client` 2.4.0 at protocol revisions
2025-11-25 and 2026-07-28. The former negotiates `initialize` and the latter
`server/discover`; both invoke the existing gateway service and share its execution
admission, approval, claim, receipt and replay rules. This is not a new ODAP revision.

Each request has a fresh SDK instance. No MCP session identifier is issued or
accepted, no persistent stream/resumption is offered, and GET/DELETE return 405.
The SDK handles protocol validation; the host preserves Accept, MCP-Protocol-Version,
Mcp-Method and Mcp-Name and refuses duplicate headers. The trusted TLS proxy must
preserve these and Host. Bodies are capped at 64 KiB, replies at 1 MiB; existing
host request deadlines and drain rules apply. No sampling, resources, prompts,
subscriptions or asynchronous task interface is registered.

The session endpoint requires the current verified cookie and exact Origin on
**every** protocol request, including discovery; initialization does not retain
authorization after membership/key/consent changes. This is the application's
existing session scheme, not an implementation of the MCP OAuth authorization
server profile. Production OAuth and initial administrator setup remain external
configuration, and general clients must support the selected authentication mode.

Agent initialization/discovery exposes only two static tool descriptions:
`postgresql_agent_execute` and `postgresql_agent_inspect`. No database lookup or
tenant existence claim is implied by discovery. Each call still requires its own
registered-key signature over the approved tenant, audience, delegation, contract
and operation; the endpoint rejects browser cookies and bearer identities.
It never exposes human review/approval tools to Agent callers.

For an already approved Agent delegation and configured HTTPS host:

```ts
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const client = new Client({ name: "approved-agent", version: "1.0.0" }, {
  supportedProtocolVersions: ["2026-07-28", "2025-11-25"],
  versionNegotiation: { mode: { pin: "2026-07-28" } },
});
await client.connect(new StreamableHTTPClientTransport(
  new URL(`/postgresql/${tenant}/agent-mcp-stream`, approvedHostOrigin),
));
try {
  const result = await client.callTool({ name: "postgresql_agent_execute",
    arguments: { delegationId, signature: executeSignature } });
  // A tool error or disconnect is not permission to issue a fresh execution.
  consumeResultWithoutAutomaticReplay(result);
} finally { await client.close(); }
```

Use `versionNegotiation: { mode: "legacy" }` for the tested 2025 initialization
flow. Signing remains the separately documented `signPostgresAgentCommand` flow;
no private key is sent. Disconnecting or sending a protocol cancellation notification
does not create the durable human-authorized cancellation command. Unknown reads
remain unresolved and consumed; inspect using the separately signed inspect proof.
Host draining waits for admitted provider/control work even if the SDK has already
closed the client exchange. These are socket/SDK engineering tests, not a real
external TLS-proxy deployment or a verified third-party Agent product integration.

Before enabling traffic, verify the exact engine/driver version, TLS trust,
read-only role/RLS, schema migration level and explicit source/budget/concurrency
rows. Apply migrations 0035-0039 in order only on an authorized target after
backup/restore validation. Never apply a schema
file merely to make a health check pass on an existing production database.

For upgrades, stop new execution admission at the host, allow in-flight operations
to finish within their existing deadlines, then preserve and inspect the durable
ledger. Deploy the pinned build and verify authenticated inspect before reopening
execution. Never replay unresolved reads during an upgrade. For rollback, restore
a previously verified code build compatible with the current schema; do not drop
append-only tables, delete receipts, refund attempts or reverse migrations to
match an older binary. If compatibility is unknown, leave execution disabled.
More restrictive code may refuse newer semantic types; use a reviewed compatible
release rather than silently coercing approved inputs.

### Optional Dify-facing semantic read handler

This is a separate **Node host** integration, not a built-in route of the
loopback server, CLI or Worker. Build with `npm run postgresql:build`. Use
`createDifyMcpGateway` from `dist/postgresql/integrations/postgresql/dify-mcp.js`
in a trusted service with a dedicated semantic control ledger. The returned
Fetch handler serves only `POST /dify/mcp` at the configured HTTPS origin.
Use a trusted TLS boundary with a fixed public origin, duplicate-header
rejection, rate and concurrency limits, deadlines and request cancellation.
Do not log credentials, MCP bodies or tool outputs. Do not cache responses.

Supply the following host bindings (see `DifyMcpOptions`):

- `origin` must match the signed Agent audience. `db` is the semantic
  control store, not an arbitrary application database. `resolve` maps a
  registered tenant and connection reference to its trusted PostgreSQL role.
- `authenticate` verifies the bearer credential on each request and again
  during the operation. Return null on failure. Bind tenant, principal and
  Agent from a verified identity, never a client header or workflow field.
  A shared integration must use a dedicated **service** principal and grants;
  it cannot attest to an end user. Use **person** only with a verified
  individual credential. Do not fall back to service on failed verification.
- `lookup` must restrict access by actor kind, tenant, principal, Agent,
  original request ID and operation. Return the stored semantic request,
  kind, delegation ID and the matching signed execute or inspect challenge,
  or null. Never issue a new grant on lookup, replay or recovery. Keep proofs
  and the independent recipient approval in the trusted host.

The workflow passes only `{"requestId":"<original-reference>"}` to either tool.
Parse the single text content item as JSON. Use `odap_query` once; only
`authorized` contains a value. On a tool error or lost response, **do not
retry the query**. Use `odap_reason` with the original reference. It returns
no value and cannot query the provider. A successful database observation
does not establish delivery; `unconfirmed` is not permission to resend.

After reserving delivery, the host closes the PostgreSQL connection before
refreshing the Dify session. A successful refresh requires one more read-only
catalog check on the same configured source, not another aggregation. A
changed deployment requires a new review; missing or unreadable metadata
pauses the binding until a fresh observation. Neither releases the old value.
The host rechecks the original recipient consent, delegation, recorded
deployment and same-channel reservation before returning a value.
A late denial withholds the value and preserves the reservation, so a retry
cannot release it. The reservation is not a receipt. This is not an atomic
transaction across services: changes after the final check cannot recall a
response already in flight.

For `reapproval-required`, direct the user to a new owner review and a
separate approval outside MCP. For `unavailable`, stop without exposing
request existence. Neither tool approves requests or accepts identity fields.

The [Dify workflow builder](../integrations/dify/README.md) creates separate
inspection and single-read apps. Start with inspection only. The read app
requires a workspace authorized to receive and retain the aggregate.

**Test boundary:** official MCP client/server 2.4.0, stateless HTTP revisions
2025-11-25 and 2026-07-28 via in-process Fetch. Run
`node node_modules/vitest/vitest.mjs run tests/postgresql-dify-mcp.test.ts`
and the [disposable PostgreSQL checks](../tests/cards-engine/README.md).
These verify the adapter, not a Dify release, real identity provider, TLS
proxy or downstream retention. Validate those separately before use.

### Offline Unity Gateway policy preview

`previewUnityToolCall` in `dist/postgresql/integrations/postgresql/unity-policy.js`
compares a synthetic Databricks MCP call with **one** service grant in the
local semantic control store. It is not registered on the HTTP server.
Use a disposable store: the semantic check appends preflight decisions.

The input follows a narrow subset of the
[Databricks external guardrail API](https://docs.databricks.com/aws/en/data-governance/unity-catalog/service-policies/external-policy-api).
Pass the raw JSON string (up to 64 KiB) with `config.profile` set to
`odap-service-preview-v1`. Only `tool_call` for `odap_query` with a sole
`requestId` argument and an exact, three-part unquoted target is supported.
Provide `event.context.request_tags` even if empty. No result or model
events, transformations, or legacy configurations are supported.

Separately supply a host-selected `UnityPreviewBinding` for a dedicated
service, its reviewed request and the original in-process execute proof
from `verifyPostgresAgent`. Never derive the binding from the body, trace,
tags or a lookup by request ID alone. Use `null` if no trusted mapping exists.
The event does not authenticate an end user. The host must keep this
service separate from personal grants and other targets.

The nested `wouldReturn.result` is a prediction, not a live response or
permission. Even an ALLOW neither reserves the grant nor queries the source.
Execution must independently recheck the deployment and claim the grant;
delivery requires its own check. The preview does not implement OAuth,
Entra delegation or a network endpoint, and does not establish Databricks
Log or Enforce behavior. Leave it disconnected from live traffic.

Run `node node_modules/vitest/vitest.mjs run tests/postgresql-unity-policy.test.ts`
for local rejection tests. The [disposable engine suite](../tests/cards-engine/README.md)
also checks concurrent previews, separate execution, replay and policy drift
against both PostgreSQL logs and the grant ledger.

## Configured service entry point

The Node 24.22.1 CLI assembles the existing SQLite control binding, fixed connection
resolver and loopback HTTP/MCP listener. Build first, then validate an operator-owned
configuration without contacting PostgreSQL, reading environment credentials or
opening the ledger:

```sh
npm run postgresql:build
npm run postgresql:check -- --config /absolute/path/to/host.json
```

`host.json` is strict UTF-8 JSON, at most 64 KiB. Every field below is required;
unknown fields, duplicate keys/scopes, comments and trailing commas are rejected.
Paths are absolute paths on the Node host. Windows paths must use JSON escaping
or forward slashes. This example names references only, not working credentials:

```json
{
  "schemaVersion": 1,
  "origin": "https://gateway.example.test",
  "port": 8789,
  "controlStorePath": "/srv/odap/control.db",
  "sessionSecretEnv": "ODAP_SESSION_SECRET",
  "maxRequests": 64,
  "maxConcurrentExecutions": 4,
  "requestDeadlineMs": 30000,
  "shutdownGraceMs": 5000,
  "connections": [{
    "tenantId": "tenant-a",
    "connectionRef": "approved-postgresql",
    "host": "database.example.test",
    "port": 5432,
    "database": "analytics",
    "role": "odap_reader",
    "passwordEnv": "ODAP_DATABASE_PASSWORD",
    "tls": {},
    "statementTimeoutMs": 5000,
    "lockTimeoutMs": 1000,
    "deadlineMs": 10000
  }]
}
```

`tls: {}` requires normal certificate and hostname verification with system trust.
For an explicitly approved private CA use `tls: { "caFile": "/absolute/ca.pem" }`;
the file must contain only CA certificates, not keys. Insecure fixture TLS, DSNs,
arbitrary driver options and caller-selected connections are not CLI options.
`passwordEnv` and `sessionSecretEnv` must be explicit, distinct `ODAP_...` names.
The session signing secret must contain at least 32 UTF-8 bytes. Resolve them
through the operator's approved secret delivery mechanism, never commit values
or pass them in command arguments. The process snapshots only those references;
ambient `PG*` variables are not fallback credentials. Restart to rotate secrets.

For an authorized database-password rotation, drain and stop the configured host,
rotate the password through the deployment's approved secret-management process,
then restart with the updated explicitly named secret. A running host keeps its
startup credential snapshot; mutating an environment object is not a reload API.
Do not substitute the role, endpoint, database, TLS trust or limits: those are
authority changes requiring the existing source review, not password rotation.
Existing PostgreSQL sessions are not assumed to be invalidated by changing a
password. Drain first; shutdown or restart never clears uncertain claims.

The isolated real-engine matrix exercises an intentionally stale host for both
session and signed-Agent reads: the replaced password fails before claim, consumes
no attempt, and leaks neither password. Restarting with the new password preserves
the connection binding and existing eligible approval, executes exactly once, and
still refuses replay. This tests password rotation on the pinned fixture builds,
not automatic secret-manager reload, session-cookie-key rotation, live production
rotation or a guarantee that every authentication failure occurs before claim.

After the separate authorization and provisioning prerequisites below are met:

```sh
npm run postgresql:serve -- --config /absolute/path/to/host.json
```

The listener binds only `127.0.0.1`. A trusted, separately configured TLS proxy
must preserve the exact configured Host and authorized Origin; forwarded headers
do not grant identity. There is no public-listener switch, demo mode, initial-admin
inference or login endpoint. Existing valid session authority and registered Agent
proofs are still mandatory. Configuration validation alone grants no authority.

The existing local control store must already have the reviewed schema and trusted
tenant/source/role/connection-digest, semantic release, permission and quota records.
`serve` never creates, seeds or migrates it. Connection digests must match the
approved registry; changing host, role, TLS or limits does not silently reauthorize
existing requests. `configuredPostgresConnections()` exposes the digest-only binding
list to trusted embedding code, never credentials or database results to a public
route. This CLI does not authorize a production migration or source enrollment.

On SIGINT/SIGTERM the host stops new admission and waits for the configured grace.
An elapsed grace can abort transport, but is not a terminal database proof. The
control store remains open until handlers finish; repeated drain checks do not
refund or replay uncertain requests. A process supervisor may force termination
after its own deadline, in which case normal stopped output is not guaranteed and
the persisted uncertain state remains authoritative. Cooperative signal handling is
tested in Linux CI; Windows forced process termination is not represented as a
successful graceful drain. Logs contain bounded lifecycle events, not config or
secret values. Supported SQL, types, versions and the remaining acceptance limits
below are unchanged.

## Host responsibilities

For governed use, call `executeGovernedPostgresRead(access, requestId, resolver,
signal)` or mount `createPostgresGateway({origin, env, resolve})` in an authenticated
Node host. `env` uses the existing session verifier and D1-compatible control-store
interface; Node hosts must provide a durable compatible binding. There is no
fallback to demo identity, CLI email, caller principal, or an Agent permission flag.
The host must bound total HTTP requests and supply TLS termination and OAuth session
issuance. The optional HTTP service above supplies standard MCP initialization;
the bare gateway hook still expects an initialized transport. Neither is an OAuth
provider. Bounded Agent execution uses the
separate registered-key path below, not a human session impersonation.

The operator provisions an immutable `postgresql_read_budgets` row and a
`postgresql_source_versions` row for the explicit tenant, designated owner,
connection reference, database/schema/table/tenant column, role, budget and expiry.
An immutable `postgresql_concurrency_limits` row must also bind that tenant and
budget to an integer `limit_in_flight` from 1 to 1000. No limit is inferred from
the attempt quota. Missing concurrency configuration refuses new claims.
The `postgresql_source_heads` pointer activates that version. No registry rows are
automatically seeded. Source or role changes require a new version and fresh review.
Use `postgresConnectionDigest(tenantId, config)` for the binding digest: it includes
endpoint, role, TLS trust and timeouts, but excludes the password. The resolver
receives the stored tenant/reference, not request-supplied connection parameters.
Do not place passwords or connection strings in the registry or public evidence.

### Local preparation admission

One gateway handler permits at most `maxConcurrentExecutions` active execution
operations (default 8, integer 1-1000). The bound includes authorization/preparation,
provider resolution and the eventual execution. All tenants, human/Agent calls
and REST/MCP execution hooks share this local capacity. There is no wait queue or
automatic retry. REST and Agent overload responses use HTTP 429 with
`postgresql_host_busy`; session MCP returns a tool error stating that no execution
was admitted. Refusal does not call the execution service or consume a contract.

Inspect, cancellation, stop, revocation and other control commands do not acquire
an execution slot. Existing authentication and authorization checks still apply.
The slot is released in `finally` after the governed operation settles, including
errors; a local abort alone does not decrement the counter while work remains.
This is not a global database connection pool, rate limit or durable claim limit.
Multiple handlers/processes have independent local counters; the shared durable
limit below remains authoritative for metric claims. Low-level API users must
provide their own admission bound. Hosts must additionally bound incoming bodies,
slow clients and control-store traffic, and avoid allocating provider connections
inside a configuration resolver.

### Governed lifecycle

1. `propose`, `review`, `validate`, `approve-revision`, `publish` use the existing
   immutable candidate/release records. The source's designated current owner must
   validate and approve the exact definition digest and evidence reference.
   Before publication, the original approver with an active tenant owner role
   can call `withdraw-revision` (session MCP: `postgresql_withdraw_revision`)
   with exactly `approvalId`, `revisionId` and a trimmed, nonempty `reason`
   (up to 1,024 characters, no NUL). Source expiry or head replacement does
   not prevent withdrawal. This is not an Agent command.
   A successful withdrawal returns `withdrawn` and `withdrawnAt`; repeats
   return `already_withdrawn` with that same time and keep the original reason.
   That revision can no longer be published. Submit a new revision for review.
   If publication wins, the response is `already_promoted` with `releaseId`;
   use `retire` separately to prevent future claims on that release.
   To confirm a decision without repeating it, current tenant reviewers
   and owners can call `inspect-revision` (session MCP:
   `postgresql_inspect_revision`) with only `revisionId`. It returns the
   recorded state (`candidate`, `validated`, `approved`, `withdrawn`,
   `published` or `retired`), identifiers, definition digest and decision
   times, not reasons, evidence references or the definition. Unlike
   `review`, this read remains available after the source head changes.
   A historical `published` state does not imply that a read can run now.
   To discover pending IDs, the same roles can call `review-queue` (session
   MCP: `postgresql_review_queue`) with `{}`. Each page returns `revisions`
   in ascending revision ID order (up to 25) and `nextAfterRevisionId`.
   If non-null, pass that ID as `afterRevisionId` to continue, even if
   the corresponding revision has since closed. Pages are live snapshots:
   restart from the beginning to pick up earlier IDs added during paging.
   Rows give `revisionId`, `metricId` (null above 256 UTF-16 code units),
   `proposedAt`, `state` (candidate, validated or approved), `approvalId`
   if approved (otherwise null), `ownedByMe` and `sourceCurrent`. Withdrawn,
   published and retired revisions are excluded. A stale source is flagged,
   not hidden, so the original approver can still find an approval to withdraw.
   These flags do not grant permission. Use `review` for the current definition.
2. `request` compiles the exact released action and persists its action/statement
   digests. `approve-read` requires the designated owner, a different requester,
   and the exact reviewed action, requester, release and source version. It creates
   the standard ApprovalContract with a ten-minute database-clock expiry.
   To find pending reads, the designated source owner can call
   `approval-queue` (session MCP: `postgresql_approval_queue`) with `{}`.
   It returns up to 25 `requests` in ascending request ID order. Pass a
   non-null `nextAfterRequestId` as `afterRequestId` to continue. As with
   the review queue, restart to see earlier IDs added while paging.
   Each entry contains only `requestId`, `releaseId`, `sourceId`,
   `requestedAt`, `mode` (session or agent) and `delegationExpiresAt`
   (null for sessions). Own requests, approvals, stops, inactive requesters,
   unavailable releases and unusable or other-host delegations are excluded.
   Use `inspect` with the returned request ID to review the exact action,
   requester and any delegation before `approve-read` or `approve-agent-read`.
   The queue neither grants approval nor reserves capacity.

   After approval, the same owner can find outstanding grants with
   `unclaimed-grants` (session MCP: `postgresql_unclaimed_grants`). Start
   with `{}` and use the same live request ID pagination as above. Each
   `grants` entry contains just `requestId`, `contractId`, `mode` (session or
   agent) and `expiresAt` (the earlier of approval and delegation expiry).
   Claimed, stopped, expired or revoked grants and retired releases are
   excluded. Delegations must match this host and retain an active key.

   A temporarily inactive requester or source and unavailable quota do not
   hide a grant from its owner. **Listing is not execution authorization.**
   Use `inspect` to confirm the request and contract before calling `stop`
   with the request ID. A claim can win between listing and stopping. Check
   `inspect` again: only `stopped-before-claim` confirms a pre-dispatch stop.
   If a claim already exists, follow the recovery path below; do not retry.

   Inspect execution and approval separately. Both session and signed Agent
   inspection return `state` for the query, `contractState` for the recorded
   contract lifecycle (`authorized`, `revoked`, `consumed`, or null before
   approval), and `releaseRetired` for the bound release. For example, a
   revoked, unused contract still has query state `not-submitted`. The
   effective expiry is `expires_at` for sessions and `expiresAt` for Agents.
   Two additional fields describe the snapshot at inspection time:

   - `sourceCurrent`: the **original** source version is still the active
     head in this tenant, within its validity window, with an active owner.
     A replacement can make this false while the contract still reads
     `authorized`. This is a catalog check, not a live database probe.
   - `expiryReached`: the control database clock has reached or passed the
     earlier of approval and delegation expiry. It is null before approval.
     After expiry, an authorized session can still inspect the history.
     Signed Agent inspection requires a current delegation, key, membership
     and unexpired scope, so an expired Agent gets no snapshot.

   These fields do not grant permission to dispatch. A source change,
   expiry, stop or retirement does not rewrite the recorded contract state
   or settle an outstanding receipt.

3. `execute` resolves the bound host, preflights PostgreSQL, then atomically checks
   current tenant membership, source, owner, release, expiry, stop markers, contract
   state and quota. One unique claim consumes the contract and one read attempt,
   reserves one unresolved-read slot, and writes a pending EvidenceReceipt in the
   same transaction. All sources and hosts sharing the same tenant/budget compete
   for this durable capacity; session and Agent claims use the same guard.
4. Successful query and cleanup acknowledgements append a success observation and
   receipt. No values, credentials or raw SQL are persisted in receipts. A lost
   storage acknowledgement suppresses the value response; `inspect` reads durable
   state without resubmitting. A bounded acknowledged provider failure appends a
   separate failed receipt. Pending and observed receipts are never overwritten.
5. `stop` blocks future claims; it does not prove cancellation of an already-claimed
   query. If the acknowledgement is lost, inspect the request. The original
   requester or designated source owner can repeat `stop` while authorized.
   Repeats preserve the first actor and timestamp. A successful response
   confirms only that future claims are blocked, not who stopped the request
   or whether a claim already exists. Never repeat `execute` to recover a stop.
   `cancel` requests delivery to an already-claimed query without asserting
   a terminal result. `retire` blocks new claims for a release. Uncertain claims are never rearmed
   or automatically refunded. There is no distributed exactly-once claim.

Quotas are explicitly **read-attempt counts, not currency or scanned-row limits**.
Approvals do not reserve a future slot; quota is atomically acquired with the claim,
and competing approved requests may be refused. All responses report monetary cost
as `unpriced`. The session client is labeled `postgresql-session`, not represented
as an independently verified Agent. Formal cost settlement and open-ended policy
grants remain unsupported and must not be inferred from this workflow.

### Durable concurrency

`postgresql_resource_usage` counts claims lacking a durable success observation
or acknowledged terminal-failure record. The claim trigger checks this count
against the immutable limit in the same write transaction as contract consumption
and the pending receipt. There is no process-local semaphore or separate release
counter to drift. A rolled-back claim/receipt reserves nothing. A terminal write
whose receipt rolls back does not release capacity.

Only persisted terminal evidence releases the unresolved-read slot. Timeout,
disconnect, host death, stop, consent/key revocation and approval expiry alone do
not release it. Lost terminal-write responses can still leave durable terminal
evidence; read-only inspection reports that state without retrying the query.
The consumed attempt and contract remain consumed even after capacity is freed.
No age-based lease expiry, automatic refund or administrative force-release API
is provided. Unresolvable claims can exhaust a scope until supported terminal
evidence is available; never clear them based only on backend disappearance.

Human `inspect` returns `limit_in_flight` and `unresolved_claims`; signed Agent
inspection returns `limitInFlight` and `unresolvedClaims`. Both label the unit
`unresolved-read-claim`. These are current budget-wide snapshots, not permission
or a reservation for a later execution. Limits cannot be updated, deleted or
replaced; changing a limit requires a separately reviewed budget/source version.

The bound applies to governed metric claims, not provider preparation connections,
all database activity, CPU/memory, billed costs or requests using independent
control stores. Hosts must still limit HTTP concurrency and preflight connections.
With read replicas, an inspection may lag; the final atomic primary-store claim
remains authoritative. A compatible Node control binding must preserve these
atomic-write semantics. Migration 0038 preserves existing claims and receipts,
counts prior unresolved claims, and creates no concurrency configuration rows.
Provision the explicit limits separately before enabling new execution.

### Active cancellation

The authenticated requester or source's named current owner can POST `cancel`
with only `{requestId}` (MCP: `postgresql_cancel`). Other tenant members, unrelated
owners and cross-tenant callers cannot cancel. This human authority also applies
to delegated Agent reads; Agent signatures do not grant a new cancellation tool.
The claim must exist. A new request is refused if a terminal outcome is already
known. Repeats return the existing intent only after current identity checks;
they do not change its actor, time, binding or receipt.

The atomic write binds tenant/request/intent and appends `pg-cancel-{intentId}`
with `outcome: pending`. The response is `status: cancellation-requested` and
`cancellationConfirmed: false`, never a delivery or terminal assertion. Human
inspection exposes `cancellation_requested_at`, Agent inspection exposes
`cancellationRequestedAt`, and both include the pending cancellation receipt ID.
Cancellation intent does not release concurrency, refund quota or rearm a contract.

The live original executor checks its own claim once per second while the metric
is in flight. Checks are serial with a one-second deadline; storage failure stops
this delivery monitor without inventing an outcome. A matching request opens a
bounded (1.5-second) cancellation channel to the same bound host. A channel failure
before attempting the CancelRequest write may be retried after one second, with
at most three serial channels for this query. Each retry rechecks durable intent
and repeats TLS validation. Once a write is attempted, including a throwing write,
delivery is uncertain and is not retried. No query submission is replayed.
Only the original dedicated connection's in-memory backend
key is used. No PID/key is accepted from a caller, persisted, returned or logged.
The channel uses `pg`'s protocol encoding and the same certificate/hostname checks,
waiting for verified TLS before sending; there is no plaintext fallback. The only
unencrypted exception remains the explicit loopback fixture. No administrative
database role or `pg_cancel_backend` privilege is needed.

Completion, local abort or deadline stops polling and closes the cancellation
channel. Late storage results cannot initiate delivery. A request can race a
successful query, so a confirmed success remains success. A delivered cancel can
also fail or arrive too late. Only the original metric ErrorResponse and same-
connection rollback acknowledgement can establish a supported failed outcome.
SQLSTATE 57014 does not identify the cancellation's cause; it is still `failed`,
not a user-attributed `cancelled` result.
[PostgreSQL cancellation protocol](https://www.postgresql.org/docs/17/protocol-flow.html#PROTOCOL-FLOW-CANCELING-REQUESTS).

Previously authorized cleanup intent remains deliverable after approval expiry,
retirement or membership revocation, but does not authorize another query. If the
original executor dies or the cancellation channel fails, this is pending evidence,
not proof that the provider stopped. There is no cross-process backend lookup,
PID-only cancellation, restart-surviving delivery retry or forced slot release. A stale read
replica can delay delivery; the host must provide a sufficiently fresh control
binding. Production enablement and migration remain separately gated.

### Bounded Agent execution

The operator enrolls the Agent's uncompressed P-256 public point in the existing
tenant-scoped `agent_verification_keys` registry. No self-enrollment endpoint or
private-key storage is provided. Disabling a key blocks new execution and Agent
inspection; re-enablement is not supported. A new key needs fresh consent.

1. The authenticated requester creates a read request, then calls `delegate` with
   `requestId`, `agentId`, `keyId`. Only that requester can consent. Consent has a
   database-clock ten-minute lifetime and cannot be attached after approval.
2. The resource's named owner inspects the request, including delegation terms,
   then calls `approve-agent-read` with the normal exact review fields plus
   `delegationId`, `agentId`, `keyId`. The audience is the configured HTTPS host,
   never client-selected. The ordinary `approve-read` cannot silently convert a
   delegated request to a session request. The contract records the original
   requester and actual Agent, with expiry no later than the consent.
3. The requester calls `agent-challenges` with `delegationId` and passes the
   canonical signing bytes and independently retained approved terms to the
   enrolled Agent through an authenticated channel. Execute and inspect have
   different purposes. Their signatures bind audience, tenant, requester, Agent,
   key, delegation nonce, request, release, source, contract, action/statement/
   definition/connection digests, role, quota scope, target and expiry.
4. `integrations/postgresql/agent.ts` supplies `signPostgresAgentCommand(challenge,
   expectedTerms, operation, privateKey)`. It requires exact canonical agreement
   with trusted terms before Web Crypto ECDSA/P-256/SHA-256 signing; returns
   `{delegationId, signature}` (64-byte signature encoded as 128 lowercase hex
   characters). Never populate trusted terms merely from an untrusted challenge.
   The private CryptoKey stays in the Agent host; do not serialize or log it.
5. Send that object to POST `/postgresql/{tenant}/agent-execute` or
   `/postgresql/{tenant}/agent-inspect`. These routes require no browser session
   and reject Cookie/Authorization headers and foreign Origin headers. When an
   Origin is present it must exactly match the host. HTTPS termination and host
   concurrency/rate limits remain mandatory.

The post-initialization `/postgresql/{tenant}/agent-mcp` hook accepts JSON-RPC
`tools/call` for `postgresql_agent_execute` or `postgresql_agent_inspect`, with the
same two signed arguments and the same service as REST. The host registers those
two tools and handles MCP initialization/discovery, or uses the standard transport
above; this bare hook is not a complete MCP server. Human consent/review/challenge/revocation commands remain available
through the session REST/MCP hooks, never through the Agent endpoint.

The signature is verified before provider resolution. After asynchronous signature
verification and PostgreSQL preparation, the atomic claim checks current key,
consent, membership, source, release, contract, stop and quota state again. A
signature does not create a reusable permission boolean. Concurrent replays have
at most one durable claim; session execution cannot consume Agent authority.
Pending receipts and consumed attempts are retained on unknown outcomes.

`revoke-delegation` is requester-only and idempotent, including after expiry or
key disablement. It blocks future claims, not an already-running query. Agent
inspection is read-only and permitted after retirement while its own consent,
key and requester remain eligible; after expiry/revocation the requester still
uses session `inspect`. Inspection never retries execution or returns stored
query values. Possession of a historical receipt grants no permission.

These are local host formats, not a new ODAP protocol revision or universal Agent
framework compatibility claim. The cryptographic implementation uses the standard
[Node Web Crypto API](https://nodejs.org/docs/latest-v24.x/api/webcrypto.html).

### Transport contract

POST `/postgresql/{tenant}/{command}` with JSON, a verified session cookie and the
exact configured Origin. Unknown fields and commands are rejected. These are Node
host-relative paths, not new routes on `googlesql.com/gateway`.
`gateway.ts` defines each command's exact input fields. The MCP host hook uses POST
`/postgresql/{tenant}/mcp`, JSON-RPC `tools/list` and `tools/call`; tool names prefix
`postgresql_` and replace command hyphens with underscores. Both transports invoke
the same command services. Source registration, result observation and caller-
asserted authorization are intentionally not public commands.

The host must resolve the configuration and release from trusted storage, never
from an Agent-supplied endpoint, role, SQL string or credential. All connection
fields are explicit. TLS verifies certificates; unencrypted connections are only
accepted with explicit `insecureLoopback: true` and host `127.0.0.1` for fixtures.
The CI configuration uses disposable, synthetic credentials, not business secrets.

`executePostgresMetric(config, read, claim, signal, cancellationRequested?)` prepares the read, verifies
actual database/role/server/table/column metadata and only then calls `claim`.
The low-level callback receives frozen database, role, action, definition and statement
bindings. It **must atomically recheck current authority and reserve/record the
exact read in host storage**, with uniqueness and stale-authority protection.
Returning true is not itself an authorization mechanism. The connector has no
durable deduplication or authorization ledger of its own. The governed wrapper
supplies that ledger and a bounded claim deadline. A custom callback must also
have its own bounded deadline; arbitrary host callback execution is not cancellable.
The optional executor-only cancellation callback must read durable intent for this
exact claim. The governed wrapper supplies it; public callers cannot select it.

Each call uses a dedicated connection, a read-only repeatable-read transaction,
fixed `pg_catalog` search path, active RLS and an access-share table lock. Superuser,
BYPASSRLS, role/database administrators, replication roles, table-owner membership,
and table/column write privileges are rejected. Required column OIDs are restricted
to built-in types. Database owners and administrators must be trusted: RLS policies,
extensions, functions and server configuration are outside this preview's sandbox.
PostgreSQL itself notes that read-only transactions do not prevent all side effects.
[Read-only semantics](https://www.postgresql.org/docs/17/sql-set-transaction.html),
[RLS semantics](https://www.postgresql.org/docs/17/ddl-rowsecurity.html).

## Failure semantics

The driver does not retry submissions. A denied/unknown claim never sends the
metric. Successful results require query and transaction cleanup acknowledgements.
An actual metric ErrorResponse with severity `ERROR` and SQLSTATE `57014`
(`query_canceled`) or `42501` (`insufficient_privilege`), followed by a successful
ROLLBACK acknowledgement on the same connection with no local abort/deadline,
establishes the bounded `failed` result. The governed wrapper returns it only
after the matching immutable failed receipt is confirmed. It does not infer who
caused cancellation or return a `cancelled` user-intent outcome. Error text is not
parsed, returned or persisted. Other SQLSTATEs remain unsupported/uncertain.
[PostgreSQL error codes](https://www.postgresql.org/docs/17/errcodes-appendix.html).

Disconnects, local aborts, unknown errors, lost rollback acknowledgement and lost
terminal-write acknowledgement return `observation-required`. That is not
permission to refund, retry or infer a terminal outcome. An abort closes only this
call's connection. A cancellation request by itself does not prove cancellation;
this host does not expose an administrative backend-cancel endpoint.
[Cancellation acknowledgement semantics](https://www.postgresql.org/docs/17/libpq-cancel.html).

`postgresql_terminal_failures` binds the original tenant/request/intent/statement
digest and appends `pg-failed-{intentId}` using the existing EvidenceReceipt schema.
Earlier pending evidence remains intact. Conflicting success, mutation, deletion
and replacement are rejected. Terminal state and receipt are atomic; failed
receipt insertion rolls back the terminal row. A confirmed failed read still
consumes its attempt quota and contract, without a monetary refund claim.
Inspection returns the authoritative persisted state even if its write response
was lost. It never recovers or stores query values. Terminal recording is an
internal provider-observation API, not a REST/MCP command or caller assertion.

After a restart, the original source owner with a current tenant owner role
can call `unresolved-claims` (session MCP: `postgresql_unresolved_claims`)
with `{}` to locate claims without a confirmed terminal outcome. This includes
in-flight reads, not just crashes. Each live page returns up to 25 `claims`
in ascending request ID order. Pass a non-null `nextAfterRequestId` as
`afterRequestId` to continue; restart to catch earlier IDs added during paging.
Use `requestId` and `intentId` to correlate `inspect` and `export-evidence`.
The other fields are `claimedAt`, `uncertaintyRecordedAt` (null unless an
explicit uncertain observation was stored) and `cancellationRequestedAt`
(null if not requested). Retirement, requester deactivation and cancellation
requests do not close a claim. Listing does not retry, settle or reclaim it.

Statement and lock timeouts are server controls; the connection deadline bounds
driver work. These are **not** billed-cost, scanned-row, memory or whole-transaction
resource guarantees. A one-row aggregate can scan many rows. No optimizer-cost-to-
money conversion is made. Node-postgres requires all transaction operations on the
same connection, as used here.
[Driver transaction guidance](https://node-postgres.com/features/transactions).

## Read-only evidence export

Authenticated human requests with a structurally valid action and a missing
tenant-local semantic release now append an existing-format denied receipt before
refusing the request. Each refused attempt has a server-assigned opaque ID, the
current principal, the `postgresql-session` human marker and the action digest;
parameter values are not persisted. The shared audit trigger atomically rechecks
membership and release absence, and rolls back if the receipt cannot be appended.
No contract, claim, resource reservation or provider access is created.
Bounded strings, booleans, null and safe integer numbers retain their exact action
digest, including the distinction between `false`, null, `0` and `"0"`. Negative
zero, fractional/nonfinite numbers and unsafe integers are refused before audit
persistence, consistent with the supported numeric parameter encodings.

External REST/MCP errors remain identical for missing and unavailable releases;
receipt IDs are not exposed as an existence probe. A concurrent publication or a
failed/lost audit acknowledgement still refuses the request without automatic
execution or retry. This is a bounded missing-release audit path, not a claim that
all malformed, unauthenticated or other policy refusals have durable receipts.
The claim export below does not include these pre-approval attempts. To find
them without database access, a current tenant owner can call `denial-history`
(session MCP: `postgresql_denial_history`) with `{}`. The response has up to
25 `denials`, each with just `attemptId` and `recordedAt`, newest receipt
event first. Pass a non-null `nextBeforeAttemptId` as `beforeAttemptId` to
read older entries. Restart at the first page for new events. The cursor must
identify an entry in the same tenant's PostgreSQL history.

Use that server-assigned ID, not the caller's request ID, with `export-denial`
(`{ "attemptId": "pg-missing-..." }`, session MCP: `postgresql_export_denial`).
Discovery requires a unique matching receipt creation event. It is neither a
completeness check on a restored ledger nor verification of the evidence.
Export checks the individual record separately. Neither command changes the
indistinguishable request-error response described above.

Any currently active owner of that tenant may export this denial: there is no
source owner for a release that did not exist. Readers, reviewers, inactive or
downgraded owners, other tenants and Agents are refused. Membership is checked
within the same read-only snapshot. Later publication or deactivation of the
original requester does not erase historical evidence or reauthorize execution.
The response is `{ "json": "...", "digest": "sha256:..." }` and contains only
the denial attribution/action digest, original receipt and its creation event.
It excludes action parameter values, SQL, credentials and provider access. Treat
the identity, requested release and digest as tenant-confidential metadata.

```sh
npm run evidence:build
npm run evidence:verify-postgresql-denial -- denial.json TENANT ATTEMPT expected.sha256
```

Alternatively, the [Python-only check](EVIDENCE_VERIFIER.md#python-only-denial-check)
accepts the same bytes, scope and retained pin without Node.js or a database.
It also compares a REST denial response with its MCP counterpart using
`--compare-responses`; the pin still covers the inner export.

The detached denial verifier requires an independently retained pin and exact
tenant/attempt scope. It accepts at most 16 KiB of canonical UTF-8 JSON and checks
the receipt's null contract/release links, recorded denial, actor and timestamps.
The denial, receipt and creation event are recorded in one atomic statement;
their recorded and storage timestamps must match exactly, not merely be ordered.
Malformed, contradictory, noncanonical or pin-mismatched records are refused.
Exit codes are 0 (consistent with the pin), 1 (invalid input), and 2 (usage).
The local profile `odap.gateway.local.postgresql-denial-evidence.v1` does not
change the underlying receipt schema or the ODAP specification. Verification
does not authenticate an issuer, verify omitted action values, prove actual
non-execution, grant authority or establish completeness of all denied requests.
It is not a full audit export, custody policy or independent acceptance.

To find completed reads without a saved request ID, the source's named owner
with a current tenant owner role can call `terminal-claims` (session MCP:
`postgresql_terminal_claims`) with `{}`. Each page contains up to 25 `claims`
in ascending request ID order. Each entry has `requestId`, `intentId`, `state`
(`succeeded` or `failed`) and the terminal receipt time `recordedAt`. Pass a
non-null `nextAfterRequestId` as `afterRequestId` to continue. This is a live
list: restart from the first page to see earlier IDs that finished later.

A cancellation request or uncertain observation alone never qualifies. A
later acknowledged failure can qualify. The list requires a matching terminal
receipt and a single matching creation event. It does not verify the entire
history or establish completeness. Use the returned IDs for export and
detached verification; absence from the list is not permission to retry.

The source's named, currently active owner can call the human REST command
`export-evidence` with `{ "requestId": "..." }` or the standard MCP tool
`postgresql_export_evidence`. The response is `{ "json": "...", "digest": "sha256:..." }`.
Requesters, reviewers, other owners and Agents cannot export through this command.
Historical export remains available after source retirement; it does not restore
execution authority. No database connection or credential resolver is invoked.

The bounded canonical snapshot includes the semantic definition, approved action,
source relation/role and connection digest, contract, original claim, optional
observations/failure/cancellation request and their original receipts. It excludes
credentials, endpoints, backend cancellation keys and query results. Definitions
and action filters may still contain sensitive business metadata: treat the bundle
as tenant-confidential and do not publish it by default. It is a selected-record
snapshot, not a complete audit export or a ledger backup.

The export snapshot compares the original requester and statement digest with
the claim, and the original action digest with the approval contract. Any
mismatch rejects the entire export. The detached verifier checks the exported
action and compiled statement but cannot inspect the original request row.

The same snapshot checks each receipt's stored creator
and its unique creation event against the original claim actor, or the recorded
cancellation requester for a cancellation receipt. Coordinated receipt/event actor
replacement is rejected. These are historical bindings, not a requirement that
the original actor remain active; the exporting owner still needs current access.
Missing, duplicate or mismatched creation events reject the entire snapshot;
the exporter never drops those receipts to make the remaining evidence pass.
For this atomic PostgreSQL history, stored receipt creation time must also equal
the payload's recorded time, which is verified against its original history record.
Creation-event metadata is not included in this portable profile, so the detached
verifier does not independently repeat those database checks or authenticate actors.

Build and verify a detached export with an independently retained digest:

```sh
npm run evidence:build
npm run evidence:verify-postgresql -- bundle.json TENANT REQUEST INTENT expected.sha256
npm run evidence:verify-postgresql -- bundle.json TENANT REQUEST INTENT expected.sha256 --previous earlier.json earlier.sha256
```

For recovery checks, use the second command with an earlier export and its own
independently retained digest. Both exports must verify for the same scope.
The CLI reports `history: unchanged` or `history: extended` and the previous
digest. Receipt order does not matter. Existing records must be preserved;
new receipts cannot predate the latest retained receipt or follow a terminal
success or failure. A mismatch exits 1 without printing either bundle.
This compares the two supplied histories only. It cannot detect records absent
from both, prove when either snapshot was collected, or authorize a retry.

The `expected.sha256` file contains the independently retained `sha256:` digest.
The CLI accepts at most 256 KiB of canonical UTF-8 JSON and requires the expected
tenant/request/intent and checksum. Exit 0 means the selected records are internally
consistent and match the supplied checksum; exit 1 rejects invalid input and exit 2
reports invalid usage. A checksum from the same untrusted bundle cannot establish
issuer identity. The verifier recompiles the metric bindings and checks receipt
identity, outcome and chronology. The initial pending receipt must have exactly
the claim timestamp because they are created by one atomic ledger statement;
a later observation may occur after contract expiry without changing that history.
The recorded requester must differ from the source's approving owner, matching
the existing approval guard; a matching checksum cannot excuse self-approval.
It does not contact PostgreSQL, validate an Agent
signature, establish issuer identity, certify provider truth or grant execution
authority. Those limitations are explicit false flags in its output.

Unknown outcomes remain `observation-required`; money remains `unpriced`. A
cancellation intent and even SQLSTATE `57014` do not prove that a particular caller
caused cancellation. Export and verification never release capacity, refund quota,
replay the query or make a formal scoring/independent-signoff claim. The profile
`odap.gateway.local.postgresql-read-evidence.v1` is a local engineering format,
not a protocol change.

### Check a restored control snapshot against retained exports

Two copies of the ledger can be missing the same execution. Compare each
copy against a separately kept inventory of the original owner exports.
Use a trusted, offline, standalone SQLite copy (schema 0039 or later,
rollback journal mode, no sidecars or links). Do not use a live store.

```sh
npm run evidence:build
node dist/evidence/scripts/check-postgresql-snapshot.js restored.sqlite inventory.sha256 inventory.jsonl TENANT OWNER
node dist/evidence/scripts/check-postgresql-snapshot.js restored.sqlite inventory.sha256 inventory.jsonl TENANT OWNER --retained earlier --require-terminal
```

The pin is the independently retained `sha256:<lowercase hex>` digest of
the exact UTF-8 inventory bytes, including line endings. Each JSON line is
`[requestId,intentId,exportDigest]`. Use 1-100 lines (64 KiB total), with
unique request IDs, intent IDs and digests. The named source owner must be
active in the selected tenant in the copy. This checks stored membership;
the CLI does not authenticate the person running it.

By default each re-export must match its digest exactly. With `--retained`,
provide the original canonical export bytes for **every** line in
`1.json`, `2.json`, etc. under the supplied directory. Each file must pass
its own scope and digest checks. Only pending histories may gain new
receipts. Earlier facts cannot change, disappear or be backfilled before
the latest retained receipt. Terminal exports must still match exactly.

The report uses one-based line numbers. Exit 0 means all listed claims
matched the selected policy. Exit 1 requires review: inspect `mismatchLines`
for missing or changed records. Outcomes are withheld on any mismatch.
`--require-terminal` also returns 1 for pending lines, including unconfirmed
observations. A request to cancel is not a terminal result. Exit 2 means
invalid inputs, unavailable authority or inconsistent evidence; no partial
report is emitted. By default, unlisted claims are outside this check.

#### Check the owner's recorded claim count

To reject an incomplete list even when every supplied pin matches, add
`--require-owner-coverage` after any retained directory and before any
terminal policy. For an explicit expectation of zero claims, use the
second command instead of an empty inventory:

```sh
node dist/evidence/scripts/check-postgresql-snapshot.js restored.sqlite inventory.sha256 inventory.jsonl TENANT OWNER --require-owner-coverage --require-terminal
node dist/evidence/scripts/check-postgresql-snapshot.js restored.sqlite --expect-no-claims TENANT OWNER
```

`coverage.recordedClaims` counts dispatch claims for the named owner in
this tenant, including retired source versions and unresolved attempts.
It excludes other owners and requests approved but not claimed.
`coverage.unlistedClaims` counts omissions. A nonzero omission count
returns 1 and withholds outcomes. A listed mismatch also withholds
coverage. Unassignable claims or orphan PostgreSQL results, receipts or
receipt events in this tenant invalidate the count (exit 2). The zero
expectation requires an active owner and cannot be combined with other
options. It has no inventory digest and is not a retained export.

This is a count of records in one copy, not proof that the archive is
complete. Compare recorded inventories separately
with `check-restore-postgresql.py --include-receipts`. No check here
contacts a provider or authorizes replay.

#### Verify multiple PostgreSQL batches

For up to 1,000 claims, give the verifier one independently pinned
[index](SETTLED_EVIDENCE.md#verify-multiple-snapshot-batches) and 1-10
PostgreSQL inventories in index order. Each list still has 1-100 rows
of `[requestId,intentId,exportDigest]` and a 64 KiB limit. The index
contains only the SHA-256 digest of each list's exact bytes, one
`sha256:<lowercase hex>` per line. Pin the exact index bytes at capture
time, including line endings. Do not derive the pin from the restored copy.

```sh
node dist/evidence/scripts/check-postgresql-snapshot.js restored.sqlite set.sha256 set.index TENANT OWNER \
  --batches first.jsonl second.jsonl --retained earlier --require-owner-coverage --require-terminal
```

The verifier checks the entire set in one read transaction. It never
adds up independent coverage reports. With `--batches`, `inventoryDigest`
identifies the index. Number retained exports and read top-level line
numbers continuously across lists. Each `batches` entry also reports
`firstLine`, `listed` and one-based local `mismatchLines`. After a 100-row
first list, `101.json` belongs to line 1 of the second list.

A missing, reordered or changed list, a repeated request ID, intent ID
or digest anywhere in the set, or an invalid retained file exits 2
without a partial report. A mismatch against a valid inventory exits 1.
Separate invocations cannot establish coverage beyond the index limit.

## Verification and remaining work

`npm test` runs pure compiler tests. `npm run test:postgresql` requires a new,
disposable supported PostgreSQL fixture at `127.0.0.1:55432`, database
`odap_pg_fixture`, plus `ODAP_POSTGRES_FIXTURE=isolated-synthetic-only`.
`ODAP_POSTGRES_VERSION` selects one exact listed build and defaults to `17.12`;
the observed `server_version_num` must match. An unknown selector or a mismatched
server is a failure, not a compatibility inference.
Do not run it against an existing database: setup creates roles/schema/tables and
intentionally fails if they already exist. The CI `postgresql-integration` job
pins each official Linux amd64 image digest and publishes separate real test and server
reports. Missing service, wrong version, failed setup or process exit is a failure,
not a skip. CI also generates an ephemeral synthetic TLS certificate, tests its
trusted IP SAN and rejects untrusted CA/hostname mismatches before claims. Only
the public certificate is read by tests; private key bytes are not printed,
committed or uploaded. A local fixture needs the same TLS setup under
`.tmp/postgresql-tls/`. This is not TLS production verification.
[PostgreSQL TLS configuration](https://www.postgresql.org/docs/17/ssl-tcp.html),
[node-postgres TLS handling](https://node-postgres.com/features/ssl).

SQLite and native D1 tests cover the persisted review/approval/claim/receipt path,
tenant/owner isolation, concurrent claims, quota exhaustion, withdrawal of authority,
append-only storage and receipt-write rollback. Real PostgreSQL tests exercise the
shared durable concurrency guard, retained capacity for unknown execution and
released capacity after confirmed completion, active cancellation of session and
Agent queries through human REST/MCP, cancellation TLS rejection without fallback,
and isolation from an unrelated live query, as well as
bounded retry after a dropped pre-TLS cancellation channel for both session and
Agent queries. The real proxy test observes retained capacity before delivery,
exactly one query claim and release only after the original failure receipt. Other
cases cover the governed host path, session and signed Agent REST/MCP, concurrency, requester
consent, owner/key/audience binding, revocation races, resolver substitution and
lost claim, observation or terminal acknowledgements. Socket tests cover HTTP
boundaries, admission retention and bounded draining; real-engine tests also send
session/Agent REST/MCP reads through the listener and disconnect an active client
without replaying or refunding its uncertain read. These cases are complemented
by official SDK session/Agent calls at both tested protocol
revisions, refusing replay after successful execution and retaining uncertainty
after an active standard-client disconnect. Eight isolated real-engine
cases use actual SIGKILL at claim acknowledgement, active query, success receipt
acknowledgement and failed receipt acknowledgement, for both session and Agent
execution. A fresh Node process then inspects the same durable ledger and proves
replay is refused before provider resolution. The killed child is an intentional
fault asserted by a normally completing test runner, not a passing crashed test.
Backend disappearance is fixture cleanup only, never a cancellation or success
proof. This validates host-process death, not storage/power loss, replica failover,
server restart or a generic distributed exactly-once guarantee.

The configured entry point is additionally exercised through real PostgreSQL/TLS
and the official MCP client for session/Agent calls, with configured tenant,
connection-reference and role substitution rejected before a claim. Compiled CLI
tests cover validation without secrets/storage, refusal to create a missing ledger
and a normally exiting Linux SIGTERM drain. These do not configure a production host.

SQLite also verifies upgrades retain prior contracts and receipts. These are
author engineering tests, not independent
signoff, formal scoring or a real pilot.

Still required for full acceptance: approved production catalog/auth/host setup and
schema rollout; open-ended policy/Agent grants where required; cross-process
reconciliation and cancellation delivery after executor death or delivery failure;
a reviewed monetary pricing/settlement model; broader
SQL/type/version coverage where required; independent review and an authorized
pilot. Do not enable the general adapter inspector by merely listing this host hook.
