import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deliverNextControlEvent as deliver, deliverControlBatch as drain,
  RetryableAuditSinkError } from "../lib/control-audit-delivery";
import { openAuditSink, auditSinkSchema } from "../integrations/audit/sqlite-sink";
import { persistControlObject } from "../lib/control-storage";
import { jobDatabase, jobSqlite } from "./fixtures/job-sqlite";

const exec = promisify(execFile);
let dir: string, source: string, baseline: string, sink: string;
const a = { db:jobDatabase(() => source), tenantId:"a", principalId:"owner" };
const b = { ...a,tenantId:"b" };
const sql = (q: string, p: string[] = []) => jobSqlite(source,"run",q,p);
const first = (q: string, p: string[] = []) => jobSqlite(source,"readonly-first",q,p);
const cursor = () => first("SELECT CAST(sequence AS TEXT) seq FROM control_audit_checkpoints WHERE tenant_id='a' AND consumer_id='archive'");
const receipt = (who: typeof a, id: string) => persistControlObject(who,"receipt",{schemaVersion:"0.1",tenantId:who.tenantId,
  id,intentId:"synthetic-attempt",contractId:null,semanticReleaseId:null,outcome:"denied",reason:"Missing release",recordedAt:"2026-01-01T00:00:00.000Z"});
const accept: Parameters<typeof deliver>[2] = async event => event;
const consume = (mode: string) => exec(process.execPath,[join(dir,"tests/fixtures/control-audit-consumer.js"),source,sink,mode]);
async function newSink(name: string) {
  sink = join(dir,name);
  await jobSqlite(sink,"run",auditSinkSchema);
}
async function checkPrefix(expectedExit: number, restored = source, retained = sink, tenant = "a", consumer = "archive",
  ahead: boolean | "first" = false) {
  const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const args = ["-B","scripts/check-restore-audit-prefix.py","--restored",restored,"--sink",retained,"--tenant",tenant,"--consumer",consumer];
  if (ahead) args.push(ahead === "first" ? "--before-first-ack" : "--check-ahead");
  const result = await exec(python,args).then(r => ({...r,code:0}), (e: {code:number;stdout:string;stderr:string}) => e);
  expect(result.code).toBe(expectedExit);
  if (expectedExit === 2) {
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe("No comparison: unusable snapshots, scope, checkpoint or event.");
    return;
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout);
}

