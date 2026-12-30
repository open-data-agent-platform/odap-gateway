import { closeSync, openSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

// Synthetic fixture only. Production opening never initializes or migrates a file.
export function initializePostgresLocalFixture(path: string, through?: number) {
  const native = new DatabaseSync(path);
  try {
    native.exec("BEGIN IMMEDIATE");
    for (const name of readdirSync("db/migrations").filter(name => name.endsWith(".sql")).sort()) {
      if (through !== undefined && Number(name.split("_")[0]) > through) continue;
      native.exec(readFileSync(join("db/migrations", name), "utf8").replaceAll("\r\n", "\n"));
    }
    native.exec("COMMIT");
  } finally { native.close(); }
}

export function initializeSemanticFixture(path: string) {
  closeSync(openSync(path, "wx"));
  initializePostgresLocalFixture(path);
  const native = new DatabaseSync(path);
  try { native.exec(readFileSync("integrations/postgresql/semantic-ledger.sql", "utf8")); }
  finally { native.close(); }
}
