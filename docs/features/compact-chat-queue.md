# Compact inline chat queue

Dimitri approved the compact revision 3 mock in MGMT task
`repo-129e0088-815f-8b2b-a064-053790a2b1cf` on 12 November 2026: “I love this.
Let’s build and open a or” (the preceding exchange concerns building the approved
mock and opening a PR). The retained HTML reference is in the chat-status design
ledger. Earlier references and approvals remain intact.

The shared QueuedDraftTray now renders above ChatInput rather than being projected
into the Conversation status popup. Single-line previews, compact dispatch state,
and a bounded scrolling list keep the transcript visible. Minimize retains the
count, next-preview and pause action. Tap a row for inline full text, attachments,
reply/context details, editing, removal and Make next. Reorder exposes direct
earlier/later controls. These update the saved pending queue; they never dispatch,
interrupt or steer. Stop still pauses the queue.

## Server hand-off (6 December 2026)

In guarded conversations (owned local Claude SDK and Codex), an unpaused queue
hands each prompt to the conversation's durable server queue as soon as it is
queued, even mid-turn. The server runs it when the current turn ends, ahead of
timer, PR-wake and peer prompts, whether or not a browser is still connected.
Until then it is listed in "Up next" (see below). Prompts are handed off one at
a time, each after the previous delivery receipt. A refused hand-off stays in
the tray with Retry and pauses automatic dispatch.

A paused queue keeps prompts in this browser for editing, reordering, Make next
or steering. Resume hands them off in the shown order. Other conversations keep
the earlier behaviour: they send the next prompt when this page sees the turn end.

Why: on 5 December a prompt queued in chat `e2e67606` stayed in the phone's
browser while the app was backgrounded. When the turn ended the server knew of no
user prompt and ran a waiting timer first; the prompt was sent only when the app
next opened on an idle chat. A reload onto an idle chat could leave a queued
prompt unsent indefinitely. Dimitri chose immediate hand-off ("get them all in")
over keeping the browser tray as the default holding place, via the Mitzo CoS
seat on 6 December 2026. Editing and reordering prompts in the server queue
itself is a follow-up.

## Where a waiting prompt is shown (30 December 2026)

