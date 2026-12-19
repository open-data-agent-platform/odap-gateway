// A test-only clock on a separate connection to the synthetic control ledger.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { D1Database, D1PreparedStatement, D1Value } from "../../../lib/d1";
import { handoffDelegatedRead } from "../../../lib/delegated-handoff";

type Handoff = Parameters<typeof handoffDelegatedRead>;

export async function exerciseExpiry(path: string, operator: Handoff[0], intentId: string,
  subject: Handoff[2], action: Handoff[3], contractId: string) {
  const control = new DatabaseSync(path);
  const clock = new DatabaseSync(":memory:");
  try {
    const { tenantId } = operator;
    const row = control.prepare(`SELECT json_extract(c.payload,'$.expiresAt') AS expiresAt,
        g.expires_at AS grantExpiry, s.valid_until AS priceExpiry
      FROM approval_contracts c JOIN contract_human_grants g
        ON g.tenant_id=c.tenant_id AND g.id=json_extract(c.payload,'$.authority.reference')
      JOIN bigquery_scan_policies s ON s.tenant_id=c.tenant_id AND s.target=json_extract(c.payload,'$.target')
        AND s.policy_revision=g.policy_revision
      WHERE c.tenant_id=? AND c.id=?`).get(tenantId, contractId);
    assert(row && typeof row.expiresAt === "string" && typeof row.priceExpiry === "string");
    const { expiresAt, priceExpiry } = row;
    assert.equal(row.grantExpiry, expiresAt);
    const deadline = Date.parse(expiresAt);
    assert(Date.parse(priceExpiry) > deadline + 1, "Scan policy must outlive the authorization");
    const day = clock.prepare("SELECT julianday(?) AS value");
    let offset = -1;
    // Delegate date parsing to native SQLite. Only 'now' is controlled.
    control.function("julianday", value => {
      const at = value === "now" ? new Date(deadline + offset).toISOString() : value;
      const result = day.get(at)?.value;
      assert(typeof result === "number");
      return result;
    });
    const steps: string[] = [];
    const unsupported = () => { throw new Error("Unexpected expiry fixture operation"); };
    const db: D1Database = {
      prepare(sql) {
        // Exercise the original SELECT and conditional INSERT, including the claim trigger.
        const claim = sql.startsWith("INSERT INTO dispatch_claims");
        assert(claim || sql.startsWith("SELECT contract_payload,release_payload"));
        const bind = (...values: D1Value[]): D1PreparedStatement => ({
          bind, run: unsupported, all: unsupported,
          async first<T>() {
            if (claim) offset = 0;
            steps.push((claim ? "claim:" : "read:") + offset);
            const params = values.map(value => {
              assert(typeof value === "string" || typeof value === "number");
              return value;
            });
            return (control.prepare(sql).get(...params) ?? null) as T | null;
          },
        });
        return bind();
      },
    };
    let sends = 0;
    const attempts = [];
    for (const start of [-1, 0, 1]) {
      offset = start;
      steps.length = 0;
      const diagnostic = start < 0 ? "Delegated handoff not confirmed" : "Delegated handoff unavailable";
      await assert.rejects(handoffDelegatedRead({ ...operator, db }, intentId, subject, action,
        async () => { sends++; }), { message: diagnostic });
      assert.deepEqual(steps, start < 0 ? ["read:-1", "claim:0"] : ["read:" + start]);
      const claims = control.prepare("SELECT COUNT(*) AS n FROM dispatch_claims WHERE tenant_id=? AND intent_id=?")
        .get(tenantId, intentId)?.n;
      assert.equal(claims, 0);
      assert.equal(sends, 0);
      attempts.push({ start, steps: [...steps], diagnostic, claims, sends });
    }
    return { expiresAt, priceExpiry, attempts };
  } finally { control.close(); clock.close(); }
}
