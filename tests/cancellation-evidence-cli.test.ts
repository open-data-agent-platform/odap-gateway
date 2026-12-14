import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { syntheticCancellationEvidence } from "./fixtures/cancellation-evidence";
import { settledInspectionFixture } from "./fixtures/settled-inspection";
import directSettlement from "./fixtures/settled-job.json";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { cancellationEvidenceMaxBytes, verifyCancellationEvidence } from "../lib/cancellation-evidence";
import { verifySettledEvidence } from "../lib/settled-evidence";

let dir:string,bundle:string,pin:string,json:string,invoke:Awaited<ReturnType<typeof buildDetachedVerifier>>;

async function pair(outcome: "cancelled" | "succeeded" | "failed" = "cancelled") {
  const {data:settled} = await settledInspectionFixture(outcome, 7);
  const request = await syntheticCancellationEvidence();
  const {claimedAt,claimedBy,maximumBytesBilled,jobId,location,projectId,actionTag,pendingReceiptId} = settled.job;
  const {claimAudience:audience,claimDigest:bodyDigest} = settled.delegation;
  request.actionDigest = settled.intent.actionDigest;
  request.audience = audience;
  request.job = {jobId,location,projectId,actionTag,pendingReceiptId};
  request.claim = {claimedAt,claimedBy,maximumBytesBilled,audience,bodyDigest};
  Object.assign(request.request,{jobId,audience,claimBodyDigest:bodyDigest,requestedAt:settled.observation.observedAt});
  return {request,settled};
}

