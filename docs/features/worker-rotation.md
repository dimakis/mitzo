# Worker rotation: context visibility, automatic successors, retired predecessors

Status: **spec for review** (Dimitri). Nothing here is built yet. Open questions
are at the end; implementation starts only after they are decided. Builds on
[Permanent seats](cos-seat.md), in particular "Term rotation (slice 4)" and
"Workers from reports and the runtime (slice 5)".

## Problem

Seat terms rotate automatically (`server/seat-rotation.ts`): at the seat's
context threshold, or after a compaction, Mitzo starts a successor term with a
handover generated from the ledgers and moves timers, queued messages and PR
Watch to it. Worker chats have none of this.

On 9 Dec 2026 four long-running Mitzo workers compacted silently, one of them
three times. Compaction lost detail that lived only in the transcript: agreed
landing order, reruns already used on a head, findings not yet reported. Nobody
could see it coming: the Workers ledger's live state and AgentCommunication
`list` show only live/busy/idle, never context use. Dimitri retired the workers
by hand: the CoS told each worker to write a handover to its row and push
local-only commits, a successor read the row and told the predecessor to stop.

The hand process also leaves debris. The Workers ledger at revision 78 (9 Dec,
term 4) shows it:

| Predecessor | Successor  | Left behind                                                                     |
| ----------- | ---------- | ------------------------------------------------------------------------------- |
| `cf4d0afd`  | `37853135` | both rows still listed; both chats' runtime lists `#1591` as owned              |
| `f38b3fca`  | `c9035479` | both rows still listed; both list `#1464`, `#1466`                              |
| `da8e2ec4`  | `1b39bd5d` | predecessor still owns `#1518`, `#1519`; successor row has `owns: []`, no `prs` |

The predecessors are still writable, still woken by their PR Watch
subscriptions, and still the merge-queue `ownerChatId` until their Watch moves.

## Goals and non-goals

Goals, in delivery order:

- **(a)** The CoS can see each worker's context use and compaction count.
- **(b)** A worker rotates at a seat threshold (default 65%, like terms) or after
  a compaction. Before the handover it writes its row and pushes local-only
  commits.
- **(c)** The successor starts with a handover generated from the row and PR
  Watch state. It takes over the PRs and the PR Watch subscriptions. The
  predecessor becomes read-only and leaves the default chat list.
- **(d)** Approval follows the seat's policy: automatic within an approved seat,
  or started by the operator.
- **(e)** Rotation is safe in the middle of a landing, when the handover is
  uncertain, and against double successors.

Non-goals: rotating chats that are not registered workers of a seat; moving a
Telos canonical worker assignment (see open question Q6); transferring a
repository task workspace between chats (Q5); OpenShell Claude workers (no
supported launch route).

## Design summary: one rotation machine, two subjects

