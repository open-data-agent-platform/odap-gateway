import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { exportCancellationEvidence } from "../lib/cancellation-evidence-export";
import { sha256Text } from "../lib/control-objects";
import { reconcileDelegatedBill } from "../lib/delegated-billing";
import { requestDelegatedCancellation } from "../lib/delegated-cancellation";
import { handoffDelegatedRead } from "../lib/delegated-handoff";
import { prepareDelegatedJob } from "../lib/delegated-job-preparation";
import { observeDelegatedClaim } from "../lib/delegated-job-recovery";
import { exportSettledEvidence } from "../lib/settled-evidence-export";
import { admitNext, installedDelegationFixture } from "./fixtures/delegation";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { initializePostgresLocalFixture } from "./fixtures/postgresql-local-store";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const audience = "test-gateway", owner = "google:operator";
type Row = [string, string, string | null];
const requests: Row[] = [], sql: Row[] = [];
let dir: string, check: Awaited<ReturnType<typeof buildDetachedVerifier>>;
const file = (name: string) => join(dir, name);
const invalid = { code: 2, stdout: "", stderr: expect.stringContaining("Unreadable or invalid snapshot input") };

async function list(rows: Row[], indexed = false) {
  const name = crypto.randomUUID(), parts: string[] = [], hashes: string[] = [];
  const lines = rows.map(row => JSON.stringify(row) + "\n");
  if (indexed) for (const [i,line] of lines.entries()) {
    parts.push(name + "." + i);
    await writeFile(file(parts[i]),line);
    hashes.push(await sha256Text(line));
  }
  const text = indexed ? hashes.join("\n") : lines.join("");
  await writeFile(file(name),text);
  await writeFile(file(name+".pin"),await sha256Text(text));
  return [name+".pin",name,...(indexed ? ["--batches",...parts] : [])];
}

async function args(path: string, req: Row[], receipts: Row[] = [], indexed = false) {
  const [pin, manifest, ...parts] = await list(req,indexed);
  return ["--cancellations",path,pin,manifest,"t",owner,...parts,
    ...(receipts.length ? ["--settled",...await list(receipts,indexed)] : [])];
}

async function review(...fields: string[]) {
  const result = await check(...fields).catch(e => e);
  expect(result.code).toBe(1);
  const report = JSON.parse(result.stdout);
  expect(report.requiresReview).toBe(true);
  return report;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(),"odap-request-snapshot-"));
  check = await buildDetachedVerifier(dir,"check-settled-snapshot");
  const path = file("live.db");
  initializePostgresLocalFixture(path);
  const store = openPostgresSqliteControl(path);
  const access = { db: store.db, tenantId: "t", principalId: owner };
  const backup = (name: string) => {
    const db = new DatabaseSync(path);
    try { db.prepare("VACUUM INTO ?").run(file(name)); }
    finally { db.close(); }
  };
  try {
    const fixture = await installedDelegationFixture(store.db);
    await fixture.sql("UPDATE control_budgets SET limit_units=4000 WHERE tenant_id='t'");
    const observations: (() => Promise<unknown>)[] = [];
    async function settle(i: number, intentId: string) {
      await reconcileDelegatedBill(access,audience,intentId,async key => ({ ...key, status:"final",
        unit:"micro-USD", reference:"fixture:bill:"+i, amount:i === 0 ? 0 : 7 }));
      const receipt = await exportSettledEvidence(access,intentId,audience);
      if (!receipt) throw new Error("Missing receipt");
      sql[i] = [intentId,receipt.digest,audience];
    }
    for (let i=0; i<4; i++) {
      const { intentId } = i ? await admitNext(fixture,i) : await fixture.seedAdmittedDelegation();
      await prepareDelegatedJob(access,audience,intentId);
      await handoffDelegatedRead(access,intentId,{audience,principalId:"google:reader",agentId:"reporter"},
        {target:"orders",metricId:"revenue",parameters:{year:2026}},async body => {
          const {jobReference,configuration} = JSON.parse(body);
          observations.push(() => observeDelegatedClaim(access,audience,intentId,async () => Response.json({
            jobReference, configuration:{jobType:"QUERY",labels:configuration.labels,
              query:{maximumBytesBilled:configuration.query.maximumBytesBilled}},
            status:{state:"DONE",...(i===0 && {errorResult:{reason:"stopped"}})}
          })));
        });
      if (i !== 3) {
        await requestDelegatedCancellation(access,audience,intentId);
        const request = await exportCancellationEvidence(access,audience,intentId);
        if (!request) throw new Error("Missing request");
        requests.push([intentId,request.digest,audience]);
      }
      if (!i) backup("first.db");
      if (i !== 2) await observations[i]();
      if (i === 0 || i === 3) await settle(i,intentId);
    }
    backup("mixed.db");
    await settle(1,requests[1][0]);
    await observations[2]();
    await settle(2,requests[2][0]);
    backup("all.db");
  } finally { store.close(); }
},60000);

