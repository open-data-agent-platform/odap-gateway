# Replay a governed read: paid orders

A reviewer can inspect one saved run and exercise the same controls again
with new approvals, contracts, jobs and receipts. This **reference preview**
uses Gateway's BigQuery job preparation and handoff code, local SQLite and
synthetic callbacks. Nothing connects to a warehouse, submits a paid query
or needs cloud credentials. Do not supply business data.

## Build from a reviewed revision

Use **Node.js 24.22.1** (the version required by the local control store).
From the repository root, install the locked dependencies once. The next
two commands work offline. Use a new output directory for every build.

```sh
npm ci
node --test examples/governed-read/paid-orders/smoke.mjs
node examples/governed-read/paid-orders/build.mjs dist/paid-orders
```

The builder also runs the offline check. Save its JSON output and the Git
revision **outside** the six-file directory. The trace includes fresh IDs
and timestamps, so different builds have different manifest digests.
Distribute the directory unchanged. Pass `reviewerSha256` (for `review.mjs`)
and `manifestSha256` (for `manifest.json`) separately through a trusted
channel, not in the delivery itself.

## Receive and replay

Use an isolated directory and the same Node version. No checkout, dependencies,
Gateway service or network are needed. Before running any received code, check
both files against the separately obtained SHA-256 values using trusted local
tools, for example `sha256sum review.mjs manifest.json` or PowerShell
`Get-FileHash -Algorithm SHA256 review.mjs,manifest.json`. Stop if you cannot
establish trust in the files. Run from inside the directory, replacing the
placeholder with the 64 lowercase hex digits:

```text
node review.mjs <manifestSha256>
```

The runner checks the exact inventory and every file digest before invoking
either bundled program. It checks the fixed trace, replays the controls in
temporary local storage and verifies both sets of settled exports with the
[detached verifier](../../../docs/EVIDENCE_VERIFIER.md). A pass requires exit
code 0, `fixedAndFresh: true` and the observations below. Keep reports outside
the directory. Record the revision, both digests, environment, result and any
discrepancy. A maintainer run does not count as independent review.

### Keep the trace from this check

To retain the fresh trace that the reviewer actually checked, use this
**instead of** the command above. Use a new JSON file in an existing
directory outside the kit. Only use this option with a reviewed build
that supports it.

```text
node review.mjs <manifestSha256> --save-rerun ../rerun.json
```

Require exit 0 and the same checks as above. The report adds
`rerun.manifestSha256`, `rerun.traceSha256`, Node version, platform and
architecture. Check the first digest against your trusted manifest pin
and the second against the exact saved bytes, without reformatting.
The file contains synthetic inputs, job details, identifiers and timestamps.
It is written only after both runs pass and never replaces an existing file.
Treat any file left by a failed or interrupted command as unusable.

Keep the report with the review record. When sharing a trace, communicate
its digest separately. Do not substitute the kit's fixed `trace.json` or
another execution of `replay.cjs`. The runner checks for reused contract,
intent and reservation IDs across the two runs. This does not identify
the reviewer or prove independent execution.

### Capture both files without shell redirection

For a byte-exact return, use the optional [capture.mjs](capture.mjs) from
a trusted source revision. Put it **beside** the kit directory, never in
it. From inside the same isolated, verified kit, run this **instead of**
the replay commands above. Use an existing parent outside the kit and a
new directory name. Supply both separately trusted digests in this order:

```text
node ../capture.mjs <reviewerSha256> <manifestSha256> ../review-return
```

The helper checks the runner and manifest before invoking the same
`--save-rerun` command once. It needs only Node, not a checkout. Require
a normal exit 0 and all three files:

- `report.json`: the runner's original standard output, including its line
  ending. Inspect the six cases below.
- `rerun.json`: the fresh trace from that run.
- `capture.json`: the runner exit code and SHA-256 values for the runner,
  manifest, report and trace. This index is written last and printed by
  the helper. It is **not** the report or an independent source of trust.

Reject incomplete or failed captures. Leave their directories untouched;
a new invocation is a different run. Preserve both data files as bytes
and communicate their hashes separately. Do not infer reviewer identity
or independent execution from this index.

| Case | What to inspect in trace.json | Expected result |
| --- | --- | --- |
| Approved read | `paid`: release, contract, exact job, receipt and local aggregate | 2026, `status=paid`: 1,250 minus 150 = **1,100 USD cents**. Exclude the 2025 and refunded rows. |
| Changed filter or definition | `refused.filter`, `reapproved`, `stale`, `replacement` | No send on the old approvals. With new approvals, refunded yields 3,900; changing the measure to after-tax under the same source revision yields 950 for paid. Neither is the original metric result. |
| Wrong scope or expired authority | `refused.tenant`, `revoked`, `expiry.attempts` | Even an operator with both owner roles cannot switch tenants. Revocation blocks sending. A read 1 ms before expiry cannot claim at expiry; at and after expiry no claim is made. |
| Lost acknowledgement | `recovery`: handoff, retry, lookedUp | One send, no resend. Resolve the uncertain submission by observing the original job. |
| Delayed settlement | `paid.beforeSettlement`, `paid.actualMicroUsd` | Execution succeeded; estimate 9, reservation 80, actual **null**, later 12 (micro-USD). The 17,592,186-byte query cap is not a total budget. |
| Edited or unsupported export | Runner checks modified copies of `paid.bundle` | Reject a changed bill with the original pin and an unknown version even when rehashed. |

The aggregate is a local observation alongside the receipt, not a signed
warehouse result. Send counts measure the fixture callback, not provider
logs. Integrity checks do not establish issuer identity. The exercise
does not demonstrate a live integration, customer acceptance, independent
interoperability or certification.

## Rehearse shutdown and handover

From the repository root with the same build prerequisites, run:

```text
node examples/governed-read/paid-orders/exit.mjs
```

This separate drill accepts no inputs and discards its temporary ledger. It is
not part of the six-file kit. It prepares two approved reads for one reader.
One stops **before** a dispatch claim. The other loses its acknowledgement
**after** the claim. Both delegations are revoked and the reader loses access
to the admission. A separate operator reconciles the original job. Expect
exactly one local send in total, not a cancellation or a retry.

| Checkpoint | Claimed read | Total reserved (micro-USD) | Recorded spend (micro-USD) |
| --- | --- | ---: | ---: |
| `notFound` | Lookup returned 404; actual unknown | 160 | 0 |
| `estimated` | Succeeded; estimate 9 is not a bill | 160 | 0 |
| `reconciled` | Final bill 12; duplicate has no effect, conflicting bill rejected | 80 | 12 |

**Do not mark the account closed.** The stopped read is still counted in
`pendingOutcome`. Its 80 is a reservation, not a charge. A consistent ledger
does not mean all obligations have cleared. Hand off the stop record and open
reservation to the budget owner for review. Never infer zero cost from a
missing job, resubmit it, or release a hold on that basis. Separately confirm
provider access removal, remaining operator responsibilities and retention
or deletion of copies. The local drill cannot attest to any of those actions.
