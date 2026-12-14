import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { RetryableAuditSinkError, type deliverNextControlEvent } from "../../lib/control-audit-delivery";

type Accept = Parameters<typeof deliverNextControlEvent>[2];
export const auditSinkSchema = `CREATE TABLE accepted(tenant TEXT,consumer TEXT,seq TEXT,payload TEXT,attempts INTEGER,
    PRIMARY KEY(tenant,consumer,seq))`;

// Only open an operator-provisioned, dedicated file. Never bootstrap a missing archive.
export function openAuditSink(path: string, tenantId: string, consumerId: string) {
  if (!tenantId.trim() || !/^[A-Za-z0-9_-]{1,128}$/.test(consumerId)) throw new Error("Invalid audit scope");
  if (!isAbsolute(path)) throw new Error("Absolute audit path required");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size) throw new Error("Invalid audit file");
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(realpathSync(path));
  function checkSchema() {
    const rows = db.prepare("SELECT sql FROM main.sqlite_schema WHERE sql IS NOT NULL LIMIT 2").all();
    if (rows.length !== 1 || rows[0].sql !== auditSinkSchema) throw new Error("Unexpected audit schema");
  }
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL");
    checkSchema();
    const save = db.prepare(`INSERT INTO main.accepted(tenant,consumer,seq,payload,attempts) VALUES(?,?,?,?,1)
      ON CONFLICT(tenant,consumer,seq) DO UPDATE SET attempts=attempts+1
      WHERE payload=excluded.payload AND typeof(attempts)='integer' AND attempts BETWEEN 1 AND 9223372036854775806`);
    const accept: Accept = async event => {
      const { sequence, objectKind, objectId, actor, recordedAt } = event;
      if (tenantId !== event.tenantId || consumerId !== event.consumerId) throw new Error("Audit scope mismatch");
      if (typeof sequence !== "string" || !/^(0|-?[1-9][0-9]{0,18})$/.test(sequence) ||
          BigInt.asIntN(64, BigInt(sequence)) !== BigInt(sequence) ||
          ![objectKind, objectId, actor, recordedAt].every(value => typeof value === "string" && value.length))
        throw new Error("Invalid audit event");
      const payload = JSON.stringify({ tenantId, consumerId, sequence, objectKind, objectId, actor, recordedAt });
      try {
        db.exec("BEGIN IMMEDIATE");
      } catch (error) {
        // Only SQLITE_BUSY before acquiring the writer lock is safe to retry here.
        if (!db.isTransaction && error && typeof error === "object" &&
            "code" in error && error.code === "ERR_SQLITE_ERROR" &&
            "errcode" in error && error.errcode === 5)
          throw new RetryableAuditSinkError("Audit writer busy", { cause: error });
        throw error;
      }
      try {
        checkSchema();
        if (save.run(tenantId, consumerId, sequence, payload).changes !== 1) throw new Error("Audit delivery conflict");
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
      return { tenantId, consumerId, sequence };
    };
    return { accept, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
