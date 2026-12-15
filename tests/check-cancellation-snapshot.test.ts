import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openPostgresSqliteControl } from "../integrations/postgresql/sqlite-control";
import { reconcileBigQueryBill } from "../lib/bigquery-billing";
import { requestJobCancellation } from "../lib/bigquery-cancellation";
import { prepareIntentJob } from "../lib/bigquery-job-storage";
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
import { jobSqlite, jobTransactionalDatabase } from "./fixtures/job-sqlite";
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
    await fixture.sql("INSERT INTO control_tenants VALUES('peer','Other')");
    await fixture.sql("INSERT INTO control_memberships VALUES('peer','google:operator','owner',1)");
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
      if (i === 0) backup("claimed.db");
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

async function legacyCopy(source: string, intentId: string) {
  const name = crypto.randomUUID()+".db";
  await copyFile(file(source),file(name));
  const db = new DatabaseSync(file(name));
  try {
    db.exec("DROP TRIGGER cancellation_request_no_update");
    db.prepare("UPDATE bigquery_cancellation_requests SET delegation_audience=NULL,claim_body_digest=NULL WHERE intent_id=?")
      .run(intentId);
  } finally { db.close(); }
  return name;
}

it("does not count legacy delegated requests as direct or verified",async () => {
  const snapshot = await legacyCopy("mixed.db",requests[2][0]);
  const report = await review(...await args(snapshot,requests.slice(0,2),[sql[0],sql[3]]));
  expect(report.coverage).toMatchObject({excludedDirect:0,unlistedRequests:1,unattributedDelegated:1});
});

