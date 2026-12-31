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
