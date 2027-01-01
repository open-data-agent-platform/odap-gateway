# Governed Read Profile 0.1 | Public draft 1

[Simplified Chinese](profile.zh-CN.md) · [Exchange schema](control-exchange-review-1.schema.json) · [Synthetic cases](cases.json) · [Replay the reference preview](../../examples/governed-read/paid-orders/README.md)

This draft covers **one bounded, read-only aggregate using a reviewed definition**.
It is not a ratified specification, a certification, a score or a change to the
Five Musts. MUST identifies a proposed requirement. SHOULD identifies a
recommendation; explain any departure. No database, transport or UI is required.

## Objects and transitions

**Semantic Release.** An implementation MUST pin the approved meaning by
tenant, source ID and revision, definition digest and release ID. Identify scope,
grain, filters and units. Importing a candidate grants no access. Validate and
approve it before release. Keep history, but do not start a new read under an
old grant after revocation or replacement. A change in meaning MUST be
approved again even if the source ID did not change.

**Approval Contract.** A grant MUST bind the release, tenant, principal,
delegated agent and authority, target, read-only action and all parameters,
policy revision, enforceable limits and expiration. Before dispatch, an
implementation MUST recheck current permissions, parameters and source.
Do not send if authority or scope is unknown, changed, revoked, cross-tenant,
expired or already consumed. A refusal SHOULD record the reason, scope
and time. Authorization is not execution. A one-use right MUST be claimed
atomically before dispatch.

**Evidence Receipt.** Evidence MUST link intent, release, approval, actual
action, job reference, observable execution identity and result provenance.
Do not invent a contract for a pre-approval denial. An unconfirmed submission
MUST remain uncertain pending reconciliation against the original reference;
do not resend blindly. Pending execution can succeed, fail or be cancelled.
Settlement moves separately from pending to settled. Unknown cost is not
zero. Estimates, reservations, caps and actual charges MUST remain distinct.
When the result is unobservable, record that evidence gap explicitly; never
derive a value from a success status.

## Exchange and compatibility

The [JSON Schema 2020-12](control-exchange-review-1.schema.json) describes a
historical projection, `control-exchange-review-1`, with object
`schemaVersion` of `0.1`. It inlines the existing object definitions. Kit and
protocol versions are separate. A snapshot is not a full job export and cannot
establish all the behavior above.

1. Receivers MUST obtain a trusted digest and expected scope separately.
   Check bytes and versions, then closed fields, states, tenant, intent and
   references. Missing scope or digest is insufficient evidence; a digest
   or linkage mismatch is a conflict. An unknown version is unsupported.
   Never silently accept unknown states, duplicate keys or extra fields.
2. Use UTF-8 JSON, sorted keys, no extra whitespace or final newline, and a
   lowercase SHA-256 digest prefixed with `sha256:`. Receivers SHOULD retain
   the original bytes, version and decision. A match authenticates neither
   the issuer nor the execution and grants no authority.
3. New fields, refusal semantics or incompatible states require a new exchange
   version. Publish field mappings, missing-value behavior, positive and
   negative cases and migration limits together (MUST). No silent downgrade.
   A conversion retains the original digest and generates a new one. Preserve
   gaps as unknown; never rewrite old receipts.

## Check the examples

From this directory, use Python 3.11+ with the standard library. The
[example checker](exchange_review.py) checks this projection only. The
fixture file is a collection, not an exchange message. Serialize only each
example projection. **Do not reserialize incoming evidence before checking
its original bytes.** The included receiver values are test expectations,
not an independent trust channel.

```python
import json, tempfile
from pathlib import Path
from exchange_review import check_files, encode

with tempfile.TemporaryDirectory() as work:
    data, scope = Path(work) / "projection.json", Path(work) / "receiver.json"
    for case in json.loads(Path("cases.json").read_text(encoding="utf-8")):
        data.write_bytes(encode(case["projection"]))
        scope.write_bytes(encode(case["receiver"]))
        report = check_files(data, scope)
        print(case["name"], report["decision"], report.get("reason", report.get("recordedOutcome")))
```

| Case | Schema on `projection` | Expected checker output |
| --- | --- | --- |
| success | Pass | `matched succeeded` |
| denial | Pass | `matched denied` (no release or contract; access was denied) |
| badState | Fail | `conflict shape` |
| badReference | Pass | `conflict references` (receipt names another contract) |

For actual input run `python exchange_review.py --json projection.json receiver.json`.
Supply `tenantId`, `intentId` and `digest` independently in the second file.
Exit codes: matched 0, conflict 1, insufficient 2, unsupported 3.
The checker limits each file to 65,536 bytes. A match is an object check,
not proof of execution, billing, authority or complete history.

## Gateway reference preview

Status applies only to the [synthetic paid-orders replay](../../examples/governed-read/paid-orders/README.md).
It uses SQLite and simulated callbacks, not a live warehouse. Inspect the
following paths in the replay trace and the runner's negative checks.

| Behavior | Status | Evidence and limits |
| --- | --- | --- |
| Meaning | Partial | `definition` and `paid.bundle.release.definitionDigest` bind the source revision, sum and filter column. Grain and currency are fixture conventions. |
| Approval | Supported | `paid.action` and `paid.bundle.contract.actionDigest` bind the action. Inspect tenant, principal, agent, authority, policy, target, expiry and reservation. Job and control records carry separate limits. |
| Read and receipt | Partial | `paid.job`, delegation, pending receipt, observation and final receipt link the action and outcome. `netCents` is a local observation, not a signed warehouse result. |
| Changed filter or meaning | Supported | Compare `refused.filter` with `reapproved`, and `stale` with `replacement`. A new definition under the same source invalidates the old grant. Silent upstream changes are not automatically detected. |
| Scope, revocation and expiry | Partial | `refused.tenant`, `revoked.refusal` and `expiry.attempts` show no extra dispatch. Time is simulated; no dedicated pre-dispatch refusal receipt. |
| Lost acknowledgement | Supported | `recovery.before.observation` is absent; retry does not resend and `lookedUp` identifies the original job. |
| Late charge | Supported | `paid.beforeSettlement` has no actual charge or settled export yet. Compare the final bill with settlement. A byte cap is not a total budget. |
| Tamper or wrong version | Supported | Detached pins and the full export check reject edits and unsupported versions. Not proof of issuer identity. |
| Independent replay, interoperability and customer acceptance | Missing evidence | Maintainer tests do not establish independent review or exchange with another implementation. |
| Writes and general agent actions | Not applicable | Outside this read-only profile. |

## Changes and objections

[Open a public issue](https://github.com/open-data-agent-platform/odap-gateway/issues)
with `[Governed Read 0.1 draft 1]` in the title. Identify the clause,
minimal synthetic example, expected result and compatibility impact.
Do not include customer data, credentials or private traces. Maintainers
record acceptance, rejection or deferral and reasons in the thread.
For implementation changes, old and new cases SHOULD run side by side.
Keep unresolved objections and missing evidence visible. Publication
for review is not adoption as a standard.
