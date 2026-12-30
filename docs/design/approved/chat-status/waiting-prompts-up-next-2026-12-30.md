# Waiting prompts stay in "Up next"

Approved by Dimitri on 30 December 2026, in Mitzo chat
`e73b96ef-fc4e-8e10-90d7-52b1b0a539db`, for dimakis/mitzo PR #1697.

Reason: Dimitri reported on 23 December 2026 that a message sent during a turn
appeared in the transcript, above the running turn's activity, instead of in the
queue.

## Question and answer

> PR #1697 fixes the 23 Dec bug. A message you send during a running turn is
> listed in "Up next", where you can read it in full or cancel it. It enters the
> transcript when its own turn starts. This applies to Claude and Codex chats.
> The approved design record for chat needs your explicit approval before this
> layout can merge. Do you approve it?

Answer: "Approve (Recommended)", described as: "I record your approval in the
design ledger and take the PR to its landing turn. Editing a waiting message
follows in a separate PR."

## Approved change

This adds to `server-queue-handoff-2026-12-06`, which keeps its dispatch timing.

- A prompt the server queue holds behind another turn is listed first in
  "Up next", in dispatch order, and is left out of the transcript.
- It can be read in full or cancelled there until its turn starts.
- When its turn starts, it enters the transcript at that point.

The compact inline tray from `compact-inline-queue-2026-11-12` stays the visual
reference. Drafts still held on the device keep editing, reorder, Make next,
steering and pause. Editing a prompt the server holds is not part of this
approval's first PR.
