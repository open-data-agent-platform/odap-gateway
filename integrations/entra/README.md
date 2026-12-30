# Review one delegated Agent claim offline

Compare two **already validated** API observations, a separate broker
exchange record and an independently scoped PostgreSQL claim. This is a
local consistency check for one client, one middle tier and one downstream
API in one directory. It is not an identity provider, authentication
middleware, live Entra integration or permission to run a query.

Use only synthetic or separately authorized, minimized exports. Each API
must validate its **own** access token before producing its observation.
Never send a token to this tool or another audience. Do not derive user
identity from email, request tags, display names or application roles.
Keep the source records and the authority for mapping identities separate
from the files under review.

This narrow profile follows the Microsoft
[on-behalf-of flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-on-behalf-of-flow),
[v2 access token claims](https://learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference)
and [resource validation guidance](https://learn.microsoft.com/en-us/entra/identity-platform/claims-validation).
The aliases and correlation references below are local review fields, not
additional Microsoft claims. No Entra tenant or live exchange was tested.

## Collect five records

Use independent pins for all five UTF-8 files. A pin file contains
`sha256:` and exactly 64 lowercase hex digits for the exact file bytes,
with at most a final LF or CRLF. Never accept a replacement pin from the
same untrusted delivery as the data. Use ordinary, single-link files.

1. **Mapping:** a separately retained host binding for the expected
   directory, user, applications, scopes and selected Agent attempt.
2. **Evidence:** the original canonical `exportPostgresEvidence` bundle
   (up to 256 KiB). Keep it inside the trusted review environment: it
   contains internal metadata. Do not substitute a summary or edit it.
3. **Middle:** the client-to-middle API observation.
4. **Exchange:** the broker's record linking this inbound observation to
   one outbound call. Use only server-side references. If the broker
   cannot establish this link, report the record missing.
5. **Resource:** the middle-to-downstream API observation.

Except for the existing evidence format, each file is an exact-key,
canonical JSON object up to 8 KiB. Use the repository's `canonicalControlJson`
(sorted keys, compact encoding, no BOM or trailing newline). All four
objects contain `profile: "odap.local.entra-obo-review.v1"`, `tenantId`,
`requestId` and `exchangeRef`. The last field is a unique host-assigned
correlation alias, never a caller-supplied trace. Additional required fields:

| Record | Fields |
| --- | --- |
| Mapping | `intentId`, `principalId`, `agentId`, `directory`, `user`, `client`, `middle`, `resource`, `middleScopes`, `resourceScopes` |
| Both API observations | `ver` ("2.0"), `stage` ("middle" or "resource"), `hopRef`, `issuerTenant`, `tid`, `oid`, `azp`, `aud`, `kind` ("user" or "application"), `validation` ("validated", "invalid" or "unknown"), `scp`, `notBefore`, `observedAt`, `expiresAt` |
| Exchange | `flow` ("on_behalf_of"), `outcome` ("issued", "failed" or "unknown"), `middle`, `resource`, `inputRef`, `outputRef`, `recordedAt` |

Use the same opaque aliases across records. IDs use 1-128 ASCII letters,
digits, underscores, colons or hyphens; start with a letter, digit or
underscore. The directory alias represents the expected tenant in both
the validated issuer and `tid`. The user alias represents `oid` in that
directory. The three distinct application aliases form the ordered
`azp` to `aud` pairs: client to middle, then middle to resource.
The broker's distinct input and output references must equal the two
corresponding `hopRef` values. Do not include raw bearer material.

Scopes are unordered arrays of distinct, case-sensitive strings (maximum
32 entries, each 1-128 ASCII letters, digits, dots, underscores or hyphens,
starting with a letter or digit). Split each validated delegated `scp`
into its individual scopes. Each expected set must be nonempty and
match exactly. Do not translate roles into delegated scopes. App-only
access, including a service acting without a user, is outside this route.

Times are UTC `YYYY-MM-DDTHH:mm:ss.sssZ`. This local review requires
middle observation, issuance, resource observation and ODAP claim in that
order (ties permitted). Each observation must be within its own validity
window and both windows must still be open at claim time. These are
conservative review requirements, not general token lifetime rules.

## Run and interpret

From the repository root with Node 24.22.1 and locked dependencies:

```sh
npm run evidence:build
node dist/evidence/scripts/check-entra-delegation.js mapping.json mapping.sha256 evidence.json evidence.sha256 middle.json middle.sha256 exchange.json exchange.sha256 resource.json resource.sha256
node node_modules/vitest/vitest.mjs run --environment node tests/entra-delegation.test.ts
```

Use `- -` in place of either observation pair or the broker pair if absent.
The mapping and original evidence are mandatory. The one-line report
contains a fixed reason, no input identifiers or paths.

| Exit | Status | Meaning |
| --- | --- | --- |
| 0 | consistent | The recorded chain agrees with the selected Agent claim, even if its database outcome is still unknown. |
| 1 | conflict | Digest, evidence, actor, application, scope, link, validation or time conflict. A known conflict takes precedence over a missing hop. |
| 2 | insufficient | A required observation or exchange is absent or unconfirmed. |
| 3 | unsupported | Unreadable input, invalid arguments or unsupported projection format. |

This cannot authenticate the issuer, prove the exchange happened, detect
revocation, verify delivery or establish cost. Verify the underlying
records separately. Do not feed this report into an approval path. Stop
using the optional command to disable this review; no service is installed.
