# Local control audit delivery

`deliverNextControlEvent(access, consumerId, accept)` offers **one** stored
control-object event to a trusted sink. It reads existing events as well as
new ones; migration 0031 does not backfill or synthesize events. It is an
internal primitive, not a running dispatcher, HTTP route or MCP tool.

Use a server-derived owner access context and a stable consumer ID for a
single sink and source database lineage. The read checks active ownership
with the cursor and event in one snapshot. The sink receives event metadata
(including private actor and object identifiers), not the underlying object
payload. Sequence is a decimal string: keep all 64 bits. The sequence is
global to the database; gaps inside one tenant are normal.

The sink must durably save the event before returning its
`{tenantId, consumerId, sequence}` key. Deduplicate on that key and reject
a duplicate with different content. Only after a matching acknowledgment
does the producer conditionally advance the cursor, rechecking ownership
and the next tenant event in the write. Never accept a caller-selected
destination, cursor position or success claim.

| Result | Consumer action |
|---|---|
| `acknowledged` | Continue from the stored checkpoint. |
| `idle` | No next event in this authorized snapshot. Poll again later. |
| `cursor_changed` | Another worker may have advanced the cursor. Reread; do not infer which invocation delivered the event. |
| Exception or process death | Resolve any access/storage failure, then resume the same consumer. Never guess or increment a cursor. |

The source and sink do not share a transaction. If the sink commits and
the consumer dies before the source commits, the sink will see that event
again. This is at-least-once delivery **when consumption resumes**; no
background retry, exactly-once external effect, independent custody or
cross-restore continuity is claimed. Do not reuse a checkpoint with a
replacement sink, a restored copy or an unrelated source without reconciliation.

The [process-death test](../tests/control-audit-delivery.test.ts) uses a
separate local SQLite sink. Its child consumer exits after the durable sink
commit; a new process replays the same event and drains the remaining row.
No network destination is involved.

## Consume a bounded batch

`deliverControlBatch(access, consumerId, accept, limit, signal?)` calls the
single-event primitive sequentially, with a fixed tenant and principal.
Use an integer limit from 1 to 20. Each offer rechecks ownership and advances
its own durable checkpoint before the next read. The returned `acknowledged`
count excludes progress made by competing consumers.

- `reason: "limit"` means the bound was reached. No extra read checks for more work.
- `idle` and `cursor_changed` end the batch immediately, as described above.
- `aborted` means the optional AbortSignal stopped the next offer. This does
  not interrupt an in-flight read, sink or checkpoint write. Bound sink
  latency separately. A final successful offer at the limit returns `limit`.

Only a trusted sink throwing `RetryableAuditSinkError` opts into short
in-process retries. The entire batch shares two extra offers, after 100 ms
and 400 ms respectively. These do not count toward the acknowledgment limit.
Each retry reads current ownership and the next event again. A changed or
exhausted cursor ends the batch with `cursor_changed`; an abort during a
delay is checked before the next read. The single-event API never retries.

Use this error only for transient delivery failures with a deduplicating
sink, including a lost response after durable acceptance. Never mark a
content conflict as transient. Other exceptions, invalid acknowledgments,
source failures and exhausted retries reject the batch without rolling back
earlier acknowledgments. The stored checkpoint, not a local counter,
determines the next event on restart. The caller still schedules later
batches and longer backoff; no retry timer survives process death.

## Local SQLite sink

The Node 24.22.1 adapter in
[`integrations/audit/sqlite-sink.ts`](../integrations/audit/sqlite-sink.ts)
exports `auditSinkSchema` and `openAuditSink`. For a **new** consumer, have the
operator create a separate empty SQLite file in a private local directory,
execute the exported DDL verbatim once and close the provisioning connection.
Never provision over an existing consumer's history or in the Gateway ledger.
The sink holds private audit metadata in plaintext. Protect the directory,
including SQLite sidecars, against replacement and unrelated writes.

```ts
const archive = openAuditSink(absoluteArchivePath, access.tenantId, consumerId);
try {
  return await deliverControlBatch(access, consumerId, archive.accept, 10);
} finally {
  archive.close();
}
```

