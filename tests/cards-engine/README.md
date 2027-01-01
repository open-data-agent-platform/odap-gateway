# Synthetic card reads

This is a local Node host integration test, not a Worker endpoint. It uses a
new loopback PostgreSQL cluster for each case and a temporary SQLite control
store. It does not accept an existing database or require a model API key.
The dbt project is parsed, not executed. Run in a clean Windows x64 checkout
with Node 24.22.1, CPython 3.12 x64 and LF line endings for the dbt project.
Use an unprivileged local account and leave at least one loopback port free.

## Install test dependencies

Run from the repository root in PowerShell. Use fresh installation targets
and stop on any unsuccessful command. Keep the four Python targets separate.

```powershell
npm.cmd ci
npm.cmd install --prefix .tmp/parallel-pg --ignore-scripts --no-audit --no-fund @embedded-postgres/windows-x64@17.12.0-beta.19
$p = (Get-Command python.exe).Source
& $p -I -m pip install --target .tmp/integration-python/Lib/site-packages -r integrations/python/requirements-test.lock
& $p -I -m pip install --target .tmp/parallel-dbt -c integrations/python/requirements-catalog-test.lock dbt-core==1.12.7 dbt-postgres==1.11.0 psycopg2-binary==2.9.11
& $p -I -m pip install --target .tmp/cards-agents-0300 --only-binary=:all: --require-hashes -r tests/cards-engine/requirements-agents-win.lock
& $p -I -m pip install --target .tmp/cards-graphon --only-binary=:all: --no-deps --require-hashes -r tests/cards-engine/requirements-graphon.lock
```

## Generate and verify the inputs

The manifests have run-specific metadata. Pin both digests from the same
local export. Never substitute a path or digest from a proposed change.

```powershell
$output = @(& $p -I -B tests/cards-dbt/parse_pair.py)
if ($LASTEXITCODE -ne 0) { throw 'dbt parse failed' }
$pair = $output[-1] | ConvertFrom-Json
& $p -I -B tests/cards-dbt/verify_pair.py $pair.directory -v
if ($LASTEXITCODE -ne 0) { throw 'dbt pair failed verification' }
$env:CARDS_PYTHON = $p
$env:CARDS_DBT_PAIR = $pair.directory
$env:CARDS_DBT_BASELINE = $pair.v1
$env:CARDS_DBT_REVISED = $pair.v2
node node_modules/vitest/vitest.mjs run --config tests/cards-dbt/vitest.config.mts
if ($LASTEXITCODE -ne 0) { throw 'dbt tests failed' }
node node_modules/vitest/vitest.mjs run --config tests/cards-engine/vitest.config.mts --testTimeout=300000
if ($LASTEXITCODE -ne 0) { throw 'engine tests failed' }
```

The tests compare grant claims with SQL aggregate counts in PostgreSQL
17.12 server logs. The active-card count changes from 4 to 2 after the
threshold change and fresh approval. Issuance remains 5. A prediction alone
cannot establish deployment, retire a grant or approve a query.

The LangGraph 1.2.22 read graph and OpenAI Agents Python 0.30.0 runner
receive status words only. The latter uses a scripted local model, pauses
for a synthetic decision and checks the original host binding again on
resume. Each caller has a separate identity and one-use grant. The host
performs recipient checks before delivery; a missing acknowledgement
triggers status inspection, not redispatch. These checks do not verify
hosted model behavior, customer authorization or end-user receipt.

The [Dify templates](../../integrations/dify/README.md) use the Graphon
engine wheel with the shared Python test packages above, not a full Dify
installation. The bridge only exercises the four required nodes; it needs
no model, document processor, file service or plugin daemon. The test
implements the provider and code-execution interfaces locally. Each run
must produce exactly one MCP call and one final output. The host still
verifies the operation, actor and grant. To check the builder and malformed
responses alone, set `$env:ODAP_TEST_PYTHON = $p` and run
`node node_modules/vitest/vitest.mjs run tests/dify-workflow.test.ts`.

### Reviewing a claimed semantic read offline

Build with `npm run postgresql:build`. In the trusted Node host, the active
source owner can call `exportSemanticReviewPacket(ownerAccess, requestId)`
from `dist/postgresql/integrations/postgresql/semantic-review-packet.js`.
Only committed semantic claims are eligible. Keep the detailed ledger
private. Share the exact canonical `json` only with the intended reviewer
and pin its `digest` separately over a trusted channel. References are
pseudonymous, not anonymous; two packets may refer to the same binding.

