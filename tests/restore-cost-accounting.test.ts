import { execFile } from "node:child_process";
import { copyFile, link, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reserveAuxiliaryCost, settleAuxiliaryCost } from "../lib/auxiliary-costs";
import { exportAuxiliaryCostEvidence } from "../lib/auxiliary-cost-evidence-export";
import { settleIntentCost } from "../lib/cost-settlement";
import { prepareIntentJob } from "../lib/bigquery-job-storage";
import { intentJobIdentity } from "../lib/bigquery-job-identity";
import { reconcileBigQueryBill } from "../lib/bigquery-billing";
import { bill, receipt, reservation } from "./fixtures/auxiliary-cost-cases";
import { jobDatabase, jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";

const exec = promisify(execFile);
const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
let dir: string;
const file = (name: string) => join(dir,name + ".sqlite");
const access = (name: string) => ({db:jobTransactionalDatabase(() => file(name)),tenantId:"t",principalId:"owner"});
const sql = (name: string, query: string) => jobSqlite(file(name),"run",query);
async function compare(restored: string, reference: string, code = 0, tenant = "t") {
  const args = ["-B","scripts/check-restore-costs.py","--restored",file(restored),"--reference",file(reference),"--tenant",tenant];
  const result = await exec(python,args).then(r => ({...r,code:0}),
    (e: {code:number;stdout:string;stderr:string}) => e);
  expect(result.code).toBe(code);
  if (code === 2) {
    expect(result.stdout).toBe("");
    expect(result.stderr.replace(/\r\n/g,"\n")).toBe("No comparison: unusable standalone snapshots, tenant or accounting bindings.\n");
    return null;
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout);
}
async function coverage(name: string, code = 0, tenant = "t", flags: string[] = []) {
  const args = ["-B","scripts/check-restore-costs.py","--metrics-snapshot",file(name),"--tenant",tenant,...flags];
  const result = await exec(python,args).then(r => ({...r,code:0}),
    (e: {code:number;stdout:string;stderr:string}) => e);
  expect(result.code).toBe(code);
  if (code === 2) {
    expect(result.stdout).toBe("");
    return;
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout);
}
async function changed(name: string, queries: string[], source = "final") {
  await copyFile(file(source),file(name));
  for (const query of queries) await sql(name,query);
}
async function corrupted(name: string, queries: string[], source = "final") {
  await copyFile(file(source),file(name));
  await exec(python,["-B","-c",`import json,sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute('PRAGMA ignore_check_constraints=ON')
    for query in json.loads(sys.argv[2]):
        db.execute(query)
`,file(name),JSON.stringify(queries)]);
}

describe("detached SQL and auxiliary cost restore comparison",() => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(),"odap-cost-restore-"));
    await jobSqlite(file("live"),"setup");
    await sql("live","INSERT INTO control_tenants VALUES('peer','Peer')");
    await sql("live","INSERT INTO control_budgets VALUES('peer','b',100,0,17,0)");
    const save = (phase: string) => jobSqlite(file("live"),"run","VACUUM INTO ?",[file(phase)]);
    await save("sql-hold");
    await reserveAuxiliaryCost(access("live"),reservation);
    await reserveAuxiliaryCost(access("live"),{...reservation,id:"tool-1",kind:"tool",operationRef:"fixture:tool",upperBoundMicroUsd:20});
    await save("pending");
    await settleIntentCost(access("live"),receipt,10);
    await save("sql-settled");
    await settleAuxiliaryCost(access("live"),reservation.id,bill);
    await save("model-settled");
    await settleAuxiliaryCost(access("live"),"tool-1",{...bill,operationRef:"fixture:tool",reference:"fixture:tool-bill",actualMicroUsd:150});
    await save("final");
  },30_000);
  afterAll(async () => {if (dir) await rm(dir,{recursive:true,force:true});});

  it.each([
    ["sql-hold","20","0","0",0], ["pending","20","50","0",2],
    ["sql-settled","0","50","10",2], ["model-settled","0","20","22",1],
    ["final","0","0","172",0]
  ])("recovers %s without changing snapshot bytes or inventing final costs",async (phase,sqlHold,auxHold,actual,pending) => {
    const name = phase + "-restored";
    await copyFile(file(phase as string),file(name));
    const paths = [file(phase as string),file(name)];
    const before = await Promise.all(paths.map(p => readFile(p)));
    const directory = await readdir(dir);
    const report = await compare(name,phase as string);
    expect(report).toMatchObject({costComparison:"equal",countersConsistent:true,
      scope:"recorded-tenant-accounting-only",issuerAuthenticated:false,completeWorkflowCost:false,
      retryAuthorized:false,servingAuthorized:false,restored:{inconsistentBudgets:0,
        pendingSqlMicroUsd:sqlHold,pendingAuxiliaryMicroUsd:auxHold,recordedActualMicroUsd:actual,pendingAuxiliaryComponents:pending}});
    expect(report.restored).toEqual(report.reference);
    const exported = async (path: string) => exportAuxiliaryCostEvidence({
      db:jobDatabase(() => path,"readonly"),tenantId:"t",principalId:"owner"},"i");
    expect(await exported(paths[0])).toEqual(await exported(paths[1]));
    for (let i=0;i<paths.length;i++) expect((await readFile(paths[i])).equals(before[i])).toBe(true);
    expect(await readdir(dir)).toEqual(directory);
  });

  it("detects lost auxiliary holds even when each snapshot has consistent counters",async () => {
    expect(await compare("sql-hold","pending",1)).toMatchObject({countersConsistent:true,
      differences:{auxiliary_cost_reservations:{referenceOnly:2,restoredOnly:0,changed:0},
        control_budgets:{changed:1},auxiliary_audit:{referenceOnly:2}},
      restored:{pendingAuxiliaryMicroUsd:"0"},reference:{pendingAuxiliaryMicroUsd:"50"}});
    expect(await compare("pending","sql-hold",1)).toMatchObject({differences:{auxiliary_cost_reservations:{restoredOnly:2,referenceOnly:0}}});
  });
  it("detects late SQL and component bills without authorizing any retry",async () => {
    expect(await compare("pending","sql-settled",1)).toMatchObject({differences:{cost_settlements:{referenceOnly:1}},
      restored:{pendingSqlIntents:1},reference:{pendingSqlIntents:0},retryAuthorized:false});
    expect(await compare("model-settled","final",1)).toMatchObject({differences:{auxiliary_cost_settlements:{referenceOnly:1}},
      restored:{pendingAuxiliaryMicroUsd:"20"},reference:{auxiliaryActualMicroUsd:"162"}});
  });
  it("preserves the historical overrun split rather than recalculating it from free capacity",async () => {
    await changed("historical-overrun",["UPDATE control_budgets SET spent_units=80,overrun_units=92 WHERE tenant_id='t'"]);
    await copyFile(file("historical-overrun"),file("historical-overrun-copy"));
    expect(await compare("historical-overrun","historical-overrun-copy")).toMatchObject({countersConsistent:true,
      restored:{recordedActualMicroUsd:"172"}});
  });
  it("does not hide changed operation attribution behind unchanged totals",async () => {
    await changed("changed-digest",["DROP TRIGGER auxiliary_reservation_no_update",
      `UPDATE auxiliary_cost_reservations SET operation_digest='sha256:${"b".repeat(64)}' WHERE id='model-1'`]);
    expect(await compare("changed-digest","final",1)).toMatchObject({countersConsistent:true,
      differences:{auxiliary_cost_reservations:{changed:1,referenceOnly:0,restoredOnly:0}}});
  });
  it.each([
    ["reserved", "UPDATE control_budgets SET reserved_units=19 WHERE tenant_id='t'", "pending"],
    ["spent", "UPDATE control_budgets SET spent_units=99 WHERE tenant_id='t'", "final"],
    ["overrun", "UPDATE control_budgets SET overrun_units=71 WHERE tenant_id='t'", "final"]
  ])("fails equal snapshots with unexplained %s counters",async (kind,query,source) => {
    const name = "counter-" + kind;
    await changed(name,[query],source);
    await copyFile(file(name),file(name + "-copy"));
    expect(await compare(name,name + "-copy",1)).toMatchObject({costComparison:"equal",countersConsistent:false,
      restored:{inconsistentBudgets:1},reference:{inconsistentBudgets:1},servingAuthorized:false});
  });
  it("limits comparison to the exact tenant without case folding or SQL interpolation",async () => {
    await changed("peer-changed",["UPDATE control_budgets SET spent_units=42 WHERE tenant_id='peer'"]);
    expect(await compare("final","peer-changed")).toMatchObject({costComparison:"equal",countersConsistent:true});
    for (const tenant of ["T","missing","t' OR 1=1 --"," "]) await compare("final","peer-changed",2,tenant);
    expect(await compare("final","peer-changed",1,"peer")).toMatchObject({countersConsistent:false,
      restored:{sqlIntents:0,inconsistentBudgets:1}});
  });
  it("ages pending cost holds from each reservation at the snapshot boundary", async () => {
    const flags = ["--as-of","2090-01-02T00:00:00.000Z","--stale-after-hours","24"];
    await changed("timed", [
      "DROP TRIGGER intent_no_update",
      "UPDATE execution_intents SET created_at='2089-12-31T00:00:00.000Z'",
      "DROP TRIGGER auxiliary_reservation_no_update",
      "UPDATE auxiliary_cost_reservations SET recorded_at=CASE kind WHEN 'model' THEN '2090-01-01T00:00:00.000Z' ELSE '2090-01-01T00:00:00.001Z' END",
      "DROP TRIGGER control_event_no_update",
      "UPDATE control_object_events SET recorded_at=(SELECT recorded_at FROM auxiliary_cost_reservations WHERE id=object_id) WHERE object_kind='auxiliary_cost_reserved'"
    ], "pending");
    const before = await readFile(file("timed"));
    expect((await coverage("timed",0,"t",flags)).backlog).toEqual({
      asOf: flags[1], staleAfterHours: 24, staleIntents: 1,
      sql: { oldestMs: 172800000, stale: 1, staleMicroUsd: "20" },
      model: { oldestMs: 86400000, stale: 1, staleMicroUsd: "30" },
      tool: { oldestMs: 86399999, stale: 0, staleMicroUsd: "0" }
    });
    expect((await readFile(file("timed"))).equals(before)).toBe(true);
    const empty = { oldestMs: null, stale: 0, staleMicroUsd: "0" };
    await coverage("model-settled",2,"t",flags); // The shared fixture uses a literal "now".
    for (const phase of ["model-settled","final"]) {
      await changed("dated-" + phase, ["DROP TRIGGER intent_no_update",
        "UPDATE execution_intents SET created_at='2001-01-01T00:00:00.000Z'"], phase);
    }
    expect((await coverage("dated-model-settled",0,"t",flags)).backlog).toMatchObject({
      sql: empty, model: empty, tool: { stale: 1, staleMicroUsd: "20" }, staleIntents: 1
    });
    expect((await coverage("dated-final",0,"t",flags)).backlog).toMatchObject({
      sql: empty, model: empty, tool: empty, staleIntents: 0
    });
    await coverage("timed",2,"t",flags.slice(0,2));
    await coverage("timed",2,"t",[...flags.slice(0,3),"0"]);
    await coverage("timed",2,"t",["--as-of","2090-01-01T00:00:00.000Z",...flags.slice(2)]);
    await coverage("dated-final",2,"t",["--as-of","2002-01-01T00:00:00.000Z",...flags.slice(2)]);
    await changed("early-bill",["DROP TRIGGER settlement_no_update",
      "UPDATE cost_settlements SET recorded_at='2000-01-01T00:00:00.000Z'"], "dated-final");
    await coverage("early-bill",2,"t",flags);
  }, 30000);

  it("partitions pending SQL holds by BigQuery lifecycle without treating a cancel request as an outcome", async () => {
    await copyFile(file("sql-hold"),file("backlog-job"));
    const flags = ["--bigquery-backlog"];
    const owner = access("backlog-job");
    async function check(stage: string | null) {
      const report = await coverage("backlog-job",0,"t",flags);
      for (const [name, value] of Object.entries(report.bigQueryBacklog)) {
        expect(value).toEqual(name === stage ? {intents:1,heldMicroUsd:"20"} : {intents:0,heldMicroUsd:"0"});
      }
      if (stage) expect(report.bigQueryBacklog[stage].intents).toBe(1);
      expect(JSON.stringify(report)).not.toMatch(/demo-project|odap_|fixture:/);
    }
    await check("noJobBinding");
    const { identity: { jobReference } } = await prepareIntentJob(owner,"i",
      {BIGQUERY_PROJECT_ID:"demo-project",BIGQUERY_LOCATION:"US"});
    await check("prepared");
    await sql("backlog-job","INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t','i','owner',1024)");
    await check("awaitingOutcome");
    await sql("backlog-job","INSERT INTO bigquery_cancellation_requests(tenant_id,intent_id,job_id,requested_by) SELECT tenant_id,intent_id,job_id,'owner' FROM bigquery_job_bindings");
    await check("cancelRequested");
    for (const outcome of ["failed","cancelled"]) {
      const name = "backlog-" + outcome;
      await changed(name,[`INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,observed_by,has_bytes) VALUES('t','i','${outcome}','owner',0)`],"backlog-job");
      const groups = (await coverage(name,0,"t",flags)).bigQueryBacklog;
      expect(groups[outcome+"AwaitingBill"]).toEqual({intents:1,heldMicroUsd:"20"});
      expect(groups.cancelRequested.intents).toBe(0);
    }
    await changed("wrong-cancel",["DROP TRIGGER cancellation_request_no_update",
      "UPDATE bigquery_cancellation_requests SET job_id='other'"],"backlog-job");
    await coverage("wrong-cancel",2,"t",flags);
    await sql("backlog-job","INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,observed_by,has_bytes) VALUES('t','i','succeeded','owner',0)");
    await check("succeededAwaitingBill");
    await sql("backlog-job","INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,observed_by,has_bytes,billed_bytes) VALUES('t','i','succeeded','owner',1,0)");
    await check("succeededAwaitingBill");
    await reconcileBigQueryBill(owner,"i",async () => ({tenantId:"t",jobReference,
      reference:"fixture:free",status:"final",unit:"micro-USD",amount:0}));
    await check(null);
  }, 30000);

  it("compares BigQuery terminal witnesses before billing and checks the final outcome", async () => {
    await copyFile(file("sql-hold"),file("terminal"));
    const owner = access("terminal");
    const { identity: { jobReference } } = await prepareIntentJob(owner,"i",
      {BIGQUERY_PROJECT_ID:"demo-project",BIGQUERY_LOCATION:"US"});
    await sql("terminal","INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t','i','owner',1024)");
    await copyFile(file("terminal"),file("before-terminal"));
    const observe = "INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,observed_by,has_bytes,billed_bytes) VALUES('t','i','cancelled','owner',";
    await sql("terminal",observe+"0,NULL)");
    const first = await compare("before-terminal","terminal",1);
    expect(first.differences.bigquery_terminal_observations.referenceOnly).toBe(1);
    expect(first.restored).toEqual(first.reference);
    await copyFile(file("terminal"),file("unknown-bytes"));
    await sql("terminal",observe+"1,0)");
    expect((await compare("unknown-bytes","terminal",1)).differences.bigquery_terminal_observations)
      .toEqual({referenceOnly:1,restoredOnly:0,changed:0});
    const drop = "DROP TRIGGER terminal_observation_no_update";
    await changed("byte-drift",[drop,"UPDATE bigquery_terminal_observations SET billed_bytes=1 WHERE has_bytes=1"],"terminal");
    expect((await compare("byte-drift","terminal",1)).differences.bigquery_terminal_observations.changed).toBe(1);
    await changed("conflicting",[drop,"UPDATE bigquery_terminal_observations SET outcome='failed' WHERE has_bytes=1"],"terminal");
    await compare("conflicting","terminal",2);
    await corrupted("invalid-presence",[drop,"UPDATE bigquery_terminal_observations SET billed_bytes=NULL WHERE has_bytes=1"],"terminal");
    await compare("invalid-presence","terminal",2);
    await changed("incorrect-delegation",[drop,"UPDATE bigquery_terminal_observations SET delegation_audience='other'"],"terminal");
    await compare("incorrect-delegation","terminal",2);
    await reconcileBigQueryBill(owner,"i",async () => ({tenantId:"t",jobReference,
      reference:"fixture:cancelled",status:"final",unit:"micro-USD",amount:0}));
    await changed("outcome-drift",[drop,"UPDATE bigquery_terminal_observations SET outcome='failed'"],"terminal");
    await compare("outcome-drift","terminal",2);
    await changed("no-witness",["DROP TRIGGER terminal_observation_no_delete","DELETE FROM bigquery_terminal_observations"],"terminal");
    await compare("no-witness","terminal",2);
  }, 30000);

  it("detects lost or changed BigQuery evidence even when SQL totals match", async () => {
    await copyFile(file("sql-hold"),file("billed"));
    const owner = access("billed");
    const { identity: { jobReference } } = await prepareIntentJob(owner,"i",
      {BIGQUERY_PROJECT_ID:"demo-project",BIGQUERY_LOCATION:"US"});
    await sql("billed","INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t','i','owner',1024)");
    await sql("billed","INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,has_bytes,billed_bytes,observed_by) VALUES('t','i','succeeded',1,700,'owner')");
    await reconcileBigQueryBill(owner,"i",async () => ({tenantId:"t",jobReference,
      reference:"fixture:bill-1",status:"final",unit:"micro-USD",amount:7}));
    await changed("renamed",["DROP TRIGGER bigquery_bill_no_update",
      "UPDATE bigquery_billing_evidence SET evidence_ref='fixture:bill-2'"],"billed");
    const report = await compare("renamed","billed",1);
    expect(report.differences.bigquery_billing_evidence.changed).toBe(1);
    expect(report.restored).toEqual(report.reference);
    expect(JSON.stringify(report)).not.toMatch(/fixture:|demo-project|odap_/);
    expect(await compare("renamed","billed",1,"peer")).toMatchObject({
      costComparison:"equal",countersConsistent:false});
    await changed("partial-attribution",["DROP TRIGGER bigquery_bill_no_update",
      "UPDATE bigquery_billing_evidence SET attributed_project='demo-project'"],"billed");
    await compare("partial-attribution","billed",2);
    await changed("missing-bill",["DROP TRIGGER bigquery_bill_no_delete",
      "DELETE FROM bigquery_billing_evidence"],"billed");
    expect((await compare("missing-bill","billed",1)).differences.bigquery_billing_evidence.referenceOnly).toBe(1);
    await changed("wrong-tag",["DROP TRIGGER bigquery_binding_no_update",
      "UPDATE bigquery_job_bindings SET action_tag=lower(hex(zeroblob(24)))"],"billed");
    await compare("wrong-tag","billed",2);
    await changed("wrong-actor",["DROP TRIGGER bigquery_bill_no_update",
      "UPDATE bigquery_billing_evidence SET actor='other'"],"billed");
    await compare("wrong-actor","billed",2);
  }, 30000);

  describe("receipt-backed BigQuery usage", () => {
    const start = "2023-12-31T23:59:59.998Z", sunday = "2023-12-31T23:59:59.999Z";
    const monday = "2024-01-01T00:00:00.000Z";
    const flags = ["--bigquery-usage"];
    const usage = async (name: string) => (await coverage(name,0,"t",flags)).bigQueryUsage;
    const editReceipt = "DROP TRIGGER receipt_immutable_update", event = "DROP TRIGGER control_event_no_update";
    beforeAll(async () => {
      const name = "usage";
      await changed(name,["DROP TRIGGER intent_no_update",`UPDATE execution_intents SET created_at='${start}'`],"sql-hold");
      const { action_digest: actionDigest } = await jobSqlite(file(name),"readonly-first","SELECT action_digest FROM execution_intents");
      const db = access(name).db;
      const save = (label: string) => copyFile(file(name),file(label));
      async function bind(intentId: string, principal = "user") {
        const { jobReference: { jobId }, labels } = await intentJobIdentity({
          tenantId:"t",intentId,actionDigest,projectId:"demo-project",location:"US"
        });
        const statements = intentId === "i" ? [] : [
          db.prepare(`INSERT INTO approval_contracts(tenant_id,id,release_id,payload,created_by)
            SELECT tenant_id,?,release_id,json_set(payload,'$.id',?,'$.reservationId',?,'$.principalId',?),created_by
            FROM approval_contracts WHERE id='c'`).bind("c"+intentId,"c"+intentId,"s"+intentId,principal),
          db.prepare(`INSERT INTO execution_intents VALUES('t',?,?,'b',?,?,?,20,?)`)
            .bind(intentId,"c"+intentId,"s"+intentId,principal,actionDigest,start)
        ];
        statements.push(db.prepare(`INSERT INTO bigquery_job_bindings
          (tenant_id,intent_id,project_id,location,job_id,action_tag,receipt_id,prepared_by,created_at)
          VALUES('t',?,'demo-project','US',?,?,?,'owner',?)`).bind(intentId,jobId,labels.odap_action,"pending_"+jobId,start));
        await db.batch!(statements);
      }
      const claim = (id: string) => db.prepare(`INSERT INTO dispatch_claims
        (tenant_id,intent_id,claimed_by,maximum_bytes_billed,claimed_at) VALUES('t',?,'owner',1024,?)`).bind(id,start);
      const observe = (id: string, outcome: string, at: string) => db.prepare(`INSERT INTO bigquery_terminal_observations
        (tenant_id,intent_id,outcome,observed_by,has_bytes,observed_at) VALUES('t',?,?,'owner',0,?)`).bind(id,outcome,at);
      const settle = (id: string) => db.prepare(`INSERT INTO bigquery_billing_evidence
        (tenant_id,intent_id,receipt_id,evidence_ref,actual_micro_usd,actor)
        SELECT tenant_id,intent_id,'final_'||job_id,'fixture:'||intent_id,0,'owner'
        FROM bigquery_job_bindings WHERE intent_id=?`).bind(id);
      await save("usage-intent");
      await bind("i");
      await save("usage-prepared");
      await claim("i").run();
      await save("usage-claimed");
      await observe("i","succeeded",sunday).run();
      await save("usage-unbilled");
      await sql(name,`INSERT INTO bigquery_terminal_observations
        (tenant_id,intent_id,outcome,observed_by,has_bytes,billed_bytes,observed_at)
        VALUES('t','i','succeeded','owner',1,0,'${monday}')`);
      await save("usage-enriched");
      await settle("i").run();
      await save("usage-one");
      for (const [id,principal,outcome,at] of [
        ["second","user","succeeded",monday], ["third","owner","succeeded","2024-01-15T00:00:00.000Z"],
        ["error","user","failed","2024-01-22T00:00:00.000Z"], ["stop","owner","cancelled","2024-01-29T00:00:00.000Z"]
      ]) {
        await bind(id,principal);
        await db.batch!([claim(id),observe(id,outcome,at),settle(id)]);
      }
    },30000);

    it("counts first observed success once across a UTC year boundary, independent of billing and byte enrichment", async () => {
      const before = await readFile(file("usage"));
      expect(await usage("usage-one")).toMatchObject({boundJobs:1,activeWeeks:1,firstSuccessMs:1,byStage:{succeeded:1}});
      const report = await usage("usage");
      expect(report).toEqual({boundJobs:5,unboundIntents:0,firstSuccessMs:1,activeWeeks:3,successfulRequesters:2,
        repeatWeeklyRequesters:1,consecutiveWeeklyRequesters:1,longestRequesterStreakWeeks:2,
        byStage:{unclaimed:0,awaitingOutcome:0,terminalWithoutBill:0,unlinkedSettlement:0,succeeded:3,failed:1,cancelled:1},
        providerVerified:false,pilotAcceptance:false});
      expect(JSON.stringify(report)).not.toMatch(/fixture:|demo-project|odap_|owner|user|202[34]-/);
      expect((await readFile(file("usage"))).equals(before)).toBe(true);
    });
    it("separates unbound intents and empty tenants from prepared, submitted-unknown and unbilled jobs", async () => {
      expect(await usage("sql-hold")).toMatchObject({boundJobs:0,unboundIntents:1,firstSuccessMs:null});
      expect((await coverage("usage",1,"peer",flags)).bigQueryUsage).toMatchObject({
        boundJobs:0,unboundIntents:0,activeWeeks:0,firstSuccessMs:null});
      for (const [name,stage] of [["prepared","unclaimed"],["claimed","awaitingOutcome"],["unbilled","terminalWithoutBill"]])
        expect(await usage("usage-"+name)).toMatchObject({byStage:{[stage]:1},activeWeeks:0,firstSuccessMs:null});
      await corrupted("usage-no-bill",["DROP TRIGGER bigquery_bill_no_delete","DELETE FROM bigquery_billing_evidence"],"usage-one");
      expect(await usage("usage-no-bill")).toMatchObject({byStage:{unlinkedSettlement:1},firstSuccessMs:null});
    });
    const timingAt = (at: string) => [...flags,"--bigquery-receipt-timing","--as-of",at,"--stale-after-hours","1"];
    const timingFlags = timingAt("2024-01-29T00:00:08.000Z");
    it("matches trigger-generated receipt clocks at the exact settlement boundary", async () => {
      const name = "trigger-clocks";
      await copyFile(file("usage-intent"),file(name));
      const owner = access(name);
      const { identity: { jobReference } } = await prepareIntentJob(owner,"i",
        {BIGQUERY_PROJECT_ID:"demo-project",BIGQUERY_LOCATION:"US"});
      await sql(name,"INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t','i','owner',1024)");
      await sql(name,`INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,has_bytes,billed_bytes,observed_by)
        VALUES('t','i','succeeded',1,700,'owner')`);
      await reconcileBigQueryBill(owner,"i",async () => ({tenantId:"t",jobReference,
        reference:"fixture:timing",status:"final",unit:"micro-USD",amount:7}));
      const {observed,created,settled} = await jobSqlite(file(name),"readonly-first",
        `SELECT o.observed_at AS observed,r.created_at AS created,s.recorded_at AS settled
         FROM cost_settlements s JOIN bigquery_terminal_observations o USING(tenant_id,intent_id)
         JOIN evidence_receipts r ON r.tenant_id=s.tenant_id AND r.id=s.receipt_id`);
      const result = await coverage(name,0,"t",timingAt(settled));
      const delay = Date.parse(created)-Date.parse(observed);
      expect(result.bigQueryUsage.receiptTiming.finalized).toEqual({
        samples:1,p50Ms:delay,p95Ms:delay,maxMs:delay,above5000Ms:Number(delay>5000)
      });
      await coverage(name,2,"t",timingAt(new Date(Date.parse(settled)-1).toISOString()));
    });

    // Put the trigger-generated receipt and settlement clocks on the fixture's historical timeline.
    const clocks = [
      editReceipt, event, "DROP TRIGGER bigquery_bill_no_update", "DROP TRIGGER settlement_no_update",
      `UPDATE bigquery_billing_evidence SET recorded_at=(SELECT min(observed_at) FROM bigquery_terminal_observations
        WHERE intent_id=bigquery_billing_evidence.intent_id)`,
      `UPDATE evidence_receipts SET payload=json_set(payload,'$.recordedAt',
        (SELECT recorded_at FROM bigquery_billing_evidence WHERE receipt_id=evidence_receipts.id))
        WHERE id GLOB 'final_*'`,
      `UPDATE evidence_receipts SET created_at=CASE WHEN id GLOB 'pending_*' THEN '${start}'
        ELSE CASE json_extract(payload,'$.intentId')
          WHEN 'i' THEN '2024-01-01T00:00:05.000Z' WHEN 'second' THEN '${monday}'
          WHEN 'third' THEN '2024-01-15T00:00:05.000Z' WHEN 'error' THEN '2024-01-22T00:00:07.000Z'
          WHEN 'stop' THEN '2024-01-29T00:00:04.000Z' END END`,
      `UPDATE cost_settlements SET recorded_at='2024-01-29T00:00:08.000Z'`
    ];
    const syncAudit = `UPDATE control_object_events SET recorded_at=
      (SELECT created_at FROM evidence_receipts WHERE id=object_id) WHERE object_kind='receipt'`;
    it("measures final receipt creation from first terminal observation across outcomes", async () => {
      await corrupted("timed",[...clocks,syncAudit],"usage");
      const before = await readFile(file("timed"));
      const report = (await coverage("timed",0,"t",timingFlags)).bigQueryUsage.receiptTiming;
      expect(report).toEqual({
        scope:"first-terminal-observation-to-final-receipt-creation",
        finalized:{samples:5,p50Ms:5000,p95Ms:7000,maxMs:7000,above5000Ms:2},
        byOutcome:{
          succeeded:{samples:3,p50Ms:5000,p95Ms:5001,maxMs:5001,above5000Ms:1},
          failed:{samples:1,p50Ms:7000,p95Ms:7000,maxMs:7000,above5000Ms:1},
          cancelled:{samples:1,p50Ms:4000,p95Ms:4000,maxMs:4000,above5000Ms:0}
        },
        awaitingBill:{jobs:0,oldestMs:null,above5000Ms:0}
      });
      expect((await readFile(file("timed"))).equals(before)).toBe(true);
    });
    it("ages unbilled terminal jobs at capture without counting enrichment or unmatched settlements as receipts", async () => {
      const empty = {samples:0,p50Ms:null,p95Ms:null,maxMs:null,above5000Ms:0};
      await corrupted("waiting",[...clocks,syncAudit],"usage-enriched");
      for (const [milliseconds,above] of [[4999,0],[5000,1]]) {
        const at = new Date(Date.parse(monday)+milliseconds).toISOString();
        const report = await coverage("waiting",0,"t",timingAt(at));
        expect(report.bigQueryUsage.receiptTiming).toMatchObject({
          finalized:empty,byOutcome:{succeeded:empty},awaitingBill:{jobs:1,oldestMs:milliseconds+1,above5000Ms:above}
        });
      }
      await corrupted("timed-unlinked",[...clocks,syncAudit,"DROP TRIGGER bigquery_bill_no_delete",
        "DELETE FROM bigquery_billing_evidence"],"usage-one");
      const unlinked = await coverage("timed-unlinked",0,"t",timingFlags);
      expect(unlinked.bigQueryUsage).toMatchObject({byStage:{unlinkedSettlement:1},
        receiptTiming:{finalized:empty,awaitingBill:{jobs:0,oldestMs:null,above5000Ms:0}}});
      expect((await coverage("waiting",1,"peer",timingFlags)).bigQueryUsage.receiptTiming).toMatchObject({
        finalized:empty,awaitingBill:{jobs:0,oldestMs:null,above5000Ms:0}
      });
    });
    it("requires a capture and refuses inconsistent receipt clocks even with matching audit events", async () => {
      await coverage("usage",2,"t",timingFlags.slice(1));
      await coverage("usage",2,"t",timingFlags.slice(0,2));
      for (const [label,query] of [
        ["early-receipt",`UPDATE evidence_receipts SET created_at='${start}' WHERE id GLOB 'final_*'`],
        ["late-receipt",`UPDATE cost_settlements SET recorded_at='${monday}'`],
        ["late-pending",`UPDATE evidence_receipts SET created_at='${monday}' WHERE id GLOB 'pending_*'`]
      ]) {
        await corrupted(label,[...clocks,query,syncAudit],"usage-one");
        await coverage(label,2,"t",timingFlags);
      }
    });
    it.each([
      ["missing pending",["DROP TRIGGER receipt_immutable_delete","DELETE FROM evidence_receipts WHERE id GLOB 'pending_*'"]],
      ["pending intent",[editReceipt,"UPDATE evidence_receipts SET payload=json_set(payload,'$.intentId','other') WHERE id GLOB 'pending_*'"]],
      ["pending state",[editReceipt,"UPDATE evidence_receipts SET payload=json_set(payload,'$.outcome','succeeded') WHERE id GLOB 'pending_*'"]],
      ["wrong actor",[editReceipt,"UPDATE evidence_receipts SET created_by='other' WHERE id GLOB 'final_*'"]],
      ["final time",[editReceipt,"UPDATE evidence_receipts SET payload=json_set(payload,'$.recordedAt','2000-01-01T00:00:00.000Z') WHERE id GLOB 'final_*'"]],
      ["duplicate field",[editReceipt,`UPDATE evidence_receipts SET payload=substr(payload,1,length(payload)-1)||',"outcome":"succeeded"}' WHERE id GLOB 'final_*'`]],
      ["wrong principal",["UPDATE execution_intents SET principal_id='another'"]],
      ["missing release",["DROP TRIGGER release_immutable_delete","DELETE FROM semantic_releases"]],
      ["changed revision",["DROP TRIGGER release_immutable_update","UPDATE semantic_releases SET payload=json_set(payload,'$.sourceRevision','other')"]],
      ["missing event",["DROP TRIGGER control_event_no_delete","DELETE FROM control_object_events WHERE object_id GLOB 'pending_*'"]],
      ["duplicate event",["DROP TRIGGER control_event_append_guard",
        `INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at)
        SELECT tenant_id,object_kind,object_id,actor,recorded_at FROM control_object_events WHERE object_id GLOB 'final_*'`]],
      ["reordered audit",[event,"UPDATE control_object_events SET sequence=99999 WHERE object_id GLOB 'pending_*'"]],
      ["audit time",[event,"UPDATE control_object_events SET recorded_at='2000-01-01T00:00:00.000Z' WHERE object_id GLOB 'final_*'"]]
    ] as [string,string[]][])("rejects matching snapshots with inconsistent job evidence: %s",async (label,queries) => {
      const name = "usage-"+label;
      await corrupted(name,queries,"usage-one");
      await copyFile(file(name),file(name+"-copy"));
      await compare(name,name+"-copy",2);
      await coverage(name,2,"t",flags);
    });
    it("detects different receipt bytes without printing them or changing recorded costs", async () => {
      await changed("reformatted",[editReceipt,"UPDATE evidence_receipts SET payload=payload||' ' WHERE id GLOB 'pending_*'"],"usage-one");
      const result = await compare("usage-one","reformatted",1);
      expect(result.differences.bigquery_receipts).toEqual({referenceOnly:0,restoredOnly:0,changed:1});
      expect(result.restored).toEqual(result.reference);
      expect(JSON.stringify(result)).not.toMatch(/fixture:|odap_|owner|user|[0-9a-f]{64}/);
    });
    it("rejects impossible usage chronology and later evidence than the supplied capture", async () => {
      for (const [name,trigger,query] of [
        ["early","dispatch_claim_no_update","UPDATE dispatch_claims SET claimed_at='2023-01-01T00:00:00.000Z'"],
        ["late","terminal_observation_no_update","UPDATE bigquery_terminal_observations SET observed_at='2098-01-01T00:00:00.000Z'"],
        ["order","terminal_observation_no_update","UPDATE bigquery_terminal_observations SET observed_at='2024-01-02T00:00:00.000Z' WHERE has_bytes=0"]
      ]) {
        await corrupted("usage-"+name,["DROP TRIGGER "+trigger,query],"usage-one");
        await coverage("usage-"+name,2,"t",flags);
      }
      await coverage("usage-unbilled",2,"t",[...flags,"--as-of",start,"--stale-after-hours","1"]);
      await coverage("usage",0,"t",[...flags,"--bigquery-backlog","--as-of","2099-01-01T00:00:00.000Z","--stale-after-hours","1"]);
    });
  });

  it("compares detached BigQuery bills by full job identity and checks local evidence", async () => {
    const path = join(dir,"jobs.json");
    const flags = ["--bigquery-bills",path];
    const save = (bills: unknown[]) => writeFile(path,JSON.stringify({tenantId:"t",bills}));
    await copyFile(file("sql-hold"),file("jobs"));
    const owner = access("jobs");
    const { identity: { jobReference } } = await prepareIntentJob(owner,"i",
      {BIGQUERY_PROJECT_ID:"demo-project",BIGQUERY_LOCATION:"US"});
    const charge = {tenantId:"t",jobReference,reference:"fixture:charge-01",status:"final",unit:"micro-USD",amount:0};
    await save([]);
    expect((await coverage("jobs",0,"t",flags)).bigQueryBills.unclaimed).toBe(1);
    expect((await coverage("final",1,"t",flags)).bigQueryBills.unboundSettlements).toBe(1);
    await sql("jobs","INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t','i','owner',1024)");
    expect((await coverage("jobs",1,"t",flags)).bigQueryBills.pendingWithoutBill).toBe(1);
    await save([charge]);
    expect((await coverage("jobs",1,"t",flags)).bigQueryBills.pendingWithBill).toBe(1);
    await sql("jobs","INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,has_bytes,billed_bytes,observed_by) VALUES('t','i','succeeded',1,700,'owner')");
    await reconcileBigQueryBill(owner,"i",async () => charge);
    const before = await readFile(file("jobs"));
    const report = await coverage("jobs",0,"t",flags);
    expect(report.bigQueryBills).toMatchObject({matched:1,issuerAuthenticated:false});
    expect(JSON.stringify(report)).not.toMatch(/fixture:|demo-project|odap_/);
    expect((await readFile(file("jobs"))).equals(before)).toBe(true);
    for (const drift of [{location:"EU"},{projectId:"other-project"}]) {
      await save([{...charge,jobReference:{...jobReference,...drift}}]);
      expect((await coverage("jobs",1,"t",flags)).bigQueryBills).toMatchObject({ledgerOnly:1,statementOnly:1});
    }
    for (const drift of [{amount:1},{reference:"fixture:different"}]) {
      await save([{...charge,...drift}]);
      expect((await coverage("jobs",1,"t",flags)).bigQueryBills.changed).toBe(1);
    }
    for (const rows of [[charge,charge],[{...charge,tenantId:"peer"}],[{...charge,amount:false}],
      [charge,{...charge,jobReference:{...jobReference,location:"EU"}}]]) {
      await save(rows);
      await coverage("jobs",2,"t",flags);
    }
    await save([charge]);
    await changed("bad-job",["DROP TRIGGER bigquery_bill_no_update",
      "UPDATE bigquery_billing_evidence SET actual_micro_usd=1"],"jobs");
    await coverage("bad-job",2,"t",flags);
  }, 30000);

  it("compares detached auxiliary bills by operation, not aggregate spend", async () => {
    const path = join(dir,"bills.json");
    const flags = ["--auxiliary-bills",path];
    const tool = {...bill,operationRef:"fixture:tool",reference:"fixture:tool-bill",actualMicroUsd:150};
    const save = (bills: unknown[], tenantId = "t") => writeFile(path, JSON.stringify({tenantId,bills}));
    await save([tool,bill]);
    const before = await readFile(file("final"));
    const result = await coverage("final",0,"t",flags);
    expect(result.auxiliaryBills).toEqual({ matched:2, changed:0, ledgerOnly:0, statementOnly:0,
      pendingWithBill:0, pendingWithoutBill:0, issuerAuthenticated:false });
    expect(JSON.stringify(result)).not.toContain("fixture:");
    expect((await readFile(file("final"))).equals(before)).toBe(true);
    expect((await coverage("model-settled",1,"t",flags)).auxiliaryBills)
      .toMatchObject({matched:1,pendingWithBill:1});
    await save([{...tool,actualMicroUsd:12},{...bill,actualMicroUsd:150}]);
    expect((await coverage("final",1,"t",flags)).auxiliaryBills.changed).toBe(2);
    await save([{...bill,reference:"fixture:wrong"},{...tool,operationRef:"fixture:other"}]);
    expect((await coverage("final",1,"t",flags)).auxiliaryBills)
      .toMatchObject({changed:1,ledgerOnly:1,statementOnly:1});
    await save([]);
    expect((await coverage("pending",1,"t",flags)).auxiliaryBills.pendingWithoutBill).toBe(2);
    await save([{...bill,actualMicroUsd:0}]);
    expect((await coverage("pending",1,"t",flags)).auxiliaryBills)
      .toMatchObject({pendingWithBill:1,pendingWithoutBill:1});
    for (const invalid of [bill,{...tool,reference:bill.reference},{...tool,actualMicroUsd:false},
      {...tool,status:"pending"},{...tool,unit:"USD"}]) {
      await save([bill,invalid]);
      await coverage("final",2,"t",flags);
    }
    await save([tool,bill],"peer");
    await coverage("final",2,"t",flags);
    await writeFile(path,'{"tenantId":"peer","tenantId":"t","bills":[]}');
    await coverage("final",2,"t",flags);
  }, 30000);

  it("separates settled hold variance from historical budget overruns", async () => {
    const flags = ["--hold-variance"];
    const empty = { settled:0, aboveHold:0, excessMicroUsd:"0", unusedMicroUsd:"0" };
    expect((await coverage("pending",0,"t",flags)).holdVariance).toEqual({
      sql:empty, model:empty, tool:empty, aboveHoldIntents:0, recordedBudgetOverrunMicroUsd:"0"
    });
    expect((await coverage("final",0,"t",flags)).holdVariance).toEqual({
      sql:{ ...empty, settled:1, unusedMicroUsd:"10" },
      model:{ ...empty, settled:1, unusedMicroUsd:"18" },
      tool:{ settled:1, aboveHold:1, excessMicroUsd:"130", unusedMicroUsd:"0" },
      aboveHoldIntents:1, recordedBudgetOverrunMicroUsd:"72"
    });
    await copyFile(file("pending"),file("variance"));
    await settleIntentCost(access("variance"),receipt,21);
    await settleAuxiliaryCost(access("variance"),reservation.id,{...bill,actualMicroUsd:31});
    expect((await coverage("variance",0,"t",flags)).holdVariance).toEqual({
      sql:{ ...empty, settled:1, aboveHold:1, excessMicroUsd:"1" },
      model:{ ...empty, settled:1, aboveHold:1, excessMicroUsd:"1" },
      tool:empty, aboveHoldIntents:1, recordedBudgetOverrunMicroUsd:"0"
    });
  });

  it("measures coverage per operation but counts affected intents only once",async () => {
    expect(await coverage("pending")).toMatchObject({operations:3,pendingOperations:3,
      intents:1,pendingIntents:1,settledIntentRate:0,countersConsistent:true});
    expect(await coverage("model-settled")).toEqual({
      operations:3,pendingOperations:1,intents:1,pendingIntents:1,settledIntentRate:0,
      byKind:{
        sql:{operations:1,pending:0,pendingMicroUsd:"0",actualMicroUsd:"10"},
        model:{operations:1,pending:0,pendingMicroUsd:"0",actualMicroUsd:"12"},
        tool:{operations:1,pending:1,pendingMicroUsd:"20",actualMicroUsd:"0"}
      },
      inconsistentBudgets:0,countersConsistent:true,scope:"recorded-tenant-accounting-only",
      completeWorkflowCost:false,pilotAcceptance:false
    });
    expect(await coverage("final")).toMatchObject({pendingOperations:0,pendingIntents:0,settledIntentRate:1});
    expect(await coverage("final",1,"peer")).toMatchObject({operations:0,settledIntentRate:null,
      inconsistentBudgets:1,countersConsistent:false});
    await coverage("missing",2);
  });

  it("reports an existing empty tenant without claiming complete zero-cost coverage",async () => {
    await changed("empty",["INSERT INTO control_tenants VALUES('empty','Empty')"]);
    await copyFile(file("empty"),file("empty-copy"));
    expect(await compare("empty","empty-copy",0,"empty")).toMatchObject({completeWorkflowCost:false,
      restored:{budgets:0,sqlIntents:0,recordedActualMicroUsd:"0"}});
  });
  it.each([
    ["audit-missing",["DROP TRIGGER control_event_no_delete","DELETE FROM control_object_events WHERE object_kind='auxiliary_cost_settled'"]],
    ["audit-duplicate",["INSERT INTO control_object_events(tenant_id,object_kind,object_id,actor,recorded_at) SELECT tenant_id,object_kind,object_id,actor,recorded_at FROM control_object_events WHERE object_kind='auxiliary_cost_reserved'"]],
    ["audit-actor",["DROP TRIGGER control_event_no_update","UPDATE control_object_events SET actor='changed' WHERE object_kind='auxiliary_cost_settled'"]],
    ["audit-order",["DROP TRIGGER control_event_no_update","UPDATE control_object_events SET sequence=100000 WHERE object_kind='auxiliary_cost_reserved' AND object_id='model-1'"]],
    ["bill-binding",["DROP TRIGGER auxiliary_settlement_no_update","UPDATE auxiliary_cost_settlements SET operation_ref='fixture:wrong' WHERE reservation_id='model-1'"]]
  ])("refuses broken attribution rather than comparing %s as empty",async (name,queries) => {
    await changed(name,queries as string[]);
    await compare(name,"final",2);
  });
  it.each([
    ["intent-budget",["DROP TRIGGER intent_no_update","UPDATE execution_intents SET budget_id='missing'"]],
    ["sql-orphan",["DROP TRIGGER settlement_no_update","UPDATE cost_settlements SET intent_id='missing'"]],
    ["sql-receipt",["DROP TRIGGER settlement_no_update","UPDATE cost_settlements SET receipt_id='missing'"]],
    ["component-orphan",["DROP TRIGGER auxiliary_reservation_no_update","UPDATE auxiliary_cost_reservations SET intent_id='missing'"]],
    ["negative-counter",["UPDATE control_budgets SET overrun_units=-1 WHERE tenant_id='t'"]],
    ["fractional-counter",["UPDATE control_budgets SET overrun_units=0.5 WHERE tenant_id='t'"]],
    ["unsafe-counter",["UPDATE control_budgets SET overrun_units=9007199254740992 WHERE tenant_id='t'"]]
  ])("rejects a deliberately corrupted %s snapshot with private generic diagnostics",async (name,queries) => {
    await corrupted(name,queries as string[]);
    await compare(name,"final",2);
  });
  it("sums independent budgets beyond the JavaScript safe-integer range exactly",async () => {
    await jobSqlite(file("large"),"setup");
    const db = access("large").db;
    await db.batch!([
      "UPDATE control_budgets SET limit_units=9007199254740991 WHERE tenant_id='t'",
      "INSERT INTO control_budgets(tenant_id,id,limit_units) VALUES('t','b2',9007199254740991)",
      `INSERT INTO approval_contracts(tenant_id,id,release_id,payload,created_by)
        SELECT tenant_id,'c2',release_id,json_set(payload,'$.id','c2','$.reservationId','s2'),created_by FROM approval_contracts WHERE id='c'`,
      `INSERT INTO execution_intents SELECT tenant_id,'i2','c2','b2','s2',principal_id,action_digest,20,created_at FROM execution_intents WHERE id='i'`
    ].map(query => db.prepare(query)));
    await settleIntentCost(access("large"),receipt,Number.MAX_SAFE_INTEGER);
    await settleIntentCost(access("large"),{...receipt,id:"sql-final2",intentId:"i2",contractId:"c2"},Number.MAX_SAFE_INTEGER);
    await copyFile(file("large"),file("large-copy"));
    expect((await coverage("large",0,"t",["--hold-variance"])).holdVariance).toMatchObject({
      sql:{ settled:2, aboveHold:2, excessMicroUsd:"18014398509481942" }, aboveHoldIntents:2
    });
    expect(await compare("large","large-copy")).toMatchObject({countersConsistent:true,
      restored:{sqlActualMicroUsd:"18014398509481982",recordedActualMicroUsd:"18014398509481982"}});
  });
  it("distinguishes an explicit zero bill from a still-pending component",async () => {
    await copyFile(file("pending"),file("zero-bill"));
    await settleAuxiliaryCost(access("zero-bill"),reservation.id,{...bill,actualMicroUsd:0});
    expect(await coverage("zero-bill")).toMatchObject({byKind:{model:{pending:0,actualMicroUsd:"0"}}});
    expect((await coverage("zero-bill",0,"t",["--hold-variance"])).holdVariance.model)
      .toEqual({ settled:1, aboveHold:0, excessMicroUsd:"0", unusedMicroUsd:"30" });
    await copyFile(file("zero-bill"),file("zero-bill-copy"));
    expect(await compare("zero-bill","zero-bill-copy")).toMatchObject({countersConsistent:true,
      restored:{auxiliarySettlements:1,pendingAuxiliaryComponents:1,pendingAuxiliaryMicroUsd:"20",auxiliaryActualMicroUsd:"0"}});
  });
  it("keeps a zero-amount SQL reservation pending until its bill exists",async () => {
    await changed("zero-hold",["DROP TRIGGER intent_no_update","UPDATE execution_intents SET reserved_units=0",
      "UPDATE control_budgets SET reserved_units=50 WHERE tenant_id='t'"],"pending");
    await copyFile(file("zero-hold"),file("zero-hold-copy"));
    expect(await coverage("zero-hold")).toMatchObject({byKind:{sql:{pending:1,pendingMicroUsd:"0"}}});
    expect((await coverage("zero-hold",0,"t",["--bigquery-backlog"])).bigQueryBacklog.noJobBinding)
      .toEqual({intents:1,heldMicroUsd:"0"});
    expect(await compare("zero-hold","zero-hold-copy")).toMatchObject({countersConsistent:true,
      restored:{pendingSqlIntents:1,pendingSqlMicroUsd:"0",sqlSettlements:0}});
  });
  it("rejects old-schema, same-file, linked-file, missing and journal-dependent inputs",async () => {
    await jobSqlite(file("v32"),"setup-v32");
    await compare("v32","final",2);
    await compare("final","final",2);
    await link(file("final"),file("hard-link"));
    await compare("final","hard-link",2);
    await compare("missing","final",2);
    expect(await readdir(dir)).not.toContain("missing.sqlite");
    for (const suffix of ["-wal","-shm","-journal"]) {
      const name = "sidecar" + suffix;
      await copyFile(file("final"),file(name));
      await writeFile(file(name) + suffix,"synthetic pending journal");
      await compare(name,"final",2);
    }
    await copyFile(file("final"),file("wal-mode"));
    await jobSqlite(file("wal-mode"),"first","PRAGMA journal_mode=WAL");
    await compare("wal-mode","final",2);
    await coverage("wal-mode",2);
  });
  it("fails on a bounded inventory overflow instead of silently truncating",async () => {
    await changed("too-many",[`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<10000)
      INSERT INTO control_budgets(tenant_id,id,limit_units) SELECT 't','budget-'||x,0 FROM n`]);
    await compare("too-many","final",2);
  });
  it("has a nonzero usage exit when required scope is absent",async () => {
    await expect(exec(python,["-B","scripts/check-restore-costs.py","--restored",file("final")])).rejects.toMatchObject({code:2,stdout:""});
  });
});
