import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "probe-ledger-"));
  mkdirSync(join(dir, "trino"));
  for (const name of ["ledger.py", "observe.py"]) {
    copyFileSync(join("integrations", "trino", name), join(dir, "trino", name));
  }
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const imports = `
import json, sqlite3, subprocess, sys
from dataclasses import replace
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
from trino.ledger import ProbeLedger, IncompleteLedger, StaleCheckpoint
from trino.observe import observe
path = Path("private cohort #1.db").absolute()
def unexpected(*args):
    raise AssertionError("unexpected callback")
def rejects(error, call):
    try:
        call()
    except error:
        return
    raise AssertionError("expected rejection")
def admit(*args):
    assert args == ("tenant", "cluster", "intent", "trace", "user")
    return "admitted"
def send(sql, headers):
    assert sql == "SELECT 1"
    assert headers == {"X-Trino-Trace-Token":"trace","X-Trino-Source":"odap-probe"}
    with Path("calls").open("a") as log:
        log.write("1")
    return {"id":"query", "data":[["private-result"]]}
def run(ledger, decide=admit, submit=send):
    return ledger.probe_once("intent", "trace", "user", decide, submit)
def client(ledger):
    return json.loads(ledger.client_bytes())
def correlate(ledger, events):
    return observe(client(ledger), dict(profile="odap-trino-probe/v1",
                   tenantId="tenant", clusterId="cluster", events=events))
`;

function exercise(body: string) {
  const script = imports + `
ledger = ProbeLedger.create(path, "tenant", "cluster")
def child(code):
    result = subprocess.run([sys.executable,"-I","-B","-S","-c",${JSON.stringify(imports)}
        + "ledger = ProbeLedger(path, 'tenant', 'cluster', sys.argv[1])\\n" + code, ledger.ledger_id],
        capture_output=True, check=True, timeout=8, text=True)
    assert not result.stderr
    return json.loads(result.stdout)
` + body + "\nprint('verified')\n";
  const result = spawnSync(python, ["-I", "-B", "-S", "-c", script],
    { cwd: dir, encoding: "utf8", timeout: 15000, windowsHide: true });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe("verified");
}

it("commits before the sender and releases the lock before a competing process reopens", () => {
  exercise(`
def blocked(sql, headers):
    status = child("""
prior = run(ledger, unexpected, unexpected)
rejects(IncompleteLedger, ledger.client_bytes)
print(json.dumps([prior.state, prior.replayed]))
""")
    assert status == ["unresolved", True]
    return send(sql, headers)
first = run(ledger, submit=blocked)
assert (first.state, first.replayed) == ("recorded", False)
assert child("print(json.dumps(run(ledger, unexpected, unexpected).state))") == "recorded"
assert Path("calls").read_text() == "1"
assert b"private-result" not in path.read_bytes()
assert client(ledger)["attempts"] == [dict(intentId="intent", traceToken="trace", user="user",
    decision="admitted", calls=1, queryId="query")]
`);
});

it("admits exactly one of four independent processes sharing a fresh intent", () => {
  exercise(`
from concurrent.futures import ThreadPoolExecutor
code = """
status = run(ledger)
print(json.dumps([status.state, status.replayed]))
"""
with ThreadPoolExecutor(max_workers=4) as pool:
    statuses = list(pool.map(child, [code] * 4))
assert statuses.count(["recorded", False]) == 1
assert sum(replayed for _, replayed in statuses) == 3
assert Path("calls").read_text() == "1"
assert len(client(ledger)["attempts"]) == 1
`);
});

it("keeps a denial sticky across restarts and rejects conflicting aliases before admission", () => {
  exercise(`
rejects(IncompleteLedger, ledger.client_bytes)
denied = run(ledger, lambda *_: "denied", unexpected)
assert (denied.state, denied.replayed) == ("denied", False)
assert child("print(json.dumps(run(ledger, unexpected, unexpected).state))") == "denied"
for intent, trace, subject in [("other","trace","user"),("intent","other","user"),("intent","trace","other")]:
    rejects(ValueError, lambda: ledger.probe_once(intent,trace,subject,unexpected,unexpected))
assert not Path("calls").exists()
assert correlate(ledger, [])["results"][0]["recordedCalls"] == 0
`);
});

