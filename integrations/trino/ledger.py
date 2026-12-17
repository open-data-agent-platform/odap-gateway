"""Optional single-host ledger for the fixed Trino probe, not an admission API."""

import json
import os
import sqlite3
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

from .observe import LIMIT, PROFILE, alias, record_probe, require

_VERSION = "odap-trino-ledger/v1"
_MAX_ATTEMPTS = 4096
_TABLES = (
    """CREATE TABLE scope (
        version TEXT NOT NULL, ledger TEXT PRIMARY KEY, tenant TEXT NOT NULL,
        cluster TEXT NOT NULL
    ) STRICT""",
    """CREATE TABLE claims (
        intent TEXT PRIMARY KEY, trace TEXT NOT NULL UNIQUE, subject TEXT NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN ('denied','admitted'))
    ) STRICT""",
    """CREATE TABLE replies (
        intent TEXT PRIMARY KEY REFERENCES claims(intent), query_id TEXT
    ) STRICT""",
)


class IncompleteLedger(Exception):
    """An empty ledger or an unknown callback count cannot form a v1 batch."""


@dataclass(frozen=True)
class ProbeStatus:
    state: str
    replayed: bool


@dataclass(frozen=True)
class ProbeLedger:
    """Keep the expected scope and ledger ID outside the private local file."""

    path: Path
    tenant_id: str
    cluster_id: str
    ledger_id: str

    @classmethod
    def create(cls, path: Path, tenant_id: str, cluster_id: str) -> "ProbeLedger":
        require(alias(tenant_id) and alias(cluster_id))
        ledger = cls(path.absolute(), tenant_id, cluster_id, uuid4().hex)
        # Never adopt, migrate or truncate an existing file, even an empty one.
        os.close(os.open(ledger.path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600))
        with ledger._transaction(initialize=True) as db:
            for statement in _TABLES:
                db.execute(statement)
            db.execute("INSERT INTO scope VALUES (?,?,?,?)", ledger._scope())
        return ledger

    def _scope(self):
        return _VERSION, self.ledger_id, self.tenant_id, self.cluster_id

    @contextmanager
    def _transaction(
        self, *, initialize: bool = False, write: bool = True
    ) -> Iterator[sqlite3.Connection]:
        require(self.path.is_absolute() and not self.path.is_symlink())
        require(all(alias(x) for x in self._scope()[1:]))
        uri = self.path.as_uri() + ("?mode=rw" if write else "?mode=ro")
        with closing(sqlite3.connect(uri, uri=True, isolation_level=None)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA synchronous=FULL")
            require(db.execute("PRAGMA journal_mode").fetchone() == ("delete",))
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            if not initialize:
                schema = db.execute(
                    "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL"
                )
                require(sorted(row[0] for row in schema) == sorted(_TABLES))
                require(db.execute("SELECT * FROM scope").fetchall() == [self._scope()])
            yield db
            db.commit()

    def probe_once(
        self,
        intent_id: str,
        trace_token: str,
        user: str,
        decide: Callable[[str, str, str, str, str], str],
        submit: Callable[[str, dict[str, str]], object],
    ) -> ProbeStatus:
        """Claim once, commit, then invoke the trusted sender outside the lock."""
        require(all(alias(x) for x in (intent_id, trace_token, user)))
        require(callable(decide) and callable(submit))
        with self._transaction() as db:
            prior = db.execute(
                """SELECT c.intent,c.trace,c.subject,c.decision,r.intent,r.query_id
                   FROM claims c LEFT JOIN replies r ON r.intent=c.intent
                   WHERE c.intent=? OR c.trace=?""",
                (intent_id, trace_token),
            ).fetchall()
            if prior:
                require(
                    len(prior) == 1 and prior[0][:3] == (intent_id, trace_token, user)
                )
                _, _, _, decision, returned, query_id = prior[0]
                return ProbeStatus(_state(decision, returned, query_id), True)

            require(
                db.execute("SELECT count(*) FROM claims").fetchone()[0] < _MAX_ATTEMPTS
            )
            decision = decide(
                self.tenant_id, self.cluster_id, intent_id, trace_token, user
            )
            require(type(decision) is str and decision in ("denied", "admitted"))
            db.execute(
                "INSERT INTO claims VALUES (?,?,?,?)",
                (intent_id, trace_token, user, decision),
            )

        if decision == "denied":
            return ProbeStatus("denied", False)

        # A crash, callback exception or failed reply commit must never free
        # the claim. A NULL query ID is different from a missing reply row.
        row = record_probe(intent_id, trace_token, user, decision, submit)
        with self._transaction() as db:
            saved = db.execute(
                """INSERT INTO replies SELECT intent,? FROM claims
                   WHERE intent=? AND trace=? AND subject=? AND decision='admitted'""",
                (row["queryId"], intent_id, trace_token, user),
            )
            require(saved.rowcount == 1)
        return ProbeStatus(_state(decision, intent_id, row["queryId"]), False)

    def client_bytes(self) -> bytes:
        """Export one complete client slice. Never guess calls or omit a claim."""
        attempts: list[dict[str, object]] = []
        with self._transaction(write=False) as db:
            rows = db.execute(
                """SELECT c.intent,c.trace,c.subject,c.decision,r.intent,r.query_id
                   FROM claims c LEFT JOIN replies r ON r.intent=c.intent
                   ORDER BY c.intent LIMIT ?""",
                (_MAX_ATTEMPTS + 1,),
            )
            for intent, trace, user, decision, returned, query_id in rows:
                require(len(attempts) < _MAX_ATTEMPTS)
                require(all(alias(x) for x in (intent, trace, user)))
                if _state(decision, returned, query_id) == "unresolved":
                    raise IncompleteLedger()
                attempts.append(
                    {
                        "intentId": intent,
                        "traceToken": trace,
                        "user": user,
                        "decision": decision,
                        "calls": int(decision == "admitted"),
                        "queryId": query_id,
                    }
                )
        if not attempts:
            raise IncompleteLedger()
        envelope = {
            "profile": PROFILE,
            "tenantId": self.tenant_id,
            "clusterId": self.cluster_id,
            "attempts": attempts,
        }
        raw = json.dumps(envelope, separators=(",", ":"), sort_keys=True).encode(
            "utf-8"
        )
        require(len(raw) <= LIMIT)
        return raw


def _state(decision, returned, query_id) -> str:
    if decision == "denied":
        require(returned is None)
        return "denied"
    require(decision == "admitted")
    if returned is None:
        return "unresolved"
    if query_id is None:
        return "missing-id"
    require(alias(query_id))
    return "recorded"