1. Call `verifySemanticReviewPacket(json, expectedDigest)` from that module.
   No database or provider is needed. Record the host commit, expected pin,
   observed status and any gaps in your own review notes.
2. Compare the definition, action, binding and deployment digests with
   independently retained records. An absent reference is not a zero.
   Remove the contract and release fields in a copy and repeat with the
   original pin: expect `consistent: false` and both fields named in `gaps`.
3. A confirmed claim does not prove dispatch. A terminal acknowledgement
   is a local record, not provider verification. A reservation leaves
   delivery unconfirmed even after a later denial. Never redispatch from
   this summary. Unpriced does not mean free.

Host status inspection (`reconcileSemanticPostgresRead`) lists receipts
by kind, not time: pending, observation, failure, cancellation, as available.
The cancellation request, receipt and audit event must agree. Inspection
does not grant cancellation rights. A request alone leaves dispatch unknown;
even a later recorded SQLSTATE 57014 does not confirm that this request
caused the failure. `cancellationConfirmed: false` means unverified.

The packet checks consistency against a pin. It does not authenticate an
issuer, prove that a source executed the query, grant access, establish
freshness or certify independent review. Record missing corroboration
separately. Run `npx vitest run tests/postgresql-semantic-review.test.ts`
for the synthetic ledger checks, or the isolated engine suite above for
the provider-side test observations.

### Reviewing a refusal before a claim

The same built module has a separate pair of functions for an approved
agent request whose latest semantic decision is a refusal:

1. With the active source owner's authenticated access, call
   `exportSemanticRefusalPacket(ownerAccess, requestId)`. Keep the private
   ledger and record the build version. The host checks the request,
   delegation, release, contract, original binding and latest decision in
   one snapshot, then recompiles the approved statement without sending it.
2. Transfer the canonical `json` privately and the expected `digest` through
   a separate trusted channel. Call `verifySemanticRefusalPacket(json, expectedDigest)`
   offline. Compare the stage, reason and digests with independent records.
   The action and statement refer to the approved inputs, not the rejected
   caller's proposed values. The reviewed deployment is not a new observation.
   A missing original binding is exportable only for `BINDING_MISSING`;
   both binding and reviewed deployment must then be null.
3. Remove `contract` and `decisionRef` from a copy. Both should appear in
   `gaps`. Mixing a different event into a packet breaks the decision link.
   Neither a matching link nor a recomputed checksum authenticates the issuer.

`absent-at-snapshot` is a local claim observation only. It does not mean the
grant can be used now, that no later attempt claimed it, or that no database
query ran. Check provider logs separately; dispatch, result and delivery
remain unknown and cost remains unpriced. A later successful check, a
committed claim (even with a refused retry), or a missing approval prevents
exporting a previous refusal as the latest decision. Use the claimed-read
packet for the winning request. Neither packet authorizes retries.

Run `npx vitest run tests/postgresql-semantic-refusal.test.ts` with the
locked dependencies for the local cases. The isolated engine suite above
checks refusals alongside separate claim counts and PostgreSQL log counts.

The attempt limit counts claims, not money or concurrent connections.
For already verified requests, the owner can see `ATTEMPT_BUDGET_EXHAUSTED`
when another grant spends the last attempt before preflight or atomic claim.
The agent still gets a generic denial. A new execute proof cannot be issued
after exhaustion; the test obtains each proof before spending the attempt.
The winning activity read returns 4. The two refusals leave both counters at
one; the independent issuance budget still allows a read returning 5.

### Single-file review without a Gateway installation

On the build machine, from a trusted checkout with the locked dependencies
and Node 24.22.1, run `node scripts/build-semantic-verifier.mjs`. It writes
`dist/semantic-verifier/verify-semantic-packet.cjs` and prints its SHA-256.
Send only the tool and the selected packet, not the ledger. The receiver
must check the tool against an independently obtained build digest before
running it. Separately provide the expected packet digest as one
`sha256:<64 lowercase hex digits>` line in a trusted file. Do not derive it
from the received packet. Use regular files without symbolic or hard links;
preserve the packet's exact UTF-8 bytes without adding a BOM or newline.

With Node 24.22.1, run the command for the expected packet type:

```sh
node verify-semantic-packet.cjs refused packet.json expected.sha256
node verify-semantic-packet.cjs claimed packet.json expected.sha256
```