it("does not claim for invalid inputs, an unknown decision or an interrupted decision", () => {
  exercise(`
rejects(ValueError, lambda: ledger.probe_once("bad input","trace","user",unexpected,unexpected))
rejects(ValueError, lambda: run(ledger, lambda *_: "unknown", unexpected))
rejects(ValueError, lambda: run(ledger, admit, None))
def stop(*args):
    raise RuntimeError()
rejects(RuntimeError, lambda: run(ledger, stop, unexpected))
rejects(IncompleteLedger, ledger.client_bytes)
assert run(ledger).state == "recorded"
assert Path("calls").read_text() == "1"
`);
});

it.each(["claim", "reply"])("keeps the durable claim after a lost %s commit acknowledgement", phase => {
  exercise(`
from unittest.mock import patch
connect = sqlite3.connect
class LostAck(sqlite3.Connection):
    commits = 0
    def commit(self):
        super().commit()
        LostAck.commits += 1
        if LostAck.commits == ${phase === "claim" ? 1 : 2}:
            raise sqlite3.OperationalError("synthetic lost acknowledgement")
with patch.object(sqlite3, "connect", lambda *a, **kw: connect(*a, **kw, factory=LostAck)):
    rejects(sqlite3.OperationalError, lambda: run(ledger))
status = child("print(json.dumps(run(ledger, unexpected, unexpected).state))")
assert status == "${phase === "claim" ? "unresolved" : "recorded"}"
if status == "unresolved":
    assert not Path("calls").exists()
    rejects(IncompleteLedger, ledger.client_bytes)
else:
    assert Path("calls").read_text() == "1"
    assert client(ledger)["attempts"][0]["queryId"] == "query"
`);
});

it("never exports a partial batch or invents a count after the callback aborts", () => {
  exercise(`
ledger.probe_once("prior","other","user",lambda *_:"denied",unexpected)
def interrupted(sql, headers):
    send(sql, headers)
    raise RuntimeError("private-error")
rejects(RuntimeError, lambda: run(ledger, submit=interrupted))
assert child("print(json.dumps(run(ledger, unexpected, unexpected).state))") == "unresolved"
rejects(IncompleteLedger, ledger.client_bytes)
assert Path("calls").read_text() == "1"
assert b"private-error" not in path.read_bytes()
`);
});

it.each(["timeout", "invalid-id"])("keeps a known call without a trustworthy ID after %s", phase => {
  exercise(`
def lost(sql, headers):
    send(sql, headers)
    ${phase === "timeout" ? 'raise TimeoutError("private-error")' : 'return {"id":"bad id"}'}
assert run(ledger, submit=lost).state == "missing-id"
assert child("print(json.dumps(run(ledger, unexpected, unexpected).state))") == "missing-id"
assert Path("calls").read_text() == "1"
row = client(ledger)["attempts"][0]
assert row["calls"] == 1 and row["queryId"] is None
assert correlate(ledger, [])["status"] == "insufficient"
`);
});

it("rejects a changed scope, schema, missing file or replacement before either callback", () => {
  exercise(`
rejects(FileExistsError, lambda: ProbeLedger.create(path, "tenant", "cluster"))
for field in ("tenant_id","cluster_id","ledger_id"):
    other = replace(ledger, **{field:"different"})
    rejects(ValueError, lambda: run(other, unexpected, unexpected))
    rejects(ValueError, other.client_bytes)
db = sqlite3.connect(path)
db.execute("CREATE TABLE drift (value TEXT)")
db.close()
rejects(ValueError, lambda: run(ledger, unexpected, unexpected))
path.rename("old.db")
rejects(sqlite3.OperationalError, lambda: run(ledger, unexpected, unexpected))
assert not path.exists()
ProbeLedger.create(path, "tenant", "cluster")
rejects(ValueError, lambda: run(ledger, unexpected, unexpected))
`);
});

it("preserves both replies when a query ID collides so the reader reports conflict", () => {
  exercise(`
run(ledger)
ledger.probe_once("another","next","user",lambda *_:"admitted",lambda *_:{"id":"query"})
assert [a["intentId"] for a in client(ledger)["attempts"]] == ["another","intent"]
assert correlate(ledger, [])["reason"] == "reused_queryId"
`);
});

