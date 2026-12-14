import { execFile } from "node:child_process";
import { copyFile, link, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { proveDelegation } from "../lib/agent-delegations";
import { issueDelegatedContract } from "../lib/delegated-issuance";
import { admitDelegatedContract } from "../lib/delegated-admission";
import { revokeContract } from "../lib/contract-lifecycle";
import { delegationFixture } from "./fixtures/delegation";
import { jobDatabase, jobSqlite } from "./fixtures/job-sqlite";

const exec=promisify(execFile),python=process.env.ODAP_TEST_PYTHON||(process.platform==="win32"?"python":"python3");
let dir: string, id: string, signature: string, alternate: string;
const file=(name: string)=>join(dir,name+".sqlite");
const sql=(name: string,query: string,params: string[]=[])=>jobSqlite(file(name),"run",query,params);
const prove=(name: string)=>proveDelegation(jobDatabase(()=>file(name)),"test-gateway","t",id,signature);
async function compare(restored: string,reference: string,code=0,tenant="t",admissions=false) {
  const result=await exec(python,["-B","scripts/check-restore-delegations.py","--restored",file(restored),
    "--reference",file(reference),"--tenant",tenant,...(admissions?["--include-admissions"]:[])]).then(r=>({...r,code:0}),
    (e:{code:number;stdout:string;stderr:string})=>e);
  expect(result.code).toBe(code);
  if(code===2){
    expect(result.stdout).toBe("");
    expect(result.stderr.replace(/\r\n/g,"\n")).toBe("No comparison: unusable standalone snapshots, tenant or delegation bindings.\n");
    return null;
  }
  expect(result.stderr).toBe("");expect(result.stdout).not.toContain(id);
  expect(result.stdout).not.toMatch(/google:|reporter|test-gateway|sha256:|public_hex|SELECT |\.sqlite|[0-9a-f]{64}/);
  return JSON.parse(result.stdout);
}
async function corrupt(name: string,queries: string[],source="proven") {
  await copyFile(file(source),file(name));
  await exec(python,["-B","-c",`import json,sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute('PRAGMA ignore_check_constraints=ON')
    for query in json.loads(sys.argv[2]):
        db.execute(query)
`,file(name),JSON.stringify(queries)]);
}
const keyUpdate="DROP TRIGGER agent_key_disable_only",delegationUpdate="DROP TRIGGER delegation_revoke_only";
const grantUpdate="DROP TRIGGER human_grant_no_update",requestUpdate="DROP TRIGGER contract_request_no_update";
const proofUpdate="DROP TRIGGER delegation_proof_no_update";

async function metrics(name: string, ...options: string[]) {
  const {stdout,stderr}=await exec(python,["-B","scripts/check-restore-delegations.py",
    "--metrics-snapshot",file(name),"--tenant","t",...options]);
  expect(stderr).toBe("");
  expect(stdout).not.toMatch(/google:|reporter|test-gateway|sha256:|public_hex|SELECT |\.sqlite|[0-9a-f]{64}/);
  return JSON.parse(stdout);
}

describe("offline delegated authority restore comparison",{timeout:25000},()=>{
  beforeAll(async()=>{
    vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("No network in restore comparison"));
    dir=await mkdtemp(join(tmpdir(),"odap-delegation-restore-"));
    const pair=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},false,["sign","verify"]);
    const f=delegationFixture(()=>file("live"),()=>pair);
    await jobSqlite(file("live"),"setup-v19");await f.setupGrant("t");
    await sql("live","INSERT INTO control_tenants VALUES('peer','Peer')");
    await sql("live","VACUUM INTO ?",[file("pre20")]);
    await f.migrateAndEnroll();
    await sql("live","VACUUM INTO ?",[file("enrolled")]);
    const challenge=await f.challenge();id=challenge.delegationId;signature=await f.sign(challenge.challenge);
    alternate=f.hex(await crypto.subtle.exportKey("raw",(await f.keys()).publicKey));
    await sql("live","VACUUM INTO ?",[file("unused")]);
    expect(await prove("live")).toMatchObject({delegationId:id});
    await sql("live","VACUUM INTO ?",[file("proven")]);
    for(const name of ["revoked-unused","disabled-unused"])await copyFile(file("unused"),file(name));
    await sql("revoked-unused","UPDATE agent_delegations SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')");
    await sql("disabled-unused","UPDATE agent_verification_keys SET active=0");
    expect((await f.revoke(id)).status).toBe(200);
    await sql("live","UPDATE agent_verification_keys SET active=0");
    await sql("live","VACUUM INTO ?",[file("withdrawn")]);
    await sql("live",`INSERT INTO dispatch_retired_releases(tenant_id,release_id,reason,retired_by,retired_at)
      VALUES('t','released','retired','google:owner',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);
    await sql("live","UPDATE control_memberships SET active=0 WHERE tenant_id='t'");
    await sql("live","DELETE FROM dispatch_read_grants WHERE tenant_id='t'");
    await sql("live","VACUUM INTO ?",[file("ineligible")]);
  },90000);
  afterAll(async()=>{
    expect(globalThis.fetch).not.toHaveBeenCalled();vi.restoreAllMocks();
    if(dir)await rm(dir,{recursive:true,force:true});
  });
  describe("delegated admission recovery",()=>{
    const check=(a:string,b:string,code=0,tenant="t")=>compare(a,b,code,tenant,true);
    beforeAll(async()=>{
      await copyFile(file("proven"),file("ready"));
      await jobSqlite(file("ready"),"apply-contract-issuance");
      await jobSqlite(file("ready"),"apply-delegated-budget");
      await sql("ready",`INSERT INTO bigquery_scan_policies VALUES('t','orders','p1','demo-project','US','on_demand',
        5000000,100000000,strftime('%Y-%m-%dT%H:%M:%fZ','now','+5 minutes'),'fixture')`);
      await sql("ready","INSERT INTO delegated_budget_policies VALUES('t','orders','p1','b',80)");
      const reader=(name:string)=>({db:jobDatabase(()=>file(name)),principalId:"google:reader",tenantId:"t"});
      await copyFile(file("ready"),file("issued"));
      const issued=await issueDelegatedContract(reader("issued"),"test-gateway",id);
      if(!issued) throw new Error("Missing test contract");
      await copyFile(file("issued"),file("revoked-contract"));
      expect(await revokeContract({...reader("revoked-contract"),principalId:"google:owner"},
        issued.contractId,"private-reason")).toBe(true);
      await copyFile(file("issued"),file("admitted"));
      expect(await admitDelegatedContract(reader("admitted"),"test-gateway",issued.contractId)).toBeTruthy();
    },30000);
    it("finds lost issuance, admission and contract revocation hidden by the proof-only inventory",async()=>{
      expect((await compare("issued","revoked-contract")).delegationComparison).toBe("equal");
      expect(await check("ready","issued",1)).toMatchObject({
        scope:"recorded-tenant-delegation-and-admission-history",differences:{issuances:{referenceOnly:1}}});
      expect(await check("issued","admitted",1)).toMatchObject({differences:{admissions:{referenceOnly:1},
        lifecycles:{changed:1}},executionAuthorized:false,retryAuthorized:false});
      const revoked=await check("revoked-contract","issued",1);
      expect(revoked.differences.lifecycles).toEqual({restoredOnly:0,referenceOnly:0,changed:1});
      expect(JSON.stringify(revoked)).not.toContain("private-reason");
      expect((await check("issued","admitted",0,"peer")).restored).toMatchObject({issuances:0,admissions:0});
    });
    it("retains admission history after later delegation withdrawal and key disablement",async()=>{
      await copyFile(file("admitted"),file("after-admission"));
      expect((await check("admitted","after-admission")).delegationComparison).toBe("equal");
      await sql("after-admission","UPDATE agent_delegations SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')");
      await sql("after-admission","UPDATE agent_verification_keys SET active=0");
      const before=await readFile(file("after-admission"));
      const report=await check("admitted","after-admission",1);
      expect(report.differences).toMatchObject({delegations:{changed:1},issuances:{changed:0},admissions:{changed:0}});
      expect(report.reference).toMatchObject({issuances:1,admissions:1,lifecycles:1});
      expect((await readFile(file("after-admission"))).equals(before)).toBe(true);
    });
    it.each([
      ["missing issuance",["DROP TRIGGER issuance_no_delete","DELETE FROM delegated_contract_issuances"]],
      ["missing admission",["DROP TRIGGER delegated_admission_no_delete","DELETE FROM delegated_admissions"]],
      ["missing proof",["DROP TRIGGER delegation_proof_no_delete","DELETE FROM agent_delegation_proofs"]],
      ["grantor",[grantUpdate,"UPDATE contract_human_grants SET granted_by='another-owner'"]],
      ["project",[grantUpdate,"UPDATE contract_human_grants SET project_id='other-project'"]],
      ["revision",["DROP TRIGGER candidate_revision_no_update","UPDATE semantic_candidate_revisions SET definition_json=definition_json||' '"]],
      ["issuer scope",["DROP TRIGGER issuance_no_update","UPDATE delegated_contract_issuances SET audience='peer'"]],
      ["admitting principal",["DROP TRIGGER delegated_admission_no_update","UPDATE delegated_admissions SET requested_by='other'"]],
      ["reservation",["DROP TRIGGER issuance_no_update","UPDATE delegated_contract_issuances SET reservation_id='other'"]],
      ["action",[requestUpdate,"UPDATE contract_requests SET action_digest='sha256:"+"0".repeat(64)+"'"]],
      ["policy",["DROP TRIGGER delegated_budget_no_update","UPDATE delegated_budget_policies SET per_read_micro_usd=81"]],
      ["expired admission",["DROP TRIGGER intent_no_update","UPDATE execution_intents SET created_at='2099-01-01T00:00:00.000Z' WHERE id IN (SELECT intent_id FROM delegated_admissions)"]],
      ["consumption event",["DELETE FROM contract_lifecycle_events WHERE contract_id IN (SELECT contract_id FROM delegated_admissions) AND state='consumed'"]],
      ["extra lifecycle event",["INSERT INTO contract_lifecycle_events(tenant_id,contract_id,state,actor,reason) SELECT tenant_id,contract_id,'revoked','owner','private' FROM delegated_admissions"]],
      ["contract payload",["DROP TRIGGER contract_immutable_update","UPDATE approval_contracts SET payload=json_set(payload,'$.authority.reference','other') WHERE id IN (SELECT contract_id FROM delegated_admissions)"]],
      ["duplicate admission",["ALTER TABLE delegated_admissions RENAME TO saved","CREATE TABLE delegated_admissions AS SELECT * FROM saved UNION ALL SELECT * FROM saved"]]
    ])("refuses invalid history even if both copies match: %s",async(name,queries)=>{
      const altered="admission-"+name;
      await corrupt(altered,queries as string[],"admitted");
      await copyFile(file(altered),file(altered+"-copy"));
      await check(altered,altered+"-copy",2);
    });
    it("requires the admission tables rather than treating the old schema as empty",async()=>{
      await check("proven","ready",2,"peer");
      await expect(metrics("ready","--include-admissions")).rejects.toMatchObject({code:2,stdout:""});
    });
    describe("grant to admission stages",()=>{
      const report=async(name:string,at:string)=>
        (await metrics(name,"--admission-stages","--as-of",at,"--stale-after-hours","1")).admissionStages;
      const expired="2099-01-01T00:00:00.000Z";
      const capture=async(name:string)=>(await jobSqlite(file(name),"readonly-first",
        "SELECT max(recorded_at) AS at FROM contract_lifecycle_events")).at as string;

      it("distinguishes waiting for delegation, proof and issuance at an inclusive age boundary",async()=>{
        for(const [source,stage] of [["enrolled","noDelegation"],["unused","noProof"],["proven","noContract"]]){
          const name="stage-"+source;
          await corrupt(name,[requestUpdate,grantUpdate,
            "UPDATE contract_requests SET requested_at='2026-01-01T00:00:00.000Z'",
            "UPDATE contract_human_grants SET granted_at='2026-01-01T00:00:00.001Z',expires_at='2026-01-02T00:00:00.000Z'",
            proofUpdate,"UPDATE agent_delegation_proofs SET verified_at='2026-01-01T00:00:00.001Z'"],source);
          await jobSqlite(file(name),"apply-contract-issuance");
          await jobSqlite(file(name),"apply-delegated-budget");
          expect(await report(name,"2026-01-01T01:00:00.001Z")).toMatchObject({
            grants:1,byStage:{[stage]:1},waiting:1,stale:1,oldestWaitMs:3600000,grantToAdmissionMs:null});
          expect(await report(name,"2026-01-01T01:00:00.000Z")).toMatchObject({stale:0,oldestWaitMs:3599999});
          expect(await report(name,"2026-01-02T00:00:00.000Z")).toMatchObject({
            byStage:{expired:1},waiting:0,stale:0,oldestWaitMs:null});
        }
      });
      it("keeps revocations and disabled keys out of the waiting count even after expiry",async()=>{
        expect(await report("issued",await capture("issued"))).toMatchObject({byStage:{issuedUnused:1},waiting:1});
        await corrupt("stage-disabled",["UPDATE agent_verification_keys SET active=0"],"issued");
        await corrupt("stage-withdrawn",["UPDATE agent_delegations SET revoked_at='2098-01-01T00:00:00.000Z'",
          "UPDATE agent_verification_keys SET active=0"],"issued");
        for(const [name,stage] of [["revoked-contract","contractRevoked"],["stage-disabled","keyDisabled"],
          ["stage-withdrawn","delegationRevoked"],["issued","expired"]]){
          const result=await report(name,expired);
          expect(result).toMatchObject({waiting:0,byStage:{[stage]:1},grantToAdmissionMs:null});
          expect(Object.values(result.byStage).filter(Boolean)).toEqual([1]);
          expect(JSON.stringify(result)).not.toContain("private-reason");
        }
      });
      it("times only admitted contracts, preserving consumption after key disablement, revocation and expiry",async()=>{
        await corrupt("stage-admitted",["UPDATE agent_verification_keys SET active=0",
          "UPDATE agent_delegations SET revoked_at='2098-01-01T00:00:00.000Z'"],"admitted");
        const before=await readFile(file("stage-admitted"));
        const {granted_at}=await jobSqlite(file("stage-admitted"),"readonly-first","SELECT granted_at FROM contract_human_grants");
        const latency=Date.parse(await capture("stage-admitted"))-Date.parse(granted_at);
        expect(await report("stage-admitted",expired)).toMatchObject({
          grants:1,byStage:{admitted:1},waiting:0,stale:0,oldestWaitMs:null,
          grantToAdmissionMs:{samples:1,p50:latency,p95:latency}});
        expect((await readFile(file("stage-admitted"))).equals(before)).toBe(true);
      });
      it("partitions grants once and separates the two waiting clocks in a mixed cohort",async()=>{
        await corrupt("mixed-stages",[
          ...["recent","lapsed","waiting"].map(req=>
            `INSERT INTO contract_requests SELECT tenant_id,principal_id,'${req}',release_id,requested_agent_id,
              action_digest,'2098-12-31T22:00:00.000Z' FROM contract_requests WHERE id='req'`),
          ...["recent","lapsed"].map(req=>
            `INSERT INTO contract_human_grants SELECT tenant_id,'${req}',requester_id,'${req}',granted_by,
              policy_revision,project_id,location,'2098-12-31T23:30:00.000Z',
              '${req==="recent"?"2099-01-01T01:00:00.000Z":expired}' FROM contract_human_grants WHERE id='grant'`)
        ],"admitted");
        const result=await metrics("mixed-stages","--admission-stages","--as-of",expired,"--stale-after-hours","1");
        expect(result).toMatchObject({scope:"recorded-tenant-grants-and-admissions",requests:4,grants:3,withoutGrant:1,
          backlog:{oldestMs:7200000,stale:1},admissionStages:{grants:3,waiting:1,stale:0,oldestWaitMs:1800000,
            byStage:{admitted:1,noDelegation:1,expired:1},grantToAdmissionMs:{samples:1}}});
        expect(Object.values(result.admissionStages.byStage).filter(Boolean)).toEqual([1,1,1]);
      });
      it("reports zero stages for a tenant without grants and does not include unrelated intents",async()=>{
        const {stdout}=await exec(python,["-B","scripts/check-restore-delegations.py","--tenant","peer",
          "--metrics-snapshot",file("admitted"),"--admission-stages","--as-of",expired,"--stale-after-hours","1"]);
        const result=JSON.parse(stdout);
        expect(result).toMatchObject({grants:0,admissionStages:{grants:0,waiting:0,oldestWaitMs:null,
          grantToAdmissionMs:null},executionAuthorized:false,pilotAcceptance:false});
        expect(Object.values(result.admissionStages.byStage).every(v=>v===0)).toBe(true);
      });
      it("refuses future contract events, partial history and an unspecified capture time",async()=>{
        await corrupt("future-revoke",["UPDATE contract_lifecycle_events SET recorded_at='2099-01-01T00:00:00.001Z' WHERE state='revoked'"],"revoked-contract");
        await corrupt("lost-consumption",["DELETE FROM contract_lifecycle_events WHERE state='consumed'"],"admitted");
        for(const name of ["future-revoke","lost-consumption","proven"])
          await expect(report(name,expired)).rejects.toMatchObject({code:2,stdout:"",stderr:expect.stringMatching(/^No comparison:/)});
        await expect(metrics("admitted","--admission-stages")).rejects.toMatchObject({code:2,stdout:""});
      });
    });
  });
  describe("grant metrics",()=>{
    const at=["--as-of","2026-01-02T01:00:00.000Z","--stale-after-hours","1"];
    it("keeps peer data out of an empty denominator and does not infer abandonment",async()=>{
      const {stdout}=await exec(python,["-B","scripts/check-restore-delegations.py",
        "--metrics-snapshot",file("proven"),"--tenant","peer",...at]);
      expect(JSON.parse(stdout)).toEqual({scope:"recorded-tenant-human-grants-only",requests:0,grants:0,
        withoutGrant:0,withoutGrantShare:null,grantLatencyMs:null,executionAuthorized:false,pilotAcceptance:false,
        backlog:{asOf:at[1],staleAfterHours:1,stale:0,oldestMs:null}});
    });
    it("matches grants by requester and request, with inclusive age and cross-day millisecond latency",async()=>{
      await corrupt("queue",[requestUpdate,grantUpdate,
        "UPDATE contract_requests SET requested_at='2026-01-01T00:00:00.000Z'",
        "UPDATE contract_human_grants SET granted_at='2026-01-02T00:00:00.002Z',expires_at='2026-01-03T00:00:00.000Z'",
        "INSERT INTO contract_requests SELECT tenant_id,'other',id,release_id,requested_agent_id,action_digest,'2026-01-02T00:00:00.000Z' FROM contract_requests",
        "INSERT INTO contract_requests SELECT tenant_id,principal_id,'recent',release_id,requested_agent_id,action_digest,'2026-01-02T00:00:00.001Z' FROM contract_requests WHERE principal_id='other'",
        "INSERT INTO contract_requests SELECT tenant_id,principal_id,'fast',release_id,requested_agent_id,action_digest,'2026-01-02T00:00:00.001Z' FROM contract_requests WHERE id='recent'",
        "INSERT INTO contract_human_grants SELECT tenant_id,'second','other','fast',granted_by,policy_revision,project_id,location,granted_at,expires_at FROM contract_human_grants"
      ],"enrolled");
      const before=await readFile(file("queue"));
      expect(await metrics("queue",...at)).toEqual({scope:"recorded-tenant-human-grants-only",requests:4,grants:2,
        withoutGrant:2,withoutGrantShare:{numerator:2,denominator:4},grantLatencyMs:{samples:2,p50:1,p95:86400002},
        backlog:{asOf:at[1],staleAfterHours:1,stale:1,oldestMs:3600000},executionAuthorized:false,pilotAcceptance:false});
      expect((await readFile(file("queue"))).equals(before)).toBe(true);
    });
    it("keeps grants after revocation and reports no fabricated latency for a wholly ungranted cohort",async()=>{
      const report=await metrics("ineligible");
      expect(report).toMatchObject({requests:1,grants:1,withoutGrant:0,grantLatencyMs:{samples:1}});
      expect(report).not.toHaveProperty("backlog");
      await corrupt("waiting",["DROP TRIGGER human_grant_no_delete","DELETE FROM contract_human_grants"],"enrolled");
      expect(await metrics("waiting")).toMatchObject({requests:1,grants:0,withoutGrant:1,
        withoutGrantShare:{numerator:1,denominator:1},grantLatencyMs:null});
    });
    it("rejects impossible capture times, incomplete flags and mixed comparison mode",async()=>{
      await corrupt("future-proof",[proofUpdate,grantUpdate,requestUpdate,
        "UPDATE contract_requests SET requested_at='2026-01-01T00:00:00.000Z'",
        "UPDATE contract_human_grants SET granted_at='2026-01-02T01:00:00.000Z',expires_at='2026-01-03T00:00:00.000Z'",
        "UPDATE agent_delegation_proofs SET verified_at='2026-01-02T01:00:00.001Z'"]);
      for(const args of [at,at.slice(0,2),at.slice(2),[...at.slice(0,3),"0"],["--reference",file("unused")],
        ["--as-of","2026-02-30T00:00:00.000Z",...at.slice(2)]])
        await expect(metrics("future-proof",...args)).rejects.toMatchObject({code:2,stdout:""});
      expect(await metrics("future-proof","--as-of","2026-01-02T01:00:00.001Z",...at.slice(2)))
        .toMatchObject({backlog:{stale:0,oldestMs:null}});
    });
    it("refuses missing links and sidecars without disclosing the file or a partial report",async()=>{
      await corrupt("no-request",["DROP TRIGGER contract_request_no_delete","DELETE FROM contract_requests"]);
      await copyFile(file("unused"),file("journal"));
      await writeFile(file("journal")+"-wal","synthetic journal");
      for(const name of ["journal","no-request","pre20"])
        await expect(metrics(name)).rejects.toMatchObject({code:2,stdout:"",
          stderr:expect.stringMatching(/^No comparison: unusable standalone snapshots, tenant or delegation bindings\.\r?\n$/)});
    });
  });
  it("compares retained history without changing bytes or creating sidecars",async()=>{
    await copyFile(file("withdrawn"),file("restored"));
    const paths=[file("withdrawn"),file("restored")],before=await Promise.all(paths.map(p=>readFile(p))),names=await readdir(dir);
    const report=await compare("restored","withdrawn");
    expect(report).toMatchObject({delegationComparison:"equal",scope:"recorded-tenant-delegation-history-only",
      restored:{keys:1,requests:1,grants:1,delegations:1,proofs:1,disabledKeys:1,revokedDelegations:1},
      issuerAuthenticated:false,signatureVerified:false,executionAuthorized:false,retryAuthorized:false,servingAuthorized:false});
    expect(report.restored).toEqual(report.reference);
    expect(Object.values(report.differences)).toEqual(Array(5).fill({referenceOnly:0,restoredOnly:0,changed:0}));
    for(let i=0;i<paths.length;i++)expect((await readFile(paths[i])).equals(before[i])).toBe(true);
    expect(await readdir(dir)).toEqual(names);
  });
  it.each(["revoked-unused","disabled-unused","proven"])("detects stale proof acceptance hidden by matching memberships: %s",async current=>{
    const result=await exec(python,["-B","scripts/check-restore-memberships.py","--restored",file("unused"),"--reference",file(current)]);
    expect(JSON.parse(result.stdout).membershipComparison).toBe("equal");
    await copyFile(file("unused"),file("stale-"+current));
    await copyFile(file(current),file("current-"+current));
    expect(await prove("current-"+current)).toBeNull();
    expect(await prove("stale-"+current)).toMatchObject({delegationId:id});
    const report=await compare("unused",current,1);
    const category=current==="proven"?"proofs":current==="disabled-unused"?"keys":"delegations";
    expect(report.differences[category]).toMatchObject(current==="proven"?{referenceOnly:1,changed:0}:{referenceOnly:0,changed:1});
    expect(report.executionAuthorized).toBe(false);
  });
  it("retains revoked, disabled and proven records despite later membership/policy/release withdrawal",async()=>{
    expect(await compare("withdrawn","ineligible")).toMatchObject({delegationComparison:"equal",restored:{proofs:1,revokedDelegations:1,disabledKeys:1}});
    expect(await jobSqlite(file("ineligible"),"readonly-first","SELECT count(*) AS n FROM current_agent_delegations")).toEqual({n:0});
  });
  it("reports new and removed records and equally old empty tenant histories without authority",async()=>{
    expect(await compare("enrolled","unused",1)).toMatchObject({differences:{delegations:{referenceOnly:1}}});
    expect(await compare("proven","unused",1)).toMatchObject({differences:{proofs:{restoredOnly:1}}});
    expect(await compare("unused","withdrawn",0,"peer")).toMatchObject({restored:{keys:0,grants:0,delegations:0,proofs:0},
      reference:{keys:0,grants:0,delegations:0,proofs:0},servingAuthorized:false});
  });
  it("includes an unused enrolled public key without reading private signing material",async()=>{
    await copyFile(file("enrolled"),file("extra-key"));
    await sql("extra-key","INSERT INTO agent_verification_keys VALUES('t','reporter','k2',?,1)",[alternate]);
    expect(await compare("enrolled","extra-key",1)).toMatchObject({differences:{keys:{referenceOnly:1}},reference:{keys:2,delegations:0}});
  });
  it.each([
    ["audience","delegations",[delegationUpdate,"UPDATE agent_delegations SET audience='changed'"]],
    ["grant-policy","grants",[grantUpdate,"UPDATE contract_human_grants SET policy_revision='p2'"]],
    ["grant-owner","grants",[grantUpdate,"UPDATE contract_human_grants SET granted_by='google:replacement'"]],
    ["grant-project","grants",[grantUpdate,"UPDATE contract_human_grants SET project_id='other-project'"]],
    ["grant-location","grants",[grantUpdate,"UPDATE contract_human_grants SET location='EU'"]],
    ["grant-expiry","grants",[grantUpdate,"UPDATE contract_human_grants SET expires_at='2099-01-01T00:00:00.000Z'"]],
    ["request-action","requests",[requestUpdate,`UPDATE contract_requests SET action_digest='sha256:${"a".repeat(64)}'`]],
    ["request-release","requests",[requestUpdate,"UPDATE contract_requests SET release_id='replacement'"]],
  ])("detects changed %s despite equal row counts",async(name,category,queries)=>{
    await corrupt(name as string,queries as string[]);
    expect((await compare(name as string,"proven",1)).differences[category as string]).toEqual({changed:1,referenceOnly:0,restoredOnly:0});
  });
  it("detects replacement public verification material with the same key identity",async()=>{
    await corrupt("key-material",[keyUpdate,`UPDATE agent_verification_keys SET public_hex='${alternate}'`]);
    expect(await compare("key-material","proven",1)).toMatchObject({differences:{keys:{changed:1}},signatureVerified:false});
  });
  it.each([
    ["invalid-key-state",[keyUpdate,"UPDATE agent_verification_keys SET active=2"]],
    ["malformed-public-point",[keyUpdate,"UPDATE agent_verification_keys SET public_hex='invalid'"]],
    ["orphan-key",["DROP TRIGGER agent_key_no_delete","DELETE FROM agent_verification_keys"]],
    ["orphan-grant",["DROP TRIGGER human_grant_no_delete","DELETE FROM contract_human_grants"]],
    ["orphan-request",["DROP TRIGGER contract_request_no_delete","DELETE FROM contract_requests"]],
    ["orphan-proof",["DROP TRIGGER delegation_no_delete","DELETE FROM agent_delegations"]],
    ["wrong-agent",[delegationUpdate,"UPDATE agent_delegations SET agent_id='other-agent'"]],
    ["blank-audience",[delegationUpdate,"UPDATE agent_delegations SET audience=' '"]],
    ["control-audience",[delegationUpdate,"UPDATE agent_delegations SET audience=char(10)"]],
    ["self-grant",[grantUpdate,"UPDATE contract_human_grants SET granted_by=requester_id"]],
    ["invalid-action",[requestUpdate,"UPDATE contract_requests SET action_digest='wrong'"]],
    ["grant-before-request",[grantUpdate,"UPDATE contract_human_grants SET granted_at='2000-01-01T00:00:00.000Z'"]],
    ["invalid-expiry",[grantUpdate,"UPDATE contract_human_grants SET expires_at=granted_at"]],
    ["invalid-revocation-date",[delegationUpdate,"UPDATE agent_delegations SET revoked_at='2026-02-30T00:00:00.000Z'"]],
    ["early-revocation",[delegationUpdate,"UPDATE agent_delegations SET revoked_at='2000-01-01T00:00:00.000Z'"]],
    ["proof-before-grant",[proofUpdate,"UPDATE agent_delegation_proofs SET verified_at='2000-01-01T00:00:00.000Z'"]],
    ["proof-after-expiry",[proofUpdate,"UPDATE agent_delegation_proofs SET verified_at='2099-01-01T00:00:00.000Z'"]],
    ["case-folded-key",[keyUpdate,"UPDATE agent_verification_keys SET agent_id=upper(agent_id)"]],
    ["case-folded-grant",[grantUpdate,"UPDATE contract_human_grants SET id=upper(id)"]],
    ["case-folded-requester",[requestUpdate,"UPDATE contract_requests SET principal_id=upper(principal_id)"]],
    ["duplicate-delegation",["ALTER TABLE agent_delegations RENAME TO retained_delegations",
      "CREATE TABLE agent_delegations AS SELECT * FROM retained_delegations UNION ALL SELECT * FROM retained_delegations"]],
  ])("rejects %s with no partial report or identifier disclosure",async(name,queries)=>{
    await corrupt(name as string,queries as string[]);await compare(name as string,"proven",2);
  });
  it("rejects a proof dated after recorded revocation",async()=>{
    await corrupt("late-proof",[proofUpdate,"UPDATE agent_delegation_proofs SET verified_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 second')"],"withdrawn");
    await compare("late-proof","withdrawn",2);
  });
  it("ignores unrelated tenant damage but rejects its explicitly selected orphan records",async()=>{
    await corrupt("peer-damage",["INSERT INTO agent_delegation_proofs SELECT 'peer',delegation_id,verified_at FROM agent_delegation_proofs"]);
    expect(await compare("proven","peer-damage")).toMatchObject({delegationComparison:"equal"});
    await compare("proven","peer-damage",2,"peer");
    for(const tenant of ["T","missing","t' OR 1=1 --"," "])await compare("proven","peer-damage",2,tenant);
  });
  it("rejects missing columns and views even for an empty selected tenant",async()=>{
    await corrupt("missing-column",["ALTER TABLE agent_delegations RENAME COLUMN revoked_at TO removed"]);
    await compare("missing-column","proven",2,"peer");
    await corrupt("view",["ALTER TABLE agent_delegation_proofs RENAME TO retained_proofs","CREATE VIEW agent_delegation_proofs AS SELECT * FROM retained_proofs"]);
    await compare("view","proven",2,"peer");
  });
  it("rejects old-schema, same, linked, missing and journal-dependent files",async()=>{
    await compare("pre20","proven",2);await compare("proven","proven",2);
    await link(file("proven"),file("hard-link"));await compare("hard-link","proven",2);
    await compare("missing","proven",2);expect(await readdir(dir)).not.toContain("missing.sqlite");
    for(const suffix of ["-wal","-shm","-journal"]){
      const name="sidecar"+suffix;await copyFile(file("proven"),file(name));
      await writeFile(file(name)+suffix,"synthetic journal");await compare(name,"proven",2);
    }
    await copyFile(file("proven"),file("wal-mode"));await jobSqlite(file("wal-mode"),"first","PRAGMA journal_mode=WAL");
    await compare("wal-mode","proven",2);
  });
  it("bounds each inventory before validation",async()=>{
    const result=await exec(python,["-B","-c",`import importlib.util,sys
from pathlib import Path
sys.path.insert(0,'scripts')
spec=importlib.util.spec_from_file_location('checker','scripts/check-restore-delegations.py')
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
assert module.MAX_ROWS == 10000
module.MAX_ROWS=0
try:
    module.snapshot(Path(sys.argv[1]),'t')
except ValueError as error:
    assert str(error) == 'inventory limit'
else:
    raise AssertionError('overflow accepted')
`,file("proven")]);
    expect(result.stdout).toBe("");expect(result.stderr).toBe("");
  });
  it("requires an explicit tenant",async()=>{
    await expect(exec(python,["-B","scripts/check-restore-delegations.py","--restored",file("proven"),
      "--reference",file("unused")])).rejects.toMatchObject({code:2,stdout:""});
  });
});
