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

## Regression

Only use a known synthetic a-to-b round. This test uses temporary copies,
checks failures as well as expected statuses, and never replaces the reply.

```sh
node examples/governed-read/protocol-files/check.mjs exercise/a-to-b exercise/a-to-b.control.json protocol/schemas/read-trace.schema.json a-to-b RUN BATCH CONTROL_SHA256
```
