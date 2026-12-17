# Offline NVIDIA Semantic Import

This experimental adapter stages one NVIDIA Auto Ontology SQL attribute for
Gateway candidate review. It does not connect to NVIDIA, translate arbitrary
SQL, execute a query, publish a release, or certify business correctness.
There is no public import endpoint or production import UI in this delivery.

## Pinned Upstream Boundary

Use the JSON response from `GET /sql-attributes/{attr_id}`. The mapping's
`upstreamCommit` selects one of two exact revisions. There is no version
inference, fallback to an older schema, or support for a moving `main` pin.

### Stored certification: `c447003f72a822301e927196a4ecb5b597c308d5`

- [SQL attribute model](https://github.com/NVIDIA/auto-ontology/blob/c447003f72a822301e927196a4ecb5b597c308d5/auto_ontology/server/models.py)
- [Read and edit endpoints](https://github.com/NVIDIA/auto-ontology/blob/c447003f72a822301e927196a4ecb5b597c308d5/auto_ontology/server/sql_attributes/router.py)
- [Persistence and certification fields](https://github.com/NVIDIA/auto-ontology/blob/c447003f72a822301e927196a4ecb5b597c308d5/auto_ontology/dal/sql_attributes.py)
- [Model interchange schema](https://github.com/NVIDIA/auto-ontology/blob/c447003f72a822301e927196a4ecb5b597c308d5/auto_ontology/server/model_interchange/schemas.py)

The original 19 fields include a nullable `source` label and the stored
`certified` flag. True and false map to `upstream-certified` and
`upstream-uncertified`; null or absent maps to `upstream-unknown`. This
revision rejects `review_status`. Old bundles retain their evidence digest.

### Review-aware detail: `8bb47f29a3d15696350af9fe6db515999c7e1366`

The [route](https://github.com/NVIDIA/auto-ontology/blob/8bb47f29a3d15696350af9fe6db515999c7e1366/auto_ontology/server/sql_attributes/router.py#L73-L82)
still wraps one object in `data`. The [model](https://github.com/NVIDIA/auto-ontology/blob/8bb47f29a3d15696350af9fe6db515999c7e1366/auto_ontology/server/models.py#L741-L769)
adds one field, `review_status`. The [detail query](https://github.com/NVIDIA/auto-ontology/blob/8bb47f29a3d15696350af9fe6db515999c7e1366/auto_ontology/dal/sql_attributes.py#L198-L201)
derives the certification flag from the [review state](https://github.com/NVIDIA/auto-ontology/blob/8bb47f29a3d15696350af9fe6db515999c7e1366/auto_ontology/dal/sql_attribute_reviews.py#L306-L327).
In particular, **true does not establish that a review exists**.

| `review_status` | Required `certified` | Interpretation of the upstream claim |
| --- | --- | --- |
| `current` | true | Review matches the expression. |
| `untracked` | true | No review record. |
| `pending` | false | Not certified or the expression changed. |
| `incompatible` | false | Matching review flagged incompatibility. |

Although the shared model permits nulls, this adapter accepts only complete
detail pairs from the table. Missing, mistyped, unknown or contradictory
values fail before staging. The bundle retains `evidence.reviewStatus`
separately from certification. An incompatible export can be staged for
inspection, but `recordNvidiaSemanticProposal` refuses to insert it.
All other states are **unverified context**, never Gateway approval.

Both revisions preserve the nullable [source label](https://github.com/NVIDIA/auto-ontology/blob/8bb47f29a3d15696350af9fe6db515999c7e1366/auto_ontology/dal/sql_attributes.py#L137-L146)
in the original text. It is not the operator's `sourceInstance` or proof of
origin. Neither [YAML interchange](https://github.com/NVIDIA/auto-ontology/blob/8bb47f29a3d15696350af9fe6db515999c7e1366/auto_ontology/server/model_interchange/schemas.py#L164-L177)
nor a list response is a substitute: source grouping alone cannot recover
the detail certification and review state.

The compatibility fixture in `tests/fixtures/nvidia-sql-attribute.json` was
authored synthetically against these fields. It is not a real upstream export,
an independent integration, or evidence of NVIDIA certifying a metric. No
upstream implementation code or business data is bundled.

## Stage Locally

Use the project's supported Node runtime and installed TypeScript compiler:

```sh
node node_modules/typescript/bin/tsc -p scripts/tsconfig.nvidia-import.json
node dist/nvidia-import/scripts/stage-nvidia-import.js response.json mapping.json new-bundle.json
```

The operator must obtain an authorized export separately. Do not put bearer
tokens, cookies, connection strings, business data or private exports in Git.
The command performs no network access, credential loading or database writes.
It refuses an existing output path and prints only the new evidence digest.
Keep that digest separately from the bundle for later verification.

`mapping.json` contains these explicit local decisions:

```json
{
  "upstreamCommit": "c447003f72a822301e927196a4ecb5b597c308d5",
  "sourceInstance": "synthetic-offline-instance",
  "attributeId": "synthetic-attribute-revenue",
  "capturedAt": "2026-11-07T00:00:00.000Z",
  "tenantId": "t",
  "revisionId": "nvidia-revision",
  "ownerId": "owner",
  "definition": {
    "profile": "odap.bigquery-metric.v1",
    "tenantId": "t",
    "sourceRevision": "s1",
    "target": "orders",
    "metricId": "revenue",
    "table": { "project": "demo-project", "dataset": "analytics", "name": "orders" },
    "measure": { "aggregate": "SUM", "column": "net_amount" },
    "filters": { "year": { "column": "order_year", "type": "INT64" } }
  }
}
```

`sourceInstance` is an operator label, not a fetched URL. Capture time, instance,
commit and source ID are operator assertions, not authenticated attestations.
The adapter retains exact original response text (including descriptive
metadata, owner, zones, tags and timestamps) and its SHA-256 digest. A second
digest binds that source, the certification mapping and the entire local
mapping. The proposal's `provenanceRef` refers to this complete evidence digest.
Changing any of these requires a new pin and a new candidate revision.
For example, when moving from `untracked` to `current`, capture a fresh
response and update the mapping's capture time and revision ID. Do not
reuse an earlier approval just because the SQL and certification match.

The explicit metric definition is **not inferred from upstream SQL**. Staging
only checks its envelope and tenant binding, not SQL equivalence, catalog
freshness or semantic correctness. Those require the existing owner review,
validation, release-bound compiler and source/policy gates. Upstream SQL remains
inert review context even if it is certified or contains unsafe statements.

## Candidate Admission

Trusted integration code can call `recordNvidiaSemanticProposal(access,
bundleJson, expectedDigest)` with an already authenticated `ControlAccess` and
the separately retained pin. The helper reconstructs and verifies the bundle,
checks the exact local tenant, then uses the existing immutable candidate
insertion. It rechecks active reviewer/owner membership and the named local
owner in that write. Upstream owner IDs and zones never become local roles.

This records only a candidate and its provenance reference. Store the full
bundle in the operator's access-controlled evidence store; D1 does not retain
the raw upstream document. No validation, approval, release, grant, budget,
job or receipt is generated. Reusing a revision ID cannot overwrite an earlier
import. A content digest detects changes against a trusted pin; it does not
authenticate the exporting server or prove the claimed capture time/version.

No database migration, live import, OAuth configuration, production identity
change, benchmark freeze or Gateway scoring is part of this adapter.