async function save(value:unknown) {
  const path = join(dir,crypto.randomUUID()+".json"), content = canonicalControlJson(value);
  const digest = await sha256Text(content);
  await writeFile(path,content);
  await writeFile(path+".sha256",digest+"\n");
  return {path,pin:path+".sha256",digest,content};
}
describe("standalone cancellation request verifier",() => {
  beforeAll(async () => {
    dir=await mkdtemp(join(tmpdir(),"odap-cancel-evidence-")); bundle=join(dir,"request.json"); pin=join(dir,"pin.sha256");
    json=canonicalControlJson(await syntheticCancellationEvidence());
    await writeFile(bundle,json); await writeFile(pin,await sha256Text(json));
    invoke=await buildDetachedVerifier(dir,"verify-cancellation-evidence");
  },30000);
  afterAll(async () => { if(dir) await rm(dir,{recursive:true,force:true}); });
  it("runs outside the checkout with a separate required pin",async () => {
    const result=await invoke(bundle,"t","i","fixture",pin);
    expect(result.stderr).toBe(""); expect(JSON.parse(result.stdout)).toMatchObject({ consistent:true,
      issuerAuthenticated:false,cancellationConfirmed:false,scope:"recorded-request-only" });
  });
  describe("paired settlement",() => {
    it.each(["succeeded","failed","cancelled"] as const)("reports a charged %s job without inferring cancellation",async outcome => {
      const {request,settled} = await pair(outcome);
      if(outcome==="failed") request.request.requestedAt=request.claim.claimedAt;
      const a=await save(request), b=await save(settled);
      const result=await invoke(a.path,"t","i",request.audience,a.pin,"--settled",b.path,b.pin);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({consistent:true,issuerAuthenticated:false,cancellationConfirmed:false,
        scope:"recorded-request-and-settlement-only",requestDigest:a.digest,settlementDigest:b.digest,
        recordedOutcome:outcome,actualMicroUsd:7});
    });
    it.each(["contract","action","project","location","claimant","time","cap","digest","late request"])(
      "rejects independently valid pins with a conflicting %s",async field => {
        const {request,settled} = await pair();
        switch(field) {
          case "contract": request.contractId="unrelated"; break;
          case "action": {
            const other=await syntheticCancellationEvidence();
            request.actionDigest=other.actionDigest; request.job=other.job; break;
          }
          case "project": request.job.projectId="other-project"; break;
          case "location": request.job.location="EU"; break;
          case "claimant": request.claim.claimedBy="another-owner"; break;
          case "time": request.claim.claimedAt=settled.pending.recordedAt; break;
          case "cap": request.claim.maximumBytesBilled++; break;
          case "digest": request.claim.bodyDigest=request.request.claimBodyDigest="sha256:"+"1".repeat(64); break;
          case "late request": request.request.requestedAt=settled.final.recordedAt; break;
        }
        const a=await save(request), b=await save(settled);
        const scope={tenantId:"t",intentId:"i",audience:request.audience};
        await verifyCancellationEvidence(a.content,scope,a.digest);
        await verifySettledEvidence(b.content,scope,b.digest);
        await expect(invoke(a.path,"t","i",scope.audience,a.pin,"--settled",b.path,b.pin))
          .rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringMatching(/^Evidence scope mismatch\r?\n$/)});
      });
    it("requires a delegated settlement for the externally selected audience",async () => {
      const {request,settled}=await pair();
      const a=await save(request);
      Object.assign(settled.delegation,{claimAudience:"other",admissionAudience:"other",observedAudience:"other",billedAudience:"other"});
      for(const value of [directSettlement,settled]) {
        const b=await save(value);
        await expect(invoke(a.path,"t","i",request.audience,a.pin,"--settled",b.path,b.pin))
          .rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringMatching(/^Evidence scope mismatch\r?\n$/)});
      }
    });
    it("requires both independent pins and never prints partial success",async () => {
      const {request,settled}=await pair();
      const a=await save(request), b=await save(settled);
      const args=[a.path,"t","i",request.audience];
      for(const tail of [["--settled",b.path],["--settled",b.path,""],["--other",b.path,b.pin]])
        await expect(invoke(...args,a.pin,...tail)).rejects.toMatchObject({code:2,stdout:""});
      for(const [first,last] of [[a.pin,a.pin],[b.pin,b.pin]])
        await expect(invoke(...args,first,"--settled",b.path,last))
          .rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringMatching(/^Evidence checksum mismatch\r?\n$/)});
      await writeFile(b.pin,"private data");
      await expect(invoke(...args,a.pin,"--settled",b.path,b.pin))
        .rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringMatching(/^Invalid pin\r?\n$/)});
    });
  });
  it.each([["peer","i","fixture"],["t","other","fixture"],["t","i","other"]])("rejects wrong scope %s/%s/%s",async (...scope) => {
    await expect(invoke(bundle,...scope,pin)).rejects.toMatchObject({ code:1,stdout:"",stderr:expect.stringContaining("scope mismatch") });
  });
  it("does not invent a checksum or audience when one is missing",async () => {
    await expect(invoke(bundle,"t","i","fixture")).rejects.toMatchObject({code:2,stdout:""});
    await expect(invoke(bundle,"t","i","",pin)).rejects.toMatchObject({code:2,stdout:""});
  });
  it("rejects a consistent actor replacement against the retained checksum",async () => {
    const data=JSON.parse(json); data.request.requestedBy="other";
    const file=join(dir,"altered.json"); await writeFile(file,canonicalControlJson(data));
    await expect(invoke(file,"t","i","fixture",pin)).rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringContaining("checksum mismatch")});
  });
  it("rejects contradictory request attribution even with a matching checksum",async () => {
    const data=JSON.parse(json); data.request.audience="other";
    const file=join(dir,"contradiction.json"),value=canonicalControlJson(data); await writeFile(file,value);
    await writeFile(file+".sha256",await sha256Text(value));
    await expect(invoke(file,"t","i","fixture",file+".sha256")).rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/)});
  });
  it("refuses private malformed, invalid UTF-8, BOM and oversized files without echoing them",async () => {
    const file=join(dir,"private-path.json");
    for(const bytes of [Buffer.from("private-content"),Buffer.from([0xff]),Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from(json)]),Buffer.alloc(cancellationEvidenceMaxBytes+1)]) {
      await writeFile(file,bytes);
      await expect(invoke(file,"t","i","fixture",pin)).rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringMatching(/^Unreadable or invalid evidence input\r?\n$/)});
    }
  });
});
