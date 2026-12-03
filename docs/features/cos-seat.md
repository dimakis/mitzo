# Chief of Staff seat: store, Ledger tool and Needs you contract

Status: slice 1 of Telos feature `9023449ff7a06d01` (slice `dcedb0df25b83de0`).
The accepted design is Telos artifact `3d12f32b068770e4bd12863d811de502`
(cos-seat-spec.md, mockup v002). This slice is backend only; the Today card,
pinned row, seat row and Ledgers page build on this contract.

## Model

- **Seat**: a durable record (`.mitzo/seats.db`) with an id, a title, the Telos
  item that receives snapshots, and a term history.
- **Term**: an ordinary chat bound to the seat. Exactly one term is current.
  Former terms are read-only history and record the ledger revisions and
  snapshot receipt they handed over.
- **Ledgers**: `merge_queue`, `workers`, `decisions`, `incidents` are stored.
  `needs_you` is derived from the notification Inbox at read time and is never
  stored or copied.

Types and Zod schemas: `packages/protocol/src/seat.ts` (`@mitzo/protocol`).

### Writes

Every write is one append-only revision of one ledger:
`{ledger, seat, term, revision, updatedBy (chat id), updatedAt, entries[], source}`.

- Each entry is `{key, op: 'upsert' | 'close', data}`. `key` is the row identity
  (`dimakis/mitzo#1496`, a worker chat id, `incident-disk-full`). The current
  view keeps the latest upsert per key; `close` removes the row from the view.
  History keeps every write.
- A write names `expectedRevision`. A mismatch is refused with
  `ledger_revision_conflict` (and `currentRevision`). Nothing is overwritten.
- `requestId` makes a write idempotent: an exact retry returns
  `status: 'replayed'`; reusing it for different content is refused with
  `ledger_request_conflict`.
- Entry data is validated per ledger (see `seatLedgerEntrySchemas`).

### Authority

| Caller                   | Read                             | Append                                                           |
| ------------------------ | -------------------------------- | ---------------------------------------------------------------- |
| Current term chat        | all ledgers, including Needs you | any stored ledger                                                |
| Former term chat         | stored ledgers                   | refused (read-only history)                                      |
| Chat listed in `workers` | stored ledgers                   | only its own `workers` row (key and `data.chatId` = its chat id) |
| Anyone else              | refused                          | refused                                                          |

Every `workers` row must use the worker's chat id as both `key` and
`data.chatId`; membership, own-report checks and Needs you all read that one
identity.

Refusals are structured: `{status: 'refused', code, message, seat?, ledger?, chatId?, role?}`.
Codes: `seat_not_found`, `seat_membership_missing`, `seat_ambiguous`,
`ledger_reader_unauthorized`, `ledger_writer_unauthorized`, `ledger_derived`,
`ledger_revision_conflict`, `ledger_request_conflict`, `ledger_entry_invalid`,
`seat_term_conflict`, `seat_term_request_conflict`, `handover_ledgers_changed`,
`telos_item_not_found`. Tool failures that are not
refusals return `{status: 'failed', code}`, for example `seat_store_unavailable`
or `ledger_read_only` in Ask mode.

## Ledger tool (agents)

`mcp__mitzo-connections__Ledger` (Claude SDK) / `Ledger` (Codex, local API).
Catalog source "Chief of Staff seat"; behaviour `mixed` (`read` is a read).

```jsonc
// read: current rows and revisions of every ledger, plus Needs you
{ "action": "read" }
{ "action": "read", "ledger": "merge_queue", "historyAfterRevision": 0 }
{ "action": "read", "ledger": "needs_you", "scope": "seat" }

// append: one revision
{
  "action": "append",
  "ledger": "merge_queue",
  "expectedRevision": 4,
  "requestId": "<new uuid>",
  "source": "PR Watch: CI green on 1a2b3c4",
  "entries": [
    { "key": "dimakis/mitzo#1496", "data": { "pr": { "repo": "dimakis/mitzo", "number": 1496 }, "head": "1a2b3c4", "ci": "green", "gate": "waiting" } }
  ]
}
```

`seatId` is optional when the chat belongs to one seat. Ask mode keeps the tool
read-only, both at SDK admission and inside the handler. Needs you carries other
chats' pending requests, so only the current term receives it. Agents default to
`scope: "seat"` and must ask for `"all"` explicitly. Workers never receive it.

## HTTP API (UI)

All routes are under `/api/seats`, require interactive operator authentication
and return `Cache-Control: no-store`. A successful agent append broadcasts the
SSE event `seats_changed`; Inbox changes keep broadcasting
`notifications_changed`. Refresh Needs you on either.

