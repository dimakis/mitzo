# Worker rotation: context visibility, automatic successors, retired predecessors

Status: **accepted design** (Dimitri, 9 Dec 2026; see [Decisions](#decisions)).
It lands in the small PRs of the delivery plan; slice (a), context visibility,
is #1601. Builds on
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
Telos canonical worker assignment (decision 6); OpenShell Claude workers (no
supported launch route). Transferring the repository task workspace to the
successor was a non-goal until decision 5 was revised on 11 Dec 2026; it is now
in scope as part B2 (see "Workspace transfer").

## Design summary: one rotation machine, two subjects

There is no parallel path. `SeatRotationService` gains a **subject**: `term`
(today's behaviour, unchanged) or `worker` (a registered worker chat). Each step
is the same code; a subject supplies only what differs:

| Step                | Term (unchanged)                          | Worker                                                          |
| ------------------- | ----------------------------------------- | --------------------------------------------------------------- |
| Who is checked      | the seat's current term                   | each eligible workers row (see Triggers)                        |
| Policy              | `seat.rotation`                           | `seat.workerRotation` (new schema; adds `off`)                  |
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
`subject_chat_id`. The two existing partial indexes
(`server/seat-store.ts`) are seat-wide and would make term and worker
rotations block each other: `seat_rotations_open` allows one open rotation
per seat, and `seat_rotations_from` is unique on `(seat_id, from_term)`. The
DDL uses `CREATE UNIQUE INDEX IF NOT EXISTS`, so redeclaring them would not
change their `WHERE` clause. The migration therefore, in one transaction:

1. adds `subject TEXT NOT NULL DEFAULT 'term'` and `subject_chat_id TEXT`
   (existing rows are terms);
2. **drops and recreates** `seat_rotations_open` as `(seat_id) WHERE
subject='term' AND state NOT IN ('completed','superseded')`, and
   `seat_rotations_from` as `(seat_id, from_term) WHERE subject='term' AND
state <> 'superseded'`, which is exactly today's behaviour for terms;
3. adds `seat_worker_rotations_open` `UNIQUE(subject_chat_id) WHERE
subject='worker' AND state NOT IN ('completed','superseded')` (one open
   rotation per worker chat), and `seat_worker_rotations_from`
   `UNIQUE(from_chat_id) WHERE subject='worker' AND state <> 'superseded'`
   (**one successor per predecessor chat**: the double-successor guard).

Worker rows keep the `NOT NULL` columns meaningful: `from_term` holds the
worker's **generation** (1 for the first chat of a lineage, plus one per
rotation), and `term_request_id` holds the `succeedWorker` request id, which
is the same role it plays for terms (an exact replay of the commit). Neither
is unique for workers. The "at most two worker rotations per seat" limit is
enforced by the service when it plans, not by an index. A store test opens a
term rotation and two worker rotations (different workers) of one seat at the
same time, and checks that a second open rotation of the same worker, or a
second successor of the same predecessor, is refused.

**Queries, not only indexes, are split by subject.** Today's seat-scoped reads
would mistake an open worker rotation for the term's, so each gains a
`subject='term'` filter, and workers get their own reads keyed by
`subject_chat_id`:

| Today (seat-scoped)                                             | Terms (unchanged behaviour)                      | Workers (new)                                                               |
| --------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------- |
| `openRotation(seatId)`                                          | filters `subject='term'`                         | `openWorkerRotation(chatId)`, `openWorkerRotations(seatId)`                 |
| `planRotation` (reuse check, `prior` on `(seat_id, from_term)`) | both filter `subject='term'`                     | `planWorkerRotation`: reuse by `subject_chat_id`, `prior` by `from_chat_id` |
| `latestRotation(seatId)`                                        | filters `subject='term'`                         | `latestWorkerRotation(chatId)`                                              |
| `rotationReceipts(seatId)` (sorted by `from_term`)              | filters `subject='term'`                         | `workerRotationReceipts(seatId)`, sorted by `created_at`                    |
| `openRotations()`, `prWatchPendingRotations()`                  | return both; the service dispatches on `subject` | —                                                                           |

The tick's "skip the seat's term check while a rotation is open"
(`seat-rotation.ts`), the status and Start it now paths all use the
term-filtered read, so an open worker rotation never blocks or answers for the
term. Each change has a store test with a term and a worker rotation of the
same seat open at once, including a worker generation equal to the term
number.

`SeatRotationState` gains `flushing` (before `planned`) and `deferred` (see
[Hold](#hold-from-flush-to-commit)). Term rotations never enter either.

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

### The basis: the runtime's compaction point

Every context percentage (the meters, the threshold tick, the 65% rules, the 85%
guard, the rotation reason, AgentCommunication `list`) is measured against one
limit, `effectiveContextLimit` (`packages/protocol/src/context-usage.ts`): the
smallest of the point where the chat's own runtime compacts and the model's
limits. 100% means "compacts now", so a rule below 100% fires first.

Until 26 Dec 2026 the limit was the model's full window. Agent SDK 0.3.354
(#1690) gave the Claude models a tuned auto-compact window, so the runtime
compacted at 37% of what the meter showed and seats never reached 65%. Measured
on 26 Dec 2026 with the real CLI against a fake local API:

| Agent SDK | Model                | Model window | Compacts at | On the old meter |
| --------- | -------------------- | ------------ | ----------- | ---------------- |
| 0.3.322   | Opus 5.5             | 1,000,000    | 967,000     | 97%              |
| 0.3.354   | Opus 5.5             | 1,000,000    | 367,000     | 37%              |
| 0.3.354   | Opus 5.6, Sonnet 5.6 | 1,000,000    | 367,000     | 37%              |

- **Read, never assumed.** The runtime calls the source of its window
  `experiment`, so it can differ by version, model and account, and it can move
  within a chat: a chat whose first request is already large (200,000 tokens in
  the fake-API runs) gets a raised window, and reports the raised point. A chat
  that grows turn by turn, resumed for each turn as Mitzo does, stays at 367,000.
  The query loop asks the live query's context control
  (`readRuntimeCompactionPoint`, `detail: 'summary'`, answered locally with no
  model or token-count request) at the first parent response of each turn and
  after each compaction. It never delays the turn. The point is stored as
  `tokenLimits.autoCompactThreshold` in `token_update`.
- **Fallback.** When the runtime reports no point (Codex, open models, automatic
  compaction off, a failed or invalid answer), the model limits apply as before.
  A failed read is logged once (`stage: compaction_point`) and keeps the last
  point reported for the same model.
- **Deploying it.** A chat keeps its old reading until its next turn on the new
  release, so existing chats move to the new basis one by one.
- **Not raised on purpose.** Mitzo does not set `autoCompactWindow`. A larger
  window would match the old meter, but longer contexts cost more usage.
- **Upgrades are guarded.** `claude-cli-compaction-point-offline.test.ts` runs
  the pinned CLI and fails when an SDK upgrade moves the point or changes how
  compactions are reported. It cannot see a value Anthropic changes remotely;
  the per-turn read follows that.

### Seat setting

`SeatRecord.workerRotation: SeatWorkerRotationPolicy | null` (null means the
default). `SeatWorkerRotationPolicy` is a **separate** strict schema,
`{mode: 'auto' | 'manual' | 'off', contextPercent: 50..90, compactions: 1..50}`
(`compactions` defaults to 10, so a policy stored before it existed keeps working). `SeatRotationPolicy`
(terms) stays `auto | manual`, so no term can be switched off by accident. The
default is `{auto, 65}` (decisions 1 and 2).

**Operator-configurable threshold (decision 9).** The operator sets the worker
threshold in the UI: Seat info → Edit seat → **Worker rotation**, beside the
term rotation rule. It takes the mode and any whole percentage (60, 70, 85, …).
The default is 65.

- **Schema:** `contextPercent` is `z.number().int().min(50).max(90)`. The
  server refuses anything else (49, 91, 65.5, a string) with `seat_invalid`,
  naming the field and the bounds, and the editor's numeric input carries the
  same `min`/`max`/`step` so the operator cannot submit it. It is saved like
  any seat edit (`PATCH /api/seats/:id`, `expectedRevision`), and the stored
  null still means the default, so a seat that never chose keeps following it.
- **Warning above 80%.** The editor shows an inline warning, not a block:
  "Above 80%, the flush turn itself uses context, so a worker may compact before
  it finishes handing over." From 85% it adds: "At 85% or above, a called
  landing no longer delays rotation." The flush adds a row write and pushes,
  typically a few points, and one CI log can add 10–15.
- **Takes effect** at the next 30 s tick for every worker of the seat; a
  rotation already open keeps the threshold it was planned under.
- **Tests:** protocol schema bounds (49, 50, 65, 90, 91, a non-integer); the
  seat route refusing out-of-range values and round-tripping null as the
  default; `rotationDue` honouring 60, 70, 85 and 88 (guard = max(threshold, 85%), so at 88 the landing hold has no effect); and a component test of the
  editor (bounds attributes, the warning shown at 81 and hidden at 80, the landing line shown from 85, a refused
  save kept as a draft). The bounds and warning test run at unit and component
  level, so no browser journey.

`rotationDue` keeps its signature and only ever sees `auto` or `manual`: the
worker subject never evaluates a worker of an `off` seat (no observation, no
due state, nothing in Needs you), and passes `{mode, contextPercent}` through
unchanged otherwise. `manual` works like a term's manual policy: the rotation
shows as due, and the operator starts it (see Approval).

### Triggers (`rotationDue`, the same pure function, per eligible worker, every 30 s tick)

| Trigger      | When                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------ |
| `context`    | `fraction` at or above the seat's `workerRotation.contextPercent`, at an idle boundary           |
| `compaction` | Claude: 1 compaction; others: the seat's limit (default 10), at an idle boundary                 |
| `stuck`      | not for workers (decision 7); a stuck worker is shown in its runtime state and Needs you instead |
| `manual`     | the operator taps Rotate worker (Seat info, or the Needs you item for a due manual rotation)     |

- **Compaction limit, Claude workers: 1** (`SEAT_CLAUDE_WORKER_COMPACTIONS`).
  The context rule normally rotates them before the runtime compacts, so a
  compaction means one long turn got there first. Dimitri's rule of 14 Dec 2026
  ("Even with one compaction we'll start new ones"), relayed by the Mitzo seat
  (term 16) on 26 Dec; the source message was not read back.
- **Compaction limit, open-model workers (activation, 22 Dec 2026):** the
  seat's `compactions` limit in one generation. Open models misreport their context window (Telos S9), so they compact
  repeatedly while the meter reads 56–82% and the `context` trigger never fires;
  the count catches them. The default, 10, is the seat's rule
  `compaction-rotation-symposium-cap-2026-12-18` (Dimitri, 18 Dec 2026: "any
  worker past 10 compactions rotates at its next boundary"). Codex chats report no compactions (`null`), so
  only the `context` trigger applies to them. Terms are unchanged.
- **Idle boundary:** no turn running, no approval pending (`busy` from the same
  observation). A rotation never starts mid-turn.
- **One compaction counts once.** Claude reports each one twice: status
  `success`, then `compact_boundary` with the token counts. The query loop used
  to store the second report under a new id, so every Claude count was double.
  It now keeps one id, and `splitCompactionIds` joins the pairs already stored
  when they are read (the count and the "Context compacted" rows).
- **Counting starts** at the worker's generation (its registration, or the
  moment its predecessor's rotation committed it), and never before automatic
  worker rotation was first switched on (`SeatStore.workerRotationActivatedAt`,
  recorded once). So switching it on does not rotate every already-compacted
  worker, which a limit of 1 otherwise would.
- **Compaction guard:** `max(threshold, 85%)`, the same rule `rotationDue`
  already applies to terms (`guard = Math.max(threshold,
SEAT_ROTATION_COMPACTION_GUARD)`). For thresholds up to 85 the guard is 85%;
  for 86–90 it is the threshold itself.
- **Minimum age:** 30 min, so a fresh successor cannot flap. From the guard it
  no longer holds back.
- **Eligible worker:** a row in this seat's Workers ledger whose chat exists, is
  not a term anywhere, is not retired, and has something to continue: an active
  PR Watch subscription, a live timer, an open owned merge-queue row, or a turn in
  the last 24 h. An offline worker with nothing pending is shown as due, not
  rotated: there is nothing for a successor to do.
- **Landing hold:** while the worker's row carries `landing` (below) the
  `context` trigger waits (`waiting: 'landing'`), up to the guard. Compaction
  and the guard rotate anyway: a compacted worker is already losing landing
  detail, and the handover carries `landing` verbatim. At a threshold of 85 or
  above the guard equals the threshold, so the trigger and the guard fire
  together and the landing hold has no effect; the editor warns about this
  (below).
- **Concurrency:** at most two worker rotations in flight per seat; the rest
  wait for the next tick (`waiting: 'seat_busy'`). This bounds new chats and CoS
  noise on a day like 9 Dec.

### Flush: the worker writes its row and pushes

Step `flushing` (workers only), before freeze:

1. Mitzo delivers one host prompt to the worker through the session prompt
   service (the path seat check-ins use), with a delivery id derived from the
   rotation id. An uncertain delivery is never resent; the prompt queue
   reconciles its receipt, and the flush waits for that.
   The prompt says:
   - Mitzo is rotating you (reason). Start no new work in this turn.
   - Push every local-only commit, and uncommitted work as one WIP commit, to a
     `handover/<handover id>/<branch>` branch (never force; never a protected
     branch). **Never push to a PR branch during a rotation:** that changes the
     PR's head, starts a new CI and Centaur cycle, and would make a recorded
     `landing` (`updateBranchHead`, `rerunsUsed`) meaningless. This is decision
     4 applied to committed work as well. The successor decides whether to
     move those commits onto the PR branch, as ordinary work outside a
     rotation.
   - Update your Workers row with the Ledger tool: `lastReport`, `nextStep`,
     `prs`, `branches`, `landing`, `openFindings` (fields below).
   - End the turn.
2. The step waits for that turn to settle, at most 20 min, without polling a
   model: each tick reads the delivery state and the row revision. **Settled
   needs proof** (`workerTurnSettled`): the chat is readable, runs no turn and
   waits for no approval, has no turn with an unconfirmed outcome (stuck), and
   has no command that is unconfirmed or still waiting to start. "Not busy" alone is not proof,
   because a stuck turn reports it too.
3. Outcome, recorded on the rotation and shown in the handover, only once the
   worker is settled:
   - `fresh`: the turn settled and the row was written during it;
   - `stale`: the turn settled without a row write, or failed, or the prompt
     was still queued at 20 min and was cancelled before it started;
   - `skipped`: the worker could not run a turn (refused admission, or the
     chat cannot be resumed).

   **Not settled at 20 min** (still running, stuck, or uncertain): there is no
   outcome and no launch. The rotation is `deferred`
   (`launch_predecessor_unsettled`): the worker is released and keeps its work,
   an Incident names the cause, and it is flushed again, under a new delivery
   id, once its turn has provably ended. A successor never takes the row, PR
   Watches, timers and messages while the old turn could still finish a push.

4. Every outcome continues to freeze. `stale` and `skipped` open one Incident
   (`worker-rotation-<handover>`): "Worker X rotated without a confirmed handover;
   its successor re-derives state from PR Watch and remote branches". The
   rotation resolves it at the successor's first own row write.

New optional Workers row fields (worker-written, validated like the rest, and
listed by `seatLedgerSchemaGuide()`):

```ts
branches?: Array<{
  repo: string;
  branch: string;          // the working branch, often a PR branch
  head: string;            // its remote head (sha), unchanged by the flush
  handoverBranch?: string; // handover/<id>/<branch>, when local work was pushed there
  handoverHead?: string;   // that branch's head
}>; // max 10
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

### Hold from flush to commit

The handover is frozen after the flush, but the predecessor stays a registered
worker until `succeedWorker` commits, which can take launch retries (1, 2, 5,
10 min …). Without a hold, a PR Watch wake (CI green), a timer or a peer message
could start a predecessor turn that runs update-branch, uses a rerun or merges
after `landing` was frozen. The successor would then inherit stale `landing`,
which is exactly what 9 Dec lost. So the predecessor is **held** from the moment
the flush prompt is admitted until the commit:

- **What is held.** Every new turn for the predecessor except the flush prompt
  itself: PR Watch wakes and timer deliveries are held in the prompt queue,
  queued SendSessionMessage deliveries stay queued, and AgentCommunication sends
  to it are refused with `recipient_rotating` (with the rotation's handover
  id). User sends in its chat are refused with "This worker is being rotated
  (handover h-…). Messages wait for its successor", and the chat shows the
  rotation banner. The existing `forwardForSeat` hold, which today starts only
  once a chat is a former term, is extended to "a worker with an open rotation
  past `flushing` admission" (`SeatStore.chatRole` reports `rotating_worker`).
  The flush prompt tells the worker not to start a landing step in the flush
  turn itself.
- **What releases it.** The commit: held deliveries then follow the successor
  (`moveCheckIns` and `movePrWatch`, as for terms), and messages to the
  predecessor route to the successor.
- **Bounded only when nothing can still commit.** After 30 min
  (`WORKER_ROTATION_HOLD_MS`) of hold, each retry asks whether the rotation can
  be deferred. It is deferred **only when no successor can still appear**:
  either no launch was ever started (the rotation failed in `launching`
  before its first `start`, with `login_required` or `launch_unavailable`), or
  the launcher's `inspect` returns `resumable` (its own proof that nothing was
  admitted). `blocked` (`launch_blocked`) is **not** such a proof: the launch
  owner only says it cannot prove that nothing was admitted. Deferring
  releases the hold: held deliveries go to the predecessor in their original
  order, the frozen plan is discarded, and one Incident says "Worker X
  rotation deferred: <code>". The next retry starts again from `flushing`,
  with a new attempt-scoped flush delivery id, and re-freezes.
- **The proof is taken again before a successor takes over.** The flush may
  have settled before a restart, and a launch takes time. So the predecessor
  must be settled before `start` and `resume` (else a retry with backoff), and
  at the commit itself: a chat prepared meanwhile ran nothing, is closed, and
  the rotation is deferred. If a recovered launch already has a recorded
  command, nothing is closed; it stays held until the predecessor settles.
  Retirement closes the predecessor's runtime only on the same proof, and
  **Rotate worker** refuses a stuck worker (decision 7) before any hold, since
  the hold would also refuse the messages that could settle its turn.
- **Otherwise the hold has no automatic time limit.** While `inspect` reports
  `in_flight`, `blocked`, or any state that could still lead to a commit, the
  hold stays: committing the frozen plan late is safe, but releasing the
  predecessor first would let it act on a `landing` its successor inherits.
  The two states take the existing service paths:
  - `in_flight` means what the launcher interface says: the prepared chat has
    a live runtime (its startup is running, or the operator opened it). The
    existing `waitInFlight` path applies: look again each minute, report
    `launch_stalled` after 15 min, never relaunch.
  - `blocked` (the launch owner refuses to resume) is not `waitInFlight`: as
    for terms, `inspect` → `blocked` throws `launch_blocked` into the failure
    path, with the rotation's Incident and the ordinary retry backoff (1, 2,
    5, 10, 15, then every 30 min).

  For a worker, either way, once the hold has lasted 15 min the service also
  raises one Needs you item naming the held worker, the handover id and the
  cause (`launch_stalled` or `launch_blocked`), with **Cancel rotation**. Only
  a commit, a proven deferral, or the operator's Cancel rotation ends the
  hold.

- **`onPrepared` is idempotent, and refuses only discarded plans.** As today
  (`SeatRotationService.prepared`), a rotation in `launching` commits
  (`succeedWorker`); one that already committed replays only its moves, so a
  `launcher.resume` that calls `onPrepared` again still dispatches the
  successor's handover. A rotation in `deferred` or `superseded` is refused
  before the chat's first command: that chat ran nothing, is closed through
  the ordinary close path and is listed in the rotation's Incident, so a
  discarded handover is never committed.
- **Operator escape.** Seat info → the worker → **Cancel rotation** supersedes
  an open worker rotation and releases the hold at once. It is never automatic.

Row writes during the hold come only from others (the term or the operator):
the predecessor runs no turn. `succeedWorker` copies the row **as of commit**,
not as frozen, and the successor's seat context delivers its own row every
turn, so a term annotation made during the hold is not lost. The frozen
handover text carries only what the row cannot: the flush outcome, PR Watch
state at freeze and what moved.

## (c) Successor, takeover and retirement

### Handover (generated, never hand-written)

`buildWorkerHandover` (`server/worker-handoff.ts`, rendered with the same
helpers as `seat-handoff.ts`; all agent-written text is quoted as data):

1. Header: `Worker rotation · <role> · <trigger> · handover h-xxxxxxxx`.
   "You are the successor of <predecessor link>, which is now read-only. You are
   already registered as a worker of <seat>; your charter arrives with every turn."
2. **Flush outcome** (`fresh`/`stale`/`skipped`) and the row's age. When it is not
   `fresh`: "Treat everything below as possibly stale; re-derive it first."
3. **Before you act:** for each `branches` entry, check with `git ls-remote`
   that the remote `head` (and `handoverHead`, if any) matches; attach the
   working branch with AttachRepositoryCheckout; if a handover branch exists,
   review its commits before moving any of them onto the PR branch; read
   PrStatus for each PR.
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
(`worker_rotation_conflict`), only when the operator or the term changed who
the worker is: the predecessor is no longer a worker of this seat (removed or
moved), or it already has a successor (lineage). Ordinary row edits during the
hold do not refuse; the row is copied as of commit. On refusal the rotation is
`superseded`. Its prepared chat has run nothing (the first command is never
dispatched), is closed through the ordinary close path and is listed in the
rotation record and one Incident. A superseded rotation is never retried:
the predecessor is no longer an eligible worker, or already has a successor,
so the next tick plans nothing for it and chats cannot pile up.

1. Upsert the successor's row: copy (as of commit) `role`, `owns`, `task`,
   `telosItemId`, `prs`, `nextStep`, `branches`, `landing`, `openFindings`;
   `reportsTo` = the seat's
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
   Workers row closes, losing `order`, `note`, `deploy` and `nextStep`.

   **This has already happened.** At 13:03Z on 9 Dec the CoS (term 4) closed
   the rows of three hand-retired workers (`5d560cc3`, `cf4d0afd`, `f38b3fca`).
   PR Watch then closed seven merge-queue rows they still owned ("PR Watch:
   owner chat left the seat"): #1594, #1598, #1599, #1588, #1591, #1464 and
   #1466. The successors were already watching those PRs, but the feed's rule
   "another member watching the same PR never displaces a worker owner" kept
   `ownerChatId` on the predecessors. The CoS restored the rows by hand at
   merge_queue r251.

   Two changes, each with a regression test that replays exactly this sequence
   (a worker owns PR rows with hand fields; a successor watches the same PRs;
   the predecessor's Workers row closes; reconciliation runs):
   - **Rotation commit:** `succeedWorker` re-owns the rows in the same
     transaction as the row close. Expected: no row closes, `ownerChatId` is the
     successor, and `order`, `note`, `deploy` and `nextStep` are unchanged.
   - **Feed fallback, for hand takeovers:** when reconciliation finds an owner
     that left the seat, it hands the row to the lineage successor if there is
     one, else to another current member of the seat with a running Watch on
     that PR (the most recently refreshed), keeping the hand fields. It closes
     the row only when no member watches the PR. Expected for the 13:03Z
     sequence without a rotation: the rows move to the successors instead of
     closing. This lands with the store slice (PR 2), ahead of rotation itself,
     because hand retirements continue until then.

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
  Former terms get the same flag and filter (decision 3).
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
| **`auto` (decided)**       | The operator approved the worker's registration; the successor inherits it through lineage. The seat's rotation authority (operator login) launches it.    | No tap. A worker cannot widen anything: same account, model, mode, seat and PRs. Costs one chat per rotation. |
| `manual`                   | The rotation shows as due: a Needs you item "Worker X at 68% · Rotate now", and Seat info. The tap (`POST /api/seats/:id/workers/:chatId/rotate`) runs it. | The operator sees each one. Meanwhile the worker keeps going and may compact.                                 |
| StartSession proposal card | The trigger posts a StartSession proposal with the generated handover.                                                                                     | Not recommended: the proposal flow has no commit, move or retire step, so it would need a second path.        |
| `off`                      | Context and compactions are visible ((a)); no rotation.                                                                                                    | Hand process as today.                                                                                        |

`manual` reuses the term's manual mode and route shape, and the launch still goes
through StartSession, so "StartSession proposal" is covered without a parallel
path. Worker rotation shares the seat's authority (see
[Seat authority](seat-authority.md)): with the seat's consent, the preflight,
flush and launch act under the operator's newest current login. Without a
current operator login, `auto` fails with `login_required`, opens an Incident
and retries like terms. While free disk is below the floor a due worker is
neither flushed nor held (`launch_no_space`), and Rotate worker is refused with
the same cause; see "Disk floor" in cos-seat.md.

## (e) Failure modes

Each row is a test, at the cheapest layer that proves it: pure `rotationDue`
cases; `SeatRotationService` with the fake ports `seat-rotation.test.ts` already
uses; `SeatStore` on a temporary SQLite file for transactions and indexes. No
browser or live-model journeys.

| Failure                                                              | Behaviour                                                                                                                                                                                                                                                                                                                                                  | Test                                             |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Threshold reached mid-turn                                           | Waits (`busy`); never starts until idle                                                                                                                                                                                                                                                                                                                    | `rotationDue` unit                               |
| Threshold reached during a called landing (`landing` set)            | `context` waits (`landing`) up to the guard, max(threshold, 85%); compaction or the guard rotates (at a threshold of 85+ the hold has no effect) and the handover carries `landing`, so the successor does not repeat update-branch or a rerun                                                                                                             | `rotationDue` unit + handover render             |
| PR Watch wake (CI green, LGTM) arrives during the rotation           | Held from flush admission until the move binds the successor, then delivered there; never starts a predecessor turn, never dropped                                                                                                                                                                                                                         | service: wake held, then delivered to successor  |
| Timer, queued message or peer send to the predecessor in the hold    | Timer and queued deliveries held and moved at commit; AgentCommunication send refused `recipient_rotating`; user send refused with the banner text                                                                                                                                                                                                         | prompt-queue hold + guard units                  |
| Launch keeps failing before admission                                | Deferred only with proof: no `start` ever ran, or `inspect` returns `resumable`. After 30 min of hold: hold released (`deferred`), held deliveries go to the predecessor in order, plan discarded; next retry re-flushes and re-freezes; no chat created                                                                                                   | service, fake clock                              |
| Launch `in_flight` or `blocked` after 30 min                         | Never deferred (`blocked` proves nothing): hold stays until commit or Cancel rotation. `in_flight`: `waitInFlight` (stalled Incident at 15 min, never relaunched); a late `onPrepared` commits the same frozen plan. `blocked`: `launch_blocked` failure path (Incident, retry backoff). Both: one Needs you item naming the held worker at 15 min of hold | service, fake clock                              |
| `onPrepared` called again (resume) or after deferral                 | Already committed: idempotent, replays only the moves, and the handover is dispatched. `deferred` or `superseded`: refused before the chat's first command; the chat ran nothing, is closed and listed in the Incident. A workspace it adopted returns to the predecessor first (Workspace transfer, step 4)                                               | service                                          |
| Term rotation open while a worker rotation is open (and the reverse) | Term-scoped reads filter `subject='term'`: neither blocks, reuses or reports the other; a worker generation equal to the term number never matches the term's `prior`                                                                                                                                                                                      | store + service                                  |
| Term or operator edits the predecessor row during the hold           | Not a conflict: `succeedWorker` copies the row as of commit                                                                                                                                                                                                                                                                                                | store                                            |
| Flush would push to a PR branch (landing set or not)                 | Never: local work goes to `handover/<id>/<branch>`; the PR head and `landing` stay valid                                                                                                                                                                                                                                                                   | flush prompt render                              |
| Term rotation and worker rotations open at once                      | All proceed: term indexes filter `subject='term'`, worker indexes key on the worker chat                                                                                                                                                                                                                                                                   | store: migration + concurrent plans              |
| Seat's worker policy is `off`                                        | The worker is never evaluated: no due state, no Needs you item                                                                                                                                                                                                                                                                                             | service                                          |
| Flush prompt delivery uncertain                                      | Never resent; waits for its reconciled receipt. Unresolved at 20 min: deferred (`launch_predecessor_unsettled`), nothing launched                                                                                                                                                                                                                          | service with fake prompt port                    |
| Flush turn fails or exceeds 20 min                                   | Failed: outcome `stale`; continues; Incident resolved by successor's first row write. Still running or stuck at 20 min: deferred, worker released, flushed again once its turn has provably ended                                                                                                                                                          | service, fake clock                              |
| Worker cannot run a turn (stuck / not resumable)                     | Not resumable: outcome `skipped`; continues; Incident. Stuck: never rotated (decision 7); a turn that becomes stuck during the flush defers the rotation                                                                                                                                                                                                   | service                                          |
| Local commits not pushed (flush stale)                               | Successor's first step checks remote heads against `branches`; mismatch is reported to the CoS, predecessor's checkout stays on disk untouched                                                                                                                                                                                                             | handover render; no automatic git action         |
| Restart during any step                                              | Resumes from the stored state; launcher `inspect` decides; never relaunches blindly (unchanged term logic)                                                                                                                                                                                                                                                 | existing restart tests, parameterized by subject |
| Two triggers / two ticks / tap + trigger                             | One open rotation per worker chat (unique index); the second reuses it                                                                                                                                                                                                                                                                                     | store: index                                     |
| Double successor (two rotations of one predecessor)                  | `UNIQUE(from_chat_id)` on non-superseded worker rotations, and lineage primary key; the second insert fails and is superseded                                                                                                                                                                                                                              | store: both indexes                              |
| Operator removes the worker or registers a successor by hand         | `succeedWorker` refuses (`worker_rotation_conflict`): rotation `superseded`, never retried; the prepared chat ran nothing, is closed and reported. A workspace it adopted returns to the predecessor first (Workspace transfer, step 4)                                                                                                                    | store + service                                  |
| CoS (term) rotates while a worker rotates                            | Successor's `reportsTo` is read at commit; routing to the old term already forwards                                                                                                                                                                                                                                                                        | store                                            |
| Predecessor row closed → merge-queue rows closed by reconciliation   | Prevented: `ownerChatId` re-owned in the same transaction as the row close. Replays 9 Dec 13:03Z: no row closes, hand fields kept                                                                                                                                                                                                                          | store + feed reconciliation                      |
| Hand takeover, predecessor row closed (no rotation)                  | Feed fallback hands each row to the lineage successor or a member watching the PR; closes only when nobody watches it. Replays 13:03Z without a rotation                                                                                                                                                                                                   | feed reconciliation                              |
| PR Watch cannot bind the successor yet                               | Move pending, wakes held, retried each tick, Incident after 30 min (unchanged)                                                                                                                                                                                                                                                                             | existing, parameterized                          |
| Successor chat launch fails / blocked / stalls                       | Predecessor stays the worker (not retired); Incident; retries 1, 2, 5, 10, 15, then every 30 min                                                                                                                                                                                                                                                           | existing, parameterized                          |
| Worker on an unsupported route (OpenShell, no profile)               | `launch_unavailable` before any flush prompt; the worker is shown as due with the reason; no Incident spam (one per worker)                                                                                                                                                                                                                                | service                                          |
| Message sent to the retired worker                                   | Routed to the successor (`forwardedFrom`); user sends refused with the successor link                                                                                                                                                                                                                                                                      | routing + guard units                            |
| Lineage cycle or long chain                                          | Routing stops at 20 hops or a repeat and delivers to the original address, logged once                                                                                                                                                                                                                                                                     | routing unit                                     |
| Seat archived mid-rotation                                           | Open worker rotations are superseded like term rotations (rotation iterates active seats only)                                                                                                                                                                                                                                                             | service                                          |

Every failure is logged with `stage`, a stable `code`, seat, rotation and chat
ids, and is visible as an Incident or rotation status; none is swallowed.

## Workspace transfer (part B2, revises decision 5)

**Why.** Dimitri asked, through term 8 of the Mitzo seat on 11 Dec 2026,
that a successor inherit its predecessor's repository task workspace rather
than get a new one. Disk was at its floor (Incident `disk-falling-2026-12-10`),
and each new worker re-attaches checkouts and rebuilds `node_modules`.
Decision 5 said the opposite: "successors start in a fresh workspace;
transfer is not planned". This section replaces it. A fresh workspace (B1's
behaviour) remains the fallback.

**What exists.** A repository workspace is bound to one chat:
`repository_workspaces.conversation_id` is UNIQUE, and every custody write is
a guarded compare-and-swap (`server/repository-workspaces.ts`). The session's
metadata pins its `repositoryWorkspaceId`, which the ordinary owners check
before admitting a command. The only existing custody transfer moves one
conversation from its old workspace to a new one. Delegation creates a new
workspace (new id, own feature branch) from a source. Nothing moves a
workspace between chats. StartSession's Claude path always allocates a
workspace derived from the launch allocation id
(`sessionLaunchRepositoryWorkspaceId`).

**Rule: one writer per tree, always.** The predecessor and the successor never
both hold the workspace, and no step can leave it held by neither and
unrecorded:

1. **Stop and release (after the flush, before freeze).** The predecessor is
   already held (it runs no new turn). Its live runtime is stopped through the
   ordinary close path, never removal. A new custody operation then moves the
   workspace from the predecessor to the rotation in one guarded transaction:
   it records `transfer: {rotationId, fromConversationId, at}` and clears the
   UNIQUE `conversation_id`. It requires the stopped-owner proof the
   retirement path already uses: no live runtime, no dispatching or uncertain
   command, and no admitted turn. Anything else refuses with a named reason.
2. **Record the git state (read-only).** Mitzo records the current branch,
   HEAD, upstream ahead/behind, dirty and untracked counts with their first
   paths, and the stash list (`git status --porcelain=v2 --branch`, `git
stash list`). It cleans, resets, checks out or stashes nothing. The record
   is frozen into the handover. The flush's push to `handover/<id>/<branch>`
   stays as the backup.
3. **Launch on it.** The launch configuration names the transferred workspace
   id. The Claude launch path gains one branch: when the rotation holds the
   workspace, it adopts it (sets the child's `repositoryWorkspaceId` and moves
   `conversation_id` from the rotation to the child in the same guarded
   transaction) instead of allocating from the allocation id. That happens
   before `onPrepared`, so `succeedWorker` commits a successor that already
   owns the tree.
4. **Give it back on failure.** Whenever the rotation ends without a commit,
   custody returns to the predecessor from whichever side holds it, through
   the same guarded swap, and the predecessor's runtime may start again:
   - **rotation → predecessor:** the rotation is deferred or superseded before
     a child adopted the workspace;
   - **child → predecessor:** a child adopted it (step 3), but its
     `onPrepared` is refused because the rotation is already `deferred` or
     `superseded`, or `succeedWorker` refuses (`worker_rotation_conflict`).
     The swap matches on the child's `conversation_id` and runs only with the
     child proven stopped: the stopped-owner proof of step 1 (no live
     runtime, no dispatching or uncertain command, no admitted turn), and
     its first command never admitted. The refusal path runs in this order:
     (1) stop the child's runtime through the ordinary close path; (2) take
     the stopped-owner proof; (3) give custody back to the predecessor; (4)
     only then mark the child closed and report it in the Incident. A
     superseded rotation is never retried (no new launch or flush), so the
     give-back cannot wait for a rotation retry; the `returnPending`
     reconciliation below is not a rotation retry and covers it.

     **If the proof fails** (for example an uncertain command, or a runtime
     that does not stop), custody is not moved and the child is not closed.
     The workspace stays held by the child, recorded as `transfer.returnPending`
     with the failing reason. One Incident (key `worker-workspace-<handover>`)
     names the child, the predecessor and the reason. The predecessor stays
     refused with `workspace_transferred`, naming the child. Each rotation tick
     scans every workspace with `transfer.returnPending`, whatever its
     rotation's state (including `superseded` and `deferred`). It retakes the
     proof and, once the proof holds, completes the give-back and close,
     (3)–(4) of the order above. The child runs no command meanwhile (its
     first command is refused). There is no separate operator action: the
     Incident names the remedy, which is to stop the refused successor chat or
     settle its unconfirmed command with the ordinary chat controls, and the
     next tick then completes the give-back and close. The return is never
     forced. The escalation clock starts at `transfer.returnPending.at`,
     the time the failed proof was recorded, so a restart computes the same
     deadline. Thirty minutes after it, the Incident is updated once to say
     the return needs the operator, and one error is logged. The Incident
     (seat ledgers) and the custody record (repository workspaces) are
     separate stores, so the order is: update the Incident first, idempotent
     by its derived request id, then record `transfer.returnPending.escalatedAt`
     on the custody record. A stop between the two only re-issues the same
     deduplicated Incident write. A tick or restart that finds `escalatedAt`
     set writes nothing and logs nothing, so, as in requirement 4, repeats
     write nothing.
     This keeps one writer per tree: the
     workspace is never released while its holder might still write, and it is
     never left with a closed chat.

   `transfer` records each step, including `returnedAt`. A restart reads it
   and resumes from the recorded step, including an interrupted give-back. It
   never releases twice, never returns custody twice, and never leaves a
   workspace unowned or held by a closed, never-committed chat.

**Fallback, never blocking.** Any refusal falls back to B1's fresh workspace:
the predecessor still owns it (another owner), the directory is missing or not
a git work tree (damaged), a custody record is locked by retirement,
restoration or an in-flight preparation, or the predecessor runs on OpenShell
or has no workspace. The receipt gains `workspace: {mode: 'transferred' |
'fresh', workspaceId, reason?}`, and a fresh fallback opens one Incident naming
the reason. Rotation is never blocked on the workspace.

**Requirements confirmed by term 9 (11 Dec 2026)**, which implement Dimitri's
adopted decision `rotation-successor-inherits-workspace` (11 Dec 00:38Z):

1. **The predecessor never takes the tree back.** From the stop on, while the
   rotation or the successor holds custody, nothing restarts the predecessor
   into the workspace: not the operator reopening the old chat, a resume, a
   PR Watch wake or a timer. Its workspace acquisition and runtime relaunch
   refuse with `workspace_transferred`, naming the successor (or the open
   rotation before the commit). Only the give-back of step 4 (from the
   rotation, or from a refused, stopped child) returns custody, and the
   predecessor's read-only guard is unchanged.
2. **Codex Local Mac successors** adopt the workspace the same way when the
   Codex launch path can bind an existing repository workspace. Otherwise
   they fall back explicitly with `workspace.reason: 'runtime_not_supported'`
   in the receipt and its Incident. A fresh workspace is never chosen
   silently.
3. **Crash mid-transfer.** Custody held by a rotation (`transfer` recorded,
   `conversation_id` cleared) is recoverable only by the rotation's own
   restart path: no other owner (retention, retirement, preparation,
   delegation) may claim, retire or remove a workspace in that state.
   Restart tests cover one restart between each pair of steps 2–4 (released
   → state recorded, state recorded → adopted, adopted → committed), and
   in the adopted → refused path (adopted, then `onPrepared` refused, then the
   child → predecessor give-back).
4. **Bounded fallback Incidents.** At most one workspace Incident per
   rotation (key `worker-workspace-<handover>`, a derived request id per
   rotation and reason), so a sweep of N rotations cannot flood the Incidents
   ledger, and repeats write nothing.

**Review.** Because this changes custody in `repository-workspaces.ts`, a
reviewer from another model family reads the custody move and the
stopped-owner proof before Centaur.

**Term rotation.** Not in B2. A term's chat rarely holds a task workspace,
and term rotation uses the seat's own launch path. If terms later need it,
the same custody operation applies.

**Tests (B2, test-first):**

- happy path: the successor owns the same workspace id and directory, and
  the predecessor owns none;
- predecessor still running or holding an uncertain command → no release,
  fresh fallback with that reason;
- damaged (no `.git`) or locked (retirement lease, preparation in flight)
  workspace → fresh fallback with the reason in the receipt and Incident;
- deferral or supersede before the commit → custody returns to the
  predecessor;
- a child that adopted the workspace, then has its `onPrepared` refused
  (rotation `deferred` or `superseded`) or hits a `succeedWorker` conflict →
  after the child is proven stopped, custody returns child → predecessor, and
  the predecessor is not left blocked with `workspace_transferred`. The order
  is stop, proof, give-back, close; if the proof fails (an uncertain
  command), custody stays with the unclosed child (`returnPending`), one
  Incident is opened, and a later tick completes the give-back and close
  once the proof holds, including when the rotation is `superseded`;
- a `returnPending` workspace whose proof still fails 30 minutes after
  `transfer.returnPending.at` → the Incident is updated exactly once, one
  error is logged and `escalatedAt` is recorded; later ticks and a restart
  write nothing more;
- one restart between each pair of steps 2–4 resumes through the rotation
  only, without a double release or an unowned workspace, and no other owner
  can claim a workspace a rotation holds;
- the operator reopens, a wake or a timer resumes the predecessor while the
  rotation or successor holds custody → refused (`workspace_transferred`,
  naming the successor), no relaunch into the tree;
- a Codex Local Mac successor either adopts the workspace or falls back with
  `runtime_not_supported` in the receipt and Incident;
- fallbacks across N rotations write one Incident each, and a repeat writes
  nothing;
- the git state record (branch, HEAD, dirty/untracked, stashes) renders in
  the handover, and nothing in the workspace changes.

## Delivery plan (small PRs, test-first)

1. **(a) Context visibility** (independent, useful alone): `readChatContext`,
   Workers runtime `context`, AgentCommunication `list` `context`, `/context`
   compactions. Replaces the duplicated readings.
2. **Store and subject:** `seat_rotations.subject`, the index migration (drop
   and recreate the term indexes, add the worker indexes), `flushing` and
   `deferred` states, the separate `workerRotation` policy (default off until 5
   lands), `seat_worker_lineage`, `rotation` author, Workers row fields
   (`branches`, `landing`, `openFindings`), worker charter paragraph, and the
   merge-queue **feed fallback** for hand takeovers (useful on its own; see
   the 13:03Z evidence).
3. **Worker rotation in the service:** triggers, flush, hold, `buildWorkerHandover`,
   `succeedWorker`, moves, receipts, failure tests above.
4. **Retirement:** routing through lineage, read-only guard, `seatRetired` list
   filter (retired workers and former terms), runtime close. The lineage
   table, the `rotation` author, the read-only guard and the `seatRetired`
   filter landed early, with idle retirement and orphaned-PR hand-over (term 8
   relaying Dimitri, 10 Dec 2026); see "Worker retirement, orphaned PRs and
   Show retired" in [cos-seat.md](cos-seat.md). Routing through lineage landed
   with B1 (#1643); the activation PR adds its end-to-end test (a two-step
   lineage) and the runtime close: each tick closes the predecessor of a
   completed worker rotation once every move landed (PR Watch no longer
   pending) and it runs no turn, through `closePredecessor` (stop the live
   runtime, mark the chat inactive, `closedBy: 'auto'`; never removal), recorded
   as `moves.predecessorClosedAt`. #1675's chat retirement fence joins that port
   when it lands.
5. **UI and activation:** server side in the activation PR: `workerRotation:
true` in composition, the compaction limit, `POST
/api/seats/:id/workers/:chatId/rotate` (Rotate worker; any policy, since
   `off` only stops automatic evaluation), per-worker status on `GET
/api/seats/:id/rotation` (`workers`), and the Needs you items
   `worker_rotation_due` (manual policy) and `worker_telos_reassign` (for 24 h
   after a rotation whose row carries a Telos item). The UI follows in its own PR.
   Originally planned: Workers meters, Seat info lineage and the Worker
   rotation editor (mode and threshold, with the bounds and the warning above
   80%), the manual Rotate action and Needs you items (manual rotation, Telos
   reassignment); switch the default to `auto` at 65%. The schema bounds and
   their tests land with the policy in PR 2.

## Decisions

Dimitri, 9 Dec 2026 (~00:34Z): "All as recommended". This is his own user
message in the Mitzo CoS seat term 4 chat (`cb37b968`, event seq 9141462),
answering that term's list of these eight questions with their recommendations.
The term relayed it to this worker (message `53bcbca9`); the source message was
read back from the CoS chat on 9 Dec. His approval covers the eight answers
below. Later revisions for Centaur review findings are implementation detail
within those answers (index migration, hold, separate worker policy schema),
with two extensions: decision 4 now also sends local-only commits to the
handover branch, not just uncommitted work, so a rotation never moves a PR
head; and the merge-queue row re-own and feed fallback for hand takeovers
follow the CoS's 13:03Z evidence.

Dimitri accepted both extensions and added decision 9 later on 9 Dec, in his
own message in the same chat (event seq 9188576): "yea, I like a and b but I
want it to be configurable. so at 60 or 70 or 85, whatever I choose". The
50–90 bounds and the warning above 80% were proposed by the CoS term with that
relay; they are not his words. If he wants a wider range, only the schema
bound changes.

Decisions:

1. **Default mode:** `auto` at 65%.
2. **Threshold:** 65%, the same as terms, settable per seat.
3. **Former terms are hidden too:** the default chat list leaves out former terms
   and retired workers alike, behind one "Show retired" filter.
4. **Uncommitted work at flush:** a WIP commit pushed to `handover/<id>`, never
   to a PR branch, so it starts no CI or Centaur cycle. (Extended, and accepted by Dimitri:
   local-only commits go there too; see the provenance note above.)
5. **Repository workspace:** _Revised 11 Dec 2026 (see "Workspace transfer"):
   the successor inherits the predecessor's workspace, with a fresh workspace
   only as the fallback._ Originally: successors start in a fresh workspace and attach the
   pushed branches. Workspace transfer is not planned.
6. **Telos assignment:** rotation leaves it with the predecessor and raises a
   Needs you item to reassign it through the reviewed replace-owner flow.
7. **Stuck workers:** not rotated; the stuck state is shown to the CoS, since a
   stuck worker may be mid-push or mid-merge.
8. **Landing authority:** a called landing turn carries over to the successor
   through `landing`.
9. **Operator-configurable threshold:** the operator picks the worker rotation
   threshold in Seat settings, any whole percentage (default 65; bounds 50–90
   with a warning above 80%, as proposed by the CoS). See
   [Seat setting](#seat-setting).
