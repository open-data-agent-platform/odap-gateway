# Trino probe observations

Compare a host's one-attempt ledger with a **redacted projection** of Trino
completion events. The standalone reader never connects to a cluster. A match
means the two inputs agree, not that the host was authorized, that a query
really ran, or that another entry point was blocked.

| Component | Scope |
| --- | --- |
| Probe | Fixed `SELECT 1`, host-supplied callback; no user SQL, HTTP client, login or Gateway execution route |
| Optional host ledger | Local SQLite 3.37+ (STRICT tables), Python 3.11+ standard library, `odap-trino-ledger/v1`; one trusted host and one tenant/cluster per file |
| Listener | Selected [QueryCompletedEvent](https://github.com/trinodb/trino/blob/50b0b50b75abd47f830b7805ee1b51716eb4065e/core/trino-spi/src/main/java/io/trino/spi/eventlistener/QueryCompletedEvent.java) fields, Trino 483 only |
| Reader | Python 3.11+ standard library, tested on 3.12; `odap-trino-probe/v1` |
| Validation | Synthetic callback and local files only; no isolated cluster, Starburst compatibility, delivery guarantee or independent reproduction established |

## Host boundary

`record_probe(intent_id, trace_token, user, decision, submit)` in
[observe.py](observe.py) returns one attempt. The **trusted host** must make
the admission decision independently, assign a unique opaque trace per intent,
and enforce durable single use. Never pass through an untrusted caller's
decision. The bare function has no persistent lock or retry across invocations.

- `denied`: no callback. Unknown decisions are rejected before dispatch.
- `admitted`: invoke `submit(sql, headers)` once with the fixed read and
  `X-Trino-Trace-Token` / `X-Trino-Source: odap-probe`. Only the returned
  [client response](https://trino.io/docs/current/develop/client-protocol.html)
  `id` is retained. The callback owns transport and completion of the client
  protocol. A missing ID or transport `OSError` leaves the ID unknown. Other
  callback exceptions propagate. Never infer that a retry is safe.

### Durable single-host option

Use [ProbeLedger](ledger.py) **instead of** calling `record_probe` directly
when concurrent processes share a trusted local disk. Create a new file once
in a private directory. Keep the absolute path, tenant, cluster and generated
`ledger_id` independently. Reopen with those four values, never by creating
a replacement on error. Assign every intent to exactly one ledger, including
after restarts. Never rotate an old intent into a new file.

```python
from pathlib import Path
from integrations.trino.ledger import ProbeLedger

ledger = ProbeLedger.create(Path("cohort.db"), "tenant-a", "cluster-a")
saved = (ledger.path, ledger.tenant_id, ledger.cluster_id, ledger.ledger_id)
initial = ledger.checkpoint_sha256()
host = {"pin": initial}  # Single-threaded example only, NOT durable storage.


def retain(previous, current):
    if host["pin"] != previous:
        return False
    host["pin"] = current
    return True


# Synthetic only. The real host supplies its own decision and transport.
def deny(tenant, cluster, intent, trace, user):
    return "denied"


def never_send(sql, headers):
    raise AssertionError("denied probes must not send")


status = ProbeLedger(*saved).probe_once(
    "intent-1",
    "trace-1",
    "actor-1",
    deny,
    never_send,
    expected_checkpoint=host["pin"],
    retain_checkpoint=retain,
)
assert status.state == "denied" and not status.replayed
after_denial = host["pin"]
assert after_denial != initial
client_bytes = ledger.client_bytes(expected_checkpoint=after_denial)
```

For a new intent, a short synchronous `decide` callback runs under the
SQLite writer lock. It must return `denied` or `admitted` from trusted local
state; do not do network I/O or reenter the ledger there. The claim commits
before invoking `submit` outside the lock. An exact replay returns the stored
state with `replayed=True` without either callback. A changed trace or user,
or a trace already bound to another intent, is rejected. Denials are sticky.
At 4,096 intents no new decisions are taken. Storage or callback errors
propagate; never fall back to the bare probe.

| State | What the ledger knows |
| --- | --- |
| `denied` | No sender call. |
| `unresolved` | Claim only. The sender may be running or the process may have stopped before or after the call. No automatic retry or expiry. |
| `missing-id` | One callback, no usable ID. The observer cannot infer one from an event. |
| `recorded` | One callback returned a usable ID. This is not a query outcome. |

`client_bytes()` returns the whole client projection in intent-ID order.
An empty ledger or any unresolved claim raises `IncompleteLedger` rather than
dropping a row or guessing a call count. Repeated query IDs remain visible
for conflict detection. Pin the exact bytes separately as described below.
No results, statement text or exception messages are stored by this ledger.

### Checking a retained snapshot

The ledger ID alone cannot detect restoring an older copy of the same file.
Keep the latest trusted `checkpoint_sha256()` **outside the restore domain**.
Supply it as `expected_checkpoint` on every claim (including replay) and export.
The comparison runs under the writer lock before any decision, or in the same
read snapshot as the export. A mismatch raises `StaleCheckpoint`. A malformed
value (including `None`) raises `ValueError`. Omitting the keyword preserves
the original unchecked behavior.

The digest covers the ledger version, ID, tenant, cluster and all claims and
replies ordered by intent, including empty, unresolved and missing-ID states.
It is not the client file hash. A claim and its reply are separate commits;
each changes the digest. Serialize host updates and advance the retained value
only after reconciling the intended changes. On mismatch, missing state or an
uncertain commit, stop and reconcile independently. Never take a fresh digest
from a suspect file and retry.

This detects divergence from the retained snapshot, not changes lost before
the host saved a new checkpoint. It does not make external storage or dispatch
atomic, protect against an untrusted writer or prevent transport retries.
Do not use network filesystems or multiple ledgers as a distributed lock.
No cluster credentials are needed for the tests.

### Confirming each commit before proceeding

To gate dispatch on external retention, pass **both** keywords as in the
example. Replace the in-memory dictionary with an independent durable store.
For this ledger, atomically replace `previous` with `current` only if the
stored value still equals `previous`. Return the boolean `True` only after
durable confirmation. Do not retry a failed comparison with a new value.
Serialize writers and use the same mode for the whole cohort. Omitting
`retain_checkpoint` does not enable this behavior; explicitly passing a
non-callable or omitting the required prior pin is an error.

The callback receives two digests, not the SQL, actor or result. It runs
outside the SQLite transaction, after commit. The ledger rechecks the
committed state after confirmation and before recording a reply. A denial
needs one confirmation. Admission needs one **before** sending and another
after storing the reply, even for a missing ID. Replays do not advance the
store. Any return other than `True` raises `RetentionUnconfirmed`; exceptions
from retention propagate, including timeouts. Neither undoes a local commit.

On an uncertain write, stop the cohort. Reopen the original ledger and
read the last trusted pin from the independent store. Inspect the **same**
intent with that pin and callbacks that raise if called. Never dispatch to
test recovery.

| Observation | Action |
| --- | --- |
| No trusted pin or `StaleCheckpoint` | Quarantine both histories for independent reconciliation. Do not refresh from SQLite, replay unchecked or export. |
| Confirmed claim only (`unresolved`) | No resend. The original invocation may still be in flight. New guarded intents and batch export raise `IncompleteLedger`. Preserve the file and reconcile independently. |
| Confirmed denial or reply | An exact replay returns the saved state. Export only the complete batch with the independent pin. A reply alone does not establish query success. |

These checks do not couple SQLite, host storage and Trino in one transaction.
There is no automatic repair, expiry or administrative override.

## Inputs

Prepare two UTF-8 JSON objects, each at most 4 MiB, exact fields and no duplicate
keys. Both have `profile` (the literal version above), `tenantId` and `clusterId`.
Partition by tenant and cluster before redaction. Use stable, case-sensitive
aliases consistently across files: 1–128 ASCII characters, alphanumeric first,
then alphanumeric, dot, underscore or hyphen. Never supply credentials, raw
event dumps, statement text, results, user names or failure messages.

**Client** adds a nonempty `attempts` array. Each entry contains `intentId`,
`traceToken`, `user`, `decision`, `calls` (callback count) and `queryId`
(alias or null). Intent, trace and non-null query IDs must each be unique.

**Listener** adds an `events` array (possibly empty). The operator selects
only the following fields from the [listener](https://trino.io/docs/current/admin/event-listeners-http.html)
for the intended attempts, replacing identifiers with the same aliases.
These envelopes are local conventions, not a native Trino payload.

| Field | Required projection |
| --- | --- |
| `metadata` | `queryId`, `queryState` (`FINISHED` or `FAILED`) |
| `context` | `serverVersion` (string `483`), `source` (`odap-probe`), `traceToken`, `user`, `queryType` (`SELECT`) |
| `statistics` | `complete` boolean plus nonnegative signed 64-bit integers `physicalInputBytes`, `physicalInputRows`, `outputRows`, `peakUserMemoryBytes`, `writtenBytes`, `writtenRows`. Both write counters must be zero. |
| `failureInfo` | null when absent, otherwise only `errorCode` with integer `code` and string `name` |

Do not invent fields missing at the source. In 483, [cancellation](https://github.com/trinodb/trino/blob/50b0b50b75abd47f830b7805ee1b51716eb4065e/core/trino-main/src/main/java/io/trino/execution/QueryStateMachine.java)
uses a failed query and [USER_CANCELED code 3](https://github.com/trinodb/trino/blob/50b0b50b75abd47f830b7805ee1b51716eb4065e/core/trino-spi/src/main/java/io/trino/spi/StandardErrorCode.java).
An attempted cancellation is not a terminal observation. Without the failure
code a failed event cannot distinguish cancellation from another error.

## Run

Use independently retained lowercase SHA-256 digests of the exact file bytes.
Pins supplied by the same untrusted sender do not establish authenticity.

```sh
python3 -I -B -S integrations/trino/observe.py client.json listener.json \
  --client-sha256 "$CLIENT_SHA256" --listener-sha256 "$LISTENER_SHA256"
```

Read the batch status before using any zero-based result. The report contains
no input identifiers. Repeated identical projections count once. An admitted
match requires the same ID, trace and user. A denial match is only a record
of zero callback calls without a corresponding event in the supplied slice.

| Exit | Status | Interpretation |
| --- | --- | --- |
| 0 | `matched` | Inspect `recordedOutcome` separately: denied, succeeded, failed or cancelled. Usage counters are decimal strings, never currency. |
| 1 | `conflict` | Pin, scope, identity, unexpected trace, duplicate dispatch, incompatible events or activity inconsistent with denial/read-only scope. Takes precedence over incomplete rows. |
| 2 | `insufficient` | Missing ID, completion, failure details or complete statistics. Never impute success or zero cost. |
| 3 | `unsupported` | Invalid files, fields, version, counter or nonterminal event. |

### Late listener deliveries

Keep the original client and listener files unchanged. When more events
arrive, supply each redacted listener export separately, oldest delivery
first. Do not resubmit a probe or drop an earlier export to resolve a
conflict. The client file and every delivery must cover the same cohort.

```sh
python3 -I -B -S integrations/trino/observe.py client.json listener.json \
  --client-sha256 "$CLIENT_SHA256" --listener-sha256 "$LISTENER_SHA256" \
  --supplement late-1.json --supplement late-2.json --series-sha256 "$SERIES_SHA256"
```

The receiver must independently retain the complete ordered list of file
digests. For this example compute the series pin from those trusted lowercase
hex values, **not** from whatever files arrived for review:

```python
import hashlib
import json

frame = [
    "odap-trino-listeners/v1",
    client_sha256,
    [listener_sha256, late_1_sha256, late_2_sha256],
]
series_sha256 = hashlib.sha256(
    json.dumps(frame, separators=(",", ":")).encode("ascii")
).hexdigest()
```

Use the latest trusted pin on every review, even if only the first file
arrives. A missing, reordered or replaced batch relative to that pin yields
`conflict`; an unreadable file yields `unsupported`. A supplement without a
series pin is unsupported. Without either option the original command checks
one file only. Order binds the supplied history, not Trino event time.

The limit is 64 listener files and 4 MiB **combined**, before deduplication,
plus the original 4 MiB client limit. Check `listenerBatches` on a series
report alongside the batch status. Identical event projections count once
across files. A previously missing completion can now match, but a different
terminal state or changed statistics for the same query are a conflict,
not a correction. No listener delivery can supply a missing client ID.

### Compare with a retained delivery

Preserve the count and series digest from the previous review outside
the incoming files. To check that a three-file series extends an earlier
two-file series for the same client:

```sh
python3 -I -B -S integrations/trino/observe.py client.json listener.json \
  --client-sha256 "$CLIENT_SHA256" --listener-sha256 "$LISTENER_SHA256" \
  --supplement late-1.json --supplement late-2.json --series-sha256 "$SERIES_SHA256" \
  --retain-series 2 "$PRIOR_SERIES_SHA256"
```

Count listener files before deduplication (1 to 64), including empty and
replayed deliveries. Supply the option once. The earlier pin uses the same
frame with the original client digest and first two listener digests.
Both pins must match. A shorter or changed prefix gives `conflict` with
reason `retained_series`, without any rows.

On `matched` or `insufficient`, `seriesContinuity` reports the old
`previousStatus`, `retainedBatches` and `appendedBatches`. It partitions
the original zero-based attempt indexes into `retainedMatches`,
`newMatches`, `unresolved` and `denied`. A matched failure or cancellation
is still a match. Incomplete statistics remain unresolved even when the
terminal outcome is known. Denials never count as completed queries.
The comparison neither retries the probe nor authenticates delivery order.

See the [Snowflake counterpart and shared test command](../snowflake/README.md#compare-with-a-retained-delivery).
Compare the grouping rule, not row numbers across unrelated cohorts.
Use [paired observation coverage](../observations/README.md) to compare
predeclared request pairs against both retained series.

From a checkout with test dependencies installed, run
`npx vitest run --dir tests tests/trino-observation.test.ts tests/trino-ledger.test.ts`.
Set `ODAP_TEST_PYTHON` to
override the interpreter. Tests run the standalone script in an isolated
directory and never submit to an external service.
