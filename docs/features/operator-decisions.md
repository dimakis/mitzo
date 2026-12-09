---
kind: spec
as_of: 2026-12-09
sources:
  - 'Dimitri, 9 Dec 2026, relayed by the Mitzo CoS term chat cb37b968: questions and decisions do not reach him; he does not want them timing out in approval cards'
  - 'Mitzo source at 883ab0ebd5df6e71a9be4840acd970eb9cf8d793 (code references below)'
knowledge_status: unverified
review_trigger: 'Dimitri answers the open decisions; each implementation PR updates its section'
---

# Operator decisions: questions that reach Dimitri and wait for him

Status: proposal. Open decisions for Dimitri are at the end.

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

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                            | Reference                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | Fact: every card has the same 2-minute deadline: approvals, `AskUserQuestion` and Telos review cards. Codex native approvals and questions use the same constant.                                                                                                                                                                                                                                                                  | `PERMISSION_TIMEOUT_MS = 120_000` in `packages/harness/src/constants.ts`; applied in `permission-handler.ts` (`expiresAt`); `server/codex-native-approvals.ts`                |
| F2  | Fact: expiry resolves the Inbox row (`resolution='expired'`). The Inbox `needs` filter, the badge count and Ledger `needs_you` all require `resolved_at IS NULL`. `needsYouView` also drops rows whose `expiresAt` has passed. An expired question leaves every surface, and its push is cancelled if it has not been sent yet.                                                                                                    | `server/notification-store.ts` (`needs`, `expire`, `reconcilePermissions`); `server/seat-needs-you.ts` (pending filter); `notification-center.ts` `flush` skips resolved rows |
| F3  | Fact: questions are pushed immediately through APNs, unless quiet hours apply, question alerts are off or no device is registered. With sensitive previews off, the alert reads "Mitzo has a question / Open Mitzo to review this notification." It uses category `SESSION_PERMISSION`, whose only button is "Approve or deny". A question cannot be answered from the notification, and the button label is wrong for a question. | `notification-center.ts` `permission()` and `flush`; `server/notification-actions.ts`; `frontend/ios/App/App/AppDelegate.swift` categories                                    |
| F4  | Fact: agents have no way to create a lasting item for Dimitri. `needs_you` is read-only and derived from Inbox (writes are refused). Every charter tells the term to "Escalate to Dimitri (Needs you)", but the only channels are chat prose and 2-minute cards. "Needs you: …" prose is the predictable result.                                                                                                                   | `server/seat-store.ts` (`Needs you is derived from Inbox and cannot be written`); `packages/protocol/src/seat-charter.ts` (all charters)                                      |
| F5  | Fact: the parts needed for wake-back already exist. The session prompt store delivers durably to a chat: it waits until the chat is idle, retries for about 63 minutes, then offers a one-tap resume in Needs you. The `SESSION_UPDATE` push category already has a text-input Reply action that sends to a chat.                                                                                                                  | `server/session-prompt-store.ts`; `frontend/src/lib/push.ts` (`REPLY_ACTION`)                                                                                                 |
| H1  | Hypothesis: on 9 Dec the question pushes were delivered, but the cards had expired by the time he opened them, so the tap opened nothing actionable. Server logs `notification_delivery_*` with `notificationId=permission:<permId>` would confirm or refute this. Not yet checked.                                                                                                                                                | —                                                                                                                                                                             |

The 2-minute deadline is deliberate. It bounds how long a tool call and its
turn stay suspended, and expiry is recoverable (`docs/features/approval-timeouts.md`).
The design flaw is that the same blocking card carries both kinds of request:
an authority decision for one in-flight tool call, and a question whose answer
can arrive hours later.

## Model: decision items

A **decision item** is a durable Inbox row of the new kind `decision`. It
belongs to the asking chat and never blocks a tool call. The agent raises it,
then keeps working or ends its turn.

| Field                  | Notes                                                                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- |
| `id`                   | `decision:<uuid>`, created by the server                                                                    |
| `requestId`            | Supplied by the agent; an exact retry returns the same item                                                 |
| `sessionId`, `seatId?` | The asking chat, plus its seat when the chat is a term or worker                                            |
| `dedupeKey?`           | Short, stable key chosen by the agent, for example `cookie-max-age`. One open item per (seat or chat, key). |
| `title`                | The question in 120 characters or fewer. This is the text of the push.                                      |
| `context`              | Up to 2,000 characters of Markdown: why it matters, what each option costs, links                           |
| `options`              | 0–4 `{id, label, detail?}`                                                                                  |
| `recommendation?`      | `{optionId?, why}`; the UI highlights it                                                                    |
| `allowFreeText`        | Default true                                                                                                |
| `blocking`             | The asker cannot make progress without the answer. Used for sorting and for the push title.                 |
| `status`               | `open` → `answered` \| `dismissed` \| `withdrawn`                                                           |
| `answer?`              | `{optionId?, text?, at, via: 'push' \| 'inbox' \| 'chat'}`                                                  |
| `delivery?`            | `{state: pending \| delivered \| failed \| uncertain, promptDeliveryId, recipientSessionId}`                |

