import { canonicalControlJson } from "../lib/control-objects";

// Call only after verifying both exports against the same PostgreSQL scope.
export function postgresHistory(previous: string, current: string) {
  const old = JSON.parse(previous), next = JSON.parse(current);
  const terminal = old.failure !== null || old.observation?.outcome === "succeeded";
  const retained = new Set<string>();
  let latest = -Infinity;
  for (const receipt of old.receipts) {
    retained.add(receipt.id);
    latest = Math.max(latest, Date.parse(receipt.recordedAt));
  }
  const added = next.receipts.filter((r: { id: string }) => !retained.has(r.id));
  if ((terminal && added.length) || added.some((r: { recordedAt: string }) => Date.parse(r.recordedAt) < latest)) {
    return undefined;
  }
  // Project the later snapshot back onto the earlier one, ignoring receipt order.
  for (const key of ["observation", "failure", "cancellation"]) {
    if (old[key] === null) next[key] = null;
  }
  next.receipts = next.receipts.filter((r: { id: string }) => retained.has(r.id));
  const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  old.receipts.sort(byId);
  next.receipts.sort(byId);
  if (canonicalControlJson(old) !== canonicalControlJson(next)) return undefined;
  return added.length ? "extended" : "unchanged";
}
