import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { canonicalControlJson, sha256Text } from "../../lib/control-objects";
import { intentJobIdentity } from "../../lib/bigquery-job-identity";
import { auxiliaryEvidence } from "./auxiliary-evidence";

const bundle = resolve("tests/fixtures/settled-job.json");

export async function settlement(intentId: string) {
  const data = JSON.parse(await readFile(bundle, "utf8"));
  for (const row of [data.intent, data.job, data.pending, data.observation, data.final, data.bill, data.settlement])
    row.intentId = intentId;
  data.contract.id = data.intent.contractId = data.pending.contractId = data.final.contractId = "contract:" + intentId;
  data.contract.reservationId = data.intent.reservationId = "reservation:" + intentId;
  data.bill.reference = "bill:" + intentId;
  const identity = await intentJobIdentity({ tenantId: "t", intentId, projectId: data.job.projectId,
    location: data.job.location, actionDigest: data.contract.actionDigest });
  data.job.jobId = identity.jobReference.jobId;
  data.job.actionTag = identity.labels.odap_action;
  data.pending.id = data.job.pendingReceiptId = "pending_" + data.job.jobId;
  data.final.id = data.bill.receiptId = data.settlement.receiptId = "final_" + data.job.jobId;
  return data;
}

export async function historyRow(id: string, sequence: number, amount: number | null, finalSequence = sequence + 1) {
  const sql = await settlement(id), aux = auxiliaryEvidence();
  Object.assign(aux.intent, sql.intent);
  const c = aux.components[0];
  c.id = c.reservationEvents[0].objectId = c.settlementEvents[0].objectId = "model-" + id;
  c.operationRef = c.settlement.operationRef = "operation:" + id;
  c.settlement.billingRef = "charge:" + id;
  c.reservationEvents[0].sequence = sequence;
  c.settlementEvents[0].sequence = finalSequence;
  c.settlement.actualMicroUsd = amount ?? 0;
  const item = amount === null ? { ...c, settlement: null, settlementEvents: [] } : c;
  return { id, sql, aux: { ...aux, components: [item] } };
}

export async function writePairedArchive(dir: string, name: string, ...rows: Awaited<ReturnType<typeof historyRow>>[]) {
  const list = join(dir, name + ".jsonl"), lines = [], paths = [];
  for (const [index, row] of rows.entries()) {
    const sql = canonicalControlJson(row.sql), aux = canonicalControlJson(row.aux);
    const file = list + "." + index;
    await writeFile(file, sql);
    await writeFile(file + ".aux", aux);
    paths.push({ id: row.id, sql: file, aux: file + ".aux" });
    lines.push(JSON.stringify([row.id, await sha256Text(sql), null, await sha256Text(aux)]));
  }
  const text = lines.join("\r\n") + "\r\n", digest = await sha256Text(text);
  await writeFile(list, text);
  await writeFile(list + ".sha256", digest + "\n");
  return { list, pin: list + ".sha256", digest, paths };
}

export type Archive = Awaited<ReturnType<typeof writePairedArchive>>;