Lifecycle and policy:

- **No expiry.** An item stays open until it is answered, dismissed or
  withdrawn. After 7 days it shows as stale (age only); nothing closes it
  automatically.
- **De-dup.** Raising the same `dedupeKey` while an item is open updates it in
  place and does not send a new push. A seat-level key is shared by the seat's
  term chats, so a rotated term does not duplicate its predecessor's question.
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

## Notifications and answering on iPhone

- **Push.** Mitzo sends one push per new item, after `NotificationCenter` sees
  the row. Items that arrive within 10 minutes of an unacknowledged decision
  push are folded into one "N decisions waiting" push. Quiet hours and the
  existing question preference apply. The badge counts open items.
- **Push text.** The title is "Decision needed" or "Blocking decision", and
  the body is the item `title`. See open decision D2 on previews.
- **Push actions.** A new category, `DECISION`, has three buttons:
  - **Accept recommendation**: shown only when a recommendation exists; requires
    authentication.
  - **Reply**: a text input, sent as free text.
  - **Open**: opens the item in the app.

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

The tool description and the seat charters (the `Escalate to Dimitri (Needs you)`
line) say:

- Raise a decision when the answer is Dimitri's, and the work can wait or
  continue around it.
- Give your recommendation and why, and offer 2–4 concrete options.
- Use one decision per question, with a stable `dedupeKey`.
- Then continue, or end the turn. Do not repeat the question in prose, and do
  not ask again in chat.
- Use `AskUserQuestion` only when Dimitri is actively in this conversation and
  the turn needs the answer within a couple of minutes.
- Never put secrets or private details in `title`: it can appear on a lock
  screen.
- When the answer arrives as a message, act on it, record it as a decision in
  the seat ledgers if you are a term, and do not raise it again.

## Migrating current card types

| Card                                                     | Proposal                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AskUserQuestion` (Claude) and native questions (Codex)  | Keep the 2-minute live card. At expiry, convert it into a decision item automatically: same question and options, `requestId` from the permission ID. The tool result tells the agent "Question saved for Dimitri; his answer will arrive as a message". A long TTL is rejected: it keeps the turn suspended, is lost on server restart, and still produces a stale card. |
| Tool approvals                                           | Keep the 2-minute live card. An approval binds to one in-flight call and its scope fences. An expired approval appears in Needs you as "Approval timed out" with **Ask to retry**. That button sends the chat a message asking it to request approval again. It never grants anything after the fact.                                                                     |
| Proposals (`TelosCreate*`, `StartSession`, seat binding) | Same as tool approvals at first. Later they can become decision items with a host-held proposal, because approval only has to stay valid against the proposal's current revision. Out of scope here.                                                                                                                                                                      |

## Delivery plan (small PRs, tests first)

1. **Quick win** (no new model): Inbox and `needs_you` keep an expired
   `AskUserQuestion` as an open "Unanswered question" row, with the source chat
   linked, until Dimitri dismisses it or answers in the chat. Pushes for it
   still need a fix: today a queued push is cancelled at expiry.
2. Decision item store, `RaiseDecision` tool, Needs you and Ledger
   projection, and charter text.
3. Answer API, the sheet in the app, and wake-back through the session prompt
   store.
4. iOS `DECISION` push category and its actions (needs a TestFlight build).
5. Convert `AskUserQuestion` to a decision item at expiry, and add **Ask to
   retry** for expired approvals.

## Open decisions for Dimitri

| #   | Decision                                                                                            | Recommendation                                                                                                                                 |
| --- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Should expired `AskUserQuestion` cards become durable items (convert at expiry), or get a long TTL? | Convert at expiry; keep the live card at 2 minutes                                                                                             |
| D2  | Should the question title show on the lock screen when sensitive previews are off?                  | Yes for decisions: the agent writes the title, and the instructions forbid secrets in it. Otherwise "Decision needed" alone is not actionable. |
| D3  | Push batching window                                                                                | First push immediately; fold later ones into one push for 10 minutes                                                                           |
| D4  | When the asking term has rotated, where does the answer go?                                         | The seat's current term                                                                                                                        |
| D5  | Expired tool approvals                                                                              | Keep them in Needs you as "Approval timed out" with **Ask to retry**; never approve late                                                       |
| D6  | Ship the quick win (step 1) before the spec is accepted?                                            | Yes. It is small, server-side and reversible.                                                                                                  |