There is no parallel path. `SeatRotationService` gains a **subject**: `term`
(today's behaviour, unchanged) or `worker` (a registered worker chat). Each step
is the same code; a subject supplies only what differs:

| Step                | Term (unchanged)                          | Worker                                                          |
| ------------------- | ----------------------------------------- | --------------------------------------------------------------- |
| Who is checked      | the seat's current term                   | each eligible workers row (see Triggers)                        |
| Policy              | `seat.rotation`                           | `seat.workerRotation` (new, same shape)                         |
| Observe             | `observeSeatTerm`                         | the same function (rename: `observeSeatChat`)                   |
| Minimum age         | 2 h since the term started                | 30 min since the worker's generation started                    |
| **Flush** (new)     | no-op                                     | one host prompt: write the row, push commits (see Flush)        |
| Freeze              | `buildSeatHandover` from ledgers          | `buildWorkerHandover` from the row and PR Watch state           |
| Launch              | `createSeatTermLauncher` (StartSession)   | the same launcher; the title names the worker role              |
| Commit              | `handoverSeat` (snapshot, new term)       | `succeedWorker` (successor row, lineage, PR ownership; one txn) |
| Move                | `movePrWatch`, `moveCheckIns`             | the same ports                                                  |
| Retire              | former term read-only (`seat-term-guard`) | the same guard, generalized to former workers                   |
| Receipt / Incidents | `SeatRotationReceipt`, `incidents` rows   | the same, with `subject` and the worker chat ids                |

Store: `seat_rotations` gains `subject` (`term` | `worker`, default `term`) and
`subject_chat_id`. Indexes become:

- terms: one open rotation per seat (`WHERE subject='term' AND open`), one
  non-superseded rotation per `(seat_id, from_term)` (as today);
- workers: one open rotation per `subject_chat_id`, and **one non-superseded
  rotation per predecessor chat** (`UNIQUE(from_chat_id) WHERE subject='worker'
AND state <> 'superseded'`). That index is the double-successor guard.

`SeatRotationState` gains `flushing` before `planned`. Term rotations skip it.
The migration only adds columns and indexes; existing rows are terms.

## (a) Context visibility

One shared reading, `readChatContext(events, chatId)` (new
`server/chat-context-reading.ts`), replaces the places that each assemble it
from `sessionListMetadata` and the latest `token_update` today
(`observeSeatTerm`, `GET /api/sessions/:id/context`):

```ts
interface ChatContextReading {
  percent: number | null; // readContextUsage(...).percentage: what the meters show
  fraction: number | null; // unrounded, for triggers
  compactions: number | null; // completed compactions in this chat; null = not observable
  compactionsTruncated: boolean; // more than the bounded read (512)
  lastCompactedAt: number | null;
  observedAt: number | null; // the token_update it came from
}
```

- `percent`/`fraction` come from `readContextUsage` over the latest
  `token_update`, so the meter, the term trigger, the worker trigger and the CoS
  all read one number.
- `compactions` counts distinct `context_compaction` ids that reached
  `completed`, from one bounded read of lifecycle events (`getEventsOfType(...,
'context_compaction', 513)`), without the 1024-event usage read that
  `readCompactionHistory` adds. Only the Claude SDK query loop emits these
  events today. For Codex chats compaction is not observable (`seat-context.ts`
  already says so), so `compactions` is `null`, shown as "compactions not
  reported", never `0`.

Where it shows:

1. **Workers ledger live state.** `SeatWorkerRuntime` gains `context:
ChatContextReading` (through `SeatChatRuntimeSource.session`), on every Ledger
   tool and HTTP read. It is derived at read time and never stored, like `state`.
2. **AgentCommunication `list`.** Each chat entry gains `context: {percent,
compactions}`. It is metadata about the chat, not its content, so it fits the
   existing rule ("no prompt, path, account detail, provider identity or private
   history").
3. **`GET /api/sessions/:id/context`** adds `compactions` and `lastCompactedAt`.
4. **Not in the term's per-turn snapshot.** Context changes every turn, so adding
   it would resend the seat data on every turn (`dataKey` changes). The CoS reads
   it with the Ledger tool when it needs it. The term snapshot's worker rows gain
   only rotation events (below), which are rare.
5. **UI (separate small PR):** the Ledgers page's Workers rows reuse the existing
   context meter with a tick at the seat's worker threshold, plus "compacted N×".

Cost: at most 30 worker rows (the ledger cap), two indexed reads per row per
read. Measured in the PR, not assumed.

## (b) Trigger and flush

### Seat setting

`SeatRecord.workerRotation: SeatWorkerRotationPolicy | null` (null means the
default): `{mode: 'auto' | 'manual' | 'off', contextPercent: 50..90}`. The
default is `{auto, 65}` (Q1). Edited in Seat info → Edit seat, beside the term
rotation rule. `manual` works like a term's manual policy: the rotation shows as
due, and the operator starts it (see Approval).

### Triggers (`rotationDue`, the same pure function, per eligible worker, every 30 s tick)

| Trigger      | When                                                                                         |
| ------------ | -------------------------------------------------------------------------------------------- |
| `context`    | `fraction` at or above the seat's `workerRotation.contextPercent`, at an idle boundary       |
| `compaction` | a completed compaction since the worker's generation started, at an idle boundary            |
| `stuck`      | not for workers (Q7); a stuck worker is shown in its runtime state and Needs you instead     |
| `manual`     | the operator taps Rotate worker (Seat info, or the Needs you item for a due manual rotation) |

- **Idle boundary:** no turn running, no approval pending (`busy` from the same
  observation). A rotation never starts mid-turn.
- **Generation start:** the worker's registration time, or the moment its
  predecessor's rotation committed it. Compactions before that never count, so
  enabling the feature does not rotate every already-compacted worker at once.
- **Minimum age:** 30 min, so a fresh successor cannot flap. From the 85%
  compaction guard (`SEAT_ROTATION_COMPACTION_GUARD`) it no longer holds back.
- **Eligible worker:** a row in this seat's Workers ledger whose chat exists, is
  not a term anywhere, is not retired, and has something to continue: an active
  PR Watch subscription, a live timer, an open owned merge-queue row, or a turn in
  the last 24 h. An offline worker with nothing pending is shown as due, not
  rotated: there is nothing for a successor to do.
- **Landing hold:** while the worker's row carries `landing` (below) the
  `context` trigger waits (`waiting: 'landing'`), up to the 85% guard. Compaction
  and the guard rotate anyway: a compacted worker is already losing landing
  detail, and the handover carries `landing` verbatim.
- **Concurrency:** at most two worker rotations in flight per seat; the rest
  wait for the next tick (`waiting: 'seat_busy'`). This bounds new chats and CoS
  noise on a day like 9 Dec.

### Flush: the worker writes its row and pushes

Step `flushing` (workers only), before freeze:

1. Mitzo delivers one host prompt to the worker through the session prompt
   service (the path seat check-ins use), with a delivery id derived from the
   rotation id. An uncertain delivery is never resent; it counts as not flushed.
   The prompt says:
   - Mitzo is rotating you (reason). Start no new work in this turn.
   - Push every local-only commit on branches you own to its remote branch
     (never force; never a protected branch). Commit uncommitted work as a WIP
     commit on a `handover/<handover id>` branch and push that, not to a PR
     branch (Q4).
   - Update your Workers row with the Ledger tool: `lastReport`, `nextStep`,
     `prs`, `branches`, `landing`, `openFindings` (fields below).
   - End the turn.
2. The step waits for that turn to settle, at most 20 min, without polling a
   model: each tick reads the delivery state and the row revision.
3. Outcome, recorded on the rotation and shown in the handover:
   - `fresh`: the turn settled and the row was written during it;
   - `stale`: the turn settled without a row write, failed, or hit 20 min;
   - `skipped`: the worker could not run a turn (stuck, refused admission, or the
     chat cannot be resumed).
4. Every outcome continues to freeze. `stale` and `skipped` open one Incident
   (`worker-rotation-<handover>`): "Worker X rotated without a confirmed handover;
   its successor re-derives state from PR Watch and remote branches". The
   rotation resolves it at the successor's first own row write.

New optional Workers row fields (worker-written, validated like the rest, and
listed by `seatLedgerSchemaGuide()`):

```ts
branches?: Array<{ repo: string; branch: string; head: string /* sha */; pushed: boolean }>; // max 10
landing?: {
  pr: string;               // owner/repo#number
  calledAt: string;         // ISO; when the CoS called the landing turn
  updateBranchHead?: string; // head after the single update-branch, if already run
  rerunsUsed?: Array<{ head: string; job: string }>; // max 10
};
openFindings?: string[];    // max 10 × 240 chars: found, not yet reported to the CoS
```

`landing` and `rerunsUsed` record exactly what 9 Dec lost: the single
update-branch and the one rerun per head the landing rules allow. Workers set
`landing` when the CoS calls their landing turn and clear it on merge or
hand-back. The worker charter (`DEFAULT_WORKER_CHARTER`) gains one paragraph
saying so. These fields are status, not a free-text handover note; the seat
design rejected free-text handovers ("Structured handoff").

## (c) Successor, takeover and retirement

### Handover (generated, never hand-written)

`buildWorkerHandover` (`server/worker-handoff.ts`, rendered with the same
helpers as `seat-handoff.ts`; all agent-written text is quoted as data):

1. Header: `Worker rotation · <role> · <trigger> · handover h-xxxxxxxx`.
   "You are the successor of <predecessor link>, which is now read-only. You are
   already registered as a worker of <seat>; your charter arrives with every turn."
2. **Flush outcome** (`fresh`/`stale`/`skipped`) and the row's age. When it is not
   `fresh`: "Treat everything below as possibly stale; re-derive it first."
3. **Before you act:** fetch each `branches` entry and check its remote head
   equals the reported head (`git ls-remote`); attach checkouts with
   AttachRepositoryCheckout at those branches; read PrStatus for each PR.
4. **Task:** `task`, `role`, `telosItemId`.
5. **PRs:** per owned PR, PR Watch's observed state from the merge-queue row
   (head, CI, Centaur on head, gate and gate label, threads, mergeable), the
   term's hand fields (`order`, `note`, `nextStep`), and `landing` if set:
   "update-branch already used at <head>; reruns used: …. Do not repeat them on
   these heads."
6. **Next step**, **open findings** (report them to the CoS first), **last
   report**.
7. **What moved:** PR Watch subscriptions, timers and queued messages; auto-fix
   is revoked and not carried.

It is frozen into the rotation plan before launch, so a retry or restart sends
the same text (as for terms).

### Commit: `SeatStore.succeedWorker` (one transaction, in the launcher's `onPrepared`)

Runs synchronously before the successor's first command is dispatched, so its
first turn is already a registered worker. It refuses, writing nothing
(`worker_rotation_conflict`, rotation superseded), if the predecessor is no
longer a worker of this seat, or its row revision changed after freeze in a
way flush did not write (an operator removal or a manual replacement).

1. Upsert the successor's row: copy `role`, `owns`, `task`, `telosItemId`, `prs`,
   `nextStep`, `branches`, `landing`, `openFindings`; `reportsTo` = the seat's
   current term (not the predecessor's possibly stale value); `state: busy`;
   `lastReport: "Successor of <pred> (handover h-…)"`.
2. Close the predecessor's row.
3. Record lineage: `seat_worker_lineage(seat_id, from_chat_id PRIMARY KEY,
to_chat_id, rotation_id, at)`. The primary key is a second double-successor
   guard.
4. **Re-own the merge-queue rows in the same transaction:** every row with
   `ownerChatId = predecessor` gets `ownerChatId = successor`, keeping every
   hand field. Without this the feed's membership reconciliation ("closes rows
   whose owner left the seat") would close the rows when the predecessor's
   Workers row closes, losing `order`, `note`, `deploy` and `nextStep`. This is
   the most likely data-loss bug; it has its own test.

These writes are attributed to a new host-only author, `rotation`, allowed to
write only the predecessor/successor Workers rows and the `ownerChatId` of rows
the predecessor owns. Tool input cannot claim it (as with `pr-watch` and
`lifecycle`).

### Moves

The existing ports, unchanged: `movePrWatch(pred, succ)` moves every
subscription with a new Watch authority revision and binds once the successor's
first turn is consumed (pending until then, Incident after 30 min);
`moveCheckIns(pred, succ)` moves live timers and queued SendSessionMessage
deliveries under their original ids, and detaches uncertain ones. The PR Watch
feed's takeover rule is extended: any member takes a row over from a **former
worker**, as it does from a former term.

### Retirement

- **Routing.** `SeatStore.chatRole` gains `former_worker` (with the successor).
  `routeRecipient` follows lineage to the live end of the chain (cycle-guarded,
  at most 20 hops). AgentCommunication sends, SendSessionMessage and timer
  creation addressed to a retired worker reach its successor, with
  `forwardedFrom`, and a stale `replyTo` is dropped, exactly like former terms.
- **Read-only.** `assertSeatTermWritable` becomes `assertSeatChatWritable`: user
  sends to a retired worker are refused with "This chat was a <seat> worker and
  was rotated. Continue in <successor link>". Its Ledger appends are refused.
  Its transcript stays readable.
- **Hidden from the default chat list,** but **not** with `isHidden`: that is the
  removal path (it 404s context reads, triggers sandbox review and closes
  ledger rows as "deleted or archived"). Instead the session list metadata gains
  `seatRetired: {seat, successorChatId}`; the default list leaves those chats
  out, and a "Show retired" filter brings them back. The successor's header
  links to its predecessor, Seat info's Workers section shows the lineage.
  (Q3: should former terms get the same?)
- **Runtime.** Once the moves land, the predecessor's live runtime is closed
  through the ordinary close path (not removal), so a retired chat does not
  hold memory.

### Receipt

The `SeatRotationReceipt` gains `subject` and `worker: {fromChatId, toChatId,
role, flush}`. `GET /api/seats/:id/rotation` lists worker receipts too. The CoS
learns of each rotation from the workers ledger (successor row,
`lastReport` naming the handover) on its next Ledger read; no extra message.
The term's per-turn snapshot gets one line per rotation in the last 24 h.

## (d) Approval model

The successor is a new chat on the predecessor's account, model, profile and
mode, launched through the reviewed StartSession owner
(`createSessionLaunchPort`), exactly like a term. Who approves it:

| Option                     | How                                                                                                                                                        | Trade-off                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| **`auto` (recommended)**   | The operator approved the worker's registration; the successor inherits it through lineage. The seat's rotation authority (operator login) launches it.    | No tap. A worker cannot widen anything: same account, model, mode, seat and PRs. Costs one chat per rotation. |
| `manual`                   | The rotation shows as due: a Needs you item "Worker X at 68% · Rotate now", and Seat info. The tap (`POST /api/seats/:id/workers/:chatId/rotate`) runs it. | The operator sees each one. Meanwhile the worker keeps going and may compact.                                 |
| StartSession proposal card | The trigger posts a StartSession proposal with the generated handover.                                                                                     | Not recommended: the proposal flow has no commit, move or retire step, so it would need a second path.        |
| `off`                      | Context and compactions are visible ((a)); no rotation.                                                                                                    | Hand process as today.                                                                                        |

`manual` reuses the term's manual mode and route shape, and the launch still goes
through StartSession, so "StartSession proposal" is covered without a parallel
path. Without a current operator login, `auto` fails with `login_required`,
opens an Incident and retries like terms.

## (e) Failure modes

Each row is a test, at the cheapest layer that proves it: pure `rotationDue`
cases; `SeatRotationService` with the fake ports `seat-rotation.test.ts` already
uses; `SeatStore` on a temporary SQLite file for transactions and indexes. No
browser or live-model journeys.

| Failure                                                            | Behaviour                                                                                                                                                      | Test                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Threshold reached mid-turn                                         | Waits (`busy`); never starts until idle                                                                                                                        | `rotationDue` unit                               |
| Threshold reached during a called landing (`landing` set)          | `context` waits (`landing`) up to 85%; compaction or 85% rotates and the handover carries `landing`, so the successor does not repeat update-branch or a rerun | `rotationDue` unit + handover render             |
| PR Watch wake (CI green, LGTM) arrives during the rotation         | Held until the move binds the successor, then delivered there; never to the read-only predecessor, never dropped                                               | service: wake held, then delivered to successor  |
| Flush prompt delivery uncertain                                    | Never resent; outcome `stale`; Incident; rotation continues                                                                                                    | service with fake prompt port                    |
| Flush turn fails or exceeds 20 min                                 | Outcome `stale`; continues; Incident resolved by successor's first row write                                                                                   | service, fake clock                              |
| Worker cannot run a turn (stuck / not resumable)                   | Outcome `skipped`; continues; Incident                                                                                                                         | service                                          |
| Local commits not pushed (flush stale)                             | Successor's first step checks remote heads against `branches`; mismatch is reported to the CoS, predecessor's checkout stays on disk untouched                 | handover render; no automatic git action         |
| Restart during any step                                            | Resumes from the stored state; launcher `inspect` decides; never relaunches blindly (unchanged term logic)                                                     | existing restart tests, parameterized by subject |
| Two triggers / two ticks / tap + trigger                           | One open rotation per worker chat (unique index); the second reuses it                                                                                         | store: index                                     |
| Double successor (two rotations of one predecessor)                | `UNIQUE(from_chat_id)` on non-superseded worker rotations, and lineage primary key; the second insert fails and is superseded                                  | store: both indexes                              |
| Operator registers a replacement by hand meanwhile                 | `succeedWorker` sees the predecessor row changed or removed: rotation `superseded`, prepared chat left idle and reported (not deleted)                         | store + service                                  |
| CoS (term) rotates while a worker rotates                          | Successor's `reportsTo` is read at commit; routing to the old term already forwards                                                                            | store                                            |
| Predecessor row closed → merge-queue rows closed by reconciliation | Prevented: `ownerChatId` re-owned in the same transaction as the row close                                                                                     | store + feed reconciliation                      |
| PR Watch cannot bind the successor yet                             | Move pending, wakes held, retried each tick, Incident after 30 min (unchanged)                                                                                 | existing, parameterized                          |
| Successor chat launch fails / blocked / stalls                     | Predecessor stays the worker (not retired); Incident; retries 1, 2, 5, 10, 15, then every 30 min                                                               | existing, parameterized                          |
| Worker on an unsupported route (OpenShell, no profile)             | `launch_unavailable` before any flush prompt; the worker is shown as due with the reason; no Incident spam (one per worker)                                    | service                                          |
| Message sent to the retired worker                                 | Routed to the successor (`forwardedFrom`); user sends refused with the successor link                                                                          | routing + guard units                            |
| Lineage cycle or long chain                                        | Routing stops at 20 hops or a repeat and delivers to the original address, logged once                                                                         | routing unit                                     |
| Seat archived mid-rotation                                         | Open worker rotations are superseded like term rotations (rotation iterates active seats only)                                                                 | service                                          |

Every failure is logged with `stage`, a stable `code`, seat, rotation and chat
ids, and is visible as an Incident or rotation status; none is swallowed.

## Delivery plan (small PRs, test-first)

1. **(a) Context visibility** (independent, useful alone): `readChatContext`,
   Workers runtime `context`, AgentCommunication `list` `context`, `/context`
   compactions. Replaces the duplicated readings.
2. **Store and subject:** `seat_rotations.subject`, indexes, `flushing` state,
   `workerRotation` policy (default off until 5 lands), `seat_worker_lineage`,
   `rotation` author, Workers row fields (`branches`, `landing`,
   `openFindings`), worker charter paragraph.
3. **Worker rotation in the service:** triggers, flush, `buildWorkerHandover`,
   `succeedWorker`, moves, receipts, failure tests above.
4. **Retirement:** routing through lineage, read-only guard, `seatRetired` list
   filter, runtime close.
5. **UI and activation:** Workers meters, Seat info lineage and policy editor,
   the manual Rotate action and Needs you item; switch the default to the
   decided mode.

## Open questions for Dimitri

1. **Default mode:** `auto` at 65% for every seat (recommended, same as terms),
   or `manual` until it has run for a while?
2. **Threshold:** the same 65% as terms, or lower for workers? Workers read
   larger tool outputs (CI summaries, diffs), so a long landing turn can jump
   10-15 points.
3. **Hide former terms too?** The default chat list would leave out former terms
   and retired workers alike, with one "Show retired" filter.
4. **Uncommitted work at flush:** a WIP commit pushed to `handover/<id>`
   (recommended: never touches a PR branch, so no CI or Centaur cycle), or leave
   it uncommitted and only report it?
5. **Repository workspace:** successors start in a fresh workspace and attach
   the pushed branches (recommended now). Transferring the predecessor's task
   workspace would keep uncommitted files and installed dependencies but needs a
   new reviewed claim-transfer flow. Worth a later slice?
6. **Telos assignment:** when the predecessor is the canonical worker of a Telos
   item, rotation does not change it (that needs the reviewed replace-owner
   flow). Leave it with a Needs you item to re-assign, or build the hand-off into
   rotation later?
7. **Stuck workers:** terms rotate after a 5 min stuck turn. Should workers too,
   or only show the stuck state to the CoS (recommended: a stuck worker may be
   mid-push or mid-merge, and the CoS can decide)?
8. **Landing authority:** does a called landing turn carry over to the
   successor (recommended, via `landing`), or must the CoS call it again?