Reason: Dimitri reported on 23 December 2026 that a message sent during a turn
appeared in the transcript, above the running turn's activity, instead of in the
queue. The server hand-off above (#1553) caused this: the prompt left the tray
at once and was drawn as a transcript row. The hand-off itself is unchanged.
Dimitri approved this layout on 30 December 2026; the design ledger records it as
`chat-status/waiting-prompts-up-next-2026-12-30`.

- A prompt the server holds is listed first in "Up next", in dispatch order, and
  is left out of the transcript. This covers Claude SDK and Codex chats.
- Every accepted send passes through the server's queue, also to an idle chat.
  Claude and Codex therefore store `behindTurn` with the `queued` state when
  another command was active or ahead. Only such a prompt is waiting, so every
  device agrees. Until that arrives, the sending client lists a prompt it handed
  over during a turn as "Sending…", with nothing to cancel yet.
- It can be read in full or cancelled. The server settles a cancel against the
  turn starting in one transaction, so exactly one wins; a refused cancel says
  so. A cancelled prompt stays in the transcript, marked "Cancelled".
- When its turn starts it enters the transcript at that point, after the output
  of the turn it waited for. The live view and a reload use the same rule
  (`packages/protocol/src/waiting-prompt.ts`).
- The state is durable, so a reload, another device or a server restart shows
  the same prompt in "Up next". The newest transcript page reaches back to a
  prompt the server still holds, up to the page cap.
- The transcript leaves out only what "Up next" lists. If the server no longer
  holds a prompt that is stored as queued, it returns to the transcript.
- Timer, PR-wake and peer prompts keep their existing transcript rows.

## Editing a waiting prompt (30 December 2026)

Dimitri's approval of the layout above names this as its follow-up. Tapping a
waiting prompt opens the same inline editor as a draft held on the device.

- An edit changes only the text. The prompt keeps its ID, place in line,
  attachments and reply.
- The edit and the turn start take the same database lock, so exactly one wins.
  An accepted edit is what runs. Once the turn starts, the edit is refused, the
  screen says so, and the typed text stays in the editor. A Codex prompt that a
  failed start or a retry put back in line counts as started.
- The original admission is never rewritten, because resends and recovery compare
  against it. `send_commands.edited_text` holds the latest wording, and
  `effectiveCommandPayload` gives what runs. A queued Codex row takes the edit as
  it is claimed and keeps `original_input` for a late resend.
- The stored message carries the new wording for history and search. The
  `ordinary_command_edited` event updates open devices, cached transcripts and
  the search index.
- Each save names the wording it replaces. If another device changed the prompt
  first, the save is refused once and a second save replaces that version.
- A lost reply is shown as unconfirmed. Saving the same text again is safe. A
  sign-in that may not control the chat gets a definite refusal instead.
- Skill commands, prompts with attached context files, and timer, PR-wake and
  peer prompts cannot be edited. OpenShell Codex, Responses and Gemini chats do
  not offer it yet. Those rows still open in full and can be cancelled.

The implementation reuses UiIcon, MotionPresence, semantic theme roles, shared
spacing/type/control tokens and the existing IndexedDB-backed queue. Storage flush
failure stays visible and holds automatic draining until an explicit save retry
succeeds. Original message IDs, payloads and uncertain delivery ownership survive
ordering. A row cannot move across an unconfirmed submission. A stale row identity
cannot overwrite a different pending draft.

## Engine and runtime scope

Ordering and ordinary dispatch use the same ChatInput/useQueuedMessages path for
every admitted engine and runtime. A consumer test queues two messages, reorders
them, and finishes the response through that shared composer. It invokes existing
owner callbacks; it does not qualify native runtime availability. Repeating this
test under different route labels would not establish additional coverage.

Investigation established that main at `f7a474ea9` enabled composer steering only
for bound Codex chats. PR #1310 supplied related Local Claude/Codex peer-runtime
work and was accepted as `94b60f4f8fffd0f319bebbae00a4f7fa1b5f6faf` on 12 November 2026. This branch integrates that dependency and adds a separate authenticated
user correction path for admitted Local Claude SDK owners. It never constructs
an AgentMessage or borrows a peer grant.

Phone and desktop use the same native-steering capability predicate: Codex on
Local Mac/OpenShell and admitted version-2 Claude SDK on Local Mac. The current
catalog does not enroll OpenShell Claude. Unsupported routes explain their limit
and retain the queued prompt. Ordering remains available through the shared queue.

Claude corrections retain independent SQLite receipts, an opaque provider input
UUID, complete text/images and frozen reply context. They enter the original
query at priority `next`, with original-operator and active-command checks repeated
immediately before stdin. Claude Code aborts the running turn for a `now` input,
so `now` would end the turn the correction targets. A `next` input folds into the
running turn at its next model request. If it arrives during the final request,
the CLI emits that turn's result and immediately runs the correction as a
follow-up turn. The owner holds that one result (bounded at 10 s) so the
follow-up turn stays under the same command; its own result ends the command.
Only an exact ACK from the same non-retired native
query confirms delivery; its ACK is consumed before ordinary result correlation.
The first HTTP action waits briefly for this ACK. Silence remains uncertain;
checks read the original receipt and never resubmit after restart or turnover.
Only the original command result releases its successor. Collision checks and
reply capture share a transaction; ordinary admission cannot reuse a correction
identity. Receipts are deleted with their owning session.

The pictured session's exact ID/runtime/button state was not supplied by the
public snapshot tools available to this task. The Codex-only UI gate is verified
in source; attributing that specific incident to it remains unproven.

## Validation record

- Accepted SDK child-recovery integrations retain child output when each native
  query retires while the joined conversation iterator remains open. A trusted
  host event marks unresolved children unavailable before admitting a successor;
  provider JSON cannot impersonate that boundary. Real-wrapper regression tests
  cover both SDK adapters, post-terminal iterator failure, successor input and
  cancellation without duplicate outcomes or result correlation changes.
- Test-first: ten compact tray/composer regressions initially failed on the old
  popup and missing order controls. Two queue-hook tests additionally reproduced
  crossing an unconfirmed dispatch and overwriting a different row identity.
- Final integrated UI run: 107 passed across eight tray, persistence, ordering,
  composer status and steering/recovery suites. Earlier focused coverage also
  passed direct-correction and receipt tests. A further regression reproduces
  failed Make next persistence, explicit recovery and a later text save; all 12
  focused tray/persistence tests pass after retaining the changed position
  throughout recovery.
- Review regressions also cover retaining edited text during Make next, guarding
  row switches during editing, pending context receipt checks, and retrying the
  actual failed IndexedDB write rather than only flushing its failed receipt.
- Final runtime run: 111 passed across six resolver, steering-route, queue-control
  and SDK suites. New tests exercise real SDK wrapper/ordinary command consumers, exact
  ACK correlation, revocation, stale targets, restart and same-runtime query
  turnover, identity collisions, reply metadata and image payload checks.
  The native SQLite addon was restored from the installed build. A separate
  Claude fixture still attempts to inspect a policy-denied account path; that
  suite remains a CI obligation rather than runtime qualification.
- Package TypeScript builds passed. Full frontend/server TypeScript checks
  exhausted the required 1 GiB local heap; neither is recorded as passing. The
  server dependency check also exceeded this limit. Hosted compile checks remain
  required.
- Updated offline browser fixture preserves the existing steering, attachments,
  receipt, reply and ordering journey, checks inline queue placement and minimize,
  and selects the new inline editor region instead of a dialog.
- Browser execution and screenshots remain pending CI: the preceding mockup
  attempt failed macOS Chromium process registration. The failed launch was not
  retried, no browser binary was substituted, and no production/staging target
  or real model calls were used.

Record subsequent checks and CI in the PR. Production activation is outside this
change; a PR and passing mocked callbacks do not establish deployed runtime support.
