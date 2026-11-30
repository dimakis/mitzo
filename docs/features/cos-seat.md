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

## Not in this slice

Automatic rotation triggers (slice 4), the PR Watch and worker feeds (slice 5),
and all UI (slices 2 and 3). No migration of existing orchestrator state.
