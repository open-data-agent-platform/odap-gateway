# Portable evidence verifier

Use Node.js 22 or later for all five export types, or Python 3.11 or later for
[PostgreSQL missing-release denials](#python-only-denial-check) and
[auxiliary cost snapshots](#python-only-auxiliary-cost-check).
The recipient needs just the chosen tool, evidence, expected scope and
independently retained evidence checksum. No npm install, Gateway, database,
service credentials or provider connection is needed on that machine.

## Obtain the tool

Use the `odap-evidence-verifier` artifact of a successful **main** push in
[Gateway CI](https://github.com/open-data-agent-platform/odap-gateway/actions/workflows/ci.yml?query=branch%3Amain).
Check the repository and commit before downloading. Artifacts expire after 14
days. Alternatively, on a build machine at a reviewed commit with the locked
development dependencies installed (`npm ci`), run:

```sh
npm run evidence:bundle
```

### Check the entire distribution

Before transferring the package, retain the SHA-256 of **build.json** from
the `sha256sum` line in the successful main run's **Package offline evidence
verifier** step for that commit, or the `manifest.sha256` output of your own
trusted build. Use the 64 lowercase hex digits, not the ZIP digest, a
`sha256:` prefix or a value supplied with the download.

Obtain [check-evidence-package.mjs](../scripts/check-evidence-package.mjs)
separately from the reviewed revision. Extract the artifact into an empty,
private directory. Keep the checker and evidence outside it, and prevent
changes between verification and use. With Node.js 22 or later, run:

```sh
node check-evidence-package.mjs ./unpacked-verifier EXPECTED_SHA256
```

Require exit 0 and `matched: true`. The checker reads but never executes
the package. It checks the manifest and seven files (`filesChecked: 7`):
three tools, their checksum files and the license. Missing, linked, changed
or extra entries fail the check. A mismatch or read error exits 1; invalid
usage exits 2. Neither emits a success report. The comparison does not
authenticate the issuer (`issuerAuthenticated: false`) or check your evidence.

For reproducibility, `build.json` records the build's Node.js and esbuild
versions and SHA-256 of the UTF-8 `package-lock.json` with CRLF normalized
to LF. Use the same revision and versions to compare whole builds.

### Check a single tool

For a Python-only recipient or an older artifact without `build.json`,
retain the chosen tool's digest independently from a trusted build. These
commands check individual files, not the whole distribution:

```sh
cd dist/evidence-verifier
sha256sum -c odap-evidence.cjs.sha256
sha256sum -c verify-postgresql-denial.py.sha256
sha256sum -c verify-auxiliary-cost-evidence.py.sha256
```

The same checksum command works in the extracted artifact directory. On
Windows use `Get-FileHash .\odap-evidence.cjs -Algorithm SHA256`, substituting
the chosen script name when checking a Python tool. Compare
the digest against a trusted build before running the tool. An adjacent
checksum alone detects transfer damage, not substitution of both files.
Keep the included Apache-2.0 license when redistributing the tool.

## Run offline

For a smoke test, place copies of [settled-job.json](../tests/fixtures/settled-job.json)
and [settled-job.sha256](../tests/pins/settled-job.sha256) next to the tool.
Preserve the original bytes. These files are synthetic, not independent trust anchors.

```sh
node odap-evidence.cjs --help
node odap-evidence.cjs verify-settled-evidence settled-job.json t i settled-job.sha256
node odap-evidence.cjs verify-settled-evidence settled-job.json other i settled-job.sha256
```

The first check reports `consistent: true`, `issuerAuthenticated: false` and
`outcome: "cancelled"`. The second check must exit 1 with a scope mismatch and
empty stdout. Run `node odap-evidence.cjs <command> --help` for all options,
including the existing inventory and history modes where supported.

| Command | Arguments for one export, in order | What is being checked |
| --- | --- | --- |
| `verify-settled-evidence` | file tenant intent pin [--audience audience] | [Recorded BigQuery settlement](SETTLED_EVIDENCE.md#verify-a-file) |
| `verify-auxiliary-cost-evidence` | file tenant intent pin | Attributed auxiliary charges, not total workflow cost |
| `verify-cancellation-evidence` | file tenant intent audience pin | Recorded cancellation request, not confirmation |
| `verify-postgresql-evidence` | file tenant request intent pin | PostgreSQL evidence, not provider authentication or pricing |
| `verify-postgresql-denial` | file tenant attempt pin | Recorded denial, not proof of non-execution |

Use a supported **export bundle**, not an isolated receipt row. Supply the
expected identifiers and pin from outside the export. A pin here is a file
containing `sha256:` followed by 64 lowercase hex digits for the evidence
bytes, not the tool checksum above. Never generate the expected pin from
the file under review. For delegated evidence require the expected audience.

For verification, require normal exit 0 **and** the expected JSON report.
Help exits 0 with text only. Exit 1 indicates rejected input or verification
failure; exit 2 indicates invalid usage. An interrupted process is not a pass.
Consistency does not authenticate the issuer, prove provider behavior, grant
access, or certify protocol conformance.

## Compare a delegated read with its review

For a settled delegated BigQuery job, use a build whose
`verify-settled-evidence --help` lists `--reviewed-read`. The ordinary
settlement check does not compare the original [handoff review](DISPATCH_AUTHORIZATION.md#delegated-handoff-offline).
Run locally in a controlled directory. Replace the three identifiers
below with the expected tenant, intent and audience from the review record.

```sh
node odap-evidence.cjs verify-settled-evidence --explain --reviewed-read settlement.json tenant-id intent-id expected-audience settlement.sha256 scope.json scope.sha256 definition.json action.json
```

- Supply separate trusted pins for the settled export and the earlier
  preview scope. The latter is the retained `scopeDigest`, not the digest
  of the compiled job. Neither pin is the package checksum.
- Use canonical UTF-8 JSON without a BOM or trailing newline for all four
  records: the settled export, the preview's `scope` object alone, the
  released metric definition (at most 32,768 bytes) and the exact
  `canonicalAction` from `bindMetricRead`, including its profile. Keep
  these files private: the last two can contain table and parameter values.
- Require `scopeMatched: true` and check `outcome`, `actualMicroUsd`,
  `reservedMicroUsd` and `overrunMicroUsd` separately. A failed read or
  a charge above the reservation can still match. This is not a check of
  total workflow costs, enforced review or warehouse results. Without a
  final bill, keep the read pending; do not substitute an estimate or zero.

### Check the original approval and a pending handover

For human-approved delegated BigQuery reads, the scope alone omits the grant
reference, release owner and review time. Use the original
[`agreed` record](DISPATCH_AUTHORIZATION.md#delegated-handoff-offline), kept
separately at review time. Do not reconstruct it from the bill. Use exactly
the fields shown there, with the original `contract`, `release`, `definition`
and `action: { target, metricId, parameters }` (no action profile). Store
`canonicalControlJson(agreed)` as UTF-8 without BOM or newline. Retain its
own trusted pin: the scope pin does not cover that record.

```sh
node odap-evidence.cjs verify-settled-evidence --explain --agreed-read settlement.json tenant-id intent-id expected-audience settlement.sha256 scope.json scope.sha256 agreed.json agreed.sha256
node odap-evidence.cjs verify-settled-evidence --explain --read-handover settlement.json tenant-id intent-id expected-audience settlement.sha256 scope.json scope.sha256 agreed.json agreed.sha256 pending.json pending.sha256
```

Both modes include the scope check above. Require exit 0, the expected
`agreementDigest`, `issuedObjectsMatched: true` and `reviewTimeInRange: true`.
The recorded review must fall between preparation and claim, inclusive.
This does not authenticate the reviewer or establish event order within a
millisecond. The agreement is limited to 4 MiB, its definition to 32,768 bytes.

For an outstanding handover, require the second mode. Supply the
[original pending snapshot](DISPATCH_AUTHORIZATION.md#closing-a-pending-handover)
as canonical JSON (at most 4,096 bytes) and its separately retained pin.
Check `pendingDigest`, `pendingState` and `billedBytesComparison`. Only
`matched` corroborates a recorded byte count. Neither a one-sided count
nor `unknown` confirms usage. Check the final monetary charge separately.
Missing inputs leave the handover unverified; do not substitute a narrower
check. Neither mode authorizes execution.

## Read a verification report

For any of the five Node commands, put `--explain` immediately after the
command name. The verifier writes a short explanation to **stderr** and
keeps the original JSON on **stdout**, with the same exit status. For
example, using the synthetic files above:

```sh
node odap-evidence.cjs verify-settled-evidence --explain settled-job.json t i settled-job.sha256
```

Here the recorded outcome is cancelled and the SQL cost is zero. A
cancellation **request** without a linked settlement instead reports an
unknown outcome and cost. A pending PostgreSQL read is unpriced, not free.
Component reservations are separate from settled amounts. All displayed
amounts are exact micro-USD.

The explanation summarizes the checks on the supplied records, including
their links and recorded timing. It omits paths, identifiers and digests;
keep the JSON private. For [paired responses](CLAIM_PARITY.md#rest-and-mcp-responses)
it separates byte equality from history and does not authenticate capture
order. For three or more captures of one PostgreSQL read, use a
[pinned response series](CLAIM_PARITY.md#pinned-postgresql-response-series)
to check every transition, including changes between matching endpoints.
With an earlier list and its own trusted checksum,
[`--series-history`](CLAIM_PARITY.md#compare-two-retained-postgresql-lists)
also checks that no earlier capture was removed, replaced or reordered.
Inventory reports cover only listed records. For cancellation requests,
[`--request-history`](CANCELLATION_EVIDENCE.md#retain-earlier-requests)
checks that even previously unmatched requests remain in the current list.
Combine with `--sql-history` to distinguish newly listed requests from
newly listed settlements. Add [intermediate checkpoints](CANCELLATION_EVIDENCE.md#check-intermediate-handoffs)
to catch rows that disappeared and later returned, and count each charge
only when its request and bill first appear together. To detect a missing
**whole round**, supply a [separately pinned register](CANCELLATION_EVIDENCE.md#require-the-registered-handoffs)
with `--checkpoint-order`; `--previous-order` checks that a prior register
was retained as a prefix. With `--require-settled`,
unmatched requests produce **REVIEW REQUIRED**, JSON with `requiresReview:
true` and exit 1. Do not treat the presence of a report as success.

Invalid evidence, transfer errors and incorrect arguments retain their
usual diagnostics without a partial summary. Omit `--explain` for consumers
that require empty stderr on success.

## Python-only denial check

Copy `verify-postgresql-denial.py` from the verified artifact or use
[the standalone source](../scripts/verify-postgresql-denial.py) at a reviewed
commit. It uses the Python standard library, not a Node subprocess.
The packaged source uses LF line endings.

```sh
python3 -I -S verify-postgresql-denial.py denial.json TENANT ATTEMPT expected.sha256
```

Replace TENANT and ATTEMPT with the expected tenant and full `pg-missing-...`
attempt ID. Save the [owner export](POSTGRESQL_CONNECTOR.md)'s decoded
`json` string as UTF-8 without a BOM or trailing newline. Do not pass the
outer response in this mode, a raw receipt row or a reformatted JSON document. Obtain the
expected pin separately, not from the response under review.

To compare the [two captured responses](CLAIM_PARITY.md#rest-and-mcp-responses)
instead, keep the compact REST body and MCP JSON-RPC reply intact. Use the
original ID as a JSON literal (here, the number 19), not the attempt ID.

```sh
python3 -I -S verify-postgresql-denial.py --explain --compare-responses denial-rest.json denial-mcp.json 19 TENANT ATTEMPT expected.sha256
```

The tool checks the wrappers, including the ID type and a single successful
text block, then compares both decoded exports and their advertised digests.
It still verifies the inner export against the external pin, tenant and
attempt. Matching replies alone do not authenticate the transport or issuer.
For either Python mode, `--explain` is optional and writes a summary to
stderr without changing the JSON or exit status.

Only `odap.gateway.local.postgresql-denial-evidence.v1` is supported here.
The tool reconstructs the expected denial, null release and contract links,
receipt, actor and creation timestamps, checks the exact bytes (16 KiB
maximum), then compares SHA-256. It uses the same exit codes and success
report as `verify-postgresql-denial`. A positive report verifies consistency
of the recorded denial, not issuer identity, omitted action values, actual
non-execution, permission to act or completeness of the denial history.
Agreement between the two tools is an engineering check, not independent
attestation.

## Python-only auxiliary cost check

Use the single [Python script](../scripts/verify-auxiliary-cost-evidence.py)
from a reviewed commit or verified artifact. No other script or package is
needed. Supply the exact UTF-8 bytes of the auxiliary export (not a response
wrapper), the expected tenant and intent, and a separately retained pin for
each snapshot. Each pin is `sha256:` plus 64 lowercase hex digits, optionally
followed by one LF or CRLF.

```sh
python3 -I -S verify-auxiliary-cost-evidence.py current.json TENANT INTENT current.sha256
python3 -I -S verify-auxiliary-cost-evidence.py --explain current.json TENANT INTENT current.sha256 --previous old.json old.sha256
```

Only `odap.gateway.local.auxiliary-costs.v1` is accepted (4 MiB and 1,024
components per snapshot). A pending reservation contributes its upper bound
to `pendingReservedMicroUsd`, not to `settledActualMicroUsd`. A final bill of
zero counts as settled. Sums are decimal strings in micro-USD.

With `--previous`, new bills for previously pending components appear in
`lateSettlements`, separately from `addedComponents`. New events must have
higher sequence numbers than all earlier events and cannot predate the latest
earlier timestamp. Removing those additions must reproduce the earlier
snapshot exactly. A changed prior bill or missing component fails the whole
check, with no partial totals. JSON and exit codes match the Node command;
`--explain` adds a summary on stderr. This checks only the listed model and
tool costs, not SQL charges, workflow completeness or provider authenticity.