afterAll(async () => { if (dir) await rm(dir,{recursive:true,force:true}); });

it("distinguishes pending results and bills in one unchanged snapshot", async () => {
  const inputs = await args("mixed.db",[requests[2],requests[0],requests[1]],[sql[3],sql[0]],true);
  const before = await readFile(file("mixed.db")), names = await readdir(dir);
  const result = await check(...inputs);
  expect(result.stdout).not.toMatch(/google:|test-gateway|\.db|fixture:|intentId|jobId|requestedBy|MicroUsd/);
  expect(JSON.parse(result.stdout)).toMatchObject({requiresReview:false,issuerAuthenticated:false,
    archiveCompletenessVerified:false,executionAuthorized:false,cancellationConfirmed:false,
    requests:{listed:3,matched:3},settlements:{listed:2,matched:2},
    coverage:{recordedRequests:3,unlistedRequests:0,unlistedSettlements:0,excludedDirect:0,
      settledLines:[2],pendingOutcomeLines:[1],pendingBillingLines:[3],omittedSettlementLines:[]}});
  expect(await review(...inputs,"--require-settled")).toMatchObject({requireSettled:true,
    coverage:{pendingOutcomeLines:[1],pendingBillingLines:[3]}});
  expect(await readFile(file("mixed.db"))).toEqual(before);
  expect(await readdir(dir)).toEqual(names);
});

it("supports a pending first request before any SQL inventory exists",async () => {
  const inputs = await args("first.db",[requests[0]]);
  expect(JSON.parse((await check(...inputs)).stdout)).toMatchObject({settlements:{listed:0,matched:0},
    coverage:{pendingOutcomeLines:[1],pendingBillingLines:[],unlistedSettlements:0}});
  await review(...inputs,"--require-settled");
});

it("accepts complete reordered histories with a zero bill and unrelated settlement",async () => {
  const inputs = await args("all.db",requests,[...sql].reverse());
  const report = JSON.parse((await check(...inputs,"--require-settled")).stdout);
  expect(report).toMatchObject({requiresReview:false,coverage:{settledLines:[1,2,3],pendingBillingLines:[],
    pendingOutcomeLines:[],unlistedSettlements:0,unlistedRequests:0}});
});

it("flags both missing requests and omitted paid or zero receipts without labelling them pending",async () => {
  const report = await review(...await args("all.db",[requests[1],requests[0]],[sql[2],sql[3]]));
  expect(report.coverage).toMatchObject({unlistedRequests:1,unlistedSettlements:2,omittedSettlementLines:[1,2],
    settledLines:[],pendingOutcomeLines:[],pendingBillingLines:[]});
  const none = await review(...await args("all.db",requests));
  expect(none.coverage).toMatchObject({unlistedSettlements:4,omittedSettlementLines:[1,2,3]});
});

it("detects an unlisted unrelated SQL bill even when every request has a receipt",async () => {
  const report = await review(...await args("all.db",requests,sql.slice(0,3)));
  expect(report.coverage).toMatchObject({settledLines:[1,2,3],unlistedSettlements:1,omittedSettlementLines:[]});
});

it.each(["request","SQL"])("withholds snapshot coverage on a %s pin mismatch",async kind => {
  const req = requests.slice(), records = sql.slice();
  if (kind==="request") req[2]=[req[2][0],req[0][1],audience];
  else records[1]=[records[1][0],records[1][1],"different"];
  const report = await review(...await args("all.db",req,records,true));
  expect(report).not.toHaveProperty("coverage");
  expect(report.requests.mismatchLines).toEqual(kind==="request"?[3]:[]);
  expect(report.settlements.mismatchLines).toEqual(kind==="SQL"?[2]:[]);
});

