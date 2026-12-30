# NVIDIA Auto Ontology

The existing [offline SQL attribute import](../../docs/NVIDIA_IMPORT.md) is
part of the Gateway and is indexed here without duplicating its implementation.

- Source: a detail-response envelope pinned to `c447003` (stored certification)
  or `8bb47f2` (review-aware). Use the [full commit and matching field set](../../docs/NVIDIA_IMPORT.md#pinned-upstream-boundary).
  A certified attribute can have no review record. Incompatible attributes
  are staged for inspection only.
- Code: [`lib/nvidia-semantic-import.ts`](../../lib/nvidia-semantic-import.ts).
- Command: [`scripts/stage-nvidia-import.ts`](../../scripts/stage-nvidia-import.ts).
- Validation: import, CLI and authenticated candidate-storage tests under `tests/`.

Upstream certification remains an unverified upstream claim. It never grants
Gateway release approval, local roles or execution authority. The operator
supplies an explicit metric mapping; the adapter does not infer SQL equivalence.
Live upstream access, real business data and independent integration acceptance
remain outside this offline adapter.

## Optional PostgreSQL candidate review (offline Node host)

[postgres-candidate.ts](postgres-candidate.ts) accepts the same two pinned
detail formats, not live credentials. Use a trusted host with authenticated
`ControlAccess` and a **new isolated** local control store. The executable
[example](../../tests/nvidia-postgres-candidate.test.ts) creates a fresh
semantic fixture, adds [postgres-review.sql](postgres-review.sql) and opens
it with `openNvidiaPostgresControl`. This is not a D1 migration. Ordinary
stores retain their original schema checks. No HTTP route is installed.

1. Supply the exact detail JSON and a separate mapping with `upstreamCommit`,
   `sourceInstance`, `attributeId`, `capturedAt`, `tenantId`, `revisionId`,
   `ownerId` and `definition` (PostgreSQL COUNT_ROWS with month DATE and
   flag BOOL filters). Retain both privately. Compare the candidate and
   definition digests from `previewNvidiaPostgresCandidate` with independently
   pinned values. The candidate covers the source text and canonical mapping.
   Preview does not authenticate the export or validate the physical source.
2. A different local proposer calls `proposeNvidiaPostgresCandidate` with the
   expected candidate digest. The host checks the registered source and
   compiles the mapping, never the upstream SQL.
3. The current resource owner calls `decideNvidiaPostgresCandidate` with both
   digests, revision ID and an opaque evidence reference. Rejection requires
   a reason code. Approval requires a prior `validatePostgresRevision` with
   that same evidence reference and a fresh approval ID for the decision.
   The first decision is final for this revision. After a lost response, use
   `inspectNvidiaPostgresCandidate` for historical disposition, not generic
   validation status. A correction needs a new revision and pin.

Neither outcome publishes a release, grants a contract or dispatches a query.
Run with Node 24.22.1 and the repository's locked dependencies:

```sh
node node_modules/vitest/vitest.mjs run --environment node --dir tests tests/nvidia-postgres-candidate.test.ts tests/postgresql-build.test.ts
```
