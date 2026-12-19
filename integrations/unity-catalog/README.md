# Unity Catalog: review a modeled metric view offline

Use this adapter to decide whether a selected measure needs a fresh review
when you receive a new capture. It reads local files only. It does not need
a running Gateway, a Databricks account or a database connection.

The input is the metric view YAML (View Text), not a query result or a
`CREATE VIEW` statement. See the Databricks [metric view query guide](https://docs.databricks.com/aws/en/uc-semantics/metric-views/query)
and [YAML reference](https://docs.databricks.com/aws/en/uc-semantics/metric-views/yaml-reference).
YAML `version` identifies a format, **not** the revision of your metric.

## Run the example

From the repository root, use Node.js 24 and `npm ci` with development
dependencies. Save these two synthetic inputs as UTF-8 without a BOM,
using LF and exactly one final newline. The hashes cover exact file bytes.

`metric.yaml`:

```yaml
version: 1.1
source: demo.sales.orders
dimensions:
  - name: Year
    expr: order_year
measures:
  - name: Net Amount
    expr: SUM(net_amount)
  - name: Units
    expr: COUNT(*)
```

`registry.json` (the example mapping and certification pins hash the literal
strings `mapping` and `certification`, respectively, with no newline):

```json
{
  "format": "unity-modeled-views-1",
  "tenantId": "tenant-a",
  "instance": "warehouse-a",
  "metastoreId": "store-a",
  "binding": "report-a",
  "measure": "Net Amount",
  "captures": [
    {
      "tableId": "table-a",
      "fullName": "demo.sales.metric",
      "sourceRevision": "rev-a",
      "capturedAt": "2026-11-01T00:00:00.000Z",
      "viewSha256": "3c737ca88bea7c72c244270d5dfd4dbab8088b8e134407a5f85d9edaa4fce1a6",
      "mappingSha256": "a6375ee99716acf4635ba3c192f7578a85ad4b479d09174e7d80d01aa91443af",
      "certificationSha256": "b00a6c108553e242e3d69c510fcff6382f875613a5feac011254132fb1460a04"
    }
  ]
}
```

```sh
node integrations/unity-catalog/review.mjs --authorized registry.json 8a691420ad751b570550e27ed2adade1caa6face206ccef314794001ca9c2f09 metric.yaml
```

Expect exit 0, one `review` with reason `initial`, and no authorization
or publication. For a timeline, supply one file per capture, in order:

```sh
node integrations/unity-catalog/review.mjs --authorized registry.json "$REGISTRY_SHA256" before.yaml after.yaml
```

## Trust and scope

- Only use authorized, redacted exports in a trusted local directory.
  `--authorized` is the operator's acknowledgement, not a permission check.
  If access is unknown or revoked, do not run it. Obtain the registry SHA-256
  independently from a trusted reviewer. Hashing an untrusted registry
  yourself does not verify its origin.
- Use exactly the registry keys above. The format label is local to this
  tool. One registry (128 KiB maximum) covers one tenant, instance, metastore,
  logical binding and exact measure name. Use stable opaque IDs for these
  scopes and for each table and source revision. IDs are 1–128 ASCII letters,
  digits, dots, underscores or hyphens, starting with a letter or digit.
- Supply 1–64 captures, oldest first, with UTC millisecond timestamps as shown.
  Use a new source revision when the view bytes change. All pins are 64
  lowercase hex characters. Mapping and certification pins are **references**:
  the adapter includes them in the decision but cannot validate the underlying
  documents, their issuers or current approval.
- Each YAML file (64 KiB maximum) must use format 1.1, a three-part table or
  view source and 1–256 measures. Optional: `comment`, `filter`, and one of
  `fields` or `dimensions` (1–256 members). Members contain `name`, `expr`
  and optionally `comment`. Scalars are read as text. Expressions are never
  executed, translated or validated as SQL.
- Source and full name use three dot-separated simple ASCII identifiers
  (letters, digits, underscore, no leading digit). Member names also allow
  internal spaces. Each component or name is at most 128 characters.
  No joins, query sources, anchors, aliases, explicit tags or learned context.
  This deliberately narrow reader is not a Databricks schema validator.

## Interpret the single JSON result

| Exit | Status | Meaning |
| --- | --- | --- |
| 0 | `checked` | All inputs checked. Inspect each decision; this does not approve a measure. |
| 1 | `conflict` | Digest mismatch, missing or ambiguous measure, inconsistent revision, ordering conflict or return to a retired revision. |
| 2 | `insufficient` | Missing acknowledgement, missing or malformed registry pin, or wrong file count. |
| 3 | `unsupported` | Unreadable file, invalid encoding, size limit or unsupported structure. |

The first capture requires review. The same inputs at the same or a later
time yield `repeat`. Replacing a table under the same name, renaming a view,
or changing the source revision, mapping or certification requires review.
A source revision cannot identify different view bytes for the same object.
Case-insensitive name collisions across members are conflicts; selection
itself is case-sensitive. Conflicts return no partial decisions.

No history is stored between runs. Include the complete trusted history
within the limit; omitted captures and changes outside the files cannot be
detected. Revision hashes can link observations and are not anonymization.
The tool neither authenticates the source nor grants access or publishes data.
