# Final claim parity: BigQuery and PostgreSQL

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

From the repository root with Node.js 24 and Python 3.12 on PATH:

```sh
npm ci
node node_modules/vitest/vitest.mjs run --environment node --pool=forks --maxWorkers=1 tests/claim-parity.test.ts --reporter=json --outputFile=claim-parity.json
```

Require process exit 0 and 28 passed tests with none skipped. Inspect the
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
