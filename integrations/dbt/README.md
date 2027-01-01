# dbt manifest intake

## Shared metadata adapter

The [shared offline intake](../semantic-metadata/README.md) accepts a
`manifest.json` with the exact
[v12 schema identifier](https://schemas.getdbt.com/dbt/manifest/v12.json).
Use `sourceFormat: dbt.manifest.v12`; `containerId` is the package name and
`resourceId` is the full metric `unique_id`.

The selected entry must be under `metrics`, have `resource_type: metric`,
agree with its dictionary key, package and name, and be unambiguously enabled.
Duplicate unique IDs, an explicit disabled configuration, conflicting disabled
entries, schema/version mismatches or unsupported metric types are rejected.
The mapping's asserted version must equal `metadata.dbt_version`.

The adapter accepts the selected-resource envelope for simple, ratio, derived,
cumulative and conversion metric types. It does not translate or evaluate
`type_params`; all types still require an explicit local definition and owner
review. It is not a full v12 JSON Schema validator, dbt parser or MetricFlow
compiler. Model/source node ingestion and `semantic_manifest.json` are not
implemented by this module.

No dbt command, profile, warehouse adapter, Cloud API, credential or job is
invoked. Exact source text and operator assertions are pinned as private review
context, not authenticated provenance or production approval. Tests use a
synthetic manifest, not an export from an actual dbt invocation.

Reference: [dbt manifest documentation](https://docs.getdbt.com/reference/artifacts/manifest-json).
This integration is maintained by ODAP; it is not an upstream contribution or
endorsement.

## PostgreSQL field review and deployment check

The optional Node host has a narrower, separate path for reviewed
dbt Core 1.12.7 PostgreSQL exports. Build with `npm run postgresql:build`;
the modules below are under `dist/postgresql/integrations/dbt/`. They are
not Worker endpoints. The [isolated test](../../tests/cards-engine/README.md)
uses a generated flag and a single-table row count on PostgreSQL 17.12.

1. Retain the exact baseline and proposed manifest text. In a trusted
   owner context, use `postgres-impact.js` to run `forecastPostgresImpact`
   against the old release and its consumer inventory. Only share
   `summarizeImpact`; a PR forecast is not deployment evidence.
2. Separately review the column path, code pins, rule revision, physical
   mapping and expected catalog digest. Do not take trusted values from a
   PR or derive the expected digest from the live observation. The example
   builds it from the reviewed key order, types and stored expression in
   [deployment-cases.ts](../../tests/cards-engine/deployment-cases.ts).
3. For the new source, `postgres-candidate.js` provides
   `proposeDbtPostgresCandidate`. The owner must validate and approve the
   returned provenance reference, promote the revision and register the
   semantic review separately. Use the mapping digest as its evidence
   reference and the reviewed rule revision as its rule.
4. After registration, take a new `observeDeployment` sample from the
   trusted catalog connection. Call `reconcileDbtPostgresDeployment(owner,
   { releaseId, bindingDigest, deploymentRef }, before, proposed, review,
   mapping)` from `postgres-candidate.js` using the retained inputs,
   registered binding digest and independently expected catalog digest.

The check reads the local semantic ledger without creating a grant,
claim or warehouse query. `MATCHED` applies only at the returned observation
time. Missing, stale or reused samples give `DEPLOYMENT_UNVERIFIED`.
`MAPPING_UNVERIFIED` and `REVIEW_MISMATCH` require checking the inputs
and the approved records respectively. `REAPPROVAL_REQUIRED` survives
restoration of the previous schema. Access errors are not evidence.
No status authorizes execution, proves arbitrary ETL or confirms data
contents. The host still checks deployment and permissions at execution.

### Pin the task and cache snapshot

Before forecasting, have the application owner retain a complete snapshot
for the release. Include only `tenantId`, `releaseId`, `definitionDigest`,
`snapshotRef`, `tasks` and `caches`. Use ordered arrays of distinct opaque
IDs for each list. An empty array asserts that the list was checked and
is empty. If either list is incomplete, pass no inventory.

In the trusted host, supply `binding.inventoryPin` independently of the PR
and the inventory being checked. Retain `digest` as
`await sha256Text(canonicalControlJson(snapshot))` at capture, along with
`observedAtMs` (inclusive) and `expiresAtMs` (exclusive) in Unix milliseconds
under the application owner's freshness policy. Do not refresh the pin
from an incoming file. The snapshot must be current from the start of
analysis through the grant read. Missing pins, changed lists and stale
snapshots produce `INVENTORY_UNVERIFIED`, null counts and no follow-up.
This checks consistency with the retained snapshot, not live discovery
or independent proof of completeness.

### Compare a forecast with later grant decisions

In the trusted Node host built by `npm run postgresql:build`, use
`trackPostgresImpact` from `postgres-follow-up.js` instead of
`forecastPostgresImpact` before the change. Use the same inputs on the
local semantic ledger. An optional last argument is a list of owner
prelabels: tenantId, releaseId, requestId, contractId and expected
(`affected` or `unchanged`). These must refer to distinct outstanding
grants in the forecast. They are not independent review evidence.

Keep the returned `forecast` and in-memory `followUp` function private.
After checking the mapping, one control query checks the active owner
and current release and captures outstanding session grants and grants
for the specified agent audience. A lost owner or release at this point
denies the read, even for an empty queue. Above 1,000 grants the forecast
returns `unknown` with `GRANT_LIMIT_EXCEEDED` and null counts, not a sample.
An unknown forecast or empty cohort has no callback. The host's task and
cache inventory is a separate input snapshot, not a live lookup.

The observation window begins at the ledger snapshot after forecasting,
not at PR creation. Call `await followUp(owner)` with the same active
owner and database handle. Share only `summarizeImpact(forecast)` and
the count summary, never the grants or prelabels.

Each original grant counts at most once per kind of later decision.
Categories overlap: a deployment pause may precede a reapproval demand.
`bound` counts current pins, not decisions. Claims require matching
native and semantic records; neither proves execution or delivery.
An extra forecast flag is not a block. An unchanged prelabel with
neither a claim nor a reapproval demand stays unresolved, even after
another denial. Unobserved and unlabeled grants remain separate;
these counts establish neither causality nor a score.
