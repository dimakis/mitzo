# Early command acknowledgement: 202 at durable admission

Status: **proposed** (spec only, not implemented). Author: worker `fd0a56e8`, Mitzo seat, 17 Dec 2026, at the request of term 10 (`efbd4a83`).
Follows #1658, which removed the repeated sign-in and workspace checks from the send path.

## Problem

`POST /api/ordinary/.../continue` (and `/first`, `/send`) returns 202 only after the runtime has started. Deploy-12 traces (17 Dec, before #1658):

| phase (one 8.3 s `/continue`)                                                      | ms     | runs before the durable claim? |
| ---------------------------------------------------------------------------------- | ------ | ------------------------------ |
| authority, workspace and credential revalidations                                  | ~1 400 | yes                            |
| durable claim (`admitOrdinaryLocal*` + `claimOrdinaryLocalCommandDispatch`)        | <50    | —                              |
| `prepareWorkspace` + `assertCurrent`                                               | ~200   | after                          |
| `dispatch`: SDK tool discovery (1.3–2.1 s) ∥ startup context/knowledge (1.2–2.9 s) | ~2 900 | after                          |
| `dispatch`: authority fence after context, further revalidations, session start    | ~3 300 | after                          |

After #1658 removes the repeated checks, the projected send is still ~3.5–5 s. Most of that is `dispatch`, which runs after the command is already durable. The phone shows "Sending…" for that whole time, although nothing it could do would change the outcome.

Existing documents already define 202 as durable acceptance rather than execution (`docs/design/prompt-delivery.md` §1, `docs/operations/startup-transcript-observability.md`). The ordinary route does not do this yet: it answers only after `dispatch` returns (`server/ordinary-local-codex-entry.ts`, `completeStartup` → 202 body at the end of `executeCommand`).

## Proposal

Return 202 once the command is **claimed and its workspace fenced**, then run `dispatch` detached, through the same mechanism the new-chat early start already uses.

```
request ─▶ refusals (401/403/400/409/503, unchanged)
        ─▶ authority + workspace + credential fences   (unchanged, before ack)
        ─▶ durable admission + dispatch claim           (unchanged)
        ─▶ prepareWorkspace + assertCurrent             (unchanged, before ack)
        ─▶ 202 {ok, clientMsgId, sessionId, dispatched:false, state:'claimed'}   ◀── NEW ack point
        ─▶ dispatch (startup context, tool discovery, session start)   detached
        ─▶ completeOrdinaryLocalCommand | settlement on failure
```

Invariants:

1. No fence moves after the acknowledgement. The authority, credential and workspace checks, and the durable claim, all finish before 202. `dispatch` keeps its own internal fences (`sdk_startup_authority` and the workspace revalidations), and they still refuse the command.
2. A 202 means the command is durable and claimed by this process. It does not mean the runtime started. This matches the existing doctrine.
3. Nothing is ever resent automatically. A command that fails after acknowledgement is settled through the existing restart/runtime settlement (`settleEndedOrdinarySdkTurn` and receipts), exactly as a runtime that ends mid-turn is today.
4. Startup is still bounded by `ORDINARY_COMMAND_STARTUP_TIMEOUT_MS` (120 s). The detached work owns that deadline. Login revocation and Stop still abort it.

### Scope

- **In scope:** local Claude SDK `/continue` and `/send` with a live or restartable owner, and `/first` for chats whose workspace is already prepared.
- **Unchanged:** the new-chat early start path (`ordinaryEarlyStarts`). It already acknowledges before admission with `state:'preparing'`. This spec gives it the same client handling but does not move its ack point.
- **Out of scope (first slice):** OpenShell and Codex routes. They use the same coordinator, so a later slice can enable them behind the same flag.

## HTTP contract changes (the 409 change)

| situation                                                                                                    | today                                                                                              | proposed                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| refused before claim (auth, capability, route, identity conflict, fence failure)                             | 4xx/409 synchronously                                                                              | **unchanged**: synchronous 4xx/409                                                                                                                                                                                                                                                                                                             |
| `command_settled` already recorded before this request                                                       | 409 `command_settled`                                                                              | **unchanged**                                                                                                                                                                                                                                                                                                                                  |
| runtime starts successfully                                                                                  | 202 `dispatched:true` after start                                                                  | 202 `dispatched:false, state:'claimed'` at the claim; `dispatched` is later reported through SSE and receipt                                                                                                                                                                                                                                   |
| `dispatch` fails (startup context refusal, SDK spawn failure, authority lost during startup, 120 s deadline) | synchronous 409 `command_settled` / `retained_command` / `entry_unavailable` with `runtimeFailure` | **202 already sent**. The failure is settled durably and delivered as (a) the SSE event `ordinary_command_progress {phase:'failed', clientMsgId, runtimeFailure, settlement}` and (b) the next `/continue/receipt` returning the same 409 body the synchronous path returns today (`command_settled` or `retained_command` + `runtimeFailure`) |
| exact resend of the same `clientMsgId` while starting                                                        | (not reachable: the first request was still open)                                                  | 202 `state:'claimed'` (idempotent, like `preparing`)                                                                                                                                                                                                                                                                                           |
| `/continue/withdraw` after the claim                                                                         | `withdrawal_unavailable`                                                                           | **unchanged**: a claimed command cannot be withdrawn                                                                                                                                                                                                                                                                                           |

The synchronous 409 bodies keep their shape, but the post-claim failures move from the POST response to the receipt and the event. Every existing synchronous 409 that happens before the claim stays where it is.

New receipt state on `/continue/receipt` while the detached start runs: `409 {code:'receipt_pending', state:'claimed'}`. This reuses the existing `receipt_pending` code; `state` is the only addition.

## Failure delivery after acknowledgement

- **Durable first:** every detached outcome is written before it is announced. Success writes `completeOrdinaryLocalCommand`. Failure writes the settlement, using `dispatch_uncertain` semantics and the existing interruption notice when the CLI may have received the input, or `not_delivered` when the claim was never handed to a runtime.
- **Live:** `ordinary_command_progress` is broadcast to the session's SSE watchers. It generalises `ordinary_start_progress` with the same phases, `starting` → `started` | `failed`. The event is a hint only: clients always confirm through the receipt.
- **Restart:** if the server stops between ack and outcome, startup recovery settles the claimed command as `server_restart` (existing behaviour for claimed-but-uncompleted commands). The stopped-chat follow-up (#1617, #1658) then wakes the requester.
- **Diagnostics:** the detached path logs `ordinary_command_detached_failed` with stage, clientMsgId, sessionId and the runtime failure code. It must never be swallowed. A cleanup failure must not replace the primary failure.

## What the client shows

The outbox (`packages/client/src/send-outbox.ts`) and the store need one new state mapping. The early-start polling already exists.

| server signal                                                              | outbox state                                                                                                                         | message UI                                                                                                          |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| 202 `state:'claimed'`                                                      | `claimed`: entry retained, not uncertain; poll the receipt as for `preparing` (5 s backing off to 60 s) and react immediately to SSE | bubble shows **sent** (single tick); composer status "Starting…", the same label family as `EARLY_START_STATUS`     |
| SSE `started` / receipt 202 `consumed`                                     | retire the entry (`retireLocal`)                                                                                                     | status "Preparing response…" (as today after 202)                                                                   |
| SSE `failed` / receipt 409 `command_settled` `not_delivered`               | `retireSettled`                                                                                                                      | message **failed**, with the error text and the Retry action (as today)                                             |
| receipt 409 `retained_command` / `command_settled` with uncertain delivery | `retained`                                                                                                                           | message **uncertain**: "Message saved; the agent may have started. Check before retrying." (existing retained copy) |
| no answer, POST timeout                                                    | `uncertain` (unchanged)                                                                                                              | unchanged                                                                                                           |

The user sees the message as sent within about a second instead of 4–8 s. A startup failure that used to show as an immediate red message now arrives 1–5 s later, through the same failed or uncertain states. It never shows a silent success.

## Rollout and verification

1. Server flag `MITZO_EARLY_COMMAND_ACK` (default off). The client supports `state:'claimed'` first and ships before the flag is turned on, so an old client never meets the new state. Not yet verified: how a current client treats an unknown 202 `state`. If it treats it as `consumed`, it would hide a later failure, so the implementation slice must check this and keep this order.
2. Tests:
   - The ack happens after the claim and the workspace fence: a fence that fails before ack still returns a synchronous 409.
   - A detached startup failure produces a durable settlement, the SSE `failed` event and the 409 on the receipt.
   - An exact resend while starting gets an idempotent 202.
   - A restart between ack and outcome is settled as `server_restart` and wakes the requester.
   - The 120 s deadline aborts the detached start.
   - Client: the `claimed` → `consumed` / `failed` / `retained` transitions, including reload while claimed.
3. Measure: the slow-request line for `/continue` should drop to the pre-claim cost (projected < 1 s after #1658). A new `ordinary_command_detached_ms` histogram tracks the detached startup (startup context, tool discovery, session start).

## Open questions

- Should a startup-context refusal for security reasons (rather than a timeout) still answer synchronously? It is decided inside `dispatch`, after the claim. Proposal: no. It is settled `not_delivered`, so the message shows as failed with the reason, as it does today.
- Should the bubble show "sent" at `claimed`, or wait for `started`? Proposal: show sent at `claimed`, because the command is durable. Reviewers should confirm this against the iOS copy.