| Method and path                                                         | Response                                                                                 |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `GET /api/seats`                                                        | `{ seats: SeatSummary[] }`                                                               |
| `GET /api/seats/:id`                                                    | `SeatSummary & { terms: SeatTerm[] }`                                                    |
| `GET /api/seats/:id/needs-you?scope=all\|seat`                          | `NeedsYouView`                                                                           |
| `GET /api/seats/:id/ledgers/:ledger?historyAfterRevision=N`             | `SeatLedgerView` (+ `history`), or `NeedsYouView` for `needs_you`                        |
| `POST /api/seats` `{id, title, telosItemId}`                            | `SeatRecord` (201); 400 `telos_item_not_found` if the snapshot item does not exist       |
| `POST /api/seats/:id/terms` `{chatId, reason, expectedTerm, requestId}` | `{term, snapshot, ledgerRevisions, replayed}` (201; 200 when an exact retry is replayed) |
| `POST /api/seats/:id/snapshot` `{reason, requestId}`                    | `SeatSnapshotReceipt & {ledgerRevisions}` (201)                                          |

`SeatSummary.counts` = `{needsYou, mergeQueue (not merged or dropped), openIncidents (not resolved), workers}`,
for the Today card and the pinned row.

Errors: 404 `seat_not_found`/`ledger_not_found`, 400 invalid input, 409
conflicts, 502 `seat_snapshot_failed`, 503 `seat_store_unavailable`.

## Needs you aggregation

Needs you answers "what is waiting on me anywhere". It reads the Inbox
`needs` view: pending approvals, questions and actionable Inbox items across
every chat. Expired or resolved rows disappear because the Inbox resolves them;
nothing is copied into the seat store.

Each `NeedsYouItem`:

| Field                      | Meaning                                                                  |
| -------------------------- | ------------------------------------------------------------------------ |
| `id`                       | Inbox notification id                                                    |
| `kind`                     | `approval`, `question` or `inbox`                                        |
| `title`, `detail`          | What is being asked (tool and input, the question, or the Inbox preview) |
| `relation`                 | `seat` (a seat term chat), `worker` (a chat in `workers`) or `unlinked`  |
| `chat`                     | `{id, title, href: '/chat/<id>'}` or null for Inbox files                |
| `createdAt`, `ageMs`       | Age of the request                                                       |
| `expiresAt`, `expiresInMs` | Card expiry, null if it does not expire                                  |
| `respond`                  | In-place answer when the existing authority model allows it, else null   |
| `inboxHref`                | `/inbox?item=<file>` for Inbox-file items                                |

Items are ordered by soonest expiry, then oldest first. `scope=seat` keeps only
`seat` and `worker` items. The default `all` is intentional: approvals sit in
worker chats that may not be registered in `workers` yet.

**Answering in place.** `respond` is present only for single-request approvals
(not questions, conversation-scoped approvals, Telos source reviews or recovery
continuations). Send
`POST respond.path {sessionId: respond.sessionId, decision: 'once' | 'deny', requestId: <uuid>}`.
This is the existing `/api/notifications/:id/respond` route, with its pending,
session and scope checks. A `409 approval_not_pending` means the card has
already settled or expired; refresh. Every other item deep-links to its chat
through `chat.href`.

## Snapshots and handover

`snapshotSeat` saves one Markdown artifact per seat
(`cos-seat-<id>-ledgers.md`) on the seat's Telos item. Each save is a retained
revision, holding a human summary and the full structured state of the four
stored ledgers as JSON. Needs you is recorded as counts only (by kind and
relation). Request titles, tool inputs, chat ids and previews are never copied
into the artifact.

`handoverSeat` starts every term (the HTTP route and slice 4 rotation use it):

1. An exact retry (same `requestId` and chat) replays the original result,
   without another snapshot. The same `requestId` for a different chat is
   refused with `seat_term_request_conflict`.
2. A stale `expectedTerm` is refused with `seat_term_conflict` before anything
   is written.
3. With a current term, snapshot first. On failure it throws
   `seat_snapshot_failed` (logged with stage and code), and the old term stays
   the holder.
4. Commit the new term against the same ledger revisions. If a write landed in
   between, it is refused with `handover_ledgers_changed`. Retry with a new
   `requestId`.
5. The ending term records `ledgerRevisions` and the snapshot receipt.

## Term rotation (slice 4, Telos `146e3ebad3de9797`)

A new term starts automatically, with no approval. `server/seat-rotation.ts`
owns the triggers and the durable step machine; `server/seat-rotation-runtime.ts`
wires it to the running server (started after the prompt queue in `index.ts`).

### Triggers (`rotationDue`, checked every 30 s)

| Trigger      | When                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------- |
| `stuck`      | 5 min after the term's turn became stuck. Regardless of term length or anything else.          |
| `context`    | Context at 75% (the same reading the context meters show), at a check-in boundary.             |
| `compaction` | A context compaction already happened in this term, at a check-in boundary.                    |
| `manual`     | `POST /api/seats/:id/rotate` ("Start it now" on the stuck banner, "Start new term now" later). |

- **Check-in boundary:** the term is idle (no turn running, no approval
  pending). A rotation never starts mid-turn, so never mid-merge or mid-deploy.
- **Minimum term length:** 2 h, so a seat cannot flap. From 85% context (the
  compaction guard) it no longer holds the rotation back.
