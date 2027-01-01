import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import type { ControlAccess } from "../../lib/control-storage";
import { claimPostgresRead, observePostgresRead, preparePostgresDispatch, PostgresControlDenied, postgresCancellationRequested } from "../../lib/postgresql-control";
import { checkDeliverySnapshot, runPostgresTransaction, type PostgresHostConfig } from "./transaction";
import { confirmDisclosure, reserveDisclosure, type DisclosureChannel } from "./disclosure";
import { deploymentAdvice } from "./deployment";
import { verifyPostgresAgent, inspectPostgresAgent, postgresAgentBinding, type PostgresAgentProof, type PostgresAgentOperation } from "../../lib/postgresql-agent";
import type { D1Database } from "../../lib/d1";
import { recordPostgresFailure } from "../../lib/postgresql-terminal";
import { decideSemanticRead, deploymentDrift, recordUnavailable, type SemanticRequest } from "./semantic-control";

export type PostgresConnectionResolver = (tenantId: string, connectionRef: string) => Promise<PostgresHostConfig>;

// Persist only this digest in the trusted source registry, never credentials.
// Password rotation does not change authority; endpoint, role, TLS or limits do.
export async function postgresConnectionDigest(tenantId: string, config: PostgresHostConfig) {
  return sha256Text(canonicalControlJson({ tenantId, host: config.host, port: config.port, database: config.database,
    role: config.user, tls: "insecureLoopback" in config.tls ? "insecure-loopback-fixture" :
      { caDigest: config.tls.ca ? await sha256Text(config.tls.ca) : "system-trust", rejectUnauthorized: true },
    statementTimeoutMs: config.statementTimeoutMs, lockTimeoutMs: config.lockTimeoutMs, deadlineMs: config.deadlineMs }));
}

async function bounded<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PostgresControlDenied()), ms);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

// The trusted resolver is never selected by a client-supplied host, URL, role or password.
export async function executeGovernedPostgresRead(access: ControlAccess, requestId: string,
  resolve: PostgresConnectionResolver, signal?: AbortSignal, proof?: PostgresAgentProof) {
  const prepared = await bounded(preparePostgresDispatch(access, requestId, proof));
  return dispatch(access, prepared, resolve, signal, proof);
}

async function prepareSemantic(access: ControlAccess, requestId: string, proof: PostgresAgentProof, request: SemanticRequest) {
  const prepared = await bounded(preparePostgresDispatch(access, requestId, proof)).catch(async () => {
    await bounded(recordUnavailable(access, requestId, { proof, request }));
    return null;
  });
  if (!prepared) return { prepared: null };
  const reason = await bounded(decideSemanticRead(access, prepared.row, proof, request, null));
  return reason === "CHECKED" ? { prepared } : { prepared: null, ...deploymentAdvice(reason) };
}

export async function checkSemanticPostgresRead(access: ControlAccess, requestId: string, proof: PostgresAgentProof,
  request: SemanticRequest) {
  const { prepared } = await prepareSemantic(access, requestId, proof, request);
  return prepared ? "ready" : "denied";
}

type Prepared = Awaited<ReturnType<typeof preparePostgresDispatch>>;
// The receipt is a process-local handle, not a bearer grant. Neither JSON
// serialization nor graph checkpoints can export the pending aggregate.
const pendingResults = new WeakMap<object, { prepared: Prepared; intentId: string; value: string | null }>();

export async function executeSemanticPostgresRead(access: ControlAccess, requestId: string, proof: PostgresAgentProof,
  request: SemanticRequest, resolve: PostgresConnectionResolver, signal?: AbortSignal) {
  const { prepared, ...advice } = await prepareSemantic(access, requestId, proof, request);
  if (!prepared) {
    return { outcome: "not-submitted" as const, claim: "denied" as const, requestId, monetaryCost: "unpriced" as const, ...advice };
  }
  const result = await dispatch(access, prepared, resolve, signal, proof, request);
  if (result.outcome !== "succeeded") return result;
  const { value, ...receipt } = result;
  const handle = Object.freeze(receipt);
  pendingResults.set(handle, { prepared, intentId: receipt.intentId, value });
  return handle;
}