describe("tenant audit stream checkpoint", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(),"odap-audit-cursor-"));
    source = baseline = join(dir,"baseline.db");
    await jobSqlite(source,"setup-v30");
    await sql("INSERT INTO control_tenants VALUES ('a','A'),('b','B')");
    await sql("INSERT INTO control_memberships VALUES ('a','owner','owner',1),('a','reader','reader',1),('b','owner','owner',1)");
    await receipt(a,"one"); await receipt(b,"peer"); await receipt(a,"two");
    await jobSqlite(source,"apply-audit-checkpoints");
    await exec(process.execPath,[require.resolve("typescript/bin/tsc"),"--noCheck","--module","commonjs","--target","es2022",
      "--rootDir",".","--outDir",dir,"tests/fixtures/control-audit-consumer.ts"]);
  },30000);
  beforeEach(async () => { source = join(dir,"source.db"); await copyFile(baseline,source); });
  afterAll(async () => { if (dir) await rm(dir,{recursive:true,force:true}); });

  it("binds the SQLite sink to its scope and rejects a changed replay before acknowledgment", async () => {
    await newSink("scoped.db");
    const archive = openAuditSink(sink, "a", "archive");
    try {
      await expect(deliver(b, "archive", archive.accept)).rejects.toThrow("scope");
      await expect(deliver(a, "other", archive.accept)).rejects.toThrow("scope");
      await expect(deliver(a, "archive", async event => {
        await archive.accept(event);
        return archive.accept({ ...event, actor: "changed" });
      })).rejects.toThrow("conflict");
      expect(await cursor()).toBeNull();
      expect(await drain(a, "archive", archive.accept, 3)).toEqual({ acknowledged: 2, reason: "idle" });
    } finally { archive.close(); }
    expect(await jobSqlite(sink,"readonly-first","SELECT count(*) n,sum(attempts) attempts FROM accepted"))
      .toEqual({ n: 2, attempts: 3 });
    expect(await checkPrefix(0)).toMatchObject({ matching: 2 });
  }, 30000);

  it("refuses missing, unrelated and altered SQLite sink schemas", async () => {
    const missing = join(dir, "absent.db");
    expect(() => openAuditSink(missing, "a", "archive")).toThrow();
    expect(await readdir(dir)).not.toContain("absent.db");
    expect(() => openAuditSink(source, "a", "archive")).toThrow();
    await newSink("changed-schema.db");
    const archive = openAuditSink(sink, "a", "archive");
    try {
      await jobSqlite(sink, "run", "CREATE TABLE unrelated(id TEXT)");
      await expect(deliver(a, "archive", archive.accept)).rejects.toThrow("schema");
      expect(await cursor()).toBeNull();
    } finally { archive.close(); }
    expect(await jobSqlite(sink,"readonly-first","SELECT count(*) n FROM accepted")).toEqual({ n: 0 });
  }, 30000);

  it("rolls back SQLite sink commit contention without a second offer", async () => {
    await newSink("reader.db");
    const archive = openAuditSink(sink, "a", "archive");
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const reader = new DatabaseSync(sink);
    const offer = vi.fn(archive.accept);
    try {
      reader.exec("BEGIN; SELECT * FROM accepted");
      await expect(drain(a, "archive", offer, 1)).rejects.toMatchObject({ errcode: 5 });
      expect(offer).toHaveBeenCalledTimes(1);
      expect(await cursor()).toBeNull();
      reader.exec("ROLLBACK");
      expect(reader.prepare("SELECT count(*) n FROM accepted").get()?.n).toBe(0);
      await expect(deliver(a, "archive", archive.accept)).resolves.toBe("acknowledged");
    } finally { reader.close(); archive.close(); }
  }, 30000);

  it("bounds SQLite sink writer contention and retries the same unacknowledged event", async () => {
    await newSink("busy.db");
    const archive = openAuditSink(sink, "a", "archive");
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const lock = new DatabaseSync(sink);
    const offers: string[] = [];
    try {
      lock.exec("BEGIN IMMEDIATE");
      await expect(drain(a, "archive", async event => {
        offers.push(event.objectId);
        return archive.accept(event);
      }, 1)).rejects.toBeInstanceOf(RetryableAuditSinkError);
      expect(offers).toEqual(["one", "one", "one"]);
      expect(await cursor()).toBeNull();
      expect(lock.prepare("SELECT count(*) n FROM accepted").get()?.n).toBe(0);

      const recovered = await drain(a, "archive", async event => {
        offers.push(event.objectId);
        try { return await archive.accept(event); }
        finally { if (lock.isTransaction) lock.exec("ROLLBACK"); }
      }, 1);
      expect(recovered.acknowledged).toBe(1);
      expect(offers).toEqual(["one", "one", "one", "one", "one"]);
      expect(lock.prepare("SELECT attempts FROM accepted").all()).toEqual([{ attempts: 1 }]);
      expect(await cursor()).not.toBeNull();
    } finally { lock.close(); archive.close(); }
  }, 30000);

  it("shares a bounded retry budget across events and retains committed progress", async () => {
    const offers: string[] = [];
    await expect(drain(a, "archive", async event => {
      offers.push(event.objectId);
      if (offers.length === 2) return event;
      throw new RetryableAuditSinkError();
    }, 2)).rejects.toBeInstanceOf(RetryableAuditSinkError);
    expect(offers).toEqual(["one", "one", "two", "two"]);
    const sink = vi.fn(accept);
    expect(await drain(a, "archive", sink, 1)).toEqual({ acknowledged: 1, reason: "limit" });
    expect(sink.mock.calls[0][0].objectId).toBe("two");
  }, 30000);

  it("does not retry a source failure even if it has the sink error type", async () => {
    const error = new RetryableAuditSinkError();
    const prepare = vi.fn(() => { throw error; });
    const sink = vi.fn(accept);
    await expect(drain({ ...a, db: { ...a.db, prepare } }, "archive", sink, 1)).rejects.toBe(error);
    expect(prepare).toHaveBeenCalledOnce();
    expect(sink).not.toHaveBeenCalled();
  });

  it("rechecks ownership before a retry and leaves the cursor untouched on loss", async () => {
    const sink = vi.fn(async () => {
      await sql("UPDATE control_memberships SET active=0 WHERE tenant_id='a' AND principal_id='owner'");
      throw new RetryableAuditSinkError();
    });
    await expect(drain(a, "archive", sink, 2)).rejects.toThrow("unavailable");
    expect(sink).toHaveBeenCalledOnce();
    expect(await cursor()).toBeNull();
  }, 30000);

  it("never redirects a retry to the next event after another worker advances", async () => {
    const sink = vi.fn(async () => {
      await deliver(a, "archive", accept);
      throw new RetryableAuditSinkError();
    });
    expect(await drain(a, "archive", sink, 2)).toEqual({ acknowledged: 0, reason: "cursor_changed" });
    expect(sink).toHaveBeenCalledOnce();
  }, 30000);

  it("cancels a retry without acknowledging and never retries a mismatched key", async () => {
    const controller = new AbortController();
    const sink = vi.fn(async () => {
      controller.abort();
      throw new RetryableAuditSinkError();
    });
    expect(await drain(a, "archive", sink, 1, controller.signal)).toEqual({ acknowledged: 0, reason: "aborted" });
    expect(sink).toHaveBeenCalledOnce();
    const mismatch = vi.fn<typeof accept>(async event => ({ ...event, sequence: "wrong" }));
    await expect(drain(a, "archive", mismatch, 1)).rejects.toThrow("not confirmed");
    expect(mismatch).toHaveBeenCalledOnce();
    expect(await cursor()).toBeNull();
  }, 30000);

  it("resumes a failed batch at the first unacknowledged tenant event", async () => {
    const offered: string[] = [];
    await expect(drain(a, "archive", async event => {
      offered.push(event.objectId);
      if (event.objectId === "two") throw new Error("sink offline");
      return event;
    }, 5)).rejects.toThrow("sink offline");
    expect(offered).toEqual(["one", "two"]);
    expect(await drain(a, "archive", async event => {
      offered.push(event.objectId);
      return event;
    }, 5)).toEqual({ acknowledged: 1, reason: "idle" });
    expect(offered).toEqual(["one", "two", "two"]);
  }, 30000);

  it("keeps the original batch scope if the caller reuses its access object", async () => {
    const scope = { ...a };
    const offered: string[] = [];
    expect(await drain(scope, "archive", async event => {
      offered.push(event.objectId);
      scope.tenantId = b.tenantId;
      return event;
    }, 3)).toEqual({ acknowledged: 2, reason: "idle" });
    expect(offered).toEqual(["one", "two"]);
  }, 30000);

  it("limits each batch and finishes an in-flight acknowledgment before stopping", async () => {
    const controller = new AbortController();
    const sink = vi.fn(accept);
    for (const limit of [0, -1, 0.5, 21, NaN, Infinity])
      await expect(drain(a, "archive", sink, limit)).rejects.toThrow("batch limit");
    expect(await drain(a, "archive", async event => {
      controller.abort();
      return event;
    }, 20, controller.signal)).toEqual({ acknowledged: 1, reason: "aborted" });
    expect(await drain(a, "archive", sink, 2, controller.signal)).toEqual({ acknowledged: 0, reason: "aborted" });
    expect(sink).not.toHaveBeenCalled();
    expect(await drain(a, "archive", sink, 1)).toEqual({ acknowledged: 1, reason: "limit" });
    expect(sink.mock.calls.map(([event]) => event.objectId)).toEqual(["two"]);
    expect(await deliver(a, "archive", accept)).toBe("idle");
  }, 30000);

  it("yields a batch on cursor contention without attributing another worker's progress", async () => {
    const result = await drain(a, "archive", async event => {
      expect(await deliver(a, "archive", accept)).toBe("acknowledged");
      return event;
    }, 5);
    expect(result).toEqual({ acknowledged: 0, reason: "cursor_changed" });
    const sink = vi.fn(accept);
    expect(await drain(a, "archive", sink, 5)).toEqual({ acknowledged: 1, reason: "idle" });
    expect(sink.mock.calls[0][0].objectId).toBe("two");
  }, 30000);

  it("compares retained events before the first acknowledgment without assuming delivery", async () => {
    await newSink("first.db");
    const check = (code: number) => checkPrefix(code,source,sink,"a","archive","first");
    await check(2);
    await expect(consume("crash")).rejects.toMatchObject({code:73});
    await checkPrefix(2);
    await checkPrefix(2,source,sink,"b","archive","first");
    await checkPrefix(2,source,sink,"a","other","first");
    await jobSqlite(sink,"run","INSERT INTO accepted VALUES('a','other','99','invalid',1)");
    expect(await check(0)).toEqual({ acknowledgedPrefix:"absent", resumeAuthorized:false,
      retained:{matching:1, missingAtSink:0, unexpectedAtSink:0, changed:0} });
    expect(await cursor()).toBeNull();
    await jobSqlite(sink,"run","UPDATE accepted SET payload=json_set(payload,'$.actor','changed') WHERE tenant='a' AND consumer='archive'");
    expect((await check(1)).retained.changed).toBe(1);
    await deliver(a,"archive",accept);
    await check(2);
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(source);
    try {
      db.exec("PRAGMA foreign_keys=OFF; DROP TRIGGER control_audit_checkpoint_advance");
      db.exec("UPDATE control_audit_checkpoints SET sequence=99999");
    } finally { db.close(); }
    await check(2);
  },30000);

  it("counts audit backlog by tenant and consumer without subtracting global sequence keys", async () => {
    const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
    const run = (tenant = "a", consumer = "archive") => exec(python, ["-B", "scripts/audit-backlog.py",
      "--snapshot", source, "--tenant", tenant, "--consumer", consumer]).then(r => JSON.parse(r.stdout));
    const high = "9007199254740993";
    await sql("INSERT INTO control_object_events(sequence,tenant_id,object_kind,object_id,actor) VALUES (9007199254740993,'a','fixture','high','owner')");
    const hash = async () => createHash("sha256").update(await readFile(source)).digest("hex");
    const before = await hash();
    expect(await run()).toMatchObject({ checkpoint: null, pending: 3, resumeAuthorized: false });
    expect(await hash()).toBe(before);
    await drain(a, "archive", accept, 2);
    expect(await run()).toEqual({ checkpoint: (await cursor()).seq, pending: 1, nextSequence: high, resumeAuthorized: false });
    expect((await run("a", "other")).pending).toBe(3);
    expect((await run("b")).pending).toBe(1);
    await deliver(a, "archive", accept);
    expect(await run()).toEqual({ checkpoint: high, pending: 0, nextSequence: null, resumeAuthorized: false });
    await expect(run("absent")).rejects.toMatchObject({ code: 2, stdout: "" });
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(source);
    try {
      db.exec("PRAGMA foreign_keys=OFF; DROP TRIGGER control_audit_checkpoint_advance");
      db.exec("UPDATE control_audit_checkpoints SET sequence=(SELECT sequence FROM control_object_events WHERE tenant_id='b')");
    } finally { db.close(); }
    await expect(run()).rejects.toMatchObject({ code: 2, stdout: "" });
  }, 30000);

  it("detects a missing first delivery despite a later matching event", async () => {
    await newSink("lost-first.db");
    const detached = join(dir,"no-ack.db");
    await copyFile(source,detached);
    await consume("restart");
    await consume("restart");
    await jobSqlite(sink,"run","DELETE FROM accepted WHERE json_extract(payload,'$.objectId')='one'");
    expect(await checkPrefix(1,detached,sink,"a","archive","first")).toMatchObject({
      acknowledgedPrefix:"absent", retained:{matching:1,missingAtSink:1}, resumeAuthorized:false });
  },30000);

  it("replays after process death between durable sink commit and source acknowledgment", async () => {
    await newSink("sink.db");
    await expect(consume("crash")).rejects.toMatchObject({code:73});
    expect(await cursor()).toBeNull();
    const saved = () => jobSqlite(sink,"readonly-first","SELECT seq,payload,attempts FROM accepted WHERE json_extract(payload,'$.objectId')='one'");
    const crash = await saved();
    expect(crash.attempts).toBe(1);
    expect(JSON.parse(crash.payload)).toMatchObject({tenantId:"a",objectKind:"receipt",objectId:"one",actor:"owner"});
    expect((await consume("restart")).stdout).toBe("acknowledged");
    expect(await cursor()).toEqual({seq:crash.seq});
    expect(await saved()).toEqual({...crash,attempts:2});
    expect((await consume("restart")).stdout).toBe("acknowledged");
    expect((await consume("restart")).stdout).toBe("idle");
    expect(await jobSqlite(sink,"readonly-first",`SELECT count(*) n,sum(attempts) attempts,
      sum(tenant!='a' OR json_extract(payload,'$.objectId') NOT IN ('one','two')) leaks FROM accepted`))
      .toEqual({n:2,attempts:3,leaks:0});
    await receipt(a,"three");
    expect((await consume("restart")).stdout).toBe("acknowledged");
  },20000);

  it("finds prefix loss and content drift even when count and largest accepted sequence agree", async () => {
    await newSink("retained.db");
    await sql("INSERT INTO control_object_events(sequence,tenant_id,object_kind,object_id,actor) VALUES (9007199254740993,'a','fixture','high','owner')");
    for (let i=0;i<3;i++) expect((await consume("restart")).stdout).toBe("acknowledged");
    const restored = join(dir,"restored.db");
    await copyFile(source,restored);
    expect(await cursor()).toEqual({seq:"9007199254740993"});
    expect(await checkPrefix(0,restored)).toEqual({acknowledgedPrefix:"equal",matching:3,missingAtSink:0,
      unexpectedAtSink:0,changed:0,sinkBeyondCheckpoint:0,resumeAuthorized:false});
    const mutate = (q: string, p: string[] = []) => jobSqlite(sink,"run",q,p);
    const seqOf = async (id: string) => (await first("SELECT CAST(sequence AS TEXT) seq FROM control_object_events WHERE object_id=?",[id])).seq;
    const middle = await seqOf("two"), peer = await seqOf("peer");
    // Identical keys retained for a different tenant or consumer cannot cover the gap.
    await mutate("INSERT INTO accepted SELECT 'b',consumer,seq,payload,1 FROM accepted WHERE seq=?",[middle]);
    await mutate("UPDATE accepted SET consumer='other' WHERE tenant='a' AND seq=?",[middle]);
    expect(await checkPrefix(1,restored)).toMatchObject({matching:2,missingAtSink:1,unexpectedAtSink:0});
    await mutate("INSERT INTO accepted SELECT 'a','archive',?,json_set(payload,'$.sequence',?),1 FROM accepted WHERE tenant='b' AND seq=?",[peer,peer,middle]);
    await mutate("UPDATE accepted SET payload=json_set(payload,'$.actor','altered') WHERE seq='9007199254740993'");
    const fingerprint = async () => ({
      files: (await readdir(dir)).sort(),
      source: createHash("sha256").update(await readFile(restored)).digest("hex"),
      sink: createHash("sha256").update(await readFile(sink)).digest("hex")
    });
    const before = await fingerprint();
    expect(await checkPrefix(1,restored)).toEqual({acknowledgedPrefix:"different",matching:1,missingAtSink:1,
      unexpectedAtSink:1,changed:1,sinkBeyondCheckpoint:0,resumeAuthorized:false});
    expect(await fingerprint()).toEqual(before);
  },30000);

  it("separates an unacknowledged sink commit from the prefix and fails closed on unusable inputs", async () => {
    await newSink("ahead.db");
    await checkPrefix(2); // No checkpoint yet is not a successful comparison.
    expect((await consume("restart")).stdout).toBe("acknowledged");
    await expect(consume("crash")).rejects.toMatchObject({code:73});
    expect(await checkPrefix(0)).toMatchObject({matching:1,sinkBeyondCheckpoint:1,resumeAuthorized:false});
    await checkPrefix(2,source,source);
    await checkPrefix(2,source,baseline);
    await checkPrefix(2,source,sink,"a","other");
    await checkPrefix(2,source,sink,"b","archive");
    const detached = join(dir,"sidecar.db");
    await copyFile(source,detached);
    expect(await checkPrefix(0,detached,sink)).toMatchObject({matching:1});
    await writeFile(detached+"-wal","synthetic",{flag:"wx"});
    await checkPrefix(2,detached,sink);
    await jobSqlite(sink,"run","UPDATE accepted SET seq='9223372036854775808' WHERE json_extract(payload,'$.objectId')='two'");
    await checkPrefix(2);
  },20000);

  it("checks the unacknowledged sink commit but ignores newer queued events", async () => {
    await newSink("crash-ahead.db");
    expect((await consume("restart")).stdout).toBe("acknowledged");
    await expect(consume("crash")).rejects.toMatchObject({code:73});
    await receipt(a,"queued");
    const check = (code: number) => checkPrefix(code,source,sink,"a","archive",true);
    await jobSqlite(sink,"run","INSERT INTO accepted VALUES('a','other','9223372036854775807','invalid',1)");
    expect(await check(0)).toEqual({ acknowledgedPrefix:"equal",matching:1,missingAtSink:0,unexpectedAtSink:0,
      changed:0,sinkBeyondCheckpoint:1,resumeAuthorized:false,ahead:{matching:1,missingAtSink:0,unexpectedAtSink:0,changed:0} });
    await jobSqlite(sink,"run",`UPDATE accepted SET payload=json_set(payload,'$.actor','changed')
      WHERE consumer='archive' AND json_extract(payload,'$.objectId')='two'`);
    expect(await check(1)).toMatchObject({acknowledgedPrefix:"equal",ahead:{matching:0,changed:1}});
    await jobSqlite(sink,"run","UPDATE accepted SET payload='invalid' WHERE consumer='archive' AND CAST(seq AS INTEGER)>?",
      [(await cursor()).seq]);
    await check(2);
    expect(await checkPrefix(0)).not.toHaveProperty("ahead");
  },30000);

  it("distinguishes a gap from a sink-only event beyond a restored cursor", async () => {
    await newSink("gap-ahead.db");
    expect((await consume("restart")).stdout).toBe("acknowledged");
    const restored = join(dir,"older.db");
    await copyFile(source,restored);
    await sql("INSERT INTO control_object_events(sequence,tenant_id,object_kind,object_id,actor) VALUES (9007199254740993,'a','fixture','high','owner')");
    for (let i=0;i<2;i++) expect((await consume("restart")).stdout).toBe("acknowledged");
    await jobSqlite(sink,"run","DELETE FROM accepted WHERE json_extract(payload,'$.objectId')='two'");
    expect(await checkPrefix(1,restored,sink,"a","archive",true)).toMatchObject({acknowledgedPrefix:"equal",
      matching:1,sinkBeyondCheckpoint:1,ahead:{missingAtSink:1,unexpectedAtSink:1,matching:0,changed:0}});
  },30000);

  it("isolates consumers and tenants and never checkpoints a failed or mismatched acceptance", async () => {
    await expect(deliver(a,"archive",async () => { throw new Error("Sink refused"); })).rejects.toThrow("Sink refused");
    for (const drift of [{tenantId:"b"},{consumerId:"other"},{sequence:"0"}])
      await expect(deliver(a,"archive",async e => ({...e,...drift}))).rejects.toThrow("not confirmed");
    expect(await cursor()).toBeNull();
    const received: string[] = [];
    const collect: typeof accept = async e => { received.push(e.tenantId+":"+e.objectId); return e; };
    for (const [who,id] of [[a,"archive"],[a,"other"],[b,"archive"]] as const)
      expect(await deliver(who,id,collect)).toBe("acknowledged");
    expect(received).toEqual(["a:one","a:one","b:peer"]);
    const never = vi.fn(accept);
    await expect(deliver({...a,principalId:"reader"},"archive",never)).rejects.toThrow("unavailable");
    await expect(deliver({...a,tenantId:"outside"},"archive",never)).rejects.toThrow("unavailable");
    expect(never).not.toHaveBeenCalled();
  });

  it("rechecks ownership on acknowledgment and does not let a slow consumer rewind a newer cursor", async () => {
    await expect(deliver(a,"archive",async e => {
      await sql("UPDATE control_memberships SET active=0 WHERE tenant_id='a' AND principal_id='owner'");
      return e;
    })).rejects.toThrow("inactive audit owner");
    expect(await cursor()).toBeNull();
    await sql("UPDATE control_memberships SET active=1 WHERE tenant_id='a' AND principal_id='owner'");
    await receipt(a,"three");
    const race: typeof accept = async e => {
      expect(await deliver(a,"archive",accept)).toBe("acknowledged");
      return e;
    };
    expect(await deliver(a,"archive",race)).toBe("cursor_changed");
    expect(await deliver(a,"archive",async e => {
      await race(e); await deliver(a,"archive",accept); return e;
    })).toBe("cursor_changed");
    expect(await deliver(a,"archive",accept)).toBe("idle");
    expect(await cursor()).toEqual(await first("SELECT CAST(sequence AS TEXT) seq FROM control_object_events WHERE tenant_id='a' AND object_id='three'"));
  },10000);

  it("prevents direct skips, rewinds, replacement or deletion and preserves 64-bit sequence keys", async () => {
    const start = "INSERT INTO control_audit_checkpoints(tenant_id,consumer_id,sequence,acknowledged_by)";
    const one = (await first("SELECT CAST(MIN(sequence) AS TEXT) seq FROM control_object_events WHERE tenant_id='a'")).seq;
    await expect(sql(start+" SELECT 'a','archive',MAX(sequence),'owner' FROM control_object_events WHERE tenant_id='a'")).rejects.toThrow("invalid initial");
    await deliver(a,"archive",accept);
    const before = await cursor();
    await expect(deliver(a,"archive",async e => {
      await sql("UPDATE control_memberships SET role='reader' WHERE tenant_id='a' AND principal_id='owner'");
      return e;
    })).rejects.toThrow("inactive audit owner");
    expect(await cursor()).toEqual(before);
    await sql("UPDATE control_memberships SET role='owner' WHERE tenant_id='a' AND principal_id='owner'");
    await sql("INSERT INTO control_object_events(sequence,tenant_id,object_kind,object_id,actor) VALUES (9007199254740993,'a','fixture','high','owner')");
    await expect(sql("UPDATE control_audit_checkpoints SET sequence=9007199254740993")).rejects.toThrow("invalid next");
    await deliver(a,"archive",accept);
    expect(await deliver(a,"archive",async e => { expect(e.sequence).toBe("9007199254740993"); return e; })).toBe("acknowledged");
    await expect(sql("UPDATE control_audit_checkpoints SET sequence=?",[one])).rejects.toThrow("invalid next");
    await expect(sql("INSERT OR REPLACE INTO control_audit_checkpoints VALUES ('a','archive',?,'owner')",[one])).rejects.toThrow("invalid initial");
    await expect(sql("DELETE FROM control_audit_checkpoints")).rejects.toThrow("cannot discard");
    expect(await cursor()).toEqual({seq:"9007199254740993"});
  },10000);
});
