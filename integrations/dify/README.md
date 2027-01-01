# Review a monthly count from Dify

Two separate Workflow apps, each with one required input (`requestId`) and
one fixed MCP tool. Neither signs requests, issues approvals, selects a
tenant or connects to PostgreSQL. No model or automatic retry is needed.

**Compatibility target, not a certified Dify deployment:** [Dify 1.21.1](https://github.com/langgenius/dify/tree/08a0c35ed107b59bcab589e9bef4e2e77f081825),
app DSL 0.7.0, [MCP tool conversion](https://github.com/langgenius/dify/blob/08a0c35ed107b59bcab589e9bef4e2e77f081825/api/core/tools/mcp_tool/tool.py).
The local test runs the Start, Tool, Code and End nodes on Graphon 0.10.0
with an in-process MCP client and a test code executor. It does not run the
Dify importer, network, credentials, code sandbox, UI, retries or trace store.

## Prepare a private test workspace

1. Configure the [dedicated host](../../docs/POSTGRESQL_CONNECTOR.md#optional-dify-facing-semantic-read-handler).
   Register its HTTPS endpoint in the test workspace as a streamable HTTP
   MCP server. Keep the credential there, never in the DSL. A shared binding
   represents one dedicated service, not the operator using Dify. Restrict
   access to its grants and apps accordingly. Do not use a workflow user ID
   as proof of identity. Give an inspection-only service **only** inspection
   proofs; a graph with no query node is not an access-control boundary.
2. From a private output directory run the builder with Python 3.12.
   Replace the example server ID with the registered identifier and the
   example HTTPS landing page with your approved owner review page. Use
   a public, stable page address with no embedded data or credentials.
   The builder creates a new UTF-8 YAML file (JSON syntax) and refuses to
   overwrite one.

   ```sh
   python -I -S -B /path/to/integrations/dify/workflow.py reason odap_inspect --review-url https://review.example.test/new
   ```

3. Import `odap-reason.yml` into a private draft. Confirm the Tool binding is
   `odap_reason`, the only argument is the original reference, and retry is
   disabled. Check a known unspent request, an unrelated holder and an
   outdated approval. For `reapproval-required` the output includes a fixed
   review URL. No reference is sent to it. The owner reviews the new rule;
   a separate approver must issue a new single-use request.
4. Only for a dedicated recipient, build the separate read draft:

   ```sh
   python -I -S -B /path/to/integrations/dify/workflow.py query odap_read
   ```

   Import `odap-query.yml` and check the binding to `odap_query`. An allowed
   count enters Dify **before** the Code node runs. Every operator, log,
   history, export and trace destination must be approved for that data and
   the request reference. Keep this app disabled if that cannot be guaranteed.
   Use synthetic requests first and verify denied results never enter any
   downstream store. A service grant is not per-user delegation.

## Interpret a run

- Only `decision=authorized` in the read app carries a count, returned as
  a decimal string. An empty string is not zero. A completed workflow does
  not imply successful execution or delivery.
- On an error, ambiguous response, timeout or missing result, stop. Do not
  rerun the read. Inspect the original reference in the inspection app under
  the same approved holder with a separate inspection proof. If the tool
  fails before the Code node, there may be no app output.
- The inspection app never returns a count. Check delivery separately from
  execution. Do not resend on `unconfirmed`, `denied` or `not-released`.
  Reconcile `observation-required` with the owner. Unknown or unpriced costs
  are not zero. Stop on unavailable or unverified status.
- Inspection matches the original action and parameters. A mismatched lookup
  or revoked inspection grant returns `unavailable`. For an unclaimed request,
  a stop reports `denied` and a newer review of the same target requires
  reapproval even before a query attempt. A stop does not erase an earlier
  claim: an authorized inspector still sees its execution and delivery status.

To disable, unpublish the apps and disable the workspace binding and
corresponding host access. Do not restore consumed approvals. Run the
[isolated checks](../../tests/cards-engine/README.md) before any deployment.
