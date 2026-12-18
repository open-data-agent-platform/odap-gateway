import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDetachedVerifier } from "./fixtures/detached-verifier";
import { syntheticCancellationEvidence } from "./fixtures/cancellation-evidence";
import { settledInspectionFixture } from "./fixtures/settled-inspection";
import { settlement } from "./fixtures/settled-history";
import directSettlement from "./fixtures/settled-job.json";
import { canonicalControlJson, sha256Text } from "../lib/control-objects";
import { cancellationEvidenceMaxBytes, verifyCancellationEvidence } from "../lib/cancellation-evidence";
import { verifySettledEvidence } from "../lib/settled-evidence";

let dir:string,bundle:string,pin:string,json:string,invoke:Awaited<ReturnType<typeof buildDetachedVerifier>>;

async function pair(outcome: "cancelled" | "succeeded" | "failed" = "cancelled", id = "i", amount = 7) {
  const {data:settled} = await settledInspectionFixture(outcome, amount);
  if (id !== "i") {
    const job = await settlement(id);
    Object.assign(settled, job, { profile: settled.profile });
    settled.final.outcome = settled.observation.outcome = outcome;
    settled.bill.actualMicroUsd = settled.settlement.actualMicroUsd = amount;
  }
  const request = await syntheticCancellationEvidence();
  request.intentId = id;
  request.contractId = settled.intent.contractId;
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

type Pair = Awaited<ReturnType<typeof pair>>;
async function archive(rows: Pair[], role: "request" | "sql", indexed = false) {
  const folder = await mkdtemp(join(dir,"private-"));
  const paths: string[] = [], lines: string[] = [], batches: string[] = [];
  for (const [i, row] of rows.entries()) {
    const data = role === "request" ? row.request : row.settled;
    const content = canonicalControlJson(data);
    const path = join(folder,(i+1)+"."+role+".json");
    await writeFile(path,content);
    paths.push(path);
    const audience = role === "request" ? row.request.audience : row.settled.delegation.claimAudience;
    lines.push(JSON.stringify([row.request.intentId,await sha256Text(content),audience]));
  }
  const list = join(folder,"list"), pin = list+".sha256";
  let text = lines.join("\r\n")+"\r\n";
  if (indexed) {
    const digests = [];
    for (let i=0; i<lines.length; i+=100) {
      const path = list+"."+i, part = lines.slice(i,i+100).join("\n");
      await writeFile(path,part);
      batches.push(path);
      digests.push(await sha256Text(part));
    }
    text = digests.join("\n")+"\n";
  }
  await writeFile(list,text);
  await writeFile(pin,await sha256Text(text));
  const files = indexed ? ["--batches",...batches,"--bundles",folder] : paths;
  const args = role === "request" ? ["--pinned-inventory",pin,list,"t",...files] : ["--settled",pin,list,...files];
  return {args,paths,pin,list,batches,folder};
}

type Archive = Awaited<ReturnType<typeof archive>>;
function checkpoint(requests: Archive, bills: Archive) {
  const inputs = (a: Archive) => [a.pin,a.list,...(a.batches.length ? ["--batches",...a.batches] : [])];
  return ["--checkpoint",...inputs(requests),"--bills",...inputs(bills)];
}

function history(current: Archive, previous: Archive, role: "request" | "sql" = "sql") {
  const lists = ["--"+role+"-history",current.pin,current.list,previous.pin,previous.list];
  if (role === "request") lists.push("t");
  if (!current.batches.length && !previous.batches.length) return [...lists,...current.paths];
  return [...lists,...(current.batches.length ? ["--batches",...current.batches] : []),
    ...(previous.batches.length ? ["--earlier-batches",...previous.batches] : []),"--bundles",current.folder];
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
  describe("pinned request inventories",() => {
    it("matches reordered request outcomes without charging unrelated settlements",async () => {
      const a=await pair("succeeded","alpha",Number.MAX_SAFE_INTEGER);
      const b=await pair("cancelled","bravo",7), c=await pair("failed","charlie",0);
      const d=await pair("cancelled","delta",0), extra=await pair("failed","extra",99);
      const requests=await archive([a,b,c,d],"request"), sql=await archive([d,extra,c,b,a],"sql");
      const result=await invoke(...requests.args,...sql.args,"--require-settled");
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toMatch(/alpha|bravo|charlie|private-|test-gateway|claimedBy|requestedBy|bill:|odap_/);
      expect(JSON.parse(result.stdout)).toMatchObject({verifiedRequests:4,issuerAuthenticated:false,cancellationConfirmed:false,
        archiveCompletenessVerified:false,requireSettled:true,requiresReview:false,settlements:{
          verified:5,matched:4,unrelated:1,unmatchedRequestLines:[],outcomes:{succeeded:1,failed:1,cancelled:2},
          chargedCancellations:1,cancelledMicroUsd:"7",totalMicroUsd:"9007199254740998"}});
    });
    it("separates unchecked requests from unmatched rows and a verified zero bill",async () => {
      const a=await pair("cancelled","one",0), b=await pair("failed","two");
      const requests=await archive([b,a],"request"), sql=await archive([a],"sql");
      const unchecked=await invoke(...requests.args);
      expect(JSON.parse(unchecked.stdout)).toMatchObject({verifiedRequests:2,settlements:null});
      const compared=await invoke(...requests.args,...sql.args);
      expect(JSON.parse(compared.stdout)).toMatchObject({requiresReview:false,settlements:{
        matched:1,unmatchedRequestLines:[1],totalMicroUsd:"0",cancelledMicroUsd:"0",chargedCancellations:0}});
      const strict=await invoke(...requests.args,...sql.args,"--require-settled").catch(e=>e);
      expect(strict.code).toBe(1);
      expect(strict.stderr).toBe("");
      expect(JSON.parse(strict.stdout)).toMatchObject({requiresReview:true,settlements:{unmatchedRequestLines:[1]}});
      const none=await invoke(...(await archive([b],"request")).args,...sql.args);
      expect(JSON.parse(none.stdout).settlements).toMatchObject({matched:0,totalMicroUsd:null,cancelledMicroUsd:null});
    });
    it("reconciles 101 indexed requests against independently ordered batches",async () => {
      const rows=await Promise.all(Array.from({length:101},(_,i)=>pair("cancelled","item"+i)));
      const requests=await archive(rows,"request",true), sql=await archive([...rows].reverse(),"sql",true);
      const result=await invoke(...requests.args,...sql.args);
      expect(JSON.parse(result.stdout)).toMatchObject({verifiedRequests:101,requestBatches:[{firstLine:1,listed:100},{firstLine:101,listed:1}],
        settlements:{verified:101,matched:101,totalMicroUsd:"707",unmatchedRequestLines:[]}});
      const flat=await archive(rows.slice(0,100),"sql");
      const missing=await invoke(...requests.args,...flat.args,"--require-settled").catch(e=>e);
      expect(missing.code).toBe(1);
      expect(JSON.parse(missing.stdout).settlements).toMatchObject({matched:100,unmatchedRequestLines:[101]});
      await writeFile(sql.batches[1],"changed");
      await expect(invoke(...requests.args,...sql.args)).rejects.toMatchObject({code:1,stdout:""});
    },30000);
    it("requires a delegated audience for requests and rejects a direct settlement with the same intent",async () => {
      const row=await pair(), requests=await archive([row],"request");
      const file=await save(directSettlement);
      const text=JSON.stringify(["i",file.digest,null]);
      const list=join(dir,"direct-list");
      await writeFile(list,text);
      await writeFile(list+".sha256",await sha256Text(text));
      await expect(invoke(...requests.args,"--settled",list+".sha256",list,file.path))
        .rejects.toMatchObject({code:1,stdout:"",stderr:expect.stringContaining("Evidence scope mismatch")});
      const noAudience=JSON.stringify(["i",await sha256Text(canonicalControlJson(row.request)),null]);
      await writeFile(requests.list,noAudience);
      await writeFile(requests.pin,await sha256Text(noAudience));
      await expect(invoke(...requests.args)).rejects.toMatchObject({code:1,stdout:""});
    });
    it.each(["chronology","audience","claim","request contract","bill","reservation","contract reuse","duplicate intent"])(
      "rejects conflicting batch %s without partial results",async field => {
        const a=await pair("succeeded","first"), b=await pair("failed","second");
        if(field==="chronology") b.request.request.requestedAt=b.settled.final.recordedAt;
        if(field==="audience") b.request.audience=b.request.request.audience=b.request.claim.audience="elsewhere";
        if(field==="claim") b.request.claim.maximumBytesBilled++;
        if(field==="request contract") b.request.contractId=a.request.contractId;
        if(field==="bill") b.settled.bill.reference=a.settled.bill.reference;
        if(field==="reservation") b.settled.intent.reservationId=b.settled.contract.reservationId=a.settled.intent.reservationId;
        if(field==="contract reuse") b.request.contractId=a.settled.intent.contractId;
        const requests=await archive(field==="contract reuse"?[b]:field==="duplicate intent"?[a,a]:[a,b],"request");
        const sql=await archive(field==="contract reuse"?[a]:[a,b],"sql");
        await expect(invoke(...requests.args,...sql.args)).rejects.toMatchObject({code:1,stdout:""});
      });
    it("checks both list pins, tenant and all files even for unrelated jobs",async () => {
      const a=await pair("succeeded","first"), b=await pair("failed","second");
      const requests=await archive([a],"request"), sql=await archive([a,b],"sql");
      const invalid={code:1,stdout:""};
      await expect(invoke(...requests.args.map(v=>v==="t"?"peer":v),...sql.args)).rejects.toMatchObject(invalid);
      for(const [first,last] of [[requests.pin,sql.pin],[sql.pin,requests.pin]]) {
        const args=[...requests.args,...sql.args].map(v=>v===first?last:v);
        await expect(invoke(...args)).rejects.toMatchObject(invalid);
      }
      await writeFile(sql.paths[1],"private-evidence");
      const error=await invoke(...requests.args,...sql.args).catch(e=>e);
      expect(error).toMatchObject(invalid);
      expect(error.stderr).not.toMatch(/private-|first|second/);
      await writeFile(requests.paths[0],"private-evidence");
      await expect(invoke(...requests.args)).rejects.toMatchObject(invalid);
    });
    it("rejects incomplete inventory arguments without falling back to single verification",async () => {
      const {args}=await archive([await pair()],"request");
      for(const tail of [["--settled"],["--require-settled"],["--settled","a","b"],["--settled","a","b","--bundles","x"],
        ["--settled","a","b","c","--require-settled","--require-settled"]]) {
        await expect(invoke(...args,...tail)).rejects.toMatchObject({code:2,stdout:""});
      }
    });
  });
  describe("registered checkpoint order", () => {
    type Round = [Archive, Archive];
    async function register(rounds: Round[], tenant = "t", ending = "\n") {
      const rows = [];
      for (const [req, sql] of rounds) {
        rows.push(JSON.stringify([tenant, await readFile(req.pin,"utf8"), await readFile(sql.pin,"utf8")]));
      }
      const list = join(dir,crypto.randomUUID()+".jsonl");
      const bytes = rows.join(ending)+ending, digest = await sha256Text(bytes);
      await writeFile(list,bytes);
      await writeFile(list+".pin",digest);
      return { list, digest, paths: [list+".pin",list] };
    }

    async function snapshots() {
      const a = await pair("cancelled","alpha",3), b = await pair("failed","bravo",0);
      const req = await archive([a,b],"request"), rev = await archive([b,a],"request",true);
      const sql = await archive([b,a],"sql"), idx = await archive([a,b],"sql",true);
      const start: Round = [req,sql], mid: Round = [rev,sql], end: Round = [rev,idx];
      const endpoints = [...history(rev,req,"request"),...history(idx,sql)];
      return { start, mid, end, endpoints };
    }

    it("detects a wholly omitted round even when both endpoints and strict settlement pass", async () => {
      const { start, mid, end, endpoints } = await snapshots();
      const order = await register([start,mid,end]);
      const baseline = JSON.parse((await invoke(...endpoints,"--require-settled")).stdout);
      expect(baseline.requiresReview).toBe(false);
      expect(baseline).not.toHaveProperty("checkpointOrder");
      await expect(invoke("--explain",...endpoints,"--checkpoint-order",...order.paths,"--require-settled"))
        .rejects.toMatchObject({code:1,signal:null,stdout:"",stderr:"Evidence history mismatch\n"});
    });
    it("allows two endpoints, repeated rounds and an independently retained prefix", async () => {
      const { start, mid, end, endpoints } = await snapshots();
      const two = await register([start,end]);
      const short = JSON.parse((await invoke(...endpoints,"--checkpoint-order",...two.paths)).stdout);
      expect(short.checkpoints).toHaveLength(2);
      expect(short.checkpointOrder).toEqual({digest:two.digest,listed:2,captureOrderVerified:false});
      const earlier = await register([start,mid],"t","\r\n");
      const order = await register([start,mid,mid,end]);
      const result = await invoke("--explain",...endpoints,...checkpoint(...mid),...checkpoint(...mid),
        "--checkpoint-order",...order.paths,"--previous-order",...earlier.paths,"--require-settled");
      const report = JSON.parse(result.stdout);
      expect(report.checkpointOrder).toEqual({digest:order.digest,listed:4,captureOrderVerified:false,
        previousDigest:earlier.digest,retained:2,appended:2});
      expect(report.archiveCompletenessVerified).toBe(false);
      expect(report.checkpoints.map((s:{firstMatched:{totalMicroUsd:string|null}})=>s.firstMatched.totalMicroUsd))
        .toEqual(["3",null,null,null]);
      expect(result.stderr).toContain("Checkpoint register: 4 rounds matched");
      expect(result.stderr).not.toMatch(/sha256:|alpha|bravo|jsonl/);
    });
    it.each(["insert","swap","wrong bill","wrong request","previous branch","truncated","tenant"])(
      "rejects %s despite valid inventory contents and per-list pins", async fault => {
        const { start, mid, end, endpoints } = await snapshots();
        const other: Round = [start[0],end[1]];
        const order = await register([start,mid,other,end],fault==="tenant"?"peer":"t");
        const rounds: Round[] = [mid,other];
        if (fault==="insert") rounds.unshift(mid);
        if (fault==="swap") rounds.reverse();
        if (fault==="wrong bill") rounds[0] = end;
        if (fault==="wrong request") rounds[0] = start;
        const previous = fault==="previous branch" ? await register([start,other])
          : fault==="truncated" ? await register([start,mid,other,end,end]) : undefined;
        const inputs = [...endpoints,...rounds.flatMap(r=>checkpoint(...r))];
        expect(JSON.parse((await invoke(...inputs)).stdout).settlements.matched).toBe(2);
        await expect(invoke(...inputs,"--checkpoint-order",...order.paths,
          ...(previous?["--previous-order",...previous.paths]:[])))
          .rejects.toMatchObject({code:1,signal:null,stdout:""});
      });
    it.each(["changed bytes","wrong previous pin","one row","extra column","wrong digest type"])(
      "withholds all results for %s", async fault => {
        const { start, end, endpoints } = await snapshots();
        const order = await register([start,end]);
        const previous = await register(fault==="one row"?[start]:[start,end],"t","\r\n");
        if (fault==="changed bytes") await writeFile(order.list," ",{flag:"a"});
        if (fault==="wrong previous pin") previous.paths[0] = order.paths[0];
        if (fault==="extra column" || fault==="wrong digest type") {
          const lines = (await readFile(order.list,"utf8")).trimEnd().split("\n");
          const row = JSON.parse(lines[0]);
          if (fault==="extra column") row.push("unexpected"); else row[1] = [row[1]];
          const bytes = JSON.stringify(row)+"\n"+lines[1];
          await writeFile(order.list,bytes);
          await writeFile(order.paths[0],await sha256Text(bytes));
        }
        await expect(invoke("--explain",...endpoints,"--checkpoint-order",...order.paths,"--previous-order",...previous.paths))
          .rejects.toMatchObject({code:1,signal:null,stdout:"",stderr:expect.not.stringContaining("jsonl")});
      });
    it("requires paired histories and one well-formed order option before opening files", async () => {
      const req = ["--request-history","p","q","o","l","t","a"], sql = ["--sql-history","p","q","o","l","b"];
      const order = ["--checkpoint-order","p","l"], both = [...req,...sql];
      for (const args of [[...req,...order],[...both,...order,...order],[...both,...order.slice(0,2)],
        [...both,"--previous-order","p","l"],[...both,...order,"--previous-order","p"],[...both,...order,"extra"],
        [...both,...order,"--checkpoint","p","l","--bills","p","l"]]) {
        await expect(invoke(...args)).rejects.toMatchObject({code:2,signal:null,stdout:"",stderr:expect.stringContaining("Usage:")});
      }
    });
  });
  describe("paired checkpoints",() => {
    it("counts only first matches, even when the bill arrives first and the lists are regrouped",async () => {
      const a=await pair("failed","alpha",Number.MAX_SAFE_INTEGER), b=await pair("cancelled","bravo",7);
      const c=await pair("succeeded","charlie",0), d=await pair("cancelled","delta",1);
      const old=await archive([d,a],"request"), earlier=await archive([b,d],"sql",true);
      const next=await archive([b,c,a,d],"request",true), sql=await archive([d,c,b,a],"sql");
      const mid=await archive([a,b,d],"request",true), more=await archive([d,a,b],"sql",true);
      const args=[...history(next,old,"request"),...history(sql,earlier)];
      expect(JSON.parse((await invoke(...args)).stdout)).not.toHaveProperty("checkpoints");
      const result=await invoke("--explain",...args,...checkpoint(mid,earlier),...checkpoint(next,more),"--require-settled");
      const r=JSON.parse(result.stdout);
      expect(r).toMatchObject({requiresReview:false,cancellationConfirmed:false,issuerAuthenticated:false,
        archiveCompletenessVerified:false,settlements:{matched:4,totalMicroUsd:"9007199254740999",cancelledMicroUsd:"8"}});
      expect(r.checkpoints).toMatchObject([
        {requests:2,settlements:2,unmatchedRequestLines:[3],firstMatched:{requestLines:[4],matched:1,totalMicroUsd:"1"}},
        {requests:3,settlements:2,unmatchedRequestLines:[3],firstMatched:{requestLines:[1],chargedCancellations:1,totalMicroUsd:"7"}},
        {requests:4,settlements:3,unmatchedRequestLines:[2],firstMatched:{requestLines:[3],outcomes:{failed:1},totalMicroUsd:"9007199254740991"}},
        {requests:4,settlements:4,unmatchedRequestLines:[],firstMatched:{requestLines:[2],outcomes:{succeeded:1},totalMicroUsd:"0"}},
      ]);
      for (const [index,[requests,bills]] of [[old,earlier],[mid,earlier],[next,more],[next,sql]].entries()) {
        expect(r.checkpoints[index].requestInventoryDigest).toBe(await readFile(requests.pin,"utf8"));
        expect(r.checkpoints[index].sqlInventoryDigest).toBe(await readFile(bills.pin,"utf8"));
      }
      expect(result.stderr).toContain("Checkpoint 2: first matches 1, unmatched requests 1.");
      expect(result.stderr).not.toMatch(/alpha|bravo|sha256:|private-/);
    });
    it("does not clear an outstanding request or charge twice on identical snapshots",async () => {
      const a=await pair("failed","alpha"), b=await pair("cancelled","bravo");
      const req=await archive([a,b],"request"), bills=await archive([a],"sql");
      const mid=checkpoint(req,bills);
      const result=await invoke(...history(req,req,"request"),...history(bills,bills),
        ...Array(8).fill(mid).flat(),"--require-settled").catch(e=>e);
      expect(result).toMatchObject({code:1,signal:null,stderr:""});
      const r=JSON.parse(result.stdout);
      expect(r.requiresReview).toBe(true);
      expect(r.checkpoints).toHaveLength(10);
      for(const step of r.checkpoints.slice(1)) expect(step).toMatchObject({unmatchedRequestLines:[2],
        firstMatched:{matched:0,totalMicroUsd:null,requestLines:[]}});
    });
    it.each(["request gap","unrelated bill gap","between rounds","extra request","extra bill","changed request","changed bill"])(
      "rejects %s even when the endpoints agree",async fault => {
        const a=await pair("succeeded","alpha"), b=await pair("failed","bravo"), c=await pair("failed","charlie");
        const d=await pair("cancelled","delta"), changed=await pair("cancelled","bravo",9);
        changed.request.request.requestedBy="other";
        const old=await archive([a,b],"request"), next=await archive([b,d,a],"request");
        const earlier=await archive([a,c],"sql"), sql=await archive([b,d,c,a],"sql");
        const args=[...history(next,old,"request"),...history(sql,earlier)];
        const base=JSON.parse((await invoke(...args,"--require-settled")).stdout);
        expect(base.requiresReview).toBe(false);
        const mid=await archive(fault==="request gap"?[a]:fault==="extra request"?[a,b,c]:
          fault==="changed request"?[changed,a]:[a,b],"request");
        const bills=await archive(fault==="unrelated bill gap"?[a]:fault==="extra bill"?[a,c,await pair("failed","extra")]:
          fault==="changed bill"?[a,c,changed]:[a,c],"sql");
        const first=fault==="between rounds"?checkpoint(next,earlier):[];
        await expect(invoke("--explain",...args,...first,...checkpoint(mid,bills)))
          .rejects.toMatchObject({code:1,signal:null,stdout:"",stderr:"Evidence history mismatch\n"});
      });
    it.each(["request pin","SQL batch","SQL pin"])("reads and checks each intermediate %s",async fault => {
      const a=await pair(), req=await archive([a],"request"), sql=await archive([a],"sql");
      const mid=await archive([a],"request"), bills=await archive([a],"sql",true);
      if(fault==="request pin") mid.pin=sql.pin;
      if(fault==="SQL pin") bills.pin=req.pin;
      if(fault==="SQL batch") await writeFile(bills.batches[0],"\n",{flag:"a"});
      await expect(invoke(...history(req,req,"request"),...history(sql,sql),...checkpoint(mid,bills)))
        .rejects.toMatchObject({code:1,signal:null,stdout:"",stderr:"Unreadable or invalid evidence input\n"});
    });
    it("rejects incomplete, unpaired, misplaced or excessive inputs before reading files",async () => {
      const req=["--request-history","p","l","q","o","t","r"], sql=["--sql-history","p","l","q","o","b"];
      const mid=["--checkpoint","p","l","--bills","q","o"];
      for (const args of [[...req,...mid],[...req,...mid,...sql],[...req,"--settled","p","l","b",...mid],
        ["--pinned-inventory","p","l","t","r",...sql,...mid],[...req,...sql,...mid.slice(0,-1)],
        [...req,...sql,...mid,"--batches"],[...req,...sql,...mid,"stray"],[...req,...sql,...Array(9).fill(mid).flat()]]) {
        await expect(invoke(...args)).rejects.toMatchObject({code:2,signal:null,stdout:"",stderr:expect.stringContaining("Usage:")});
      }
    });
  });
  describe("retained request inventories",() => {
    it("refuses to clear review by omitting an unmatched request from the next list",async () => {
      const a=await pair("cancelled","paid"), b=await pair("failed","waiting");
      const old=await archive([a,b],"request"), next=await archive([a],"request");
      const sql=await archive([a],"sql");
      const strict=[...sql.args,"--require-settled"];
      const before=await invoke(...old.args,...strict).catch(e=>e);
      expect(before).toMatchObject({code:1,signal:null});
      expect(JSON.parse(before.stdout).settlements.unmatchedRequestLines).toEqual([2]);
      const current=JSON.parse((await invoke(...next.args,...strict)).stdout);
      expect(current.requiresReview).toBe(false);
      expect(current).not.toHaveProperty("requestContinuity");
      await expect(invoke("--explain",...history(next,old,"request"),...strict))
        .rejects.toMatchObject({code:1,signal:null,stdout:"",stderr:"Evidence history mismatch\n"});
    });
    it("partitions both histories by current request line without double counting costs",async () => {
      const [a,b,c,d,e,f]=await Promise.all(["alpha","bravo","charlie","delta","echo","foxtrot"]
        .map((id,i)=>pair("cancelled",id,i+1)));
      const old=await archive([a,b,c],"request",true), next=await archive([f,b,d,c,a,e],"request");
      const earlier=await archive([d,a],"sql"), sql=await archive([e,a,b,d],"sql",true);
      const args=[...history(next,old,"request"),...history(sql,earlier),"--require-settled"];
      const result=await invoke("--explain",...args).catch(e=>e);
      expect(result).toMatchObject({code:1,signal:null});
      expect(result.stderr).toContain("Earlier requests: 3 retained; 3 added.");
      expect(result.stderr).toContain("Earlier SQL inventory retained.");
      expect(result.stderr+result.stdout).not.toMatch(/alpha|bravo|charlie|delta|foxtrot|private-|odap_/);
      const report=JSON.parse(result.stdout);
      expect(report).toMatchObject({requiresReview:true,issuerAuthenticated:false,cancellationConfirmed:false,
        archiveCompletenessVerified:false,requestContinuity:{retained:3,addedRequestLines:[1,3,6],
          previousInventoryDigest:expect.stringMatching(/^sha256:/),earlierBatches:[{firstLine:1,listed:3}]},
        settlements:{matched:4,totalMicroUsd:"12",unmatchedRequestLines:[1,4],
          continuity:{retained:{matched:2,totalMicroUsd:"5"},added:{matched:2,totalMicroUsd:"7",requestLines:[2,6]}}}});
      expect(report.settlements.continuity.byRequest).toEqual({
        retained:{earlierSettlementLines:[5],addedSettlementLines:[2],unmatchedLines:[4]},
        added:{earlierSettlementLines:[3],addedSettlementLines:[6],unmatchedLines:[1]}});
      const one=JSON.parse((await invoke(...history(next,old,"request"),...sql.args)).stdout);
      expect(one.requestContinuity).toEqual(report.requestContinuity);
      expect(one.settlements).not.toHaveProperty("continuity");
      await expect(invoke(...history(next,old,"request"),...history(earlier,sql)))
        .rejects.toMatchObject({code:1,stdout:"",stderr:"Evidence history mismatch\n"});
    });
    it("clears strict review after the pending request receives a verified zero bill",async () => {
      const a=await pair("cancelled","alpha",0), b=await pair("failed","bravo",2);
      const old=await archive([a,b],"request"), next=await archive([b,a],"request");
      const earlier=await archive([b],"sql"), sql=await archive([a,b],"sql");
      const result=await invoke(...history(next,old,"request"),...history(sql,earlier),"--require-settled");
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({requiresReview:false,requireSettled:true,
        requestContinuity:{retained:2,addedRequestLines:[]},
        settlements:{matched:2,unmatchedRequestLines:[],totalMicroUsd:"2",continuity:{
          added:{matched:1,totalMicroUsd:"0"},byRequest:{retained:{addedSettlementLines:[2],unmatchedLines:[]}}}}});
    });
    it("accepts reordered requests across index boundaries without requiring old exports",async () => {
      const rows=await Promise.all(Array.from({length:101},(_,i)=>pair("cancelled","r"+i)));
      const old=await archive(rows,"request",true), next=await archive([...rows].reverse(),"request",true);
      await rm(old.paths[0]);
      const args=history(next,old,"request");
      const report=JSON.parse((await invoke(...args)).stdout);
      expect(report).toMatchObject({verifiedRequests:101,settlements:null,
        requestContinuity:{retained:101,addedRequestLines:[],earlierBatches:[{firstLine:1,listed:100},{firstLine:101,listed:1}]}});
      await writeFile(old.batches[1],"different");
      await expect(invoke(...args)).rejects.toMatchObject({code:1,stdout:""});
    },30000);
    it.each(["requester","audience","pin","duplicate","bundle"])("withholds the report for changed %s",async fault => {
      const a=await pair("cancelled","alpha"), b=await pair("failed","bravo");
      const old=await archive(fault==="duplicate"?[a,a]:[a],"request");
      if(fault==="requester") a.request.request.requestedBy="changed-owner";
      if(fault==="audience") {
        // Keep the export digest identical: only the independently pinned audience differs.
        const row=JSON.parse(await readFile(old.list,"utf8"));
        row[2]="another-app";
        const list=JSON.stringify(row)+"\r\n";
        await writeFile(old.list,list);
        await writeFile(old.pin,await sha256Text(list));
      }
      const next=await archive([b,a],"request",true);
      if(fault==="pin") old.pin=next.pin;
      if(fault==="bundle") await writeFile(next.paths[1],"broken");
      if(fault==="requester"||fault==="audience") expect(JSON.parse((await invoke(...next.args)).stdout).verifiedRequests).toBe(2);
      const result=await invoke(...history(next,old,"request")).catch(e=>e);
      expect(result).toMatchObject({code:1,signal:null,stdout:""});
      if(fault==="requester"||fault==="audience") expect(result.stderr).toBe("Evidence history mismatch\n");
      expect(result.stderr).not.toMatch(/alpha|bravo|private-|changed-owner|another-app/);
    });
    it("requires both pins, both lists, a tenant and a current request source",async () => {
      const args=["--request-history","p","l","q","old","t"];
      for(const input of [args,args.slice(0,4),[...args,"--require-settled"],[...args,"f","--require-settled"],
        [...args,"--earlier-batches","--bundles","dir"],[...args,"f","--request-history","p","l","q","old","t","f"]]) {
        await expect(invoke(...input)).rejects.toMatchObject({code:2,signal:null,stdout:""});
      }
    });
  });
  describe("settlement continuity for a fixed request list",() => {
    it("splits retained and new matches in request order, excluding unrelated SQL in both periods",async () => {
      const a=await pair("cancelled","alpha",0), b=await pair("failed","bravo",Number.MAX_SAFE_INTEGER);
      const c=await pair("cancelled","charlie",12), d=await pair("succeeded","delta",2);
      const unrelated=await pair("cancelled","other",35), extra=await pair("failed","extra",18);
      const requests=await archive([b,a,d,c],"request"), previous=await archive([unrelated,a],"sql");
      const current=await archive([extra,c,a,b,unrelated],"sql");
      const args=[...requests.args,...history(current,previous)];
      const result=await invoke(...args);
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toMatch(/alpha|bravo|charlie|delta|private-|test-gateway|bill:|odap_/);
      const report=JSON.parse(result.stdout);
      expect(report).toMatchObject({requiresReview:false,archiveCompletenessVerified:false,cancellationConfirmed:false,
        settlements:{matched:3,verified:5,unrelated:2,unmatchedRequestLines:[3],totalMicroUsd:"9007199254741003",
          continuity:{previousInventoryDigest:expect.stringMatching(/^sha256:/),
            retained:{matched:1,totalMicroUsd:"0",cancelledMicroUsd:"0",chargedCancellations:0},
            added:{matched:2,requestLines:[1,4],outcomes:{failed:1,succeeded:0,cancelled:1},chargedCancellations:1,
              cancelledMicroUsd:"12",totalMicroUsd:"9007199254741003"}}}});
      expect(report.settlements.continuity).not.toHaveProperty("byRequest");
      const strict=await invoke(...args,"--require-settled").catch(e=>e);
      expect(strict).toMatchObject({code:1,stderr:""});
      expect(JSON.parse(strict.stdout)).toEqual({...report,requiresReview:true,requireSettled:true});
      const explained=await invoke("--explain",...args,"--require-settled").catch(e=>e);
      expect(explained).toMatchObject({code:1,signal:null,stdout:strict.stdout});
      expect(explained.stderr).toMatch(/^REVIEW REQUIRED:/);
      expect(explained.stderr).toContain("Unmatched requests: 1");
      expect(explained.stderr).toContain("Matched SQL cost: 9007199254741003 micro-USD");
      expect(explained.stderr).not.toMatch(/alpha|bravo|charlie|delta|sha256:|private-/);
      const single=await invoke(...requests.args,...current.args);
      expect(JSON.parse(single.stdout).settlements).not.toHaveProperty("continuity");
    });
    it("distinguishes no new matches from a matched zero bill on reordered indexed histories",async () => {
      const a=await pair("failed","a",0), b=await pair("cancelled","b",9);
      const requests=await archive([a],"request"), old=await archive([a,b],"sql",true), current=await archive([b,a],"sql");
      const result=await invoke(...requests.args,...history(current,old),"--require-settled");
      expect(JSON.parse(result.stdout).settlements.continuity).toMatchObject({
        earlierBatches:[{firstLine:1,listed:2}],retained:{matched:1,totalMicroUsd:"0",cancelledMicroUsd:null},
        added:{matched:0,requestLines:[],totalMicroUsd:null,cancelledMicroUsd:null}});
      await writeFile(old.batches[0],"changed");
      await expect(invoke(...requests.args,...history(current,old))).rejects.toMatchObject({code:1,stdout:""});
    });
    it("tracks new matches across batch boundaries using only current SQL files",async () => {
      const rows=await Promise.all(Array.from({length:101},(_,i)=>pair("cancelled","history"+i)));
      const requests=await archive(rows,"request",true), old=await archive(rows.slice(0,100),"sql");
      const current=await archive([...rows].reverse(),"sql",true);
      const args=[...requests.args,...history(current,old),"--require-settled"];
      const report=JSON.parse((await invoke(...args)).stdout);
      expect(report.settlements).toMatchObject({matched:101,unmatchedRequestLines:[],continuity:{
        retained:{matched:100,cancelledMicroUsd:"700"},added:{matched:1,requestLines:[101],cancelledMicroUsd:"7"}}});
      await writeFile(current.paths[100],"changed");
      await expect(invoke(...args)).rejects.toMatchObject({code:1,stdout:""});
    },30000);
    it.each(["missing match","missing unrelated","replaced bill","rebound audience","wrong earlier pin"])(
      "withholds the continuity report for %s",async failure => {
        const a=await pair("cancelled","first",6), b=await pair("failed","other");
        const requests=await archive([a],"request");
        const oldRow=structuredClone(a);
        if(failure==="rebound audience") oldRow.settled.delegation.claimAudience="elsewhere";
        if(failure==="replaced bill") oldRow.settled.bill.actualMicroUsd=oldRow.settled.settlement.actualMicroUsd=7;
        const old=await archive([oldRow,b],"sql",true);
        const current=await archive(failure==="missing match"?[b]:failure==="missing unrelated"?[a]:[b,a],"sql",true);
        if(failure==="wrong earlier pin") old.pin=current.pin;
        const result=await invoke(...requests.args,...history(current,old)).catch(e=>e);
        expect(result).toMatchObject({code:1,stdout:""});
        expect(result.stderr).not.toMatch(/first|other|private-|elsewhere/);
      });
    it("refuses incomplete or mixed history modes without opening files",async () => {
      const {args}=await archive([await pair()],"request");
      for(const tail of [["--sql-history"],["--sql-history","p","l","old","list"],
        ["--sql-history","p","l","--settled","list","f"],["--settled","a","b","c","--sql-history","p","l","o","m","f"],
        ["--sql-history","p","l","o","m","--earlier-batches","--bundles","dir"]]) {
        await expect(invoke(...args,...tail)).rejects.toMatchObject({code:2,stdout:""});
      }
    });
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