it("cannot record a reply against another cohort installed during submission", () => {
  exercise(`
def swapped(sql, headers):
    reply = send(sql, headers)
    path.rename("original.db")
    other = ProbeLedger.create(path, "tenant", "cluster")
    assert other.ledger_id != ledger.ledger_id
    return reply
rejects(ValueError, lambda: run(ledger, submit=swapped))
old = replace(ledger, path=Path("original.db").absolute())
assert run(old, unexpected, unexpected).state == "unresolved"
rejects(IncompleteLedger, old.client_bytes)
assert Path("calls").read_text() == "1"
`);
});

it("refuses a new intent at capacity before deciding and retains all earlier rows", () => {
  exercise(`
from trino.observe import LIMIT
assert run(ledger).state == "recorded"
db = sqlite3.connect(path)
db.executemany("INSERT INTO claims VALUES (?,?,?,'denied')",
    ((str(n).zfill(128),"t"+str(n).zfill(127),"u"*128) for n in range(4095)))
db.commit()
db.close()
rejects(ValueError, lambda: ledger.probe_once("overflow","next","user",unexpected,unexpected))
assert run(ledger, unexpected, unexpected).replayed
assert len(client(ledger)["attempts"]) == 4096 and len(ledger.client_bytes()) <= LIMIT
assert Path("calls").read_text() == "1"
`);
});

it("passes a stable client projection to the offline observer without inferring execution", () => {
  exercise(`
run(ledger)
assert child("print(ledger.client_bytes().decode())") == client(ledger)
assert correlate(ledger, [])["results"][0]["reason"] == "missing_event"
event = dict(metadata=dict(queryId="query",queryState="FINISHED"), failureInfo=None,
    context=dict(serverVersion="483",source="odap-probe",traceToken="trace",user="user",queryType="SELECT"),
    statistics=dict(complete=True,physicalInputBytes=0,physicalInputRows=0,peakUserMemoryBytes=128,
                    outputRows=1,writtenRows=0,writtenBytes=0))
report = correlate(ledger, [event])
assert report["status"] == "matched" and report["results"][0]["recordedOutcome"] == "succeeded"
assert not any(report[k] for k in ("executionVerified","authorizationGranted","sourceVerified","costVerified"))
`);
});

it("binds the ledger scope and sorted logical rows across reopen and physical rewrites", () => {
  exercise(`
from hashlib import sha256
def reference(rows):
    scope = ["odap-trino-ledger/v1", ledger.ledger_id, "tenant", "cluster"]
    raw = json.dumps(["odap-trino-checkpoint/v1", scope, rows], separators=(",",":"))
    return sha256(raw.encode("ascii")).hexdigest()
initial = ledger.checkpoint_sha256()
assert initial == reference([])
assert ProbeLedger.create(Path("other.db"), "tenant", "cluster").checkpoint_sha256() != initial
rejects(IncompleteLedger, lambda: ledger.client_bytes(expected_checkpoint=initial))
status = ledger.probe_once("intent","trace","user",admit,send,expected_checkpoint=initial)
assert status.state == "recorded" and not status.replayed
ledger.probe_once("a","first","u",lambda *_:"denied",unexpected)
pin = reference([["a","first","u","denied",None,None],
                 ["intent","trace","user","admitted","intent","query"]])
db = sqlite3.connect(path)
db.execute("VACUUM")
db.close()
assert child("print(json.dumps(ledger.checkpoint_sha256()))") == pin
assert ledger.client_bytes(expected_checkpoint=pin) == ledger.client_bytes()
assert ledger.probe_once("intent","trace","user",unexpected,unexpected,expected_checkpoint=pin).replayed
assert ledger.checkpoint_sha256() == pin and Path("calls").read_text() == "1"
`);
});