it("rejects missing scope and stale batch contents without partial results",async () => {
  const inputs = await args("all.db",requests,sql,true);
  for (const value of ["google:reader","absent"]) {
    await expect(check(...inputs.map(v => v===owner ? value : v))).rejects.toMatchObject(invalid);
  }
  await expect(check(...inputs.map(v => v==="t"?"unknown":v))).rejects.toMatchObject(invalid);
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

const none = (path: string, tenant = "t", principal = owner) =>
  ["--cancellations",path,"--expect-no-delegated-requests",tenant,principal];

it("checks an explicit zero expectation without fabricating a request pin or settled outcome",async () => {
  const before = await readFile(file("claimed.db"));
  const report = JSON.parse((await check(...none("claimed.db"))).stdout);
  expect(report).toMatchObject({requiresReview:false,requireSettled:false,archiveCompletenessVerified:false,
    requests:{expectedNone:true,inventoryDigest:null,listed:0,matched:0,mismatchLines:[]},
    coverage:{recordedRequests:0,unlistedRequests:0,excludedDirect:0,settledLines:[],counts:{admitted:1,pendingOutcome:1}}});
  expect(await readFile(file("claimed.db"))).toEqual(before);
});

it("separates tenants with the same owner and identifies all omitted delegated requests",async () => {
  const peer = JSON.parse((await check(...none("all.db","peer"))).stdout);
  expect(peer).toMatchObject({requiresReview:false,coverage:{recordedRequests:0,counts:{admitted:0},unlistedSettlements:0}});
  const listed = await review(...(await args("all.db",requests,sql)).map(v => v==="t"?"peer":v));
  expect(listed.requests.mismatchLines).toEqual([1,2,3]);
  expect(listed).not.toHaveProperty("coverage");
  const other = await review(...none("all.db"),"--settled",...await list(sql,true));
  expect(other).toMatchObject({requests:{expectedNone:true},settlements:{matched:4},
    coverage:{recordedRequests:3,unlistedRequests:3,unlistedSettlements:0,excludedDirect:0}});
  const unexpected = await review(...none("first.db"));
  expect(unexpected.coverage).toMatchObject({unlistedRequests:1,unlistedSettlements:0});
});

it("flags an omitted legacy request even if no attributed request can be exported",async () => {
  const snapshot = await legacyCopy("first.db",requests[0][0]);
  const report = await review(...none(snapshot));
  expect(report.coverage).toMatchObject({recordedRequests:1,excludedDirect:0,unattributedDelegated:1,unlistedRequests:1});
});

it("excludes direct requests but still requires a listed zero-cost SQL receipt",async () => {
  const path = file("direct.db"), inputs = none(path,"t","owner");
  await jobSqlite(path,"setup");
  const access = { db:jobTransactionalDatabase(() => path), tenantId:"t", principalId:"owner" };
  await prepareIntentJob(access,"i",{BIGQUERY_PROJECT_ID:"demo-project",BIGQUERY_LOCATION:"US"});
  await jobSqlite(path,"run","INSERT INTO dispatch_claims(tenant_id,intent_id,claimed_by,maximum_bytes_billed) VALUES('t','i','owner',128)");
  expect((await requestJobCancellation(access,"i")).state).toBe("requested");
  const first = JSON.parse((await check(...inputs)).stdout);
  expect(first.coverage).toMatchObject({recordedRequests:1,excludedDirect:1,unlistedRequests:0,counts:{pendingOutcome:1}});
  await jobSqlite(path,"run","INSERT INTO bigquery_terminal_observations(tenant_id,intent_id,outcome,observed_by,has_bytes) VALUES('t','i','cancelled','owner',0)");
  await reconcileBigQueryBill(access,"i",async key => ({...key,reference:"fixture:zero",status:"final",unit:"micro-USD",amount:0}));
  expect((await review(...inputs)).coverage).toMatchObject({unlistedRequests:0,unlistedSettlements:1});
  const receipt = await exportSettledEvidence(access,"i");
  if (!receipt) throw new Error("Missing direct settlement");
  const report = JSON.parse((await check(...inputs,"--settled",...await list([["i",receipt.digest,null]],true))).stdout);
  expect(report).toMatchObject({requiresReview:false,settlements:{matched:1},coverage:{excludedDirect:1,unlistedSettlements:0}});
  const changed = await review(...inputs,"--settled",...await list([["i",requests[0][1],null]]));
  expect(changed.settlements.mismatchLines).toEqual([1]);
  expect(changed).not.toHaveProperty("coverage");
},30000);

it("keeps zero expectations distinct from empty or truncated pinned lists",async () => {
  await expect(check(...await args("claimed.db",[]))).rejects.toMatchObject(invalid);
  const inputs = await args("claimed.db",requests);
  await writeFile(file(inputs[3]),"");
  await expect(check(...inputs)).rejects.toMatchObject(invalid);
  const usage = {code:2,stdout:"",stderr:expect.stringContaining("Usage:")};
  for (const extra of [["--batches","part"],["--require-settled"],["--expect-no-delegated-requests"],["pin","list"]]) {
    await expect(check(...none("claimed.db"),...extra)).rejects.toMatchObject(usage);
  }
});

it("requires an existing tenant and active owner for a zero assertion",async () => {
  await expect(check(...none("all.db","peer","google:reader"))).rejects.toMatchObject(invalid);
  await expect(check(...none("claimed.db","t","google:reader"))).rejects.toMatchObject(invalid);
  await copyFile(file("all.db"),file("orphan.db"));
  const db = new DatabaseSync(file("orphan.db"));
  try { db.exec("PRAGMA foreign_keys=OFF; DELETE FROM control_tenants WHERE id='peer'"); }
  finally { db.close(); }
  await expect(check(...none("orphan.db","peer"))).rejects.toMatchObject(invalid);
});

it("does not infer zero requests from a pre-attribution schema",async () => {
  const path = file("pre34.db");
  await jobSqlite(path,"setup-v32");
  const before = await readFile(path);
  await expect(check(...none(path,"t","owner"))).rejects.toMatchObject(invalid);
  expect(await readFile(path)).toEqual(before);
});

it("rechecks the same owner after withdrawal on a later empty snapshot",async () => {
  const path = file("withdrawn.db");
  await copyFile(file("all.db"),path);
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE control_memberships SET active=0 WHERE tenant_id='peer' AND principal_id=?").run(owner);
  } finally { db.close(); }
  expect(JSON.parse((await check(...none("all.db","peer"))).stdout).requiresReview).toBe(false);
  await expect(check(...none(path,"peer"))).rejects.toMatchObject(invalid);
});
