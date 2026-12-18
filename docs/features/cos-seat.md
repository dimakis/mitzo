# Permanent seats: store, Ledger tool, binding and seat chat UI

Status: Telos feature `9023449ff7a06d01`. Slice 1 (`dcedb0df25b83de0`) built the
store, Ledger tool and snapshots; slice 2 the Today card and pinned row; slice 3
(`7473cdd15b2e1fd6`, widened 2 Dec 2026) adds the three permanent seats, labels,
chat binding and the seat chat UI; slice 6 (`0e1e6e5891bcbd7d`) makes seats
user-managed. The accepted design is Telos artifact
`3d12f32b068770e4bd12863d811de502` (cos-seat-spec.md, mockup v002); the seat
model is mgmt `architecture/discussions/mitzo/permanent-seats.md` ("Model: seats":
a seat is configuration of one primitive).

## Seats

Seats are user-managed (Dimitri, 5 Dec 2026: "we should be able to add or remove
as many CoS seats as we want"). There may be any number, including none. Every
surface (Today cards, pinned rows, Ledgers, Seat info, Needs you, the Ledger
tool, binding) reads the seat list; nothing assumes a fixed set.

A seat is: a title, a scope description, a class (`work` or `personal`), a label
policy, a rotation policy (`auto` or `manual`, at 50–90% context, default
`auto` at 65%), an optional Symposium profile, its own Telos item for
handover snapshots and compacted history (see [Seat Telos item](#seat-telos-item)),
and its order. Ids are immutable: derived from the title
when created (`Health CoS` → `health-cos`, then `health-cos-2`). Route words
(`chat`, `order`, `bindings`) become `chat-seat` etc. and are refused as explicit
ids. Term numbers
continue across archive and restore (the next term is the last one plus one).

Default seeds. On an empty store Mitzo seeds three seats once
(`SeatStore.seedDefaultSeats`, `DEFAULT_SEAT_SEEDS` in `@mitzo/protocol`, marked
by `seat_meta.defaults_seeded`). After that they are ordinary seats: an edit is
kept and a deleted default is never recreated.

| Seat         | Id             | Class      | Scope                                             |
| ------------ | -------------- | ---------- | ------------------------------------------------- |
| Mitzo        | `mitzo`        | `work`     | Project owner: all Mitzo work and the merge queue |
| Work CoS     | `work-cos`     | `work`     | Work: Telos, sessions, PRs and the work calendar  |
| Personal CoS | `personal-cos` | `personal` | Personal life; never reads work data              |

Migration: a slice 3 store already holds the defaults with their terms and
ledgers. Seeding only marks it seeded (`INSERT OR IGNORE`), keeps every row, and
moves other seats after the defaults. Slice 1's single `chief-of-staff` seat is
folded into `mitzo` (keeping its snapshot item) only when it never held a term,
write, request or predecessor; otherwise it stays listed. A new seat starts
without a Telos item; Mitzo creates it the first time a handover or compaction
needs it. A seat that already has one keeps it.

Lifecycle:

- **Edit/rename** (`PATCH`): `expectedRevision` refuses a stale edit
  (`seat_revision_conflict`). The class changes only while the seat has no
  history (`seat_class_locked`), so data never crosses the work/personal line.
- **Archive**: the current term ends (its ledger revisions recorded), pending
  binding requests are declined, and the seat leaves Today and Chats. Terms and
  ledgers stay readable to former terms and workers; every write, term, worker
  or request is refused (`seat_archived`). Rotation iterates active seats only.
  **Restore** puts it last, without a term.
- **Delete**: only a seat with no history. Any term, ledger write, joined chat,
  predecessor or binding request refuses it with `seat_in_use` (details carry the
  counts) and the UI offers Archive instead.
- **Reorder** (`POST /order`): the full list of active ids; a stale or partial
  list is refused (`seat_order_conflict`). Archived seats follow in their order.

### Labels (enforced now, and what is not)

Every ledger entry carries `label: work | personal | confidential`, defaulting
to the seat's class. Decision (Dimitri, 28 Nov): a personal-account session
must not see work data; work may read personal; confidential is per grant.

Enforced now, for every seat a user creates exactly as for the defaults:

- A personal seat refuses `work` entries; every seat refuses `confidential`
  (`ledger_label_forbidden`), because no grant record exists yet.
- Label policy (`readableLabels`): a seat may narrow its class ceiling (a work
  seat that reads work data only) but never widen it, and it always includes its
  own class. Writes outside the policy are refused; Ledger tool reads (current
  rows and history) leave out rows written before a narrowing.
- A personal seat's Needs you is always its own chats (scope `seat`), because
  Inbox spans work chats.
- A chat stays in one class for life (`seat_label_conflict`): once it has been a
  term or worker of a work seat it can't join a personal seat, and the reverse.
  A chat in both classes could read work ledgers and write them into personal
  ones under a personal label, so "work may read personal" applies to data
  (work seats accept personal-labelled entries), not to sharing a chat. Join
  history is durable (`seat_chat_history`, backfilled from terms and workers
  writes), so removing a worker doesn't clear it. The rule covers operator
  registration, approved requests, term handovers (checked before any
  snapshot is saved) and a term adding worker rows through the Ledger tool.
- One chat holds at most one current term (`seat_term_held_elsewhere`).

Not yet enforced (documented gap): Mitzo has no account class, so it cannot
tell a personal-account chat from a work-account chat. Personal CoS terms are
expected to run on personal accounts, but nothing checks that. Confidential
grants (selected per grant, recorded and revocable) are not built. Both need
the account-class and grant work in permanent-seats.md before they can be
enforced.

## Binding chats

- **Operator (UI):** Seat info → "Choose the term chat" / "Start a new term",
  or a chat's ⋯ menu → **Seat…** → "Make this chat the <seat> term" or
  "Register as worker". Each shows what changes and needs an explicit confirm.
  Routes: `POST /:id/terms`, `POST /:id/workers`, `POST /:id/workers/remove`.
  A retry after an unconfirmed reply reuses the same `requestId`.
- **Agent:** `Ledger {action: "request_binding", seatId, role: "term" | "worker",
reason, requestId, workerRole?, predecessors?}`. It records a pending request,
  raises an Inbox approval (`seat-binding:<id>`) on the requesting chat and
  changes nothing else. The chat shows a banner with **Make this chat the
  <seat> term** / **Decline** (`POST /bindings/:requestId/decision`). Approval
  runs the same handover or worker registration under the request id, records
  any predecessors and settles the Inbox card. Retrying the exact call returns
  the current status. Ask mode refuses it like `append`.
- **Predecessors:** chats that held the role by hand before the seat existed
  (`POST /:id/predecessors`, or `predecessors` on a term request) are listed in
  Seat info's term history as "Before the seat", with no receipt.

## Model

- **Seat**: a durable record (`.mitzo/seats.db`) with an id, a title, scope,
  class, the Telos item that receives snapshots, and a term history.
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
  History keeps every write until it is compacted (see Ledger retention).
- Only entries that change the current rows are written. A write whose every
  entry matches (same data and label, or a close of a missing row) appends no
  revision and returns `status: 'unchanged'` with the current revision.
- A decision upsert naming another decision in `supersedes` closes that row in
  the same revision.
- Open rows are capped per ledger (`SEAT_LEDGER_ROW_CAPS`: merge_queue 40,
  workers 30, decisions 25, incidents 20). A term, worker or operator write that
  would grow a ledger past its cap is refused with `ledger_row_cap`
  (`cap`, `openRows`, `afterWrite`); updates and closes always pass. PR Watch
  evidence is never refused and shows as over cap in Seat info.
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
| Operator (Mitzo UI)      | all ledgers                      | `workers` (register/remove) and closing a promoted decision      |
| `pr-watch` (host only)   | n/a                              | Merge queue rows keyed by their own PR                           |
| `lifecycle` (host only)  | n/a                              | closes only (retention rules)                                    |
| Anyone else              | refused (may `request_binding`)  | refused                                                          |

Every `workers` row must use the worker's chat id as both `key` and
`data.chatId`; membership, own-report checks and Needs you all read that one
identity.

Refusals are structured: `{status: 'refused', code, message, seat?, ledger?, chatId?, role?}`.
Codes: `seat_not_found`, `seat_membership_missing`, `seat_ambiguous`,
`ledger_reader_unauthorized`, `ledger_writer_unauthorized`, `ledger_derived`,
`ledger_revision_conflict`, `ledger_request_conflict`, `ledger_entry_invalid`,
`seat_term_conflict`, `seat_term_request_conflict`, `handover_ledgers_changed`,
`telos_item_not_found`, `ledger_row_cap`, `ledger_revision_compacted`,
`decision_not_found`, `seat_charter_full`. Tool failures that are not
refusals return `{status: 'failed', code}`, for example `seat_store_unavailable`
or `ledger_read_only` in Ask mode.

## Charter and seat context (what the term is told)

Decision (Dimitri, 5 Dec 2026): "I want agents to know that they are the CoS,
what they need to do, and make it efficient." The first live binding (chat
`e2e67606`, term 1 of `mitzo`) received no instructions at all and had to read
`seat.ts` to learn the ledger shapes.

**Charter.** Each seat carries two operator-editable fields on its record:
`charter` (the term's role, duties, standing rules, cadence and escalation) and
`workerCharter` (for registered workers: who they report to, the workers-row
duty, merge rules). `null` means the built-in default:
`DEFAULT_SEAT_CHARTERS[seatId]` for `mitzo`, `work-cos` and `personal-cos` while
the seat still matches its seed (same id, title and class), the generic charter
otherwise (a renamed, re-classed or recreated default seat, or any other seat),
and `DEFAULT_WORKER_CHARTER` (`packages/protocol/src/seat-charter.ts`). Every
default makes the loop cheap: the ledgers are the state (no private state files
or hand-written handovers); wake on PR Watch and worker reports instead of
polling; exactly one check-in timer for the seat; replies to Dimitri with no
fixed length limit, leading with what changed or what he must decide, as short
as the content allows, detail in ledgers, Telos or links, and
`[title](/chat/<uuid>)` links (decision `reply-length`, Dimitri, 7 Dec 2026,
which replaced a fixed five-line limit); message workers only for blockers.
The Mitzo charter carries the strict merge rule and tells agents to verify the
follow-up part themselves rather than assume the gate checks it.

The default Mitzo charter (Dimitri, 6 Dec 2026: "a CoS autonomously knows what
its job is and what effective ledgers look like") is distilled from term 1's live
run: the job (own the deploy scope, keep main green, run the merge train,
prepare deploy commands, orchestrate only and delegate), a numbered loop for
each wake (read the ledgers first; act on each merge queue row: gate-ready,
Centaur fix, no verdict for 60 minutes, known flake, the same job red twice,
stale base or conflict; main red opens an incident; keep workers current; one
append per touched ledger; a reply that leads with what changed), what never to do, and
example rows for each ledger that name who acts next, what and why, plus the
bad rows term 1 left for about 20 hours. PR Watch fills the merge queue's head,
CI, verdict and gate, so the term writes only deploy, order and notes.

They are ordinary seat fields: set them in `SeatCreateInput` or edit them with
`PATCH /api/seats/:id` (`SeatUpdateInput` `charter` / `workerCharter`, max 8000
characters; `null` restores the default; the edit bumps the seat revision like
any other). In the app, Seat info → **Charter** shows where each comes from and
**Edit charter** opens the editor (see the UI design contract, "Permanent seat
entry points"): it saves only changed charters from the revision it opened,
absorbs unrelated seat edits and charters it didn't change, and only when a
charter it changed was also changed elsewhere keeps the draft and offers the
latest copy or keeping the draft (never reverting the other charter). Changes
reach the term at its next turn.

**Repositories and merge order.** A seat's scope is free text; the repositories
it owns are a structured field, `repositories: [{repo, paths?, mergeOrder?}]`
(`SeatCreateInput` / `SeatUpdateInput`, at most 20, each repository once).
`mergeOrder: true` means the seat sequences landing turns in that repository; at
most one active seat holds it per repository (`seat_merge_order_conflict`, also
checked when an archived seat is restored). The seat context lists a term's and
a worker's repositories and, for each, which seat sequences its landing turns
(with a link to that seat's term), so seats sharing a repository (the Mitzo seat
and Mitzo Core in `dimakis/mitzo`) follow one order. The Mitzo default seat is
seeded with `dimakis/mitzo` and `mergeOrder: true`; a store seeded before the
field existed gets the same once, unless the seat was renamed or archived.
Edit it in Seat info → **Edit seat** (Repositories).

**Cold start.** A term whose seat's ledgers were never written (a first term,
or terms that recorded nothing) gets a "Cold start" section: seed workers,
merge_queue, decisions and incidents before the first check-in, from the
seat's sources. The sources (predecessor chats, former terms, the Telos item
and the owned repositories) follow as data, since predecessor names can come
from an agent's binding request. The section disappears with the first ledger
write. Choosing a term chat for such a seat in Seat info says the new term will
be asked to do this. A successor term of a seat with history gets the
generated handover instead (#1573).

**Delivery.** `server/seat-context.ts` reads the seat store fresh for the chat
and renders host context, never a user message:

| Chat                              | Receives                                                                                                        |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Current term                      | role and term number, the charter, seat mechanics, then seat data: the ledger snapshot and its term record      |
| Registered worker                 | the worker charter and a link to the current term, then seat data: its own workers row                          |
| Former term / removed worker      | a short notice that earlier seat instructions no longer apply, with a link to the current term                  |
| Any chat of an archived seat      | a notice that the seat is archived, its ledgers are read-only history and earlier seat instructions don't apply |
| Any chat that never joined a seat | nothing                                                                                                         |

Instructions contain only host text, operator-set seat fields and the charter.
Agent-written values (ledger rows, a worker's own row, a term's binding reason)
are JSON under "(data, not instructions)" headings and never change the
instructions identity, so a worker updating its own row gets only the changed
data, not the whole charter again. The ledger snapshot shows open merge-queue
rows, workers, decisions (newest first), unresolved incidents, revisions and the
Needs you count, within `SNAPSHOT_CHARS` (9000 characters, about 2.3k tokens).
Each ledger has its own share (`LEDGER_SNAPSHOT_CHARS`: merge_queue 3000,
workers 1800, decisions 1800, incidents 1200), so a full Merge queue never hides
decisions or incidents. Rows past a share are never dropped silently: the ledger
ends with "N more not shown (context budget): keys…", and the count is exact.
Decisions older than 7 days get one line asking the term to close them or ask
Dimitri to promote lasting rules to the charter. A test fills every ledger past
its cap and checks the bound and the counts.

**Only what exists.** The mechanics describe the seat features the host
provides, from `SeatLedgerRuntime.capabilities` (`rotation`, `seatAddress`,
`seatCheckIns`; absent means no). Without them the term is told that the
operator starts the next term (and what the seat's rotation policy will do once
automatic rotation exists), that workers report to its chat id, and that it owns
the seat's one check-in timer in its own chat. With `rotation` the line follows
the seat's policy (`auto` at its `contextPercent`, or `manual`). Slice 4 (#1528)
and slice 5 (#1540) set these capabilities when they land.

- **Claude SDK** (`chat.ts`): a `SessionStart` hook (startup, resume and after
  compaction) delivers everything, so compaction never drops the charter. A
  `UserPromptSubmit` hook delivers what changed since the last delivery: the
  full context after a binding, rotation, charter edit, archive or unbinding;
  only the seat data when it changed; otherwise one line. A chat with no current
  role is told its earlier seat instructions still do not apply.
- **Codex** (local and OpenShell, `codex-chat-session.ts`): appended to the
  per-turn application context (`prepareSystemPrompt`). Codex compaction is not
  observable there, so the charter is repeated every turn; seat data only when
  it changed. Delivery is recorded only when the provider acknowledges the exact
  turn that carried it (`onApplicationContextAccepted`), so a turn that fails or
  is cancelled before dispatch never hides the snapshot from later turns. The
  existing context owners still acknowledge their own context unchanged.

Rotation needs no extra step: the new term's next turn reads the seat store and
receives the charter; the former term receives the notice. A store failure is
logged (`seat_context_unavailable`) and, if context was delivered before, the
chat is told it may be stale.

## Ledger tool (agents)

The tool description lists every ledger's entry fields (`?` optional, enums,
defaults) and one valid example, generated from the zod schemas in `seat.ts`
by `seatLedgerSchemaGuide()`; a drift test checks every field and enum value.
Merge queue fields that PR Watch fills (`MERGE_QUEUE_PR_WATCH_FIELDS`: title,
head, CI, verdict, gate and the ready-signal fields) are marked `[PR Watch]`, and
the merge queue example is a term annotation (`pr`, `order`, `deploy`, `note`).
On a row PR Watch has observed, another writer's upsert keeps those observed
values, so an annotation never resets them. A `ledger_entry_invalid` refusal
returns `path`, `issue`, every failing field (`issues`), the `expected` shape and
a valid `example`. An incomplete Needs you source (`unavailable`) is shown in the
term's snapshot as an incomplete count, never as a confident one.

`mcp__mitzo-connections__Ledger` (Claude SDK) / `Ledger` (Codex, local API).
Catalog source "Chief of Staff seat"; behaviour `mixed` (`read` is a read).

Seat ids are not listed in the tool description (seats are user-managed). An
unknown `seatId` is refused with `seat_not_found` plus the active seats of the
caller's own class (`id`, `title`, `seatClass`); a chat that has joined no seat
gets only a `hint`, because titles are operator-written and may carry work
detail. The operator gives a new chat the id shown in Seat info.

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

| Method and path                                                              | Response                                                                                                 |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `GET /api/seats?include=archived`                                            | `{ seats: SeatSummary[] }` (active in order; archived after them when included)                          |
| `POST /api/seats/order` `{order}`                                            | `{seats}`; 409 `seat_order_conflict`                                                                     |
| `POST /api/seats/:id/archive`, `/unarchive`                                  | `SeatRecord`                                                                                             |
| `DELETE /api/seats/:id`                                                      | `{status: 'deleted'}`; 409 `seat_in_use` with `history` counts                                           |
| `GET /api/seats/:id`                                                         | `SeatSummary & { terms: SeatTerm[] }`                                                                    |
| `GET /api/seats/:id/needs-you?scope=all\|seat`                               | `NeedsYouView`                                                                                           |
| `GET /api/seats/:id/ledgers/:ledger?historyAfterRevision=N`                  | `SeatLedgerView` (+ `history`), or `NeedsYouView` for `needs_you`                                        |
| `POST /api/seats` `SeatCreateInput`                                          | `SeatRecord` (201); 400 `seat_invalid`, or `telos_item_not_found` for a missing item                     |
| `POST /api/seats/:id/terms` `{chatId, reason, expectedTerm, requestId}`      | `{term, snapshot, snapshotPending, ledgerRevisions, replayed}` (201; 200 on exact replay)                |
| `GET /api/seats/:id/telos-items?q=`                                          | `{items: SeatSnapshotItem[]}`: open items by name within the seat's labels; 503 `telos_item_unavailable` |
| `POST /api/seats/:id/snapshot` `{reason, requestId}`                         | `SeatSnapshotReceipt & {ledgerRevisions}` (201)                                                          |
| `PATCH /api/seats/:id` `SeatUpdateInput` (incl. `charter`, `workerCharter`)  | `SeatRecord`; 409 `seat_revision_conflict`/`seat_class_locked`; 400 as for create                        |
| `POST /api/seats/:id/workers` `{chatId, role, requestId}`                    | append receipt (201; 200 on exact replay)                                                                |
| `POST /api/seats/:id/workers/remove` `{chatId, requestId}`                   | append receipt                                                                                           |
| `POST /api/seats/:id/predecessors` `{predecessors: [{chatId, name, note?}]}` | `{predecessors}`                                                                                         |
| `GET /api/seats/chat/:chatId`                                                | `SeatChatMembership` (seats, roles, term numbers, binding requests)                                      |
| `POST /api/seats/bindings/:requestId/decision` `{decision}`                  | the decided `SeatBindingRequest`; 409 `binding_not_pending`                                              |

`GET /api/seats` lists active seats in the operator's order with pending
`bindingRequests`; `GET /api/seats/:id` is a `SeatDetail` (terms, predecessors,
readable labels and `history` counts, which decide delete and the class lock).
`POST /:id/terms` also accepts `predecessors`.

`SeatSummary.counts` = `{needsYou, mergeQueue (not merged or dropped), openIncidents (not resolved), workers}`,
for the Today card and the pinned row.

Errors: 404 `seat_not_found`/`ledger_not_found`, 400 invalid input
(`telos_item_not_found`, `telos_item_label_mismatch`), 409 conflicts, 502
`seat_snapshot_failed`/`telos_item_unavailable` (manual snapshot only), 503
`seat_store_unavailable`.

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
3. With a current term, render the snapshot, then save it to the seat's Telos
   item (created on first need). Binding never waits on Telos: if the item
   can't be created (`telos_item_unavailable`) or the save fails
   (`seat_snapshot_failed`), the rendered snapshot is kept on the ending term
   (`seat_terms.pending_snapshot`) and the handover goes on. The response and
   `SeatTerm.snapshotPending` (since, attempts, last attempt, code) say so;
   Seat info shows a warning and the term history says "waiting for Telos".
4. Commit the new term against the same ledger revisions. If a write landed in
   between, it is refused with `handover_ledgers_changed`. Retry with a new
   `requestId`.
5. The ending term records `ledgerRevisions` and the snapshot receipt, or the
   pending snapshot.

`retryPendingSnapshots` saves pending snapshots every 10 minutes and before each
compaction, with the exact bytes and the handover's request id scoped to the
target item (`<requestId>:<itemId>`). An uncertain earlier save to the same item
is recovered rather than doubled; after **Change…** picks another item the save
there is a new request, so a retry never wedges on a reused identity. Each
failed attempt is counted. A new failure code is logged as an error and
updates Seat info; a repeat logs a warning about hourly and is otherwise debug.
Compaction never passes a term whose snapshot is pending (`no_snapshot`), so
ledger history stays on the host until it is archived.

### Seat Telos item

Dimitri, 7 Dec 2026: starting a term must never wait on a hand-linked Telos
item. Each seat's item is a standalone Telos feature, "CoS seat: <title> — term
history", created by `ensureSeatTelosItem` (`server/seat-telos-item.ts`) the
first time a handover snapshot or compaction archive needs it:

- **Idempotent.** The creation request derives from the seat id, creation time
  and class under session `seat:<id>`; a committed creation receipt is reused before
  anything is written, and the seat records the item only if it still has none
  (compare-and-set), so retries, races and a renamed seat never duplicate it.
- **Labels.** A work seat's item is filed under the Telos `work` profile, a
  personal seat's under `personal`. An operator-chosen item must exist and
  match: a personal seat only takes `personal` items and a work seat never
  does (`telos_item_label_mismatch`). A class change (possible only before any
  history) re-checks the seat's item and lets go of one of the old class, so a
  correctly filed item is created when first needed; if Telos can't be read the
  change is refused (503 `telos_item_unavailable`). Search applies the profile
  rule in SQL, before its row limit. Confidential data has no Telos profile and
  stays refused.
- **Migration.** Seats with an item keep it; seats without one get theirs
  lazily.
- **Seat info** shows the item as a link to `/todos/<id>` with **Change…**,
  which searches open items by name (`GET /:id/telos-items?q=`). Neither Seat
  info nor the seat editor has a raw id field.

## Seat chat UI (slice 3)

- **Today:** a **Seats** heading with **Manage seats**, then one compact card
  per active seat (state, term, chat, context, next check-in, Needs you / Merge
  queue / Incidents counts, Open seat / Ledgers or Choose a chat), then one
  shared Needs you list across chats (from the first work seat; Inbox when there
  is none). No seats shows **Add a
  seat**.
- **Chats and the desktop session panel:** every active seat pinned first, in
  order. A seat without a term opens Seat info.
- **Manage seats** (`HomeDialog`): rows in order with 44px move up/down, Edit,
  Archive and Delete (confirmed; a refusal offers Archive instead), then
  archived seats with Restore. **Add a seat** / **Edit seat** opens the seat
  editor: title, scope, class (locked once the seat has history), labels it
  reads, rotation and Symposium profile.
- **Seat row** (under the chat header, the term chat only): **Ledgers** with the
  needs-you count, **Term N** with a context meter and a tick at the rotation
  threshold (65% by default), and the check-in. The check-in is the term chat's active seat check-in
  (`seatCheckIn`), else its soonest active timer (hand-made timers from before
  rotation count). A blocked or paused timer shows as **Check-in blocked** /
  **paused** (warning), never "No check-in"; Seat info gives the reason and
  points to Needs you, which resumes blocked timers. "No check-in" means the
  term chat has no live, blocked or paused timer. On phone the row is one
  line: a Seat info chip (term, meter, %, check-in) that truncates last, and
  Ledgers with a needs-you count badge; it is hidden while the keyboard is open
  (rotation and binding banners still show). Desktop keeps the three labelled
  chips. Former terms and workers get one chip; a pending
  binding request shows its approval banner. Roles come from the one
  `GET /api/seats` read per saved chat (`workerChatIds`, `formerTerms`,
  `bindingRequests`); a new chat reads nothing. Other chats render nothing.
  `GET /api/seats/chat/:chatId` returns the same roles for API clients.
- **Ledgers:** `?ledgers=<name>` opens a page over the chat on phone (Back or
  Escape returns) and the right panel on desktop. Five ledger buttons with
  counts, a You / Agents switch (Agents shows the structured record the Ledger
  tool returns), rows, and provenance (revision, last writer, time; Needs you
  says it is a live Inbox view and its scope).
- **Seat info:** scope, labels, current term, context meter, rotation rule,
  check-ins, the seat's Telos item (link and Change… picker), a warning while a
  handover snapshot waits for Telos, binding requests, term chooser with confirmation,
  workers (register/remove), guardrails, and term history with snapshot
  receipts and pre-seat predecessors.

## PR Watch and worker feeds (slice 5)

Telos slice `5d4d4bbe2be9e585`. The Merge queue and Workers ledgers fill
themselves; no agent polls GitHub for them.

### Merge queue from PR Watch

Every published PR Watch observation (`PrMonitorObserver` `published` hook,
`server/seat-pr-feed.ts`) updates one row, keyed `owner/name#number`, in the
seat that owns the PR's chat:

- **Which seat:** the seat whose current term the chat holds, else the one
  seat it is a worker of. A chat in no seat feeds nothing. A worker belongs to
  one active seat (`seat_worker_elsewhere` otherwise), so a PR is never in two
  queues. A worker that changes seat takes its rows with it. An archived seat
  is fed nothing; its worker may join an active seat, and restoring the archived
  seat is then refused with `seat_worker_elsewhere` until the chat is removed
  from one of them. A former term of an active seat with a current term still
  feeds that seat (routing's rule), so its rows survive a rotation until PR
  Watch moves to the new term.
- **One owner per PR:** the chat that watches it. Another member watching the
  same PR (often the term) never displaces a worker owner; a worker takes a
  row over from the term, and any member takes a row over from a former term
  (after a rotation the new term inherits it, hand-set fields kept).
- **Fields** (`MergeQueueEntryData`): `head`, `ci` (PR Watch's CI: passed,
  with skipped and neutral counted as passing, is green; failed or a cancelled
  job is red), `centaurOnHead` (the Centaur report on this head: `merge`, `fix`,
  `human_decision` or `none`), `threads`, `mergeable` (`yes`/`no`/`unknown`),
  `gateReady`, `gateLabel`, `readySince`, `ownerChatId`, `openedAt`, `title`,
  and `gate` (`ready`, `blocked`, `waiting`). Fields a term set by hand
  (`order`, `deploy`, `note`, `postDeployChecks`, `deployReadySha`) are kept.
- **gateReady** is PR Watch's single gate definition,
  `describePrMonitor(...).gateReady`, judged as of the observation: green CI,
  Centaur `merge` with "LGTM — no issues found" (`centaurIssues === 0`; a merge
  verdict with follow-ups is not ready), the "Centaur final LGTM" status from
  the dedicated status App (`unverified` without `CENTAUR_STATUS_APP_LOGIN`,
  never ready), mergeable, and current evidence. `gateLabel` carries its label:
  what is still missing, or the ready caveat. `gate` is `blocked` when the head
  must change (red CI, `fix`/`human_decision`, follow-ups, a blocking review,
  a failed final LGTM, a conflict), else `waiting`. Merges still go only
  through the exact-head gate (`python3 -m mgmt_lib.pr_merge_gate`), which
  re-reads everything.
- **Threads, honestly:** GitHub's REST API has no thread resolution, and the
  shared quota owner does not admit GraphQL. `threads` counts top-level review
  threads opened on the current head by anyone, Centaur's included. It is shown
  but cannot decide readiness either way; a ready label ends "review-thread
  resolution not verified", and the merge gate checks resolution.
- **Only PR Watch sets the ready signal:** `threads`, `mergeable`, `gateReady`,
  `gateLabel`, `readySince`, `ownerChatId` and `openedAt` are PR Watch's. Any other writer
  (a term annotating order or a note on a copy of the row) keeps the row's
  current values for them, or none on a hand-written row. Only `gateReady`
  earns the "gate ready" badge. A row is the feed's when it carries
  `ownerChatId`, whoever last wrote it.
- **Merged rows stay until they ship:** a merge (whichever member observed it)
  sets `gate: merged`, the merge commit `mergedSha` (GitHub's
  `merge_commit_sha`, read from the pull response PR Watch already fetches) and
  `mergedAt`, keeping the owner. The per-turn snapshot hides merged rows;
  retention closes them at the deploy that contains them (see Ledger
  retention).
- **Rows close** when the PR closes unmerged (another member's "closed" counts
  only if it is no older than the row, as a closed PR can be reopened), when the
  owner's Watch stops (paused or unavailable), and when the owner chat is
  deleted (deletion stops Watches without publishing, so the deletion path
  closes the chat's rows directly).
- **Transitions only:** PR Watch writes a row only when a state field changes
  (head, CI, verdict, gate, readiness, mergeable, threads, title). A change of
  the readiness label's wording alone rides along with the next real change.
- **Cost:** no new GitHub requests. `created_at` and the thread count come from
  responses PR Watch already reads. An observation that changes nothing writes
  nothing (no revision, no SSE). Writes are attributed to `pr-watch`, a host-only
  author that may write only Merge queue rows keyed by their own PR; tool input
  cannot claim it.
- **Reconciliation:** at start and after seat membership changes (operator
  routes, or a term writing Workers rows), the feed replays stored observations
  (local reads only, first 200 subscriptions, truncation logged) by lifecycle
  and closes rows whose owner left the seat. Other ledger writes do not sync.
- **Retired owners hand over, not close:** a row whose owner is in no seat any
  more (a worker retired by hand, its successor already watching) passes to a
  member of that seat whose Watch of the PR is running: a worker before the
  current term, then the most recent evidence; a former term never receives
  one. It keeps every hand-set field (`order`, `note`, `deploy`, `nextStep`).
  Only a row no member watches closes. Each sync rebuilds the index of running
  Watches from the stored subscriptions before replaying any observation, so
  the replay order does not matter and a Watch that ended without publishing
  (a stopped chat) drops out; a deleted chat drops out at once. A chat that
  moved to another seat is not retired; its PRs still move with it. This fixes
  9 Dec 13:03Z, when closing three retired workers' rows closed seven rows their
  successors were watching (#1594, #1598, #1599, #1588, #1591, #1464, #1466;
  restored by hand at merge_queue r251). The worker rotation spec is PR #1600.
- **Failure isolation:** a failing merge-ready source never hides Inbox
  requests in Needs you; the view lists it in `unavailable` and logs
  `merge_ready_unavailable`.
- **Wakes:** the feed never wakes a chat. PR Watch already wakes the owner on
  real events; a seat term reads the ledger at check-in. After each committed
  row write it tells the landing train (below), which may.

### Workers from reports and the runtime

Workers still append their own row with the Ledger tool, now with optional
`task`, `telosItemId` and `prs`. Reads of the Workers ledger (HTTP and Ledger
tool) add `runtime[chatId]`, derived at read time and never stored: `state`
(`busy` while a turn runs or waits on you, `idle` with a live session and no
turn, `offline` with no live session), `lastActivityAt`, `title`, `context`,
the chat's Telos item and the PRs it owns in the Merge queue.

`context` (`ChatContextReading`) is the worker's context use and completed
compactions: `percent` and `fraction` from the same reading the meters and the
term's rotation trigger use, `compactions` and `lastCompactedAt` from at most
512 `context_compaction` events (`compactionsTruncated` past that), counted by
the compaction history's own rule (`compactionLifecycle`: a string id and a
known phase), so the count and the history never disagree. Only the Claude SDK
records compactions; for other runtimes `compactions` is null (not reported),
never 0. `server/chat-context-reading.ts` owns the reading, which
`observeSeatTerm`, `GET /api/sessions/:id/context` (now with `compactions`,
`compactionsTruncated`, `lastCompactedAt`) and AgentCommunication `list` share.
It changes every turn, so it is not in the term's per-turn snapshot; the term
reads it with the Ledger tool. A failed reading is logged
(`chat_context_unavailable`) and leaves `context` null. The context route never
loses its meter to it: a failed compaction read still returns `contextUsage`,
with `compactions: null` and `compactionsError: 'chat_context_unavailable'`.

### Needs you: owners away from ready PRs

When gate-ready PRs wait on an owner chat that is idle or offline, Needs you
shows one `merge_ready` item per owner: "Owner offline: N PRs ready to merge"
(or "Owner idle: …") with a one-tap jump to that chat. A PR counts after it has
been ready for 5 minutes (so an in-flight PR Watch wake can land first) and only
while its Watch is running with evidence under 30 minutes old. The item belongs
to the seat, so a personal seat only sees its own chats.

### Landing train

Problem (observed 17 Dec 2026): every landing was a round trip through the
term. The worker reported "merged", the term verified it, updated the ledger
and messaged the next owner, 2–5 minutes per PR in a serial train, and one
call was lost after "queued". Most of a term's context went on these routine
messages. Dimitri approved automating the hand-off on 17 Dec (~22:53Z).

`server/seat-landing-train.ts` runs one landing turn at a time in each
repository a seat sequences (`mergeOrder: true`):

- **Policy** per repository, `landingTrain: {mode, ownerAway}` on the seat's
  `repositories` entry, set with `PATCH /api/seats/:id`. The seat editor has
  no control for it yet; it keeps the stored policy when it saves.
  Default `{mode: 'auto', ownerAway: 'wait'}`. `off` leaves every call to the
  term, as before.
- **End of a turn.** When PR Watch writes a Merge queue row (`queueChanged`,
  after the write commits), the train re-evaluates that repository's
  sequencing seat. The open turn ends as `merged` only when PR Watch records
  the PR as merged, with its `mergedSha` (GitHub's `merge_commit_sha`) when it
  has one. A merge first seen without its commit ends the turn without a main
  SHA (logged as `landing_merged_without_sha`) rather than holding the train.
  The turn ends as `closed` when the row is dropped or gone. A worker's
  `merged` report never ends it.
- **The next turn.** With no open turn, no pause and no turn called by hand
  (a Workers row, in any active seat, whose own `landing` names an unfinished
  PR in the repo that the same chat owns in its seat's Merge queue), the
  train takes the first row, in `order` ascending then oldest `readySince`,
  that is `gateReady` with an owner. `gateReady` is PR Watch's gate on the
  head without base freshness, which only the turn's single update-branch
  provides. A PR whose turn was handed back (`blocked`) or `released` at a
  head is `held`: it is not called again until its head changes, which is a
  fresh readiness, or the term calls it. The train then:
  1. records the turn and sets `landing {pr, calledAt}` on the owner's
     Workers row, in one seat transaction, as the `landing-train` host
     author. That author may change only `landing` on an existing row;
  2. after the commit, queues one Mitzo seat prompt with the PR, the new
     main SHA and the rules: update-branch once, one rerun per head for
     infrastructure failures only, a clean LGTM with every count 0 on the
     exact head, merge through `python -m mgmt_lib.pr_merge_gate`, then
     report. The prompt is `kind: 'seat'` under an id derived from seat,
     repo, PR and turn number. The recorded turn is its outbox: every
     reconciliation queues it again until the prompt store has it, which is
     idempotent by that id. A crash can delay a prompt, but can never leave a
     prompt without a recorded turn.
- **Stale prompts are never delivered.** Every turn that ends (merged,
  closed, released, blocked) withdraws its prompt if not yet admitted. Before
  admitting a landing prompt, the prompt queue asks the train (`promptFence`).
  The prompt must still be the open turn's, and its PR must be unchanged:
  same owner, same head, still gate-ready. Otherwise it is cancelled. A turn
  whose PR changes head, owner or readiness before its prompt is admitted
  ends as `withdrawn`, and the train calls the next PR. After admission,
  head changes are expected: the owner's update-branch makes them.
- **Delivery is confirmed, not assumed.** Each evaluation reads the prompt's
  receipt (`none` while in the outbox, `queued`, `delivered`, `failed`,
  `uncertain`, `cancelled`). A failed or uncertain prompt is never resent:
  the turn stays open, the train holds with `delivery_failed` or
  `delivery_uncertain`, and the term is told. A prompt that could not be
  queued at all holds the train the same way while the outbox retries it.
- **Owner away.** An offline owner, or one that is not a member of the seat,
  holds the train under `wait` (the default). The term gets one prompt per
  PR and head, and Needs you shows a `landing_turn` item. Under `skip`, the
  train passes to the following eligible PR and records the one it skipped.
  A skipped PR is offered again as soon as its owner is back or its head
  changes, and after the next turn ends, so a lone skipped PR never stalls
  the train. With no current
  operator login, nothing is sent and Needs you asks for a sign-in.
- **Term control** (Ledger `landing`):
  - `status`: any member; read-only.
  - `pause` and `resume`: change future calls only. An open turn and its
    queued prompt stay until merged, released or withdrawn, and `off` behaves
    the same.
  - `call {pr}`: overrides the order, not the gate. The PR must be gate-ready
    and its owner a live member (`landing_pr_not_ready`,
    `landing_owner_not_member`, `landing_owner_offline`). It is refused with
    `landing_turn_open` while another turn is open.
  - `release {pr}`: ends a turn without a merge.

  `call` and `release` run once per `requestId`: a retry returns the original
  result (`replayed: true`) and never acts on a later turn. The term still
  sets `order` on Merge queue rows. Merge queue reads include the train as
  `landing`.

- **Reconciliation** runs every minute from local stores only (receipts,
  owners back online, rows closed). It makes no GitHub read.
- **Unchanged:** the exact-head gate is the only merge path. Nothing here
  merges or grants authority. The owner merges in its turn. A host prompt
  grants no permission.
- **One turn per repository, across seats.** The PR feed files a PR under its
  owner's seat. The train calls automatically only PRs in the sequencing
  seat's own Merge queue. A worker of another seat in the same repository
  asks the sequencing seat's term, whose `call` reserves that seat's PR
  through the same train record: its landing is written in the owner's seat,
  and the turn ends when PR Watch sees the PR finish there. Such a worker's
  `turn_request` answers `not_in_sequencer_queue` until it is called.
- **Hand landings are reservations too.** A worker may still record a turn
  the term gave it by setting its own `landing`. The seat store checks it in
  the same transaction (the train's landing guard), and refuses it with
  `landing_turn_open` while another turn holds the repository. The train's
  own calls check hand landings, in any seat, inside their transaction. The
  two can therefore never both be acquired. A landing counts only for the
  PR's owner in its seat's Merge queue. Host writes (the train, and rotation
  carrying a held landing to a successor) are exempt.
- **A rival landing from before the guard.** A landing written before this
  release is handled safely. An automatic turn whose prompt is not admitted
  yet is withdrawn, and the admission fence refuses it. An admitted one is
  never cancelled by clearing a field: the train holds with
  `landing_conflict`, tells the term and shows Needs you, and the term
  releases one of the two.

**Native merge queue (#1593).** The spec's GitHub merge queue would replace
one-at-a-time landing and the update-branch step, and it owns the order (M5
makes the seat order advisory). It needs an organisation transfer that is
effectively one-way, a new status App and several follow-up PRs, and its open
questions are unanswered. Until it is live, this train is the smaller path.
When it is, the train's call becomes "enqueue with `expectedHeadOid`". Set
`mode: 'off'` per repository, or change the prompt's rules in the same PR as
M6.

### Typed worker reports

Workers report with the Ledger tool, `action: 'report'`, a `requestId` and one
typed `report`:

| kind           | fields          | effect                                                                                                                                                                                                                                          | wakes the term |
| -------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `merged`       | `pr`, `sha`     | `lastReport`; compares `sha` with PR Watch's `mergedSha` (`confirmed`, `pending_pr_watch`, `sha_mismatch`); clears `landing` only when confirmed                                                                                                | no             |
| `turn_request` | `pr`, `head`    | `lastReport`; the reporter must own the row; the train evaluates and answers `called`, `queued_behind_open_turn`, `held_after_hand_back`, `not_in_sequencer_queue`, `not_gate_ready`, `train_paused`, `not_next_in_order` or `term_calls_turns` | no             |
| `blocked`      | `reason`, `pr?` | `lastReport`; clears `landing`; a turn the worker holds ends as `blocked`, the PR is held at its head and the train moves on                                                                                                                    | yes            |
| `decision`     | `reason`        | `lastReport`                                                                                                                                                                                                                                    | yes            |
| `result`       | `summary`       | `lastReport`                                                                                                                                                                                                                                    | no             |

Each report runs once per `requestId`. The report has a seat receipt
(`seat_landing_requests`, kept 30 days). The receipt stores its result, the
worker's row write and its train effects in one transaction. A retry returns
that result (`status: 'replayed'`) and repeats no effect: a replayed `blocked`
never ends a later turn of the same PR. Reusing a `requestId` with another
payload or caller is refused (`landing_request_conflict`). Only registered
workers report (`report_worker_only`). A `turn_request` for a PR handed back
at its current head answers `held_after_hand_back`. A term wake is a Mitzo seat
prompt deduplicated by worker and `requestId`, and the report says whether it
was queued (`term: woken` or `not_woken:<reason>`). Reports that do not wake
the term still change the Workers ledger, so the term's next check-in sees
them. An unchanged seat still skips its check-in, as before.

## Ledger retention

Decision (Dimitri, 6 Dec 2026): "We need to optimise the ledger. We don't want
the ledger to grow indefinitely." Details decided by the Mitzo CoS seat
(term 1, chat `e2e67606`): ancestor check for deploys, a fail-closed archive,
each seat archiving only to its own Telos item. Measured before the change (term
1's Ledger tool reads, 6 Dec, Deploy 5): about 25 writes in the first ~26 h
(merge_queue 13, workers 1, decisions 7, incidents 4), rows about 450 B and
writes 0.3–8 KB, so roughly 40 KB/day. PR Watch transitions and worker reports
were expected to raise this to 100–250 writes/day per active seat. The sharper
problem was context: merged rows stayed open about 20 h because nobody closed
them by hand, and a full Merge queue silently pushed decisions and incidents out
of the per-turn snapshot.

### Row lifecycle (`server/seat-retention.ts`)

Finished rows close by rule, attributed to the host-only `lifecycle` author
(closes only). The sweep runs 30 s after start, every 6 hours, and about 2 s
after a chat is archived or deleted.

| Ledger      | Closes when                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| merge_queue | A merged PR of the deployed repository (`MITZO_DEPLOY_REPO`, default `dimakis/mitzo`) whose `mergedSha` is an ancestor of the running release (`release.txt` `source_commit`, `git merge-base --is-ancestor`). Not yet contained, or no release known: kept, closed after 14 days with "deploy not confirmed". Other repositories, and rows without a merge commit: a day after the merge. Hand-written dropped rows: a day after the drop. |
| incidents   | `resolved`, 7 days after it was last written. Open and mitigated incidents never close by rule.                                                                                                                                                                                                                                                                                                                                             |
| workers     | The worker chat is deleted or archived.                                                                                                                                                                                                                                                                                                                                                                                                     |
| decisions   | Another decision names it in `supersedes` (at write time; the sweep covers older rows).                                                                                                                                                                                                                                                                                                                                                     |

Fail safe: without a readable release commit nothing closes as deployed (logged
once as `seat_deploy_unknown`); such a host (a standalone checkout) still closes
the row after 14 days with "deploy not confirmed after 14 days (release
unknown)", so merged rows never pile up against the cap. A merge commit missing
from the release clone (any PR merged after the release was built) is simply
not contained. Only a real Git failure, or a missing release commit, leaves the
answer unknown; the row then waits (`seat_deploy_ancestry_unknown`). A row
rewritten after the sweep judged it is left for the next sweep. When the sweep
closes Workers rows, the Merge queue re-syncs, so that worker's PRs leave the
seat.

**Decisions and the charter.** The decisions ledger holds recent decisions that
are not in the charter yet. Decisions older than 7 days are listed in Seat info
and flagged in the term's snapshot. The operator's **Promote to charter** button
(`POST /api/seats/:id/decisions/promote {key, requestId}`) appends the decision
under "Standing decisions" in the charter (materializing the built-in default
first) and closes the row in one transaction; an exact retry replays, and a
charter over 8000 characters is refused (`seat_charter_full`). A rejected
decision goes under "Rejected approaches (don't retry)" instead, so lasting
lessons live in the charter rather than in capped, expiring rows. Each promoted
line carries its stated why. The term never edits its own charter.

### Structured handoff

Decision (Dimitri, 7 Dec 2026, "I think this makes sense for ledger design",
then "Let's do it"; details critiqued and agreed with the Mitzo CoS seat). A
handover is generated from the ledgers and is a cache of intent and lessons,
not the truth.

- **Decisions record why and outcome.** `why` (optional) is the reason the
  source stated, or "unknown"; never a rationale the agent inferred, since a
  required field invites fabrication. `outcome: rejected` records an approach
  that was tried or proposed and turned down, so no term retries it; absent
  means adopted. Cross-cutting intent ("freeze new sessions until flakes are
  fixed") is a decision row; there is no free-text handover note, which would
  recreate the hand-written state files the seat replaces.
- **Next steps.** merge_queue, workers and incidents rows take an optional
  `nextStep {who, what}`. It is a hand field: PR Watch keeps it.
- **Dated facts.** Every row in the per-turn snapshot shows its `age`.
  Hand-written rows past their window carry `reverify: true`
  (`SEAT_REVERIFY_AFTER_MS`: merge_queue 6 h, workers 12 h, incidents 24 h).
  Rows PR Watch feeds are observed state and are never flagged. Ages advance
  only when the seat data is delivered (a change or a full delivery); the
  unchanged one-line brief does not resend them.
- **Order** (`server/seat-handoff.ts`, shared by the new term's handover prompt
  and the Telos snapshot): before you act (re-derive volatile state from its
  source: PR Watch or GitHub, the chat list, Inbox) → goal (the seat's scope;
  the charter is never restated) → open items with next steps → decisions and
  why → failed attempts → dated facts (oldest first, with re-verify flags).
- **Rotation at 65%** (was 75%), between turns only (the trigger waits while
  the term is busy). A seat follows the default unless it chose another
  policy: the store keeps `rotation` null for the default, and an edit that
  does not name a policy (title, scope, Telos item) keeps what is stored.
  Before this, every edit stored the policy it was shown, so seats that never
  chose a threshold held the old default verbatim; a one-time migration
  (`seat_meta` `rotation_default_65`) returns stored `{auto, 75}` to the
  default. A deliberate 75 cannot be told apart from that, so set 75 again in
  Manage seats if wanted. The per-turn snapshot puts `by`, `at`, `age` and
  `reverify` before `data`, so cutting a long row at 600 characters only ever
  removes data.
- **Not in this change:** a cheaper check-in loop. The CoS seat measured about
  78 check-ins in term 1 each adding 2–3 KB of PR and timer output to context;
  that, more than ledger reads, drove the term to rotation. The follow-up
  should measure context bytes per check-in.

### Write-log compaction

Full writes are kept for the current and the previous term, and for at least 14
days. Older writes are due only through the revisions recorded by the newest
ended term whose handover snapshot is in Telos (`seat_terms.snapshot`), so their
resulting state is already retained. Each run (at start and every 6 hours):

1. `SeatStore.compactionPlan` selects the due writes (at most 4 MB of UTF-8 per batch,
   under the Telos 5 MB artifact limit; the rest goes in the next run).
2. The writes are saved as JSON lines (`seat, ledger, revision, term,
updatedBy, updatedAt, source, requestId, entries`) to the seat's own Telos
   item as `cos-seat-<id>-ledger-history.jsonl`, one retained revision per
   batch. The request ID derives from the plan, so a retry after an uncertain
   save is the same request.
3. Only a receipt with an artifact id, a positive revision and a sha256 equal
   to the bytes lets `applyCompaction` replace the writes with a checkpoint
   (`seat_ledger_checkpoints`: through revision and term, cumulative counts and
   bytes, the archive reference) in one transaction that refuses if the writes
   changed (`seat_compaction_conflict`). Otherwise every write is kept and
   the failure is recorded (`archive_failed`, `archive_unconfirmed`).

Blocked compaction is recorded and shown, never silent: `no_snapshot` (no
handover snapshot in Telos yet, including a pending one), `archive_unavailable`,
`confidential_entries` (never archived). A seat without a Telos item gets its
own first (see [Seat Telos item](#seat-telos-item)); if Telos can't create it the
run fails with `telos_item_unavailable` and every write is kept. `no_telos_item`
remains only for a host without an item creator.

After compaction:

- Revisions never move backwards: a ledger's revision is its newest write or
  its checkpoint.
- Requests within the retained window replay as before. A write whose
  `expectedRevision` is older than the checkpoint is refused with
  `ledger_revision_compacted` and the checkpoint (reread and reapply).
- A history read that starts before the checkpoint returns the retained writes
  plus `compacted: {status, message, throughRevision, throughTerm, archive}`.
- A check-in counts the checkpoint as already-seen news, so compaction can
  cause at most one extra check-in.

Migration adds two tables (`seat_ledger_checkpoints`, `seat_compactions`) and
deletes nothing; nothing is compacted before its archive receipt exists.

### Observability

`GET /api/seats/:id` returns `storage` (`SeatLedgerStorage`): per ledger the
revision, open rows against the cap, retained writes and bytes and the
checkpoint, plus decisions to review and the last compaction outcome (newest
50 kept per seat). Seat info shows it as **Ledger storage**.
`GET /api/service-health` (any signed-in caller, not only the operator) adds
`seatLedgers` (`SeatLedgerHealth`, for every seat): counts and the last
compaction outcome only, with no row keys or archive identifiers. The detail
stays in the operator-only seat API. Compaction runs each seat separately; one
seat's failure is logged with its id and never skips the others. Compactions log
`seat_compaction` with counts and the archive revision; failures log
`seat_compaction_<code>`. Compaction outcomes are status, not history: deleting
a never-used seat removes them.

## Term rotation (slice 4, Telos `146e3ebad3de9797`)

A new term starts automatically, with no approval. `server/seat-rotation.ts`
owns the triggers and the durable step machine; `server/seat-rotation-runtime.ts`
wires it to the running server (started after the prompt queue in `index.ts`).

### Triggers (`rotationDue`, checked every 30 s)

Each seat's rotation policy (slice 6, `seat.rotation`) governs them:
`contextPercent` (50-90, default 75) is the context threshold, and `manual` mode
never starts a term by itself. It shows the rotation as due (`waiting: manual`,
the banner's Start it now) for the same conditions, including a stuck turn.

| Trigger      | When                                                                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `stuck`      | 5 min after the term's turn became stuck. Regardless of term length or anything else.                                                     |
| `context`    | Context at the seat's `contextPercent` (default 65% since 7 Dec 2026, was 75%; the same reading the meters show), at a check-in boundary. |
| `compaction` | A context compaction already happened in this term, at a check-in boundary.                                                               |
| `manual`     | `POST /api/seats/:id/rotate` ("Start it now" on the stuck banner, "Start new term now" later).                                            |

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
   the ledgers, never the transcript, as a structured handoff (see Structured
   handoff): revisions and the Needs you count, then goal, open items with next
   steps, decisions with why, failed attempts and dated facts, then next actions
   and what moves. Ledger text is quoted as data. It restates no rules: the seat's
   charter (#1545), delivered with every turn, holds them, so an operator edit
   is never contradicted.
3. **Launch** through the reviewed StartSession owner
   (`createSessionLaunchPort`) under the seat's operator login. Allocation and
   first-command ids derive from the rotation id, so a retry or restart resumes
   the same chat. An attempt not running in this process (after a failure or a
   restart) is read from the owner's retained state, never relaunched blindly:
   - handover command recorded → `admitted` (or `admission_failed`): commit and
     complete; the turn's outcome is the new chat's own;
   - the prepared chat has a live runtime → `in_flight`: look again each minute;
     after 15 min it is reported `launch_stalled` (Incident), still never relaunched;
   - the owner's `canResume` proves nothing was admitted → `resumable`: resume the
     same identity;
   - the owner refuses → `blocked` with its reason (Incident, retried).
     The owner's `inspect` alone reports any dead attempt as uncertain, so it is
     never used by itself to decide.
4. **Commit** in the launch's `onPrepared`, before the first command is
   dispatched: `handoverSeat` saves the Telos snapshot, then commits the new term
   (exact request-id replay after a restart). If the snapshot fails, the old term
   stays holder and nothing is dispatched.
5. **Move** (idempotent): live timers, queued messages and PR Watch follow the
   new chat (see below).
6. **Receipt** once the new term holds the seat and its handover command is
   admitted: `{handoverId, rotationId, fromTerm, toTerm, chats, trigger, reason,
startedAt, completedAt, ledgerRevisions, snapshot, handover, moves}`;
   `GET /api/seats/:id/rotation` lists them. `handover: failed` (the command was
   recorded with a failure) completes too and opens an Incident asking to retry
   the first message in the new chat.

The new chat's first message reads
`Term N started automatically · <reason> · handover h-xxxxxxxx`.

**Authority.** Creating the seat, binding or approving a term, or tapping Start
it now records that operator login as the seat's rotation authority; the logins
behind the check-in timers (old term, or the new one once they moved) are a
fallback. Only a current login is used. With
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
- A PR wake left with a former term is fenced first: if its subscription was
  left behind (paused), it ends with its fence reason instead of waiting.
- **PR Watch:** subscriptions move with a new Watch authority revision (same
  issuer, scope and expiry) and bind the new chat's execution, which exists once
  its first turn is consumed. The rotation completes without waiting; the move
  is retried each tick toward the seat's current term, wakes for the old chat are
  held meanwhile, and after 30 min an Incident (`seat-pr-watch-<handover>`) is
  opened and resolved when the move lands. A stuck new term can rotate again in
  the meantime. Auto-fix is revoked, never carried. A PR the
  new chat already watches, a pending revocation or the per-chat cap leaves the
  old row paused and is listed in `moves.prSkipped`.
- **Worker reporting** follows by routing (below).
- **Manual term changes too.** An operator bind or an approved binding request
  (slice 3, `handoverSeat` directly) gets the same moves: each rotation tick
  reconciles every former term of the seat (also binds made before this
  version), moving what is still addressed to it to the current term. It uses
  routing's rule: a chat that is a worker or a term in any seat is live, so it is
  not routed, held, made read-only or moved, and keeps its own timers and
  subscriptions. A former term with a pending rotation move is left to that
  rotation (one Incident per stall). Only real moves are logged; a failing move
  is logged once until it succeeds. A PR Watch move pending past 30 min opens an Incident
  (`seat-pr-watch-<seat>-<chat>`), resolved when it lands. The bind routes start
  a tick immediately.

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

Only timers that opt in are gated: `SchedulePrompt` with `seatCheckIn: true`
(the seat's own check-in). Any other timer, for example "recheck CI on #1530 in
20 min", always runs. A routing or comparison failure never suppresses or holds
a prompt: it is delivered unchanged and logged once.

A due (not manual) opted-in check-in on a current term compares a fingerprint of
ledger writes by anyone other than the term itself, plus the seat's Needs you
item ids, with the last delivered check-in. Unchanged: the check-in ends without
a model turn and the next one is scheduled. `checkIns: {delivered, skipped}` in
`GET /api/seats/:id/rotation` measures it.

### Routes

| Method and path               | Response                                                      |
| ----------------------------- | ------------------------------------------------------------- |
| `GET /api/seats`              | each `SeatSummary` carries `rotation: SeatRotationStatus`     |
| `GET /api/seats/:id/rotation` | `{status: SeatRotationStatus, available, receipts, checkIns}` |
| `POST /api/seats/:id/rotate`  | 202 `SeatRotation` (idempotent; 503 before the queue starts)  |

The seat row (`SeatChatRow`) shows `SeatTermBanner` from the seat list it already
reads, with no request of its own: the stuck banner (rotation time, Start it now,
Settle and continue disabled), "New term failed · retrying" or "Starting Term N".
A former term's chip links the current term. The Today card shows Stuck, New
term failed · retrying or Starting new term.

## Worker rotation: storage and schema (S2)

Worker rotation is specified in `docs/features/worker-rotation.md` (PR #1600).
This slice adds its storage and schema; nothing reads them at runtime yet.

- **One table, two subjects.** `seat_rotations` gains `subject` (`term` |
  `worker`, default `term`) and `subject_chat_id`. The seat-wide indexes
  `seat_rotations_open` / `seat_rotations_from` are dropped and replaced by
  `seat_rotations_term_open` / `seat_rotations_term_from` (term rows only) and
  `seat_worker_rotations_open` (one open rotation per worker chat) /
  `seat_worker_rotations_from` (one successor per predecessor). The drop runs
  at every start and is idempotent. Every seat-scoped term read
  (`openRotation`, `planRotation`, `latestRotation`, `openRotations`,
  `prWatchPendingRotations`, `rotationReceipts`) filters `subject='term'`, so an
  open worker rotation never blocks or answers for the term's.
- **Worker reads.** `planWorkerRotation` (reuses the worker's open rotation;
  refuses a chat that is not a worker of the seat with `seat_membership_missing`
  and a second successor with `worker_rotation_conflict`; stores the worker's
  generation in `from_term`), `openWorkerRotation`, `openWorkerRotations`,
  `latestWorkerRotation`, `workerRotationReceipts`.
- **Policy.** `SeatRecord.workerRotation` (`SeatWorkerRotationPolicy`:
  `auto | manual | off`, a whole 50–90%, default `auto` at 65%; decision 9,
  Dimitri 9 Dec 2026). The default is its own constant
  (`SEAT_WORKER_ROTATION_CONTEXT_PERCENT`), so changing the term default never
  moves it. Stored in `seats.worker_rotation`; null follows the default, as for
  the term policy. Set it with `SeatCreateInput` / `SeatUpdateInput`
  `workerRotation`. An out-of-range or fractional value is refused with
  `seat_invalid` plus `field: 'workerRotation'`, `min: 50` and `max: 90`, both
  by the store and over HTTP (`seatInvalidBody`, which adds `field` to every
  schema refusal of the seat routes). Planning a worker rotation on an archived
  seat is refused with `seat_archived`.
- **Workers row handover fields.** `branches` (working branches, remote heads,
  and the handover branch with unpushed work), `landing` (the called landing
  turn: PR, `calledAt`, `updateBranchHead`, `rerunsUsed` per head) and
  `openFindings`. The default worker charter asks workers to keep them current,
  so a successor resumes from the row alone.

## Worker rotation: triggers, flush and hold (S3a)

The rotation service gains its worker subject up to the end of the flush. It
runs only when composition supplies `SeatRotationPorts.workers`, which ships
with the successor commit (S3b); until then no worker is evaluated in
production.

- **Triggers.** `rotationDue` takes `worker: { landing }`: a 30 min minimum
  generation (`SEAT_WORKER_MIN_GENERATION_MS`) instead of the term's 2 h, a
  stuck worker is never rotated (`waiting: 'stuck'`, decision 7), and a called
  `landing` holds the context trigger (`waiting: 'landing'`) up to the guard
  max(threshold, 85%); a compaction rotates anyway. Term behaviour is
  unchanged. A seat whose worker policy is `off` is never evaluated; `manual`
  shows the rotation as due for the operator.
- **Eligibility** (`workerEligibility`): the chat exists, is not a term
  anywhere, is not retired, and has an active PR Watch, a live timer, an owned
  merge-queue row or a turn in the last 24 h. Compactions count only from the
  worker's generation start (`SeatStore.workerGeneration`: its registration,
  kept in `seat_worker_starts` because ledger compaction prunes write history,
  or the rotation that made it a successor). Each worker row is evaluated on
  its own, so one unreadable row never blocks its peers.
- **Concurrency.** At most `SEAT_WORKER_ROTATIONS_IN_FLIGHT` (2) open worker
  rotations per seat; the rest wait (`worker_rotation_seat_busy`).
- **Flush.** A worker rotation starts in `flushing`. The service records the
  flush (`seat_rotations.flush`: attempt, delivery id derived from the
  rotation, row revision) before enqueueing one host prompt
  (`buildWorkerFlushPrompt`: push local work to `handover/<id>/<branch>`,
  never a PR branch; write the Workers row; end the turn; no update-branch,
  rerun or merge). The outcome is `fresh` (the turn settled after the worker
  wrote its own row), `stale` (settled without that write, failed, uncertain
  and never resent, or past 20 min) or `skipped` (refused or never enqueued).
  `stale` and `skipped` open the Incident `worker-rotation-<handover>`, written
  before the outcome is recorded and again on any later pass (idempotent). A
  flush prompt still queued at 20 min, or when the rotation is superseded, is
  cancelled (`cancelFlush`), and once an outcome is recorded the prompt is no
  longer exempt from the hold. Every outcome moves the rotation to `planned`,
  where it waits for S3b.
- **Hold.** From the recorded flush until the rotation commits, is deferred or
  is superseded (`SeatStore.workerHold`), the worker runs no new turn except
  its flush prompt: queued prompts wait (deferral `worker_rotation`; the hold
  is re-checked after every await of a dispatch, and a prompt claimed before
  admission is returned to the queue), AgentCommunication sends are refused
  with `recipient_rotating` and the handover id (kept through the tool's
  diagnostic, as is `seat_term_missing`), and user sends are refused with "This worker is being rotated
  (handover h-…). Messages wait for its successor." An unreadable store never
  blocks a chat. `workerHoldDeferral` states the release rule S3b applies:
  after 30 min, only when no launch was started or `inspect` returns
  `resumable`.
- **Archived seat.** Open worker rotations of an archived seat are superseded.

## Worker rotation: successor, commit and receipt (S3b, part B1)

The worker subject now runs past the flush, still inert: composition passes
`workerRotation: true` to `createSeatRotationRuntime` only in the activation
commit, and without it no worker is evaluated. The successor starts in a
fresh workspace. Transferring the predecessor's workspace is part B2, which
reverses decision 5 and adds a custody operation.

- **Preflight before any flush.** A due worker is planned only when its
  successor could launch: an operator login for the seat and a reusable
  configuration (`launcher.configure`). Otherwise nothing is flushed or held,
  and one Incident per worker and cause (`worker-rotation-unavailable-<chat>`:
  `login_required` or `launch_unavailable`) stays open until it can launch.
- **Launch.** After the flush, `buildWorkerHandover` (server/worker-handoff.ts)
  is frozen with the configuration, and the term launcher starts the
  successor, titled `<seat> worker · <role>`. A launch not running in this
  process is inspected, never relaunched blindly (`accepted`/`admitted`
  commit and finish; `in_flight` waits, stalled after 15 min; `resumable`
  resumes; `blocked` takes the failure path). Failures retry 1, 2, 5, 10, 15,
  then every 30 min, with the predecessor still the worker, held.
- **Commit.** `onPrepared` calls `SeatStore.succeedWorker` before the first
  command: in one transaction the successor gets the predecessor's row as of
  now (`reportsTo` = the current term, `state: busy`, `lastReport: Successor
of <pred> (handover h-…)`), the predecessor's row closes, rotation lineage
  is recorded and its Merge queue rows are re-owned with their hand fields
  (state `worker_committed`). It refuses (`worker_rotation_conflict`) only if
  the worker left, already has a successor, or the successor is already a
  member; the rotation is then superseded for good and the prepared chat is
  closed and listed in the Incident. A deferred or superseded rotation refuses
  its prepared chat the same way. A repeated `onPrepared` replays.
- **Moves and receipt.** PR Watch, timers and queued messages move to the
  successor; a pending PR Watch bind is retried each tick, with an Incident
  after 30 min. The receipt adds `subject: 'worker'` and `worker: {fromChatId,
toChatId, role, flush}`, and `GET /api/seats/:id/rotation` lists
  `workerReceipts`. Messages to the predecessor reach the live end of its
  lineage (cycle-guarded, 20 hops); its user sends are refused with the
  successor link. A stale or skipped flush's Incident resolves at the
  successor's first own row write.
- **Hold release.** After 30 min on hold, a rotation is deferred only with
  proof that no successor can appear: it failed before any start, or
  `inspect` says `resumable`. Deferral discards the plan, releases the worker
  (held deliveries run in it in their original order) and opens one Incident;
  the retry flushes again under a new attempt (delivery id and launch
  identity). `in_flight` and `blocked` never defer. After 15 min on hold with
  a recorded launch error, a `worker_held` Needs you item names the worker
  with Cancel rotation (`POST /api/seats/:id/workers/:chatId/rotation/cancel`,
  operator only), which supersedes it and releases the hold.
- **Production port.** The flush prompt is a host-only `rotation` delivery in
  the session prompt queue whose id is the rotation's delivery id; it is
  never moved with the worker's check-ins. A prepared successor that ran
  nothing is closed by stopping its runtime and marking it `abandoned`.

## Worker retirement, orphaned PRs and Show retired

Term 8 of the Mitzo seat relayed Dimitri's 10 Dec 2026 ask to "get rid of
superseded sessions from the workers list": that evening about ten offline or
finished workers were closed by hand, and about twelve offline workers still
owned open PRs (one with seven, one with four). This lands ahead of the
successor commit (S3b) and uses the same lineage.

- **Lineage.** `seat_worker_lineage(seat_id, from_chat_id PRIMARY KEY,
to_chat_id, rotation_id, reason, at)`. `reason` is `rotation` (a successor,
  written by the S3b commit) or `idle` (no successor). While the chat is no
  member of that seat, `SeatStore.chatRole` reports `former_worker` with the
  record; a chat registered again is a worker, and its record stays as
  history. `workerSuccessor` and `workerPredecessors` (nearest first, at most
  20, cycle-guarded) project it; each Workers runtime read carries
  `predecessors`.
- **`rotation` author.** A host-only ledger author, like `pr-watch` and
  `lifecycle`: it closes Workers rows and moves the `ownerChatId` of an
  existing Merge queue row, changing nothing else. Tool input cannot claim it.
- **Policy.** `SeatRecord.workerRetirement`, `{mode: 'auto' | 'off',
idleMinutes: 30..10080, operatorNames?: string[]}`, default `{auto, 120}`,
  edited with `PATCH /api/seats/:id`. A stored null follows the default.
  `operatorNames` are the names the operator goes by in Workers rows.
- **Sweep** (`SeatWorkerRetirementService`, every 60 s, started with the prompt
  queue). For each worker of an active seat whose policy is `auto`, skipping
  one that holds a term anywhere (a term is never retired, however long it
  sits idle between check-ins) or is being rotated:
  - quiet = now − max(last activity, its generation start), so a fresh
    registration is never retired at once;
  - nothing happens while it runs a turn or before `idleMinutes`;
  - an **offline** owner of open Merge queue rows hands each row to a live
    worker already watching that PR, keeping `order`, `note`, `deploy` and
    `nextStep` (`SeatStore.handOverWorkerPrs`). Never to the term: the feed
    lets a worker take a row back from the term, so the old owner's own
    running Watch would reclaim it and the hand-over would flap. Rows with no
    live worker recipient stay put; nothing is re-owned without one;
  - a worker waiting on the operator is kept: its `nextStep.who` is exactly
    "operator", "user", "you" or one of the seat's `operatorNames` (ignoring
    case, a trailing parenthetical and punctuation; a `who` that merely
    contains such a word does not count), or it has an open Needs you item
    (approval, question, Inbox, blocked timers);
  - a worker whose merged rows have no term to pass to is kept until a term
    holds the seat;
  - otherwise, with no open Merge queue row, no running PR Watch and no live
    timer, `SeatStore.retireWorker` closes its row and records `idle` lineage
    in one transaction. A merged row awaiting its deploy passes to the term,
    so leaving the seat never closes it early. Each worker is handled on its
    own; a failure is logged once per worker and code until it changes, and
    the sweep goes on.
- **Needs you.** `orphanedPrItems` derives one `orphaned_prs` item per offline
  worker, quiet past the idle period, whose open PRs no live worker watches:
  "Worker offline: N PRs without a live owner", linking the worker chat. It
  clears as soon as the rows move or the worker returns. It is its own Needs
  you source: a failure marks only `orphaned_prs` unavailable
  (`orphaned_prs_unavailable`) and never hides merge-ready items.
- **Resume, not read-only, after an idle retirement.** Messages to an
  idle-retired worker are delivered unchanged and change nothing by
  themselves, so a send refused before admission has no seat effect. Once it
  is used again its row reopens as it was at retirement, reporting to the
  current term, and its lineage records `resumedAt` and `resumedBy`:
  `activity` when the sweep (under any policy) sees a turn after the
  retirement, `report` when the worker appends its own row, which that write
  reopens itself.
- **Read-only after a rotation.** Only a rotated worker (lineage with a
  successor) refuses user sends: "This chat was a <seat> worker and was
  rotated. Continue in its successor". Its Ledger appends are refused (`role:
former_worker`), as are an idle-retired worker's writes other than its own
  row. Routing messages to a successor lands with S3b.
- **Show retired.** `GET /api/sessions` flags `seatRetired` on a former term,
  a rotated worker, or an idle-retired worker not used since its retirement.
  Chats leaves those out unless **Show retired** (a filter chip, shown only
  when there are any) is on. Pins and live chats stay visible. This is not the
  removal path (`isHidden`): the chats stay readable and searchable.

## Not in this slice

Account-class enforcement and confidential grants (see Labels), and settling a
stuck seat turn in place. Slice 5 does not open Incidents or propose
replacements for stuck workers, and does not compute a "Deploy N ready" SHA.
Binding the existing orchestrator is an operator step after deploy, not a
migration.
