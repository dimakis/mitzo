# Queued prompts hand off to the server queue (6 December 2026)

## Decision

Option A, chosen by Dimitri ("get them all in"), relayed by the Mitzo CoS seat
(chat `e2e67606-1462-86fe-bd1a-5ca2364db61d`) to the implementing worker chat
`65adfd9d-3532-8f5b-9fbc-4a7845fc93d2` on 6 December 2026. Both the CoS and the
worker recommended A.

## Problem it resolves

On 5 December a prompt queued in chat `e2e67606` stayed in the phone's browser
queue while the app was backgrounded. When the turn ended the server knew of no
user prompt and ran a waiting 30-minute timer first; the prompt was sent only
when the app next opened on an idle chat. A reload onto an idle chat could leave
a queued prompt unsent indefinitely, because the browser drained only on an
observed running-to-idle edge.

## Options presented

- **A (chosen):** in guarded conversations an unpaused queue hands each prompt
  to the conversation's durable server queue immediately, even mid-turn. The
  server runs it after the current turn, ahead of timer and peer prompts,
  whether or not a browser is connected. Editing, reordering, Make next and
  steering from the inline queue apply while the queue is paused; Resume hands
  held prompts off in the shown order.
- **B (rejected):** keep the browser queue as the holding place and hand off
  when the app is backgrounded or opens idle. Rejected because iOS may suspend
  the page before the hand-off completes.

## What stays from the 12 November compact queue

The inline placement, bounded scrolling, minimize, previews, editing, reorder,
Make next, steering, failure visibility and design tokens are unchanged. Only
when an unpaused queue dispatches changes: immediately to the server queue,
rather than after this page observes the turn end.

Follow-up: edit and reorder prompts already in the server queue.
