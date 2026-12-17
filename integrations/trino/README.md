# Trino probe observations

Compare a host's one-attempt ledger with a **redacted projection** of Trino
completion events. The standalone reader never connects to a cluster. A match
means the two inputs agree, not that the host was authorized, that a query
really ran, or that another entry point was blocked.

| Component | Scope |
| --- | --- |
| Probe | Fixed `SELECT 1`, host-supplied callback; no user SQL, HTTP client, login or Gateway execution route |
| Listener | Selected [QueryCompletedEvent](https://github.com/trinodb/trino/blob/50b0b50b75abd47f830b7805ee1b51716eb4065e/core/trino-spi/src/main/java/io/trino/spi/eventlistener/QueryCompletedEvent.java) fields, Trino 483 only |
| Reader | Python 3.11+ standard library, tested on 3.12; `odap-trino-probe/v1` |
| Validation | Synthetic callback and local files only; no isolated cluster, Starburst compatibility, delivery guarantee or independent reproduction established |

## Host boundary

`record_probe(intent_id, trace_token, user, decision, submit)` in
[observe.py](observe.py) returns one attempt. The **trusted host** must make
the admission decision independently, assign a unique opaque trace per intent,
and enforce durable single use. Never pass through an untrusted caller's
decision. There is no persistent lock or retry across invocations.

- `denied`: no callback. Unknown decisions are rejected before dispatch.
- `admitted`: invoke `submit(sql, headers)` once with the fixed read and
  `X-Trino-Trace-Token` / `X-Trino-Source: odap-probe`. Only the returned
  [client response](https://trino.io/docs/current/develop/client-protocol.html)
  `id` is retained. The callback owns transport and completion of the client
  protocol. A missing ID or transport `OSError` leaves the ID unknown. Other
  callback exceptions propagate. Never infer that a retry is safe.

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

From a checkout with test dependencies installed, run
`npx vitest run tests/trino-observation.test.ts`. Set `ODAP_TEST_PYTHON` to
override the interpreter. Tests run the standalone script in an isolated
directory and never submit to an external service.
