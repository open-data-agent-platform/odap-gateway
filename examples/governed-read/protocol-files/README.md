# Protocol file receiver for Gateway maintainers

[Chinese edition](README.zh-CN.md) · [Pinned Protocol exercise](https://github.com/open-data-agent-platform/odap-protocol/tree/868c7bd6086005c3e21dc03e9803312924dbfa89/conformance/exchange)

This offline example reads the eight synthetic cases of the Core 1.0-draft.1,
Governed Read 0.1-draft.1, JSON file 0.1-draft.1 exercise. It is a separate
JavaScript reader, not the Gateway native evidence verifier, an export converter,
or a production integration. It does not run SQL, verify an issuer, authorize a
release or prove job or delivery outcomes.

## Return one reply

Use Node.js 24.22.1 with the Gateway lockfile. From the Gateway root, adjust
paths below to the pinned Protocol checkout (`protocol`) and a fresh round
(`exercise`) created with its coordinator. Keep exact bytes, including LF in
the trace schema. Use trusted stationary local directories. Obtain `RUN` and
the **a-to-b** pair `batch` and `controlSha256` separately. Never derive
expected digests from the received packet.

```sh
npm ci --include=dev --ignore-scripts
node examples/governed-read/protocol-files/receive.mjs exercise/a-to-b exercise/a-to-b.control.json protocol/schemas/read-trace.schema.json a-to-b RUN BATCH CONTROL_SHA256 exercise/a-to-b.reply.json
```

The receiver checks the direction, control, schema, manifest and all original
files before interpreting the traces. It uses the control scopes only for
this exercise. F8 requires an identical, accepted F1 in the same direction.
Use a new file beside the input directory. The reply includes findings, not
the trace data. Exit 0 means eight rows written, **including negative cases**;
1 means incomplete (F8 omitted); 2 means rejected input or output failure.
Do not use a partial file after a failure. A digest is not sender authentication.

Return `replySha256` separately to the coordinator. For a local cross-check,
run the Protocol reference responder for **b-to-a** with its own pins. Compare
both replies in that order using the linked instructions. Check each side
against expectations, not just against the other side. Even a match is only
maintainer evidence. Neither reader demonstrates external interoperability.

## Capture a single native count claim

This separate test exercises the Gateway control store. From the Gateway root
with the dependencies above, choose a **new** local output directory:

```sh
ODAP_COUNT_CAPTURE=count-run npm test -- --dir tests tests/protocol-count-export.test.ts --reporter=verbose --silent=false
```

With no variable the test writes no export. Keep the printed SHA-256 separately
from `count-run/count.json`. Do not reformat the file. Each run creates new
approvals and timestamps; compare findings, not hashes across runs. An existing
directory is rejected. Discard partial output if the process fails.

The test uses a disposable SQLite control store and a synthetic agent. It
revokes one delegation between preparation and claim, then claims a different
approved request once. Only the latter has a native read export. The test
checks source ownership and rejects the same bytes for a different tenant,
request or intent. This is a November 2026 active-card row count, **not**
the paid-order task. The pending receipt records a claim, not execution or
delivery. No PostgreSQL server is contacted. The file is neither a Protocol
trace nor proof of issuer identity or zero queries.

The separate `refusal.json` file is a **test observation**, not a native
receipt. Save its printed `refusalSha256` independently as well. It records
only selected inspection fields before revocation, just after the refused
claim and after the other request succeeds at claim. The delegated grant
is revoked, not the principal. The pool's used-attempt count moves from
0 to 0 to 1 while the original request has no intent, claim time or receipt.
The claim API returns false without attributing a specific cause. The file
pins the exact bytes of the other request's `count.json`; do not combine
runs or infer a Protocol event, backend inactivity or zero cost.

## Regression

Only use a known synthetic a-to-b round. This test uses temporary copies,
checks failures as well as expected statuses, and never replaces the reply.

```sh
node examples/governed-read/protocol-files/check.mjs exercise/a-to-b exercise/a-to-b.control.json protocol/schemas/read-trace.schema.json a-to-b RUN BATCH CONTROL_SHA256
```
