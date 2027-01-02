# ODAP Gateway

[Simplified Chinese](README.zh-CN.md)

> **ODAP — The Open Semantic Governance Protocol for Enterprise AI Agents.**
>
> **Any Agent. Any Data Platform. Verifiable Governance.**

**Reference preview for governed, read-only enterprise data access.**

[ODAP Gateway](https://googlesql.com/gateway) is the reference implementation
for governed data access. When an agent asks for a metric, a reviewer should
be able to check which definition it used, who approved the request and what
the data platform reported. The Gateway connects those questions through a
**Semantic Release**, an **Approval Contract** and an **Evidence Receipt**.

[Governed Read Profile 0.1 (public draft)](docs/governed-read/README.md)

[About ODAP](https://googlesql.com/odap) · [Replay a governed read](examples/governed-read/paid-orders/README.md) · [Verify evidence offline](docs/EVIDENCE_VERIFIER.md) · [Explore integrations](integrations/README.md)

**Preview 0.3.0-preview.1.** This preview covers BigQuery workflows and a
bounded PostgreSQL connector on a separate Node host. It is not a completed Gateway acceptance
or a configured production warehouse integration. APIs remain subject to change.
[Release notes](docs/RELEASE_0_3_0_PREVIEW_1.md) describe the tested scope and limitations.

[Tested protocol snapshot](https://github.com/open-data-agent-platform/odap-protocol/blob/2b22581d33a31486d138638053b46101421a2a36/COMPATIBILITY.md):
the synthetic paid-orders replay at Gateway `5972158` passed its own reviewer.
The unmodified multi-scenario export failed direct parsing by the `0a94df1`
JSON file reader (`INVALID_MESSAGE`). This is not a test of enforcement,
reverse exchange or independent interoperability.

<p align="center">
  <img src="assets/demo.gif" alt="ODAP Gateway workflow overview: natural language to governed BigQuery SQL with pre-execution cost estimate and approval flow" width="820">
</p>

<p align="center"><em>Illustrative workflow using demo data, not a recording of production execution.</em></p>

## What it does

- **Demo SQL drafting** - local rules use a bundled sample schema, not a general-purpose model or live tenant catalog.
- **Structured metric previews** - compile against eligible, tenant-scoped Semantic Releases. Compilation is not a warehouse dry-run, cost estimate or execution grant.
- **Governed objects** - authenticated APIs and review interfaces manage Semantic Releases, Approval Contracts and Evidence Receipts. Legacy approve/block records do not issue contracts or dispatch jobs.
  The [Gateway 0.1 tooling schema](schemas/gateway-control-0.1.schema.json) mirrors the local JSON shape checks for these three objects. Use the root for any one object or select `#/$defs/SemanticRelease`, `#/$defs/ApprovalContract` or `#/$defs/EvidenceReceipt` within the document. A valid shape does not establish eligibility, cross-object consistency, issuer identity or ODAP conformance.
- **Evidence and recovery** - local adapter tests cover budget admission, handoff, terminal observation, settlement and export verification. Independent integration and pilot evidence are still required.
  The [portable verifier](docs/EVIDENCE_VERIFIER.md) checks five export types offline with Node.js. Python alone can also check [PostgreSQL missing-release denials](docs/EVIDENCE_VERIFIER.md#python-only-denial-check) and [auxiliary costs and late settlements](docs/EVIDENCE_VERIFIER.md#python-only-auxiliary-cost-check).
- **Role-based access** - configured OAuth identities, current administrator authority and tenant membership checks protect their respective routes. Deployment alone does not configure login or enroll an administrator.

The raw SQL editor's production dry-run path and the legacy production schema
importer are disabled, including when service-account credentials are present.
Do not switch production to demo mode to bypass these refusals. Demo estimates
are not actual billing or measured execution time. The separate release-bound
adapter needs its own authority, budget and operational configuration.
See [deployment boundaries](docs/WORKERS_DEPLOYMENT.md) and
[Gateway documentation](https://googlesql.com/gateway/docs).

## Standard conformance

The [ODAP Manifesto](https://googlesql.com/odap/manifesto) defines the
**Five Musts**: Open, Semantic, Governed, Auditable and Cost-controlled.
The [clause mapping](ODAP_CLAUSE_MAPPING.md) compares the July 2026 v0.1.0
implementation with [Rubric v1.0](https://github.com/open-data-agent-platform/awesome-odap/blob/main/RUBRIC.md).
It is a historical assessment, not a certification of this preview.

## Stack

Next.js (App Router) | Cloudflare Workers and Functions | D1 (SQLite) |
BigQuery API | PostgreSQL via a separate Node.js host | TypeScript.

## Replay without cloud credentials

Follow the [paid-orders example](examples/governed-read/paid-orders/README.md)
to check a synthetic approved read, then see what happens when the filter
changes, authority expires, a submission loses its acknowledgement, the bill
is late or an export is edited. The offline kit runs without a Gateway server.

## Run locally

```bash
npm install
cp .dev.vars.example .dev.vars
cp wrangler.example.jsonc wrangler.jsonc
npx wrangler d1 create odap-gateway-db
npx wrangler d1 execute odap-gateway-db --file=db/schema.sql
npm run dev
```

You will need a Google Cloud project with the BigQuery API enabled, plus OAuth
credentials for sign-in. See `docs/AUTH_SETUP.md`.

## Status

See [integrations](integrations/README.md) for runnable adapters, supported
versions, and explicit validation boundaries. Framework evidence tools are
separate from query execution and do not configure production authentication.

The [database adapter matrix](docs/DATABASE_ADAPTERS.md) separates the BigQuery
adapter from the [governed PostgreSQL Node host](docs/POSTGRESQL_CONNECTOR.md).
PostgreSQL supports released, single-table COUNT/SUM reads with tenant RLS,
approval, signed Agent delegation, bounded cancellation, durable recovery and
detached local evidence verification. Synthetic real-engine CI covers exact
15.20, 16.16, 17.12 and 18.7 builds. This is not arbitrary SQL support, a deployed
Worker PostgreSQL endpoint, independent acceptance or a production pilot.
The offline inspector never grants authority or claims live provider verification.

The [offline NVIDIA import adapter](docs/NVIDIA_IMPORT.md) stages version-pinned
SQL attribute context and an explicit local metric mapping for candidate review.
Upstream certification never grants Gateway approval or execution; live import
and independent integration remain unverified.

The [local CLI prototype](docs/SEMANTIC_REGISTRY_PROTOTYPE.md) remains a separate
trusted-operator experiment. The [tenant control service](docs/TENANT_CONTROL_STORAGE.md)
adds authenticated storage and API paths; neither is evidence of a completed
NVIDIA integration or external pilot. A running preview, visible fixtures and
test counts do not constitute formal scoring, independent review or acceptance.
Deployment rollback is unsupported; historical rollback audit entries are not
evidence that a deployment occurred.

## Contributing and challenging

### Design discussions

Optional [design proposals](https://github.com/open-data-agent-platform/awesome-odap/blob/main/docs/design-proposals.md)
cover human-reviewed semantic candidates (including possible NVIDIA Auto Ontology
adapters), delegated identity and session policies, and cost/audit evidence.
Join [discussion #8](https://github.com/open-data-agent-platform/awesome-odap/issues/8).
These optional proposals do not describe implemented v0.1.0 features. The Five Musts,
Rubric, and current clause mapping are unchanged.

PRs welcome. If you think a Rubric clause is mapped wrong, or a Must is
implemented worse than claimed, [file an issue](../../issues). The ODAP
standard's public challenge process applies to its reference implementation too.

## License

Gateway is distributed under [Apache-2.0](LICENSE).
The [Protocol draft](https://github.com/open-data-agent-platform/odap-protocol) has its own
[license scope](https://github.com/open-data-agent-platform/odap-protocol/blob/main/LICENSE-SPEC).
The [ecosystem directory](https://github.com/open-data-agent-platform/awesome-odap) is maintained separately.
