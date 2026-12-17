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
