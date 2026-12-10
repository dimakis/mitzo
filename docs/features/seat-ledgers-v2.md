---
kind: spec
as_of: 2026-12-10
sources:
  - 'Mitzo CoS term 5916305b, brief to the Ledgers v2 spec worker, 10 Dec 2026 (problems observed 9–10 Dec)'
  - 'Mitzo source at 609f5ec793d933d2a16538f4435699f2947f7eb6 (code references below)'
  - 'Live Workers ledger read, revision 174, 10 Dec 2026'
knowledge_status: unverified
review_trigger: 'Dimitri answers the decisions at the end; each implementation PR updates its section'
---

# Seat ledgers v2: live workers, a compact per-turn delta, patches, durable decisions

Status: proposal. Nothing is implemented. The decisions for Dimitri are at the
end, and the implementation slices follow them. This spec extends
[cos-seat.md](cos-seat.md). It reuses [operator decisions (#1615)](https://github.com/dimakis/mitzo/pull/1615)
and [worker rotation (#1600/#1621)](https://github.com/dimakis/mitzo/pull/1600)
and does not replace them.

## Problems (verified in source)

The CoS observed these problems on 9–10 Dec. Each fact below was checked at
`609f5ec`. Hypotheses are labelled as such.

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                           | Reference                                                                             |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| P1a | The term's per-turn ledger snapshot is budgeted at 9,000 characters, about 2.3k tokens, shared out per ledger. The charter and seat mechanics come on top of that.                                                                                                                                                                                                                | `server/seat-context.ts:36-43`, `:356-369`                                            |
| P1b | The data key is every ledger revision plus the Needs you count. Any write, including each PR Watch feed write, resends the whole snapshot on the next turn. On Claude, every prompt passes through `UserPromptSubmit`, including peer messages. Codex repeats the charter on every turn.                                                                                          | `seat-context.ts:177`, `:584-599`, `:496-511`, `:438`                                 |
| P1c | The rows are the wrong ones. Rows are read `ORDER BY key` and cut at the merge_queue share of 3,000 characters. The queue is therefore listed lexically (`dimakis/mgmt#…` before `dimakis/mitzo#1464` before `#1596`), not by landing order. The PR that is landing can fall outside the budget.                                                                                  | `server/seat-store.ts:1616`; `seat-context.ts:70-83`, `:144-162`                      |
| P1d | The snapshot reads stored rows (`seats.ledger`), not the live view (`ledgerView`). Workers therefore appear with their hand-typed `state` and are flagged `reverify` after 12 h, even though the host knows their live state.                                                                                                                                                     | `seat-context.ts:124`, `:137`; `packages/protocol/src/seat.ts:313-330`                |
| P2a | `upsert` replaces the row's entire `data`. Only PR Watch fields are carried over, so a hand write that omits `note` erases it.                                                                                                                                                                                                                                                    | `seat-store.ts:2068-2089`, `:1959-1978`                                               |
| P2b | `order` is a hand-typed integer with no uniqueness and no reorder operation. Renumbering means rewriting every row.                                                                                                                                                                                                                                                               | `protocol/src/seat.ts:222`                                                            |
| P2c | Hypothesis: the revision is per ledger, so PR Watch feed writes to merge_queue race a term's bulk rewrite (`ledger_revision_conflict`). The frequency has not been measured.                                                                                                                                                                                                      | `seat-store.ts:1945-1955`                                                             |
| P3a | Decisions are capped at 25 open rows. A write past the cap is refused, and the refusal tells the term to close rows.                                                                                                                                                                                                                                                              | `protocol/src/seat.ts:614-619`; `seat-store.ts:2025-2046`                             |
| P3b | The only promotion path is operator-only, into the charter, which is itself size-capped. Correction to the brief: closed rows are not deleted. The write log keeps them, and compaction archives them as JSONL to the seat's Telos item. They are unindexed, though, and no later term is shown them.                                                                             | `seat-store.ts:2724-2790`; `server/seat-retention.ts:31-33`; `seat-handoff.ts:73-126` |
| P4a | A worker row is retired only when its chat is archived or deleted. A chat that has been offline for days stays listed. The live read on 10 Dec had 27 rows, 10 of them offline, some since 6 Dec.                                                                                                                                                                                 | `server/app.ts:6242-6246`; `seat-retention.ts:136-144`                                |
| P4b | `state` is a required hand-written field. Runtime `prs` is the union of PR Watch ownership and the hand `prs`, so a predecessor keeps showing PRs that its successor took over (for example `da8e2ec4` still shows `#1518` and `#1519`).                                                                                                                                          | `protocol/src/seat.ts:255`; `server/seat-pr-feed.ts:458-473`                          |
| P4c | Worker membership is the existence of the row. Retiring a row therefore unbinds the worker, and its merge_queue rows leave the seat.                                                                                                                                                                                                                                              | `seat-store.ts:1470-1480`; `seat-pr-feed.ts:206-238`                                  |
| P4d | The Workers runtime state and AgentCommunication read different sources, and on 10 Dec they disagreed. `7f554bbd` showed `idle` in the Workers read (from `SessionActivity`), while AgentCommunication refused a send to it with `recipient_stopped` (from the message adapter's `state()`). Workers can report "unreachable (stopped)" for a peer that the ledger shows as idle. | `seat-pr-feed.ts:434-450`; `server/agent-communication-tools.ts:339-368`, `:384-388`  |
| P5  | `needs_you` is derived only from Inbox, and writes to it are refused. An agent has no way to create an item, so questions end up in chat prose. #1615 records the same fact as F4.                                                                                                                                                                                                | `server/seat-needs-you.ts:203-221`; `seat-store.ts:1738-1745`                         |

## Principles

- **Observed state is computed, never copied.** The host already projects
  PR state (PR Watch → merge_queue) and worker runtime (`withWorkerRuntime`).
  v2 extends that projection and removes the hand copies that drift.
- **Volatile values are projected at read time, never stored.** Busy/idle,
  last activity and context % change every turn. Storing them would bump
  revisions on every turn and resend context on every turn: the same mistake
  as P1b. Only rare lifecycle transitions are stored.
- **Context is a delta. The tool holds the ledger.** The per-turn context says
  what changed and what needs action. The Ledger tool returns the full rows.
- **Nothing is lost silently.** A closed decision is promoted or archived with
  provenance. A field is changed only by a write that names it.
- **No parallel systems.** Operator questions use #1615 decision items. Worker
  succession uses #1621 lineage. Context % comes from #1601.
- Unchanged: ledger content is data, not instructions. Labels
  (work/personal/confidential) and the seat label policy apply to every view
  below, including the delta and the fleet view. Authority (term, worker,
  operator, host authors) is as in cos-seat.md.

## E. Workers ledger as a live projection

### Row model

A workers row has three groups of fields. Only `hand` is writable by agents.

| Group                        | Fields                                                                                                                                                                                                       | Written by                                                                                          | Stored |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ------ |
| `hand`                       | `role`, `task`, `nextStep`, `lastReport`, `telosItemId`, `reportsTo`; #1621's `branches`, `landing`, `openFindings`; `claims` (see below)                                                                    | the worker (own row) or the term                                                                    | yes    |
| `lifecycle` (host-owned)     | `lifecycle: active \| orphaned \| retired`, `lifecycleSince`, `lifecycleReason`; `lineage.predecessors: chatId[]`                                                                                            | host author `workers-lifecycle`; `lineage` by the `rotation` author (ea2b5678, worker rotation S3b) | yes    |
| `observed` (read projection) | `state: busy \| idle \| offline \| stopped \| waiting_on_account`, `lastActivityAt`, `context: {percent, compactions}` (#1601), `account` and `model` (D-E3), `ownedPrs`, `seatMember`, `successor`, `title` | computed on every read from the runtime, PR Watch and the session store                             | no     |

- `observed.state` comes from **one host-level function,
  `seatChatState(chatId)`**. It does not depend on who reads it. The
  AgentCommunication `capability` closure (`agent-communication-tools.ts:339-368`)
  cannot be that source: it filters by the reader's operator identity
  (`ordinaryOperatorsShareIdentity`), so its answer varies with the caller.
  - **What changes.** The "stopped" test inside the SDK message adapter
    (`sdk-agent-message-runtime.ts:144-153`) is lifted into one shared
    predicate. That predicate reads the stored session meta and the
    registry's live session, never the reader:
    - the abort signal has fired;
    - `executionPhase` is `STOPPING`;
    - `executionPhase` is `TERMINAL` with reason `stopped` or `interrupted`;
    - the registry records a user close.

    Both the adapter's `state()` and `seatChatState` call it.
    AgentCommunication keeps its identity filter, but only to decide whether
    this reader can deliver. The chat's state comes from the shared function.

  - **Mapping.** The first matching row wins.

    | Signals (reader-independent)                                                                                          | `observed.state`                   | AgentCommunication today             |
    | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------ |
    | Chat archived or deleted (`isHidden`), or unknown to the event store                                                  | `offline` (also a lifecycle input) | `unavailable` / `recipient_not_live` |
    | No live registry session (cold, closed out after a user close, never opened)                                          | `offline`                          | `unavailable` / `recipient_not_live` |
    | Live session and the shared stopped predicate is true                                                                 | `stopped`                          | `stopped`                            |
    | Live, and `SessionActivity` is `working`, `waiting` or `init`, or the adapter is `preparing` or has an active command | `busy`                             | `busy` / `preparing`                 |
    | Live and not busy, and its account binding is exhausted (af9fb35b PR B)                                               | `waiting_on_account`               | `idle`                               |
    | Live otherwise (including native Codex reporting `unknown`)                                                           | `idle`                             | `idle` / `unknown`                   |

  - **Consumers.** E1 switches every seat consumer to this function: the
    Workers view, the term's own context, and `mergeReadyItems`
    (`seat-pr-feed.ts:475-528`, which uses `chatRuntimeState` today). Otherwise
    the operator's "Owner idle/offline" item would disagree again. Lifecycle
    and staleness rules use only these five states.
  - `busy`, `idle` and `offline` keep their current meanings.
  - `stopped`: the user stopped the chat (Stop), or its runtime is stopped.
    It leaves this state only when someone opens and resumes the chat, as
    AgentCommunication already reports.
  - `waiting_on_account` (af9fb35b's proposal) carries `accountLabel` and an
    optional `resetsAt`. The chat's account binding is usage-exhausted. It
    clears automatically when the account clears, and every chat on that
    account flips together. It is not `stopped`: exhaustion is not a dead
    chat, and showing every worker on the account as stopped would repeat the
    9 Dec confusion. Until af9fb35b's account-level usage store ("PR B", not
    built yet) exists, this state is never set.
  - The PR B read is `chatAccountUsage(sessionId)` or
    `readAccountUsage(binding)`. These names are proposed and may change until
    PR B lands. It returns `state` (`exhausted`, `warning`, `reset_due` or
    `ok`), `accountLabel`, `provider`, and optionally `resetsAt` and
    `limitType`, plus `since`. `exhausted` and `reset_due` (the reset time has
    passed, but no turn has succeeded yet) map to `waiting_on_account`; `ok`
    and `warning` do not. Its `account_usage_changed` event triggers
    re-projection, but on its own it is not a material delta change.

  - Per-turn exhaustion facts (`providerFailure.category: usage_exhausted`
    on the stored error event, af9fb35b's "PR A") are evidence for the
    account state, not a worker state.

- `observed.model` is read from the chat's existing `accountBinding`.
- `observed.successor` is read from the worker-lineage table
  (`seat_worker_lineage`, the source of truth for routing and the
  double-successor guard; ea2b5678 S3b), for example through a store
  `successorOf(chatId)`. The predecessor row is closed, so its successor is
  visible from history and from the lineage read, never from a stored field
  on a closed row.
- `observed.ownedPrs` is the set of open merge_queue rows whose `ownerChatId`
  is this chat. That includes #1616's re-owning. PR Watch is the only source.
- `hand.claims` replaces the hand `prs`: PRs a worker says it owns that PR
  Watch does not yet watch, each with `{pr, at}`. The fleet view shows a claim
  with its age. A claim drops out of the view once PR Watch observes the PR
  under any owner.
- Deprecated: the hand fields `state`, `owns` and `prs`.
  - They become optional, and reads never use them. `runtime.prs` stops
    unioning them (fixes P4b).
  - `prs` stays accepted as a deprecated alias for one release: it is written
    into `claims`. Today the charter tells workers to write it, and live rows
    carry it.
  - A migration copies stored `prs` that are not yet watched into `claims`.
  - The charter text and the offline tool inventory fixture
    (`tests/fixtures/agent-tool-catalog.json`, which mirrors the Ledger schema
    guide) change in the same PR.
- `lifecycle` fields are kept across hand writes, the same way PR Watch fields
  are kept today (`seat-store.ts:1959-1978`). The owned-field rule in
  [B](#owned-fields-in-agent-writes) applies, so writing back a row exactly as
  it was read still succeeds.
- Reads return `observed` and `lifecycle` beside each row's `data`, not inside
  it. A read-modify-write of `data` therefore never carries projected values.

### Lifecycle

```
active ──(chat archived/deleted, or offline ≥ R; owns nothing)──▶ retired (row closes)
active ──(chat archived/deleted, or offline ≥ R; still owns an open PR)──▶ orphaned
orphaned ──(PRs handed over, merged or closed)──▶ retired
orphaned ──(chat active again)──▶ active
active ──(worker rotation succeedWorker)──▶ retired (successor recorded in the lineage table)
```

- **Owns nothing** means all of the following:
  - no open merge_queue row with `ownerChatId` = chat;
  - no running PR Watch subscription;
  - no live timer in the session prompt store;
  - no `hand.landing`.
- **R** is set by decision D-E1. The recommendation is 24 h. Archived or
  deleted chats count as having passed R immediately.
- **Retired** closes the row through the existing retention path
  (`seat-retention.ts:136-144`), now attributed to `workers-lifecycle`.
  Closing the row unbinds the worker (P4c). That is safe here because the
  chat owns nothing. The write log keeps the row.
- **Orphaned** keeps the row and the membership, so its PRs stay in the seat.
- **Handover before orphaning.** #1616's `handOverRetired` cannot be reused as
  it is. It skips every owner that is still in a seat
  (`seat-pr-feed.ts:224`, `feedSeat(from) !== null`), and an offline worker
  with a row is still a member.
  - E2 adds `handOverFrom(chatId, reason)` to the PR feed. It uses the same
    candidate rule: another member of this seat whose Watch of the PR is
    running, a worker before the term, then the most recent evidence, never a
    former term or the owner itself.
  - It takes the owner explicitly and ignores the owner's membership. It
    keeps every hand-set field, the same as today.
  - `handOverRetired` becomes `handOverFrom` applied to owners in no seat, so
    the rule exists once.
  - Order of operations: hand over while the chat is still a member, then
    re-evaluate. With nothing left, the row retires, and only then is the chat
    unbound (P4c). Rows with no candidate stay owned by the chat, and the row
    becomes `orphaned`, so those PRs stay in the seat.
- Each newly orphaned worker produces:
  1. one host wake to the current term, through the session prompt store,
     deduplicated by `(chatId, orphaned)`. Text: "Worker <id8> (<role>) is
     orphaned with <PRs>. Reassign or drop them."
  2. if the row is still orphaned after 60 min, one Needs you item of kind
     `worker_orphaned`, relation `seat`, with links to the PRs and the chat.
     It is resolved automatically when the row leaves `orphaned`.
- **Rotation** uses worker rotation's `succeedWorker`, owned by ea2b5678 and
  agreed with them on 10 Dec. In the same transaction:
  - the successor row receives the predecessor's `hand` fields;
  - the successor row receives `lineage.predecessors`, a projection of the
    lineage table written by the `rotation` author and kept across hand
    writes. ea2b5678 owns this in S3b;
  - the predecessor row closes.
    The handover builder already takes owned PRs from merge_queue `ownerChatId`
    and `landing.pr`, never from the hand `prs`. Everything else in that
    transaction stays theirs.

### Staleness: a landing owner that went quiet

- **The landing PR** is the PR named by a workers row's `hand.landing`, the
  landing turn the term called (#1621). Its shape is fixed by #1621:
  `{pr, calledAt, updateBranchHead?, rerunsUsed?[{head, job}]}`. It is cleared
  on merge or hand-back. If no row has one, there is no landing PR. The host
  does not guess from `order`.
- **Rule.** If the landing owner's `observed.state` is `idle`, `offline`,
  `stopped` or `waiting_on_account`, and
  `now − max(landing.calledAt, lastActivityAt) ≥ N`, the host sends one wake to the
  current term. N is set by decision D-E2; the recommendation is 20 min. Text:
  "Landing owner <id8> has been quiet for <age> on <PR> (head <sha7>,
  <ci>/<centaur>/gateReady <bool>)." It is deduplicated by
  `(chatId, pr, head)`, so a new push re-arms it.
- **No operator ping.** The operator keeps the existing `merge_ready` Needs you
  item (`seat-pr-feed.ts:475-528`) for ready PRs whose owner is away.
- A wake costs a model turn only when staleness is detected. It bypasses the
  check-in "nothing changed" gate because it is not a check-in.

### Read shape: the fleet view

`Ledger read {ledger: "workers", view: "fleet"}` returns one line per `active`
or `orphaned` worker the reader may see (label policy applies). Orphaned workers
come first, then busy, waiting_on_account (with its reset time), idle, stopped
and offline. Within each group, the most
recently active come first.

```
fleet r174 · 12 active · 1 orphaned · 10 retired (hidden)
! 52fd7abc orphaned 2d  —   #1593              Spec: GitHub org merge queue | —
  6905cd36 busy     0m  41% #1607 #1609 +5     Prepare queued PRs | next: #1612 rerun
  1b39bd5d idle     12h 63% #1518 #1519        Land #1518+#1519 | next: CoS calls #1518
  …
```

- Each line holds the id prefix, state, idle age, context %, PRs (at most 3,
  then `+n`), `role` (at most 40 characters) and `nextStep.what` (at most 60
  characters).
- Budget: at most 160 characters a line (about 40 tokens), so about 500
  tokens for 12 workers. A test enforces the line cap.
- `view: "full"` (the default) keeps today's shape and adds `observed` and
  `lifecycle` per row.

## A. Compact per-turn delta (replaces the snapshot)

### What is delivered when

| Moment                                                      | Content                                                                                                           | Budget                                  |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Session start, resume, compaction (Claude `SessionStart`)   | charter + mechanics (unchanged) + **seat brief**: landing, open incidents, pending operator decisions, fleet view | brief ≤ 1,200 tokens                    |
| Codex: first turn, and again after a compaction is detected | charter (repeated every turn, as today) + **seat brief**                                                          | brief ≤ 1,200 tokens                    |
| Every later turn with a material change                     | **delta**                                                                                                         | ≤ 600 tokens (2,400 characters)         |
| A turn with no material change                              | Claude: nothing. Codex: the charter it already repeats every turn, plus one line ("Seat data unchanged")          | 0–30 tokens on top of the Codex charter |

The term's full ledgers are no longer rendered into context. The Ledger tool
returns them.

**Codex compaction.** Mitzo cannot observe Codex compaction from the context
hooks (`seat-context.ts:428-434`), and without a resend a Codex term would
lose the brief at its first compaction. The brief is therefore resent:

- when #1601's compaction count for the chat increases, which uses the same
  compaction history the meters read; or
- if no compaction reading is available, every 10th delivered turn.

This spec does not shrink the Codex charter repetition itself. That cost is
measured by the delivery telemetry below; reducing it is out of scope.

### Delta sections, in priority order

Each section has a fixed share. A section that overflows ends with "n more:
read the Ledger tool".

1. **Landing.** One line for the landing PR: key, title (60 characters), head
   sha7, `ci`, `centaurOnHead`, `gateReady`, `gateLabel`, the owner's id8 and
   observed state. If there is no landing PR: `Landing: none called`, followed
   by the next two `gateReady` PRs in queue order.
2. **Open incidents.** Each `open` or `mitigated` incident: key, incident (120
   characters), `nextStep`.
3. **Pending operator decisions.** The count of open #1615 decision items in
   the seat, plus the 5 oldest titles with their age and a `blocking` flag.
4. **Changed since your last turn.** Writes after the term's delivered cursor,
   by others (not the term's own writes):
   - merge_queue: only material transitions:
     - `ci` changed to red or green;
     - `centaurOnHead` changed;
     - `gateReady` flipped;
     - `gate` changed to `merged` or `dropped`;
     - a new row was added;
     - `mergeable` changed to `no`.
       Head-only and thread-count ticks are not material.
   - workers: lifecycle transitions, and a `hand` write's changed field names
     plus the new `nextStep`.
   - decisions and incidents: added, closed or changed keys.
5. **Fleet exceptions.** Orphaned workers, and a stale landing owner.

**Cursor and key.** The decision to send is made from stable state, never from
rendered text.

- **Cursor.** The term's delivered cursor is the per-ledger revision vector at
  its last delivered turn. `SeatContextDelivery` keeps it next to the material
  state below (today it keeps only `dataKey`). The cursor advances only when a
  delivery commits.
- **Material state.** One tuple per section, with no ages and no rendered text:
  - landing: `(pr, head, ci, centaurOnHead, gateReady, gate)`. The owner's
    state is **not** compared. It flips between busy and idle at every turn
    boundary, so even a working-versus-away class would make most turns
    material. A landing owner's absence becomes material only through the
    landing-staleness wake, whose dedupe key is in the fleet-exceptions tuple
    below. The owner's current state is still shown on the landing line
    whenever a delta is sent;
  - incidents: open incident `(key, revision)` pairs;
  - decisions: the ids of open seat decision items;
  - fleet exceptions: the orphaned chat ids, and the dedupe keys of
    landing-staleness wakes already raised;
  - changes: the ids of material transitions after the cursor.
- **Sending.** A delta is sent when any section's tuple differs from the last
  delivered one, or when there are new material transitions. It contains only
  the sections whose tuples changed, plus the landing line. Ages ("3h") are
  rendered at send time but are never part of the comparison, so a turn with
  nothing new produces no delta (Claude) or one line (Codex).
- **After a send.** "Changed since your last turn" lists only transitions
  after the cursor. Once they are delivered, they leave both the section and
  the comparison, so the next turn does not resend the other sections.
- A non-material PR Watch tick changes no tuple and produces no context.
- A new Needs you item of a kind other than `decision` is counted in the
  brief, not the delta. Needs you reads stay behind the tool.

Workers keep today's single row-of-their-own line (`seat-context.ts:388-391`),
rendered from `hand` plus `observed.state`.

### Observability

Every delivery logs `stage: seat_context_delivered` with `{seat, chatId, mode:
full|delta|none, chars, sections, omitted}` at debug, and a warning when the
budget truncates a section. This lets the token saving be measured instead of
assumed. The acceptance check for slice A compares a day of term turns before
and after.

## B. Field-level patch, row preconditions and reorder

### `patch`

The new entry operation looks like this:

```json
{
  "key": "dimakis/mitzo#1518",
  "op": "patch",
  "set": { "note": "Land after #1466" },
  "unset": ["deploy"]
}
```

- **Merge and validate.** The patch is merged onto the current row and then
  validated against the full ledger schema. A missing row is refused with
  `ledger_row_missing`.
- **Owned fields.** These follow the rule below.
- **History.** The write log records the resulting full `data` (so compaction,
  handoff and history readers are unchanged) plus `patched: [field names]`.
  A patch that changes nothing appends no revision, the same as today.
- **Request ids.** `requestId` idempotency and fingerprinting are unchanged.

### Owned fields in agent writes

Owned fields are those written by PR Watch, `workers-lifecycle`, `rotation`
and the host rank `order`. In an agent's `upsert` or `patch`:

- **Equal value: ignored.** An owned field whose value equals the stored value
  is accepted. A row read and written back unchanged, or copied and annotated,
  keeps working.
- **Echoed projection: stripped.** `observed` is never stored and is returned
  beside `data`, not inside it. If a caller nests it inside `data` anyway, it
  is removed before validation.
- **merge_queue PR Watch fields: unchanged.** A differing value is still
  silently replaced by the stored one (`seat-store.ts:1956-1978`), as today.
  This keeps existing copy-and-annotate writes working.
- **Other owned fields: refused.** A differing value for `order`, a
  `lifecycle` field or `lineage` is refused with `ledger_field_owned`, which
  names the field. For `order`, the refusal points to `move`.
- **Explicit owned-field patches: refused.** A `patch` that names an owned
  field in `set` or `unset` is refused, because a patch only ever names
  fields its writer means to change.

**Deliberate break: hand `order`.** Today the term charter tells terms to set
`order` by hand (`seat-charter.ts:23`: "you add order, deploy and notes"). In
v2, a hand `order` that differs from the stored rank is refused. That includes
the first `order` on a row PR Watch created. B2 rewrites every place that
tells agents to add `order` by hand, in the same PR. A sweep at `609f5ec`
found these:

- **The charter line is rewritten** (`seat-charter.ts:23`). It becomes "you
  add deploy and notes, and set landing order with `move`; never hand-copy CI
  or review state". The doc comment at `seat-charter.ts:148` changes to match.
- **The cold-start mechanics are rewritten** (`seat-context.ts:285`). "PR Watch
  fills their state; you add order, deploy and note" becomes "…you add deploy
  and note, and rank them with `move`". Session start and compaction deliver
  this text, so it is not left as it is.
- **The Ledger tool description is rewritten** (`session-ledger-tools.ts:33`,
  "add order, deploy or note"), together with its schema guide and the
  offline fixture (`tests/fixtures/agent-tool-catalog.json`). `order?: int`
  becomes the `move` operation, and the description adds "lifecycle fields
  are the host's".
- **A test sweeps these surfaces.** It asserts that no agent-facing text
  still says "add order".
- **The refusal itself teaches the fix.** It includes a ready-to-send `move`
  example for the same key.

### Guarded `upsert`

`upsert` keeps its whole-row semantics. If it would remove a non-empty hand
field that the current row has (`note`, `nextStep`, `lastReport`,
`postDeployChecks` and so on), it is refused with `ledger_upsert_drops_fields`
and the list of those fields, unless the entry carries `replace: true`. This
prevents the note-wipe incident. With the owned-field rule above, every
well-formed write today (one that keeps its row's hand fields) still succeeds,
with one exception: a hand `order` that differs from the stored rank (the
deliberate break above).

### Row preconditions

Any entry may carry `expectedRowRevision`, the row's `revision` from the read.

- **Create.** `expectedRowRevision: 0` means "must not exist". It conflicts if
  the key currently has an open row.
- **Close and update.** These need the row's current revision. Row revisions
  are ledger revisions, so they only grow. A row that was closed and recreated
  in between therefore has a new revision and conflicts too.
- **Omitting the ledger revision.** An append may omit the ledger-level
  `expectedRevision` only if **every** entry carries `expectedRowRevision`.
  Otherwise it is refused with `ledger_precondition_missing`. Each row is
  checked individually, and the ledger revision still increments by one.
- **Why.** This is the fix for P2c: a term's note on `#1518` no longer
  conflicts with PR Watch updating `#1607`. Two concurrent creates of one key
  cannot both succeed: the second sees an open row and conflicts.
- **Conflicts.** A mismatched row refuses the whole write with
  `ledger_row_conflict` and the current revision of each conflicting row (0
  when absent). As today, the caller rereads and reapplies; it never
  overwrites.

### Reorder (merge_queue)

`order` becomes a host-managed dense rank (1..n). Terms move rows with entries
like these:

```json
{ "key": "dimakis/mitzo#1519", "op": "move", "after": "dimakis/mitzo#1518" }
{ "key": "dimakis/mitzo#1612", "op": "move", "position": "first" }
```

- **Targets.** `before`, `after`, or `position: first | last | unranked`.
  Up to 50 moves fit in one write and are applied in sequence. The host
  renumbers densely in the same revision.
- **History.** The write log records each row whose `order` changed, as a
  patch of `order` only. Notes are never rewritten.
- **Refusals.**
  - A hand `order` that differs from the current rank is refused under the
    owned-field rule and points to `move`. An equal one is ignored.
  - A move whose anchor is closed or missing is refused with
    `ledger_anchor_missing`.
- **Display order.** Unranked rows sort after ranked ones, by `openedAt`.
  Reads, the delta and the Ledgers page show merge_queue in rank order, which
  fixes the lexical order of P1c.
- **Migration.** The first write after deploy densifies the existing orders.
  Ties and gaps are resolved by the old order and then the key, and are
  recorded as one host revision.

## C. Decision lifecycle

- **Cap.** The active cap stays at 25. The 7-day review line stays.
- **Scope.** New optional field `scope: standing | work_item`, set by the term
  when it records the decision. It defaults to `work_item`.
  - `standing`: a rule, policy, product choice or preference that applies
    beyond one PR, turn or ordering. For example: "the WS frame cap is
    10 MiB", or "never admin-merge".
  - `work_item`: ordering, landing calls, one-off go-aheads. For example:
    "land #1518 before #1519".
  - **Durable** means `scope: standing` or `outcome: rejected`, by the
    operator. D-C1 confirms this definition.
- **Closing.** A close gains `disposition: done | obsolete | promote`. The
  default is `done`; `supersedes` keeps its current behaviour.
- **Promotion on close.** When a durable decision closes for any reason, or
  any decision closes with `disposition: promote`, the host appends it to the
  **decision register**: Telos artifact `cos-seat-<id>-decisions.md` on the
  seat's Telos item. It is a retained, revisioned file with one entry per
  decision:
  - fields: `at`, `by`, `decision`, `why`, `outcome`, `source` (chat and
    message link), the closing term, the ledger revision and the disposition;
  - the save uses the existing `SeatSnapshotSink` with request id
    `<seat>:decisions:<revision>`;
  - if Telos is unavailable, the entry waits in a durable outbox table and is
    retried with `retryPendingSnapshots`. Compaction of that write waits for
    it. A close is never refused because Telos is down.
- **Memory candidate.** The close receipt returns
  `promotion: {register: saved | pending, memoryCandidate: suggested}`, with
  the decision's `source` message ids. The term then calls
  `CaptureMemoryCandidate` with those ids. The host never captures by itself:
  capture needs sourced public message ids and stays an agent action under the
  existing learning policy.
- **Charter.** Promotion to the charter stays operator-only. Seat info's
  "Promote" can also pick from the register.
- **Reading.** The seat brief (A) links the register. `Ledger read
{ledger: "decisions", include: "register"}` returns the latest 20 register
  entries as data, so a later term can see durable decisions without loading
  them into context.

## D. Operator questions become Needs you decision items

v2 adds nothing parallel. It depends on #1615, owned by 7f554bbd.

- **Delta.** Open seat decision items appear in the delta (A §3) and in
  `needs_you` with `kind: decision`, as #1615 specifies.
- **Charter text.** The term charter line "Escalate to Dimitri (Needs you)"
  becomes: raise each question with `RaiseDecision` (#1615), with a stable
  seat `dedupeKey`, your recommendation and 2–4 options; never ask in prose.
  #1615 owns the tool. This spec owns the seat charter lines; #1615 slice 2 no
  longer edits charters.
- **Answers into the ledger (D-D1).** When Dimitri answers a seat-scoped item,
  the host records it as a seat decisions row. These cannot share one
  transaction: answers live in `notifications.db`, ledgers in `seats.db`, and
  a ledger refusal must never block saving his answer. So:
  1. **The answer is committed first.**
  2. **Then the host appends the row.** The append is idempotent:
     - row key `decision-item:<decisionItemId>`;
     - author `decision-items`, a host system writer. Like PR Watch evidence,
       it is exempt from the decisions row cap;
     - `by: Dimitri` and `at`;
     - the answer quoted verbatim (option label plus free text);
     - `source: {chatId, decisionItemId, promptDeliveryId}`. There is no
       `messageId`, because an answer from the Inbox or a push has no chat
       message yet when it is saved.
  3. **Revision conflicts** are reread and reapplied.
  4. **The item shows the outcome:**
     - `recorded`;
     - `not_recorded` with reason `seat_archived`, which is not retried;
     - or `failed`, retried at 1, 5 and 15 minutes, then offered as a Retry
       button.

  The answer is his own words, so this is a record, not an inference. The term
  adds `why` and `scope` later with a `patch`. A dismissal writes no row, and
  neither does an answer for a chat outside a seat. The decisions schema
  already makes `source.messageId` optional. B1 adds
  `source.decisionItemId` and `source.promptDeliveryId`. B1 also adds a
  `decision-items` system author to `SeatStore.append`, alongside
  `pr-watch` and `lifecycle` (`seat-store.ts:1736`). It may only upsert
  decisions rows whose key starts with `decision-item:`.

  #1615 owns the answer path and this hook (its slice 3). This spec owns the
  row shape. 7f554bbd agreed this on 10 Dec and corrected the
  same-transaction wording after Centaur's review of #1615 (head `6a69e6b3`).
  #1615 describes the same mechanism.

- **Push text.** This spec adds no push of its own. The delta and the seat
  brief are model context, not notifications. Lock-screen text follows #1615
  as Dimitri decided it on 10 Dec: with previews off, it shows only
  "Decision waiting · <seat>", never the question.
- **Until #1615 slice 2 lands**, the charter keeps today's line, and the delta
  shows the `question` count from Inbox.

## Ownership and coordination

| Area                                                                               | Owner    | This spec asks                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker rotation, `succeedWorker`, `WorkerEntryData` handover fields (#1600, #1621) | ea2b5678 | agreed 10 Dec: S3b writes `lineage.predecessors` (the `rotation` author; the lineage table stays the source of truth) and may expose `successorOf`; the handover builder does not use hand `prs`; land #1621 before slice E1 edits `WorkerEntryData` |
| Context % and compactions in `SeatWorkerRuntime` (#1601)                           | ea2b5678 | nothing new; E1 reads `context` once it lands, and shows `—` before that                                                                                                                                                                             |
| Decision items, `RaiseDecision`, Needs you kind `decision` (#1615, #1619)          | 7f554bbd | agreed 10 Dec: #1615 slice 3 appends the decisions row after the answer commits (idempotent system write, key `decision-item:<id>`, outcome shown on the item; D-D1); #1623 owns the row shape and the charter lines                                 |
| Account exhaustion state                                                           | af9fb35b | the account-level exhaustion read (their "PR B") for `waiting_on_account`; PR A's per-turn `providerFailure` is evidence only                                                                                                                        |

## Decisions for Dimitri

| #    | Question                                                                                                                                                                                           | Recommendation                                                                                                           |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| D-E1 | Auto-retire only archived and deleted chats, or also chats offline for ≥ R that own nothing?                                                                                                       | Also offline chats, with R = 24 h                                                                                        |
| D-E2 | How long may the landing owner be quiet before the CoS is woken (N)? Should it wake only the CoS?                                                                                                  | N = 20 min; wake only the CoS                                                                                            |
| D-E3 | Should the CoS see each worker's account and model? AgentCommunication currently withholds "account detail, provider identity".                                                                    | Show the account **label** and model id, plus `waiting_on_account` with its reset time; never identifiers or credentials |
| D-A1 | Drop the full per-turn snapshot: a seat brief at session start and compaction, then a ≤600-token delta?                                                                                            | Yes                                                                                                                      |
| D-C1 | Is "durable" correctly defined as `scope: standing` or `outcome: rejected`, by you? Such decisions go to a Telos register on close and are offered as memory candidates; the charter stays manual. | Yes                                                                                                                      |
| D-D1 | May the host write the decisions row itself when you answer a seat decision item, quoting your answer?                                                                                             | Yes                                                                                                                      |
| D-D2 | Should CoS questions be enforced through the charter only, or should the host also flag "Needs you:" prose in term replies?                                                                        | Charter only; measure prose questions for a week first                                                                   |

## Implementation slices (proposal)

Each slice is one session and one PR, tests first. The order follows the
priority on E and the token saving.

| Slice | Scope                                                                                                                                                                                                                                              | Main files                                                                                                                                                                | Depends on                                     |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| E1    | Projection: the shared stopped predicate and `seatChatState` (used by the Workers view, term context and `mergeReadyItems`); `observed`/`lifecycle` beside `data`; deprecated hand `state`/`owns`/`prs`; `claims` with migration; fleet view; docs | `packages/protocol/src/seat.ts`, `server/seat-pr-feed.ts`, `server/sdk-agent-message-runtime.ts`, `server/agent-communication-tools.ts`, `server/session-ledger-tools.ts` | #1621 merged; #1601 and af9fb35b PR B optional |
| A1    | Seat brief and delta; material-state tuples and delivery cursor; Codex brief resend on compaction (or every 10th turn); delivery telemetry; merge_queue sorted by rank, then `openedAt`                                                            | `server/seat-context.ts`, `server/seat-store.ts` (read order)                                                                                                             | E1 (fleet lines)                               |
| E2    | Lifecycle: the `workers-lifecycle` author; `handOverFrom` (with `handOverRetired` rebuilt on it); retire and orphan rules; orphan wake and Needs you item; landing-owner staleness wake                                                            | `server/seat-retention.ts`, `server/seat-pr-feed.ts`, `server/seat-needs-you.ts`, `server/app.ts`                                                                         | E1; #1621 (`landing`); S3b (lineage)           |
| B1    | `patch`; owned-field rule (equal values ignored); guarded `upsert`; `expectedRowRevision` with create precondition 0                                                                                                                               | `server/seat-store.ts`, `packages/protocol/src/seat.ts`, tool description                                                                                                 | none                                           |
| B2    | merge_queue `move` operations, dense ranks, migration                                                                                                                                                                                              | `server/seat-store.ts`, `seat-pr-feed.ts` (ranks are kept across feed writes)                                                                                             | B1                                             |
| C1    | Decision `scope` and `disposition`; register artifact and outbox; close receipt with promotion; `include: register`                                                                                                                                | `server/seat-store.ts`, `server/seat-snapshot.ts`, `server/seat-retention.ts`                                                                                             | B1 (patch for `scope`)                         |
| D1    | Charter lines; decision items in the delta (the answer-to-row hook is #1615 slice 3)                                                                                                                                                               | `packages/protocol/src/seat-charter.ts`, `server/seat-context.ts`                                                                                                         | #1615 slice 2; A1                              |

Not in scope: Codex charter repetition (`seat-context.ts:438`; measure first),
confidential grants, Ledgers page UI beyond the existing meters, and any
change to the merge gate.