- **Stuck:** the execution is not terminal and no live runtime can finish it
  (or Stop has not ended it), or a command's dispatch is unconfirmed with no
  live owner. Since the execution's last transition. The stuck turn is never
  retried; it stays in the old term's history.

### Steps (each recorded before and after its effect)

1. **Plan.** One open rotation per seat and one per term (unique indexes). A
   second trigger, a tap or a restart reuses it.
2. **Freeze.** The new chat reuses the current term's Local Mac account, model,
   thinking, agent profile, host and permission mode. The handover is built from
   the ledgers (revisions, open merge queue, workers, open incidents, recent
   decisions, Needs you count, next actions, what moves, the rules), never the
   transcript. Ledger text is quoted as data.
3. **Launch** through the reviewed StartSession owner
   (`createSessionLaunchPort`) under the seat's operator login. Allocation and
   first-command ids derive from the rotation id, so a retry or restart resumes
   the same chat; an uncertain attempt is inspected, never relaunched.
4. **Commit** in the launch's `onPrepared`, before the first command is
   dispatched: `handoverSeat` saves the Telos snapshot, then commits the new term
   (exact request-id replay after a restart). If the snapshot fails, the old term
   stays holder and nothing is dispatched.
5. **Move** (idempotent): live timers, queued messages and PR Watch follow the
   new chat (see below).
6. **Receipt:** `{handoverId, rotationId, fromTerm, toTerm, chats, trigger,
reason, startedAt, completedAt, ledgerRevisions, snapshot, moves}` on the
   rotation; `GET /api/seats/:id/rotation` lists them.

The new chat's first message reads
`Term N started automatically · <reason> · handover h-xxxxxxxx`.

**Authority.** Creating the seat, binding a term or tapping Start it now
records that operator login as the seat's rotation authority; the logins behind
the term's check-in timers are a fallback. Only a current login is used. With
none, the rotation fails with `login_required`.

**Failure.** Any failure (`login_required`, `launch_unavailable`,
`launch_failed`, `seat_snapshot_failed`, ...) is logged with its stage and code,
keeps the old term as holder, writes one Incident row
(`seat-rotation-<handoverId>`, open, then resolved when a later attempt lands)
and retries after 1, 2, 5, 10, 15, then every 30 min. It is never reported as
done before its receipt exists. A term bound by the operator meanwhile marks the
rotation `superseded`.

### What moves with the seat

- **Timers:** every live timer of the old term re-points at the new chat under
  a new revision, keeping its consent and login. A timer blocked only by the old
  chat resumes if its login is current. A queued check-in follows under its
  original id; a dispatching/uncertain one keeps its receipt in the old chat and
  is detached from the timer, never resent.
- **Queued messages** (SendSessionMessage) follow under their original ids.
- **PR Watch:** subscriptions move with a new Watch authority revision (same
  issuer, scope and expiry) and bind the new chat's execution, which exists once
  its first turn is consumed. Until then the rotation waits (no Incident) and
  wakes for the old chat are held. Auto-fix is revoked, never carried. A PR the
  new chat already watches, a pending revocation or the per-chat cap leaves the
  old row paused and is listed in `moves.prSkipped`.
- **Worker reporting** follows by routing (below).

### Routing and the read-only former term

- `seat:<id>` names the seat. It and any former term's chat id resolve to the
  current term in SendSessionMessage and timer creation (`forwardedFrom` in the
  receipt), AgentCommunication sends (a stale `replyTo` is dropped, so the send
  needs its own approval or grant) and at dispatch for anything still queued to a
  former term.
- A former term is read-only: user sends are refused with "This chat was Term N
  of <seat> and is now read-only. Continue in Term M: /chat/<id>", and its
  Ledger appends are refused as before.

### Check-ins cost no model turn when nothing changed

A due (not manual) timer check-in on a current term compares a fingerprint of
ledger writes by anyone other than the term itself, plus the seat's Needs you
item ids, with the last delivered check-in. Unchanged: the check-in ends without
a model turn and the next one is scheduled. `checkIns: {delivered, skipped}` in
`GET /api/seats/:id/rotation` measures it.

### Routes

| Method and path                  | Response                                                             |
| -------------------------------- | -------------------------------------------------------------------- |
| `GET /api/seats/:id/rotation`    | `{status: SeatRotationStatus, available, receipts, checkIns}`        |
| `POST /api/seats/:id/rotate`     | 202 `SeatRotation` (idempotent; 503 before the queue starts)         |
| `GET /api/seats/by-chat/:chatId` | `{role: SeatChatRole \| null, rotation: SeatRotationStatus \| null}` |

The chat banner (`SeatTermBanner`) uses `by-chat`: a former term shows "Term N
of <seat> ended · read-only" with Open current term; the current term shows the
stuck banner (rotation time, Start it now, Settle and continue disabled) or "New
term failed · retrying".

## Not in this slice

The PR Watch and worker feeds (slice 5), the seat row, Ledgers page and Seat
info with term history (slice 3), and settling a stuck seat turn in place. No
migration of existing orchestrator state.