Use only trusted server configuration. Opening requires an existing regular
file with the exact dedicated schema. Each offer checks tenant and consumer,
rechecks the schema inside a write transaction and returns its key only after
commit with synchronous FULL. An identical replay increments the attempt
counter; conflicting payload bytes reject the transaction. Only SQLite
`SQLITE_BUSY` (5) at `BEGIN IMMEDIATE` with no open transaction uses the
batch's shared retry budget. Other errors, including contention at commit,
propagate without automatic retries. Resolve persistent contention or storage
errors before resuming. Do not share one archive across unrelated source lineages.
The adapter does not schedule delivery, authenticate backups, prove independent
custody or establish power-loss durability on a particular filesystem.

## Measure pending events

Use a detached, standalone rollback-mode source snapshot, never a live file:

```sh
python -B scripts/audit-backlog.py --snapshot source.sqlite --tenant demo --consumer archive
```

Exit 0 reports the tenant's event count after this consumer's checkpoint
(`pending`) and the first unacknowledged key (`nextSequence`, null when
caught up). Keys are decimal strings. A missing checkpoint counts the whole
tenant stream, so verify the consumer name. Exit 2 means no usable report.
An event committed at the sink but not acknowledged at the source still
counts as pending. This neither verifies sink contents nor authorizes replay.

## Compare a restored checkpoint

Keep both inputs detached, closed and from the intended source/sink pair.
The restored source needs migration 0031. The sink snapshot must use the
local SQLite consumer's `accepted(tenant, consumer, seq, payload, attempts)`
layout. Never point the checker at a live database.

```sh
python -B scripts/check-restore-audit-prefix.py --restored restored.sqlite --sink retained-sink.sqlite --tenant demo --consumer archive
```

For one tenant and consumer, the checker compares every source event up to
and including its stored acknowledgment, using the exact integer key and
the delivered JSON fields (not JSON serialization order or retry count).
An interleaved event from another tenant is not a gap. Keys beyond the
checkpoint are counted separately, not content-verified: a crash after a
sink commit can legitimately leave such a key. A count alone cannot explain
why it is ahead.

| Exit | Meaning |
|---|---|
| 0 | Acknowledged prefix equal; inspect `sinkBeyondCheckpoint` separately. |
| 1 | Prefix differs. Counts distinguish missing, unexpected and changed events. Keep both copies for investigation. |
| 2 | No comparison: e.g. absent checkpoint, unusable input, malformed key or unreadable event. No success report. |

### Inspect deliveries before the first acknowledgment

If the consumer stopped after committing to the sink but before its first
source acknowledgment, append `--before-first-ack` instead of `--check-ahead`.
This requires an existing tenant, no checkpoint row for that consumer, and
at least one retained sink key in scope. An invalid checkpoint is not absence.
The report marks `acknowledgedPrefix` as `absent`. Its `retained` counts cover
the source through the highest retained key, excluding newer queued events.
Exit 0 means that range matched, 1 indicates drift and 2 means no comparison.
Even a match cannot distinguish an interrupted first acknowledgment from a
lost checkpoint. It neither writes a cursor nor authorizes replay or resumption.

### Inspect events beyond the checkpoint

Append `--check-ahead` to the same command to compare the range after the
checkpoint through the highest retained sequence for this tenant and consumer.
The additional `ahead` object reports `matching`, `missingAtSink`,
`unexpectedAtSink` and `changed` separately from the acknowledged prefix.
Newer source events are excluded because they may still be queued. If there
are no retained keys beyond the checkpoint, all four extra counts are zero.

With this option, a difference in either range returns exit 1, even if
`acknowledgedPrefix` is `equal`. An unreadable event in the extra range now
returns exit 2. Matching extra events can be consistent with a lost
acknowledgment, but cannot establish its cause or rule out loss after the
last retained key. Without this option the exit codes above are unchanged.

The CLI opens both snapshots read-only and neither replays an event nor moves
a cursor. It emits no identifiers or payloads. A match cannot establish
independent custody, source lineage, or the absence of events lost from
both copies. No exit status authorizes resuming delivery.