it("rejects an older complete copy with the same ledger ID before replay, decision or export", () => {
  exercise(`
ledger.probe_once("first","old","user",lambda *_:"denied",unexpected)
before = ledger.checkpoint_sha256()
backup = path.read_bytes()
ledger.probe_once("intent","trace","user",admit,send,expected_checkpoint=before)
latest = ledger.checkpoint_sha256()
assert latest != before
path.write_bytes(backup)
assert ledger.checkpoint_sha256() == before and len(client(ledger)["attempts"]) == 1
for intent, trace in [("first","old"), ("intent","trace"), ("new","next")]:
    rejects(StaleCheckpoint, lambda: ledger.probe_once(intent,trace,"user",unexpected,unexpected,
            expected_checkpoint=latest))
rejects(StaleCheckpoint, lambda: ledger.client_bytes(expected_checkpoint=latest))
assert ledger.checkpoint_sha256() == before and Path("calls").read_text() == "1"
`);
});

it("distinguishes a committed unresolved claim from a reply with a missing ID", () => {
  exercise(`
initial = ledger.checkpoint_sha256()
pending = []
def lost(sql, headers):
    pending.append(ledger.checkpoint_sha256())
    rejects(IncompleteLedger, lambda: ledger.client_bytes(expected_checkpoint=pending[0]))
    rejects(StaleCheckpoint, lambda: ledger.client_bytes(expected_checkpoint=initial))
    send(sql, headers)
    return {}
status = ledger.probe_once("intent","trace","user",admit,lost,expected_checkpoint=initial)
latest = ledger.checkpoint_sha256()
assert status.state == "missing-id" and len({initial, pending[0], latest}) == 3
rejects(StaleCheckpoint, lambda: ledger.client_bytes(expected_checkpoint=pending[0]))
assert json.loads(ledger.client_bytes(expected_checkpoint=latest))["attempts"][0]["calls"] == 1
assert Path("calls").read_text() == "1"
`);
});

it("allows only one new claim across processes using the same retained checkpoint", () => {
  exercise(`
from concurrent.futures import ThreadPoolExecutor
pin = ledger.checkpoint_sha256()
def compete(index):
    return child(f"""
def decide(*args):
    with Path("decisions").open("a") as log:
        log.write("1")
    return "admitted"
def submit(sql, headers):
    with Path("calls").open("a") as log:
        log.write("1")
    return {{"id":"query"}}
try:
    status = ledger.probe_once("intent{index}","trace{index}","user",decide,submit,
                               expected_checkpoint="{pin}")
    print(json.dumps(status.state))
except StaleCheckpoint:
    print(json.dumps("stale"))
""")
with ThreadPoolExecutor(max_workers=3) as pool:
    assert sorted(pool.map(compete, range(3))) == ["recorded","stale","stale"]
assert Path("calls").read_text() == Path("decisions").read_text() == "1"
assert len(client(ledger)["attempts"]) == 1
`);
});

it("never treats a malformed or absent host value as an omitted guard", () => {
  exercise(`
pin = ledger.checkpoint_sha256()
for bad in (None, False, "", "A"*64, "g"*64, pin[:-1], pin+"0", pin+chr(10), pin.encode(), [pin]):
    rejects(ValueError, lambda: ledger.client_bytes(expected_checkpoint=bad))
    rejects(ValueError, lambda: ledger.probe_once("intent","trace","user",unexpected,unexpected,
            expected_checkpoint=bad))
assert ledger.checkpoint_sha256() == pin
`);
});

it("detects changed replies even when the ledger has the same number of rows", () => {
  exercise(`
run(ledger)
pin = ledger.checkpoint_sha256()
db = sqlite3.connect(path)
db.execute("UPDATE replies SET query_id='changed'")
db.commit()
db.close()
rejects(StaleCheckpoint, lambda: ledger.client_bytes(expected_checkpoint=pin))
rejects(StaleCheckpoint, lambda: ledger.probe_once("new","next","user",unexpected,unexpected,
        expected_checkpoint=pin))
assert ledger.checkpoint_sha256() != pin
`);
});

it("rejects orphaned replies rather than checkpointing only the joined rows", () => {
  exercise(`
run(ledger)
pin = ledger.checkpoint_sha256()
db = sqlite3.connect(path)
db.execute("PRAGMA foreign_keys=OFF")
db.execute("INSERT INTO replies VALUES ('other','orphan')")
db.commit()
db.close()
rejects(ValueError, ledger.checkpoint_sha256)
rejects(ValueError, ledger.client_bytes)
rejects(ValueError, lambda: ledger.probe_once("new","next","user",unexpected,unexpected,
        expected_checkpoint=pin))
`);
});