// Only a successful same-intent decision can release the value. No automatic retry.
export async function deliverSemanticPostgresRead(access: ControlAccess, proof: PostgresAgentProof,
  request: SemanticRequest, handle: object, channel: DisclosureChannel, resolve: PostgresConnectionResolver,
  sessionCurrent?: () => Promise<boolean>) {
  const held = pendingResults.get(handle);
  const denied = { delivery: "denied" } as const;
  if (!held || !["direct", "cache", "retry"].includes(channel)) return denied;
  const { prepared: { row, read }, intentId } = held;
  const actor = { ...access };
  try {
    postgresAgentBinding(actor, row, proof);
  } catch { return denied; }
  try {
    const config = await resolveConfig(actor, row, resolve);
    const { delivery, deployment, bindingDigest } = await checkDeliverySnapshot(config, read, async deployment => ({
      deployment, bindingDigest: request.bindingDigest,
      delivery: await bounded(reserveDisclosure(actor, proof, request, row, intentId, channel, deployment)),
    }));
    if (delivery !== "authorized") return { delivery };
    let current = sessionCurrent === undefined;
    if (sessionCurrent !== undefined) {
      try { current = await bounded(sessionCurrent()) === true; } catch { current = false; }
      // Authentication runs outside the relation lock. Do not reuse its old
      // snapshot after that round trip, even if no observer has reported drift.
      if (current) {
        const latest = await checkDeliverySnapshot(config, read, async ref => ref).catch(() => null);
        if (latest === null || latest !== deployment) {
          current = false;
          await bounded(deploymentDrift(actor, row, bindingDigest, latest).run());
        }
      }
    }
    if (!await bounded(confirmDisclosure(actor, proof, request, row, intentId, channel, deployment, current))) {
      return denied;
    }
    return { delivery, value: held.value };
  } catch {
    return { delivery: "unconfirmed" as const };
  }
}

async function resolveConfig(access: ControlAccess, row: Prepared["row"], resolve: PostgresConnectionResolver) {
  const resolved = await bounded(resolve(access.tenantId, row.connection_ref));
  const config = { ...resolved, tls: { ...resolved.tls } };
  if (config.user !== row.role_name ||
      await postgresConnectionDigest(access.tenantId, config) !== row.connection_digest) throw new PostgresControlDenied();
  return config;
}

async function dispatch(access: ControlAccess, prepared: Prepared,
  resolve: PostgresConnectionResolver, signal?: AbortSignal, proof?: PostgresAgentProof,
  semantic?: SemanticRequest) {
  const { row, compiled, read } = prepared;
  const requestId = row.id;
  const config = await resolveConfig(access, row, resolve);
  if (signal?.aborted || config.database !== read.source.database) throw new PostgresControlDenied();
  const intentId = crypto.randomUUID();
  let advice: ReturnType<typeof deploymentAdvice> = {};
  const result = await runPostgresTransaction(config, read, !!semantic, async (binding, deployment) => {
    if (signal?.aborted || binding.database !== read.source.database || binding.role !== row.role_name ||
        binding.actionDigest !== compiled.actionDigest || binding.definitionDigest !== compiled.definitionDigest ||
        binding.statementDigest !== compiled.statementDigest) return false;
    if (semantic) {
      if (!proof) return false;
      const reason = await bounded(decideSemanticRead(access, row, proof, semantic, intentId, deployment));
      advice = deploymentAdvice(reason);
      return reason === "CLAIMED";
    }
    return bounded(claimPostgresRead(access, row, intentId, proof));
  }, signal, () => postgresCancellationRequested(access, requestId, intentId));
  if (result.claim !== "confirmed") {
    return { outcome: result.claim === "unknown" ? "observation-required" as const : "not-submitted" as const,
      claim: result.claim, requestId, monetaryCost: "unpriced" as const, ...advice };
  }
  let recorded = false;
  try {
    recorded = result.outcome === "failed" ? await bounded(recordPostgresFailure(access, requestId, intentId,
      result.statementDigest, result.sqlState)) : await bounded(observePostgresRead(access, requestId, intentId,
      result.outcome === "succeeded" ? "succeeded" : "observation-required"));
  } catch { /* The pending receipt remains authoritative when observation acknowledgement is lost. */ }
  if (recorded && result.outcome === "failed") return { outcome: "failed" as const, claim: "confirmed" as const, requestId, intentId,
    sqlState: result.sqlState, receiptId: "pg-failed-" + intentId, monetaryCost: "unpriced" as const };
  if (!recorded || result.outcome !== "succeeded") {
    return { outcome: "observation-required" as const, claim: "confirmed" as const, requestId, intentId, monetaryCost: "unpriced" as const };
  }
  return { outcome: "succeeded" as const, claim: "confirmed" as const, requestId, intentId, value: result.value,
    receiptId: "pg-observed-" + intentId, statementDigest: compiled.statementDigest, monetaryCost: "unpriced" as const };
}

export async function postgresAgentOperation(db: D1Database, audience: string, tenantId: string,
  delegationId: string, signature: string, operation: PostgresAgentOperation, resolve: PostgresConnectionResolver, signal?: AbortSignal) {
  const verified = await bounded(verifyPostgresAgent(db, audience, tenantId, delegationId, signature, operation));
  return operation === "inspect" ? bounded(inspectPostgresAgent(verified.access, verified.proof)) :
    executeGovernedPostgresRead(verified.access, verified.requestId, resolve, signal, verified.proof);
}
