---
kind: spec
as_of: 2026-12-10
sources:
  - 'Dimitri, 9 Dec 2026, relayed by the Mitzo CoS term chat cb37b968: questions and decisions do not reach him; he does not want them timing out in approval cards'
  - 'Dimitri, 10 Dec 2026 ~00:42Z, relayed by CoS term 5 (chat 5916305b, message 2cb006f1): "I agree with your defaults", except D2 (lock screen shows only "Decision waiting · <seat>" with previews off)'
  - 'Mitzo source at 883ab0ebd5df6e71a9be4840acd970eb9cf8d793 (code references below)'
knowledge_status: unverified
review_trigger: 'Each implementation PR updates its section'
---

# Operator decisions: questions that reach Dimitri and wait for him

Status: decisions D1–D6 answered by Dimitri on 10 Dec 2026 (see the end).
Step 1 is #1619. The answer-to-ledger hook is shared with
[seat ledgers v2 (#1623)](https://github.com/dimakis/mitzo/pull/1623) as its D-D1.

## Problem

Dimitri works mostly from the Mitzo iPhone app. Agents need his answers, but
on 9 Dec 2026:

1. Seat and worker replies ended with "Needs you: …" inside long messages.
   Nothing notified him and nothing collected them. The CoS chat had at least
   five unanswered questions.
2. An `AskUserQuestion` card and a `TelosCreateChild` approval card expired
   about two minutes after creation, before he saw them.
3. Needs you showed only live cards, so the expired ones disappeared.

## Root causes

Facts are verified in source. Hypotheses are labelled.

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Reference                                                                                                                                                                     |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | Fact: every card has the same 2-minute deadline: approvals, `AskUserQuestion` and Telos review cards. Codex native approvals and questions use the same constant.                                                                                                                                                                                                                                                                                                                                                                                              | `PERMISSION_TIMEOUT_MS = 120_000` in `packages/harness/src/constants.ts`; applied in `permission-handler.ts` (`expiresAt`); `server/codex-native-approvals.ts`                |
| F2  | Fact: expiry resolves the Inbox row (`resolution='expired'`). The Inbox `needs` filter, the badge count and Ledger `needs_you` all require `resolved_at IS NULL`. `needsYouView` also drops rows whose `expiresAt` has passed. An expired question leaves every surface, and its push is cancelled if it has not been sent yet.                                                                                                                                                                                                                                | `server/notification-store.ts` (`needs`, `expire`, `reconcilePermissions`); `server/seat-needs-you.ts` (pending filter); `notification-center.ts` `flush` skips resolved rows |
| F3  | Fact: questions are pushed immediately through APNs, unless quiet hours apply, question alerts are off or no device is registered. The question text never reaches the push. With sensitive previews off, the alert reads "Mitzo has a question / Open Mitzo to review this notification". With previews on, it reads "Mitzo: A session has a question" plus the chat title. It uses category `SESSION_PERMISSION`, whose only button is "Approve or deny". A question cannot be answered from the notification, and the button label is wrong for a question. | `notification-center.ts` `permission()` and `flush`; `server/notification-actions.ts`; `frontend/ios/App/App/AppDelegate.swift` categories                                    |
| F4  | Fact: agents have no way to create a lasting item for Dimitri. `needs_you` is read-only and derived from Inbox (writes are refused). Every charter tells the term to "Escalate to Dimitri (Needs you)", but the only channels are chat prose and 2-minute cards. "Needs you: …" prose is the predictable result.                                                                                                                                                                                                                                               | `server/seat-store.ts` (`Needs you is derived from Inbox and cannot be written`); `packages/protocol/src/seat-charter.ts` (all charters)                                      |
| F5  | Fact: the parts needed for wake-back already exist. The session prompt store delivers durably to a chat: it waits until the chat is idle, retries for about 63 minutes, then offers a one-tap resume in Needs you. The `SESSION_UPDATE` push category already has a text-input Reply action that sends to a chat.                                                                                                                                                                                                                                              | `server/session-prompt-store.ts`; `frontend/src/lib/push.ts` (`REPLY_ACTION`)                                                                                                 |
| H1  | Hypothesis: on 9 Dec the question pushes were delivered, but the cards had expired by the time he opened them, so the tap opened nothing actionable. Server logs `notification_delivery_*` with `notificationId=permission:<permId>` would confirm or refute this. Not yet checked.                                                                                                                                                                                                                                                                            | —                                                                                                                                                                             |

The 2-minute deadline is deliberate. It bounds how long a tool call and its
turn stay suspended, and expiry is recoverable (`docs/features/approval-timeouts.md`).
The design flaw is that the same blocking card carries both kinds of request:
an authority decision for one in-flight tool call, and a question whose answer
can arrive hours later.

## Model: decision items

A **decision item** is a durable Inbox row of the new kind `decision`. It
belongs to the asking chat and never blocks a tool call. The agent raises it,
then keeps working or ends its turn.

| Field                  | Notes                                                                                                            |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `id`                   | `decision:<uuid>`, created by the server                                                                         |
| `requestId`            | Supplied by the agent; an exact retry returns the same item                                                      |
| `sessionId`, `seatId?` | The asking chat, plus its seat when the chat is a term or worker                                                 |
| `dedupeKey?`           | Short, stable key chosen by the agent, for example `cookie-max-age`. One open item per key in its scope (below). |
| `revision`             | Increases on every in-place update. An answer names the revision it was given against.                           |
| `title`                | The question in 120 characters or fewer. The push shows it only with sensitive previews on (D2).                 |
| `context`              | Up to 2,000 characters of Markdown: why it matters, what each option costs, links                                |
| `options`              | 0–4 `{id, label, detail?}`                                                                                       |
| `recommendation?`      | `{optionId?, why}`; the UI highlights it                                                                         |
| `allowFreeText`        | Default true                                                                                                     |
| `blocking`             | The asker cannot make progress without the answer. Used for sorting and for the push title.                      |
| `status`               | `open` → `answered` \| `dismissed` \| `withdrawn`                                                                |
| `answer?`              | `{optionId?, text?, at, itemRevision, requestId, via: 'push' \| 'inbox'}`                                        |
| `ledger?`              | Seat items only: `{state: pending \| recorded \| failed \| not_recorded, reason?}` (delivery step 5)             |
| `delivery?`            | `{state: pending \| delivered \| failed \| uncertain, promptDeliveryId, recipientSessionId}`                     |

Lifecycle and policy:

- **No expiry.** An item stays open until it is answered, dismissed or
  withdrawn. After 7 days it shows as stale (age only); nothing closes it
  automatically.
- **De-dup.** Raising the same `dedupeKey` while an item is open updates it in
  place, increments `revision`, and does not send a new push.
- **De-dup scope.** A seat's term chats share one key space, so a rotated term
  does not duplicate its predecessor's question. A worker's keys are scoped to
  its own chat and never merge with the term's items, even though the worker
  carries the same `seatId`. Any other chat's keys are scoped to that chat.
- **Answers bind to a revision.** Every answer carries the `itemRevision` it
  was given against, from the sheet or the push payload. If the item has
  changed since, the answer is refused with "This question changed. Review it
  again". Nothing is saved or delivered, so an answer chosen for old text or
  options never applies to new content. Answers are idempotent by
  `requestId`: a repeat returns the first result.
- **Withdraw.** The agent withdraws an item when it becomes moot. A withdrawn
  item leaves Needs you, and the history keeps it.
- **Dismiss.** Dimitri can dismiss an item with an optional note. The asker
  receives "dismissed" plus the note, just like an answer.

## Delivery and wake-back

1. The answer is saved before anything else: the row moves to `answered`
   inside one store transaction.
2. A session-prompt delivery of the new kind `decision` goes to the
   recipient:
   - the asking chat, if it still exists;
   - for a seat item whose asking term has rotated, the seat's current term.

   The text is fixed and quotes the item: `Dimitri answered "<title>": <option label>. <free text>`.

3. Delivery follows the existing prompt rules: a busy chat receives it at its
   next idle boundary, an idle chat is woken through guarded admission, and the
   existing retry ladder applies. A blocked delivery appears in Needs you with
   its one-tap resume. This adds no new authority: the answer is a user message
   to the chat and grants nothing.
4. The item shows the delivery state: "Delivered to <chat>", "Waiting for
   <chat>" or "Not delivered — Retry". An uncertain delivery is reconciled by
   its delivery ID, never sent twice.
5. **Seat items write the decisions row (shared with #1623 D-D1).** The answer
   lives in `notifications.db`, and seat ledgers live in a separate `seats.db`
   with its own connection. One transaction cannot cover both. A ledger
   refusal must also never block saving the answer. So:
   - **Answer first.** Step 1 commits the answer and sets `ledger.state:
pending`.
   - **Then an idempotent ledger append.** The row key is
     `decision-item:<decisionItemId>`, so a retry upserts the same row and
     never duplicates it. It is written by the `decision-items` author as a
     system writer (`system: true`). Like PR Watch evidence, it is exempt from
     the decisions row cap, so `ledger_row_cap` cannot refuse it. Revision
     conflicts reread and reapply.
   - **Row content.** `by: Dimitri`, `at`, his answer quoted verbatim (option
     label plus free text), and `source: {chatId, decisionItemId,
promptDeliveryId}`. There is no `messageId`: an Inbox or push answer has
     no chat message when it is saved.
   - **Outcomes on the item.**
     - "Recorded in <seat> decisions" (`recorded`).
     - An archived seat: `not_recorded`, reason `seat_archived`, with no
       retry. An archived seat's ledgers are read-only history.
     - Any other failure, for example an I/O error: `failed`, with a bounded
       automatic retry (1, 5 and 15 minutes), then a visible **Retry**. Each
       failure is logged with stage `decision_ledger_append`, the item ID and
       the seat ID.

   The row is his own words, so it is a record, not an inference. The term
   later adds `why` and `scope` with a patch (#1623). A dismissal writes no
   row, and chats outside a seat get none. One mechanism serves both specs:
   this spec owns the answer path and this append, and #1623 owns the ledger
   shape and the charter lines.

## Notifications and answering on iPhone

- **Push.** Mitzo sends one push per new item, after `NotificationCenter` sees
  the row. Items that arrive within 10 minutes of an unacknowledged decision
  push are folded into one "N decisions waiting" push. Quiet hours and the
  existing question preference apply. The badge counts open items.
- **Push text (D2).** With sensitive previews off, the lock screen shows only
  "Decision waiting · <seat>", or "Decision waiting · Mitzo" for a chat outside
  a seat. It never shows the question text. With previews on, the title is
  "Decision needed" or "Blocking decision" and the body is the item `title`.
- **Push actions.** A new category, `DECISION`, has three buttons. Each uses
  its own action ID, and the payload carries the item ID and `itemRevision`:
  - **Accept recommendation** (`DECISION_ACCEPT_ACTION`): shown only when a
    recommendation exists; requires authentication.
  - **Reply** (`DECISION_REPLY_ACTION`): a text input, sent as free text.
  - **Open**: opens the item in the app.

  Both answer actions post to the decision answer API, never to the chat.
  The answer is then saved on the item first, bound to its revision, and
  delivered once through the item's delivery record, exactly like an in-app
  answer. The existing `REPLY_ACTION` sends text straight to the chat as a user
  message. Using it would skip the item and could deliver the answer twice,
  so it is not used.

  iOS categories are registered statically, so per-item option buttons would need
  a notification content extension. That is deferred.

- **Inbox and Needs you.** The item is a row: title, chat name, age, and a
  "Blocking" marker when set. Tapping it opens the shared sheet with the
  context, the options (recommendation marked), a free-text field, Dismiss, and
  a link to the source chat. Any option is two taps from the row. These are
  existing patterns (a row and the shared sheet), not a new card.
- **Ledger `needs_you`** includes open decision items with `kind: 'decision'`,
  so the CoS can see what is waiting without restating it in prose.

## Agent-facing tool and instructions

A new connections tool, `RaiseDecision`, is available to Claude and Codex
chats. It has three operations:

- `raise`: the fields above.
- `withdraw`: `{id, reason}`.
- `read`: the chat's own items and their delivery state.

The tool returns the item ID and never waits for an answer.

This spec owns the tool description. #1623 owns the seat charter lines that
replace `Escalate to Dimitri (Needs you)` with the same guidance. Together
they say:

- Raise a decision when the answer is Dimitri's, and the work can wait or
  continue around it.
- Give your recommendation and why, and offer 2–4 concrete options.
- Use one decision per question, with a stable `dedupeKey`.
- Then continue, or end the turn. Do not repeat the question in prose, and do
  not ask again in chat.
- Use `AskUserQuestion` only when Dimitri is actively in this conversation and
  the turn needs the answer within a couple of minutes.
- Never put secrets or private details in `title`: with previews on, it
  appears on the lock screen.
- When the answer arrives as a message, act on it, and do not raise it again.
  For a seat item the host has already written the decisions row. A term only
  adds `why` and `scope` (#1623).

## Migrating current card types

| Card                                                     | Proposal                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AskUserQuestion` (Claude) and native questions (Codex)  | Keep the 2-minute live card; a long TTL is rejected because it keeps the turn suspended, is lost on server restart, and still produces a stale card. At expiry, a card converts into a decision item only when it **fits**, with `requestId` from the permission ID (see "Converting expired questions" below). A card that does not fit stays an "Unanswered question" row from #1619, answered in its chat. |
| Tool approvals                                           | Keep the 2-minute live card. An approval binds to one in-flight call and its scope fences. An expired approval appears in Needs you as "Approval timed out" with **Ask to retry**. That button sends the chat a message asking it to request approval again. It never grants anything after the fact.                                                                                                         |
| Proposals (`TelosCreate*`, `StartSession`, seat binding) | Same as tool approvals at first. Later they can become decision items with a host-held proposal, because approval only has to stay valid against the proposal's current revision. Out of scope here.                                                                                                                                                                                                          |

### Converting expired questions

- **Fits.** One question, at most 4 options, `multiSelect` false, and
  `isSecret` not set. The item takes the question as `title`, its options as
  `options`, and `allowFreeText` from the card.
- **Does not fit.** A card with several questions, more than 4 options (Codex
  allows 8), or `multiSelect` is not converted. No mapping would preserve its
  meaning. It stays a #1619 "Unanswered question" row with its chat linked.
- **`isSecret` is never converted.** A secret's answer must not be stored on
  an Inbox row, delivered as a plain chat message, or shown on a lock screen.
  It can be answered only through a live card. Its expired card leaves a #1619
  row that names the chat but shows "A secret question expired" instead of the
  prompt. That redaction ships with step 5.
- **Claude.** The `AskUserQuestion` tool result at expiry says "Question saved
  for Dimitri as a decision; his answer will arrive as a message". It says
  this only when the card was converted. Otherwise the existing expiry result
  is unchanged.
- **Codex.** Native questions have no tool-result text channel: at expiry,
  `server/codex-user-input.ts` must return the fixed `{answers: {}}` RPC shape,
  and the host never fabricates an answer (`approval-timeouts.md`). The RPC
  stays exactly as it is, and no expiry notice is sent; a notice would only wake
  the chat with nothing to do. When Dimitri answers, the delivered message is
  self-contained: `Dimitri answered your earlier question "<title>" (its card
timed out): <answer>`.

## Delivery plan (small PRs, tests first)

1. **Quick win** (#1619, no new model): Inbox and `needs_you` keep an expired
   `AskUserQuestion` as an open "Unanswered question" row, with the source chat
   linked, until Dimitri dismisses it or its chat is archived or deleted.
   Stopped (cancelled) questions are not kept. Questions interrupted by a
   graceful shutdown are kept. Pushes for it still need a fix: today a queued
   push is cancelled at expiry.
2. Decision item store, `RaiseDecision` tool, and Needs you and Ledger
   projection. The charter lines land with #1623 slice D1.
3. Answer API (revision-bound, idempotent), the sheet in the app, wake-back
   through the session prompt store, and the follow-up decisions-row append
   for seat items (#1623 D-D1).
4. iOS `DECISION` push category with its own answer actions (needs a
   TestFlight build).
5. Convert fitting expired questions to decision items (Claude and Codex
   rules above), redact expired `isSecret` rows, and add **Ask to retry** for
   expired approvals.

## Decisions (answered)

Dimitri answered on 10 Dec 2026 at about 00:42Z: "I agree with your defaults",
except D2. The CoS term 5 relayed this (chat 5916305b, message 2cb006f1).

| #   | Decision                                                                                            | Decided                                                                                                             |
| --- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| D1  | Should expired `AskUserQuestion` cards become durable items (convert at expiry), or get a long TTL? | Convert at expiry; keep the live card at 2 minutes                                                                  |
| D2  | Should the question title show on the lock screen when sensitive previews are off?                  | **No** (overrides the recommendation): with previews off, only "Decision waiting · <seat>"; never the question text |
| D3  | Push batching window                                                                                | First push immediately; fold later ones into one push for 10 minutes                                                |
| D4  | When the asking term has rotated, where does the answer go?                                         | The seat's current term                                                                                             |
| D5  | Expired tool approvals                                                                              | Keep them in Needs you as "Approval timed out" with **Ask to retry**; never approve late                            |
| D6  | Ship the quick win (step 1) before the spec is accepted?                                            | Yes (#1619)                                                                                                         |
