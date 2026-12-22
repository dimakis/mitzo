# Compact bar + sheet composer (18 December 2026)

## Decision

Direction **A Bar+sheet** picked by Dimitri ("A") in MGMT task repo-c116d707-cca7-8266-b861-a1af0546c690 on 18 December 2026, in response to the compact composer brief: "It doesn't need to have all that free space and not everything is needed right away. Keep every capability but show only what matters now."

Seat recommendation for A (with send turning into mic when empty, iMessage style) was presented alongside B Inline+overflow and C Capsule+floating; Dimitri selected A without the mic swap.

## Problem it resolves

The composer and status area occupied ~1/3 of the phone screen showing everything at once: status strip (activity bars, Running command, elapsed, 2 agents…, To Default… chip + (i)), text field, icon row (@, …, folder, layers), second row (context ring, mic, lightning, steer/queue and stop). All free space and secondary controls were always visible, even when not needed.

## What changes

- **Bar:** single row `textarea + plus (More composer actions) + send/stop` using 44pt touch targets, safe-area bottom inset, focus retained in field. Expand grows to 480px.
- **Status:** thin strip only while busy (ActivityBars, SessionTurnElapsed, agents chip, (i)): 28px busy, 0px idle (kept in DOM with role="region" + status for a11y/tests, no visual height). Warning/danger wrap to auto height.
- **Pills:** steer/queue pills only while running (icon-only steer `Interrupt and send now` with tooltip, queue with label), 44px min-height.
- **Sheet:** 4-column `More actions` dialog behind plus, dim overlay `var(--color-overlay)`, rounded top, max-height 70vh, all secondary capabilities: Attach, Context (SessionResourcesDialog), To (inline responders when @ typed), Collaboration, Schedule, Terminal (Link when in router, else <a>), Mic, Usage (TokenBar/ConversationContextUsage), Commands, Expand, Isolation, Workspace, Close. Sheet is always in DOM but offscreen (position absolute -9999) when closed to keep legacy queries (Select context) working, not a dialog until open.

## What is preserved

All capabilities remain: @ recipient picker (inline responders when typing @), context ring/SessionResourcesDialog, workspace details, Terminal router awareness, voice recording indicators, token usage, slash commands, image attachments with preview, reply quoting, queue/steering with identity fences, status details overlay, appearance tokens, 44pt targets, keyboard focus, data-testid contracts (composer-plus/send/stop/steer/queue/file-input/attach/schedule/commands/terminal).

## Sources and checks

Implementation reuses existing UI layers including mobile-webkit verification. Design is self-contained interactive HTML mockup at `mockups/composer-compact/v001.html` showing A/B/C/A+mic with idle/typing/running/multi-agent/attachments/recording states at 390px and 900px.