For a follow-up on the same claim, supply two snapshots in the order you
observed them and a separately trusted pin for each:

```sh
node verify-semantic-packet.cjs claimed-pair before.json before.sha256 after.json after.sha256
```

The tool checks both packets independently before comparing their immutable
request, intent, scope and receipt references. It lists new receipt types in
`appendedReceipts` (not event order), reports whether a reservation appeared
and flags a different latest decision event, without printing references.
An unresolved observation can gain a separate failure receipt.
A cancellation request alone does not prove
cancellation. A later denial cannot erase an earlier reservation or make the
result safe to resend. A cancellation receipt and a reservation cannot coexist.

`unchanged` means identical packets. `compatible` means the summaries do not
contradict the supplied order. Neither establishes chronology, freshness or
delivery: a summary only carries the most recent disclosure decision, not
every intervening event. Record both observations separately. Gaps prefixed
with `before.` or `after.` identify the individual packet; `history.` marks a
conflict between two individually consistent snapshots. Do not compare a
refusal with a claim using this mode.

### Private check against the original PostgreSQL export

Before sharing a claimed packet, an authorized reviewer can check its
references against the original `exportPostgresEvidence` bundle. Keep
that bundle inside the trusted environment: it contains internal metadata.
Use the exact export from the same snapshot, not a later observation of
the same request. Retain the two digests independently. Do not take the
expected bundle digest from the packet under review.

```sh
node verify-semantic-packet.cjs claimed-source review.json review.sha256 private-bundle.json bundle.sha256
```

The command verifies both pins and checks the original bundle (up to
256 KiB) with the local PostgreSQL verifier. It recomputes the scoped
references for the request, release, contract, intent and receipts, and
compares the definition, action, outcome and bundle digest. A changed
field such as `source.observationReceipt` is reported by name, not value.
`review.` gaps refer to the packet itself. A missing or wrong source pin
is not permission to fall back to packet-only review.

A match means the supplied records agree, not that the original source
is authentic or complete. The bundle does not independently establish
the intended scope, semantic binding, live deployment, authorization,
delivery or price. Check those separately. Never send the private bundle
or its contents with the redacted handoff.

### Reviewing direct, cache and retry decisions

For channel evidence the owner can call
`exportSemanticDisclosures(ownerAccess, requestId)` from the same built
module. It returns `{ review, disclosures }`, each with `json` and
`digest`. The review is the unchanged claimed packet. The companion lists
channel, decision and opaque event reference from the same ledger snapshot.
It omits identifiers, times and result values. Protect both files and
retain both pins independently of the files received for review.

```sh
node verify-semantic-packet.cjs disclosures review.json review.sha256 events.json events.sha256
```

The verifier checks the review digest, event count, distinct references,
the last decision and the single possible reservation. An unconfirmed
retry must follow a reservation. It prints decision counts by channel,
not event references. A late denial may follow an authorized reservation;
neither establishes actual delivery. An empty list means no decisions
recorded, not that all channels denied access. Compare with application
traces separately. These are ledger events, not counts of distinct calls.

The companion supports up to 48 events per claim. Larger histories fail
export rather than presenting a partial list; the original claimed packet
remains available. Neither file proves the issuer, event chronology,
completeness of external logs or what a recipient actually saw. Do not
derive trusted pins from the files under review.

For two exports of the same claim, pass the earlier review and channel
history first, then the later pair. Supply a separate trusted digest for
each of the four files.

```sh
node verify-semantic-packet.cjs disclosures-pair \
  before.json before.sha256 before-events.json before-events.sha256 \
  after.json after.sha256 after-events.json after-events.sha256
```

This runs the single-snapshot checks and the claimed-pair comparison.
Every earlier channel, decision and event reference must still be present
in its original position. For example, removing an intermediate denial
can leave the latest decision unchanged, but fails this comparison.
`history.events[2]` means the third event is missing or differs. On
success, compare the before and after channel counts and `appendedEvents`.
A later denial does not settle an earlier unconfirmed delivery.
Compatibility cannot prove that both exports are complete, establish
their order or authorize a resend.

Exit 0 reports consistency with the supplied pin, not a successful query.
Exit 1 reports gaps or an input failure on stderr. Exit 2 indicates invalid
arguments. The tool does not infer a type or retry on error. Record the
version, all trusted digests, exit status, gaps and separate observations.
Test the isolated handoff with
`npx vitest run tests/postgresql-semantic-packet-cli.test.ts`.
