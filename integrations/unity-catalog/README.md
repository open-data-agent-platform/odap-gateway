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

## Continue a review without retaining earlier YAML

Use `--start` for the first batch. Save the **exact successful stdout**
as a new file, including its final LF. Keep the SHA-256 of that file in
a separate trusted record for this binding. Do not replace that record
until you have checked the exit status and retained the new report.

For each later batch, the registry must also have a top-level
`previousReportSha256` equal to the last accepted report digest. Pin the
new registry independently. Supply the receiver's retained digest to
`--resume`; do not take it from the incoming registry. A continuation
registry cannot be processed as a fresh start or a standalone review.

The following POSIX shell example uses only the synthetic files above.
It creates a second observation of the same input on the following day.
Here both sides run locally, so the computed digests demonstrate byte
matching only. In a real handoff the sender cannot choose the receiver's
last accepted digest.

```sh
set -eu
dir=$(mktemp -d)
tool=integrations/unity-catalog/review.mjs
node "$tool" --start --authorized registry.json 8a691420ad751b570550e27ed2adade1caa6face206ccef314794001ca9c2f09 metric.yaml > "$dir/first.json"
sha() {
  node -e 'console.log(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex"))' "$1"
}
previous=$(sha "$dir/first.json")
node -e '
  const r = require("./registry.json");
  r.previousReportSha256 = process.argv[1];
  r.captures[0].capturedAt = "2026-11-02T00:00:00.000Z";
  console.log(JSON.stringify(r));
' "$previous" > "$dir/next.json"
next=$(sha "$dir/next.json")
node "$tool" --resume "$dir/first.json" "$previous" --authorized "$dir/next.json" "$next" metric.yaml > "$dir/second.json"
node -e 'console.log(require(process.argv[1]).entries[0].decision)' "$dir/second.json"
```

Expect `repeat`. The top-level `entries` and `reviews` describe **only the
new batch**. The `history` section retains capture times and digests, not
names, expressions, file paths or YAML. Protect it as linkable metadata.
The tool replays every retained observation and checks each predecessor,
rather than trusting the previous decision. A different binding or a
changed report fails before new YAML is parsed.

Keep one accepted head per binding and serialize updates outside the CLI.
Replaying a command against the same head is deterministic. An old but
otherwise consistent history cannot be identified without the receiver's
latest trusted digest. Omitted source events and concurrent branches outside
that history are not detected. The limits are 64 batches and 1,024 captures
in total, with a 512 KiB input report limit. Exceeding a limit stops review;
nothing is silently discarded.

## Compare two archived deliveries

Use `--compare` when the same observations were delivered in different
batches. Supply two complete `--start` or `--resume` reports and their
independently retained SHA-256 digests. No registry or YAML is needed.
The command replays both histories, checks their scope and compares every
observation in order, including timestamps and repeated captures.

```sh
node integrations/unity-catalog/review.mjs --compare --authorized reference.json "$REFERENCE_SHA256" candidate.json "$CANDIDATE_SHA256"
```

To try this after the POSIX example above, put its two observations in
one batch and compare that report with the two-batch delivery:

```sh
node -e '
  const r = require("./registry.json");
  r.captures.push(require(process.argv[1]).captures[0]);
  console.log(JSON.stringify(r));
' "$dir/next.json" > "$dir/together.json"
node "$tool" --start --authorized "$dir/together.json" "$(sha "$dir/together.json")" metric.yaml metric.yaml > "$dir/whole.json"
node "$tool" --compare --authorized "$dir/second.json" "$(sha "$dir/second.json")" "$dir/whole.json" "$(sha "$dir/whole.json")"
```

Expect exit 0 and a `comparison` of 2 observations and 1 review across
the **whole history**. Here `referenceBatches` is 2, `candidateBatches` is 1,
and both `sameBatchBoundaries` and `sameReport` are false. Boundaries can
match even if the registry bytes and therefore report digests differ.
Missing or changed observations give exit 1 (`observation-mismatch`).
A standalone result has no history and cannot be compared.

An observation match does not transfer approvals, authenticate either
archive or replace the accepted head. Continue with the original report
and pin. The comparison summary itself is not a continuation report.

## Trust and scope

- Only use authorized, redacted exports in a trusted local directory.
  `--authorized` is the operator's acknowledgement, not a permission check.
  If access is unknown or revoked, do not run it. Obtain the registry SHA-256
  independently from a trusted reviewer. Hashing an untrusted registry
  yourself does not verify its origin.
- Use exactly the registry keys above (plus the predecessor digest only
  for a continuation). The format label is local to this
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
| 2 | `insufficient` | Missing acknowledgement, missing or malformed input pin, missing history link or wrong file count. |
| 3 | `unsupported` | Unreadable file, invalid encoding, size limit or unsupported structure. |

The first capture requires review. The same inputs at the same or a later
time yield `repeat`. Replacing a table under the same name, renaming a view,
or changing the source revision, mapping or certification requires review.
A source revision cannot identify different view bytes for the same object.
Case-insensitive name collisions across members are conflicts; selection
itself is case-sensitive. Conflicts return no partial decisions.

The CLI never stores state itself. In standalone mode only the supplied
registry is checked. Revision hashes are not anonymization.
The tool neither authenticates the source nor grants access or publishes data.
