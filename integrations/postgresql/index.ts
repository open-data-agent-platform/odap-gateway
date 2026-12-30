import { runPostgresTransaction, type PostgresClaim, type PostgresHostConfig, type PostgresRead,
  type PostgresReadResult } from "./transaction";

export type { PostgresClaim, PostgresHostConfig, PostgresRead, PostgresReadResult } from "./transaction";

// Keep the original host callback and wire formats independent of the semantic ledger.
export async function executePostgresMetric(config: PostgresHostConfig, read: PostgresRead,
  claim: (binding: PostgresClaim) => Promise<boolean>, signal?: AbortSignal,
  cancellationRequested?: () => Promise<boolean>): Promise<PostgresReadResult> {
  return runPostgresTransaction(config, read, false, typeof claim === "function" ? binding => claim(binding) : claim,
    signal, cancellationRequested);
}