it("does not count legacy delegated requests as direct or verified",async () => {
  await copyFile(file("mixed.db"),file("legacy.db"));
  const db = new DatabaseSync(file("legacy.db"));
  try {
    db.exec("DROP TRIGGER cancellation_request_no_update");
    db.prepare("UPDATE bigquery_cancellation_requests SET delegation_audience=NULL,claim_body_digest=NULL WHERE intent_id=?")
      .run(requests[2][0]);
  } finally { db.close(); }
  const report = await review(...await args("legacy.db",requests.slice(0,2),[sql[0],sql[3]]));
  expect(report.coverage).toMatchObject({excludedDirect:0,unlistedRequests:1,unattributedDelegated:1});
});

it("rejects missing scope and stale batch contents without partial results",async () => {
  const inputs = await args("all.db",requests,sql,true);
  for (const value of ["google:reader","absent"]) {
    await expect(check(...inputs.map(v => v===owner ? value : v))).rejects.toMatchObject(invalid);
  }
  await expect(check(...inputs.map(v => v==="t"?"peer":v))).rejects.toMatchObject(invalid);
  await writeFile(file(inputs[7]),"stale");
  await expect(check(...inputs)).rejects.toMatchObject(invalid);
});

it("rejects a terminal observation predating the request even without a bill",async () => {
  await copyFile(file("mixed.db"),file("clock.db"));
  const db = new DatabaseSync(file("clock.db"));
  try {
    db.exec("DROP TRIGGER terminal_observation_no_update");
    db.prepare("UPDATE bigquery_terminal_observations SET observed_at='2001-01-01T00:00:00.000Z' WHERE intent_id=?")
      .run(requests[1][0]);
  } finally { db.close(); }
  await expect(check(...await args("clock.db",requests,[sql[3],sql[0]]))).rejects.toMatchObject(invalid);
});

it("does not classify an orphan final receipt as pending billing",async () => {
  await copyFile(file("all.db"),file("partial.db"));
  const db = new DatabaseSync(file("partial.db"));
  try {
    db.exec("PRAGMA foreign_keys=OFF; DROP TRIGGER settlement_no_delete; DROP TRIGGER bigquery_bill_no_delete");
    db.prepare("DELETE FROM cost_settlements WHERE intent_id=?").run(requests[1][0]);
    db.prepare("DELETE FROM bigquery_billing_evidence WHERE intent_id=?").run(requests[1][0]);
  } finally { db.close(); }
  await expect(check(...await args("partial.db",requests,[sql[0],sql[2],sql[3]]))).rejects.toMatchObject(invalid);
});

it("rejects an unscoped request or a stale SQL batch independently",async () => {
  const direct: Row = [requests[0][0],requests[0][1],null];
  await expect(check(...await args("first.db",[direct]))).rejects.toMatchObject(invalid);
  const inputs = await args("all.db",requests,sql,true);
  await writeFile(file(inputs[inputs.length-1]),"stale");
  await expect(check(...inputs)).rejects.toMatchObject(invalid);
});

it("requires both recovery views on the standalone copy",async () => {
  await copyFile(file("first.db"),file("incomplete.db"));
  const db = new DatabaseSync(file("incomplete.db"));
  try { db.exec("DROP VIEW delegated_prepared_caps"); } finally { db.close(); }
  await expect(check(...await args("incomplete.db",[requests[0]]))).rejects.toMatchObject(invalid);
});

it("rejects ambiguous snapshot cancellation arguments",async () => {
  const inputs = await args("mixed.db",requests);
  for (const tail of [["--settled"],["--coverage"],["--require-settled","--require-settled"],
    ["--settled","a","b","--settled","a","b"],["--batches"],["--settled","a","b","--earlier-batches","part"]]) {
    await expect(check(...inputs,...tail)).rejects.toMatchObject({code:2,stdout:"",stderr:expect.stringContaining("Usage:")});
  }
});
