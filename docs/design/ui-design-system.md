## EnMaaS account setup and model visibility

EnMaaS uses Connections labelled controls and quiet sections: account name,
runtime, key and Connect. Discover models automatically; keep manual IDs in
MotionDetails under Advanced settings. Messages uses x-api-key authentication.
Show catalog failure with an explicit hosted-model fallback, retain uncertain
save status, and distinguish saved configuration from successful inference.

Model picker settings reuse HomeDialog and labelled checkbox rows. All models
are shown initially; hidden IDs are account-scoped browser preferences retained
across refresh. New models appear automatically. Existing selections stay bound.
Show all, Hide all and Done retain focus and 44px touch targets. Keep the approved
Chat settings hierarchy; place the utility in the existing model editor.
The [approved reference and validation](approved/enmaas-account/VALIDATION.md)
record Dimitri's explicit implementation approval on 12 November 2026.

## Account-scoped model and thinking choices

Account switching and model refresh reuse `AccountModelPicker`, the approved
`QuickSettingsField`/`QuickSettingsChoices` editors and their existing notice
style. Each account restores its own model/thinking preference; the global
new-chat default stays explicit. Native Claude metadata supplies supported
thinking levels, and failed discovery stays visible with Refresh models as the
retry action. No layout, palette, type, motion or approved-design revision changes.
The existing intercepted `chat-model-settings` fixture covers these interactions
on phone/desktop, both themes and alternate appearance; see
[verification and captures](../features/personal-claude-local.md#model-controls-11-november-2026).

# Mitzo UI design contract

## Shared discussion identity

The existing Agents header trigger displays **Symposium · N agents** for a
canonical shared discussion, including one remaining member after others leave.
It opens the same Agents dialog and preserves its accessible name, focus and
open state. Counts describe membership, including unavailable agents, rather than
running processes. Loading and failed refresh retain the last confirmed count
with a visible qualification. Ordinary single-agent chats keep their bot entry.

Chats rows, the desktop sidebar/tree and preview reuse one quiet metadata marker
with the same count and an unavailable-member count when needed. Identity comes
from the list's canonical membership summary; badges do not fetch transcripts.
Opening the row retains its original discussion destination. Participant-history
search keeps its exact matching history destination and existing return link.
No extra panel, card, composer row, theme or navigation hierarchy is introduced.

This implements Dimitri's explicit 21 November S9 handoff, using the shared
spacing/type/color tokens and existing row/trigger patterns. See
[source evidence and outstanding visual gates](../evidence/symposium-chat-identity-2026-11-21.md).

## Background task receipts

Verified background-task receipts reuse the existing nested tool/activity
transcript disclosure. Show their description and explicit lifecycle label,
retaining inert, bounded, keyboard-scrollable output on failure or observation
loss. Stop is a separate request state; it never implies terminal cancellation.
Current runtimes without exact task-only authority display a disabled control
and explain the limitation. Use shared secondary controls, MotionPresence,
UiIcon, semantic tokens and 44px targets; preserve the composer and approved
activity hierarchy. No replacement task feed or parent-chat Stop fallback is
introduced. See [implementation, evidence and integration limits](../features/background-task-ui.md).

## Shared conversation controls — approved revision 3

Preserve the existing Agents menu and icon-only composer. Status and recipients
share its mounted information line above the composer. Inline @ remains collapsible.
The status line keeps one fixed-height, nonwrapping row. Its left summary opens
the existing Agents dialog; the right recipient action keeps the existing recipient
selection owner. Show agent names when space allows and counts below the shared
480px container breakpoint. The header and status summary register with the same
dialog owner, preserving focus return and the composer draft.

Agents rows retain seat identity and membership order across activity broadcasts.
Keep transient status and metadata on clipped single lines; Details exposes their
full text. Details distinguishes membership from runtime activity and preserves
known profile, account, model and mode when observations disappear. Mark retained
configuration honestly and offer Refresh for unavailable observations. Per-seat
lifecycle actions/results remain slots for the removal/Stop owner. An inspected
seat removed from membership retains read-only Details, without live controls.
Keep typed `membership` (`joined` / `removed`) separate from `membershipLabel`
presentation. Unavailable observations do not remove a joined seat; retained removed
rows keep Details/history and the original recovery result slot without policy or
live preview/profile controls. Display labels never determine control availability.
With multiple participants, the rainbow context wheel opens the shared dialog with
one ordinary recorded-usage row per agent, preserving unavailable/error states and
Refresh. Its number is agent count; percentages belong to individual measured usage.
Use the shared seat palette, HomeDialog, SeatLabel and SessionContextUsage.

Keep recorded dates/times, Copy, Read aloud, Reply and Forward together in the
existing message actions. Reply quotes and forwarding reviews retain exact source
author/time/text. The server captures reply references and canonical public message
selectors. Forward supplies context to reviewed recipients; the unchecked Ask for
a reply choice sends a separately journaled ordinary prompt. Recovery never starts
that follow-up. Agents read when addressed; retain honest existing automatic-reader
policy state and allow explicit removal. Preserve Add agent, preview, Details and
Chat settings. Approved by Dimitri on 16 November 2026 after interactive revision 3;
see the appended Symposium approval in the ledger. Runtime adoption remains separate.

On narrow widths the Symposium composer wraps onto **two rows of icons**. Every
control stays a direct, 44px control: nothing moves into **More composer
actions**. The first row holds the recipient trigger, More, Resources and Agents.
The second row holds context usage, voice and the primary actions, which share
one row. With an extra retained source Stop, context usage ends the first row so
neither row overflows at 280px. Row membership is fixed per state, so typing,
queueing and sending do not move controls. The ordinary (non-Symposium) composer
keeps its approved single-row layout. Approved by Dimitri on 25 November 2026
(ledger revision `two-row-narrow-composer-2026-11-25`).

The inline @ selector remains separate. Expanded recipients use a bounded,
scrollable row across the composer, with wrapping full names and their existing
selection behavior. In Symposium chats, text entry has a viewport-relative height
limit even when expanded, so long drafts do not displace the control rows.
Existing status and Send/Queue owners remain unchanged; the revision-3 control
identities are preserved and no alternate recipient dialog or palette is added.
See [validation and remaining browser/phone gates](../evidence/symposium-responsive-composer-2026-11-21.md).

## Conversation tree navigation

The existing Return to lead chat link resolves the current canonical reporting
assignment from session metadata. Preserve the reviewed linked-context disclosure
and compact `telos-chat-context` row. Unknown, superseded or unavailable assignments
use the existing inline status treatment without a fallback to the retained former
lead. This data/link repair introduces no new layout, token, control or motion pattern.

The Conversations page and desktop conversation sidebar offer a compact **Tree**
view beside the existing filters. Reuse ordinary navigation rows, `MotionDetails`,
`SessionActivityStatus`, `UiIcon` and semantic appearance tokens. Branches disclose
outcome orchestrator → feature lead → slice worker relationships; selecting a named
row opens that chat immediately. Display each chat's recorded agent, engine,
execution location and model without inheriting a parent's settings. Breadcrumbs
link loaded ancestors. Current canonical assignments determine work hierarchy;
retained setup and creation provenance remain distinct from current ownership.
Previous assignments stay visible, and unknown runtime or relationship reads are
labelled. Standalone features and independent chats remain roots. Preserve each
row's actions. A parent outside the loaded
page is labelled explicitly, and pagination retains Load more. A missing or cyclic
relationship must not hide a known chat. Relationship metadata grants no execution
or transcript authority. Preserve chosen chat names, active-chat indication, the
composer, existing filters, pins and action menus.

Requested and mock revision 2 approved for implementation by Dimitri on 13 November
2026 in this implementation conversation.
The existing intercepted `session-library` fixture covers nesting, disclosure and
direct navigation on phone/desktop and both themes/alternate appearance. Record
actual browser execution separately from fixture availability.

## Claude subscription onboarding

Claude uses the existing Connections grouped account rows and labelled form
controls. Account connection and sign-in actions belong on Connections, not in
the ordinary chat account/model picker (Dimitri's explicit direction, 11 November
2026). The approved Chat settings hierarchy stays unchanged.
The private code input uses a password field, disables autocomplete/capitalization,
and clears after submission and authentication loss. Browser sign-in opens only
through an explicit labelled link. Pending, checking, cancelled, interrupted,
failed and host-recovery states retain their original operation and diagnostic.
Check status never starts another login or resubmits a code. Start chat saves an
unsent Local Mac draft and leaves account defaults unchanged.

Fresh Claude setup excludes saved accounts and their previous reconnect failures.
Manage account offers an explicit Remove account confirmation using the shared
Connections action group with the shared `--control-height` touch target. Removal forgets the selected enrollment, preserves
native files and chat history, and returns to fresh setup with a new native
directory. Pending sign-in and unconfirmed cleanup block removal. Lost removal
acknowledgements recover through status; repeated removal is idempotent. Mutations
have a 20-second browser deadline and retain uncertain operation identity. Failed
sign-in disables Start chat while retry and removal remain available when safe.

An explicit Claude status check uses the existing button and status/alert text to
show progress and its result. Connected accounts reuse the native Connections
sign-in inventory; pending setup recovers the original operation. Reads have a
bounded retry state, and logout or navigation suppresses late evidence. No new
container, styling or motion pattern is introduced.

The surface reuses semantic tokens, Connections spacing/type/controls and existing
page motion, without new cards, palette or animation. The intercepted
`claude-account-connect` fixture covers 320px phones and desktop, light/dark,
Mint/System and Teal/Georgia, keyboard completion, 44px controls, narrow bounds,
navigation recovery and lost acknowledgements. See
[implementation evidence and remaining verification](../features/personal-claude-local.md#verification-status).

## Heading, disclosure and icon roles

Collection page titles use `--text-collection-title` on desktop and
`--text-page-title` on phones. Focused pane headings retain the compact
`--text-pane-title` role; Terminal, conversation headers and item navigation
are intentionally more compact than collection pages. Section headings use
`--text-section-title`; collection disclosure labels and list captions use
`--text-section-label`. Keep font, theme and accent preferences effective.

Buttons and native summaries that disclose equivalent collection groups use
`collection-section-toggle`. Pinned and Drafts share label weight/line height,
padding, count alignment, 16px inline icons and the shared control height.
Header actions use the common 20px glyph box in `header-actions.css`, independently
of legacy inline-size requests. Icon size does not determine touch-target size.
Do not add a page-specific scale to repair one instance of a shared role.

This consistency pass was requested and approved by Dimitri on 10 November 2026.
The existing row/disclosure patterns and approved settings layout are preserved.
See [scope, audit and verification](../features/ui-smoothness.md).

## Resizable desktop columns

DesktopShell owns the navigation, conversations and resources column widths.
The shared ResizeDivider supports pointer capture, keyboard arrows, Home/End
and double-click reset. Collapsed/absent panels have no divider. The conversation
preview reuses it with its existing percentage limits. Widths persist as optional
browser preferences; unavailable storage keeps changes in the current tab and
shows one quiet status with a sanitized structured console diagnostic. Window
resizing fits expanded panels around a usable center without overwriting their
saved widths. Resizing never remounts the chat or composer.

Desktop assistant responses fill the available pane inside the shared page
gutter. Tables wrap long summaries on both desktop and phone, retaining their
scroll wrapper for intrinsically wide content. The user explicitly requested
these width changes on 9 November 2026; the existing settings, status, message
actions and mobile navigation designs are preserved. Divider widths, panel
bounds and center budget are structural geometry; surfaces, focus, spacing and
type use the shared semantic tokens. See [scope and validation](../features/desktop-panel-layout.md).

## Native Watch approvals

Watch approval details use native SwiftUI system typography, scrolling, labelled
buttons, toggles and text/secure fields. Full request details precede decisions;
once-only, session and durable conversation scopes retain distinct labels. Questions
support native dictation and original option IDs. Telos source review preserves
host selection/preview receipts and exact-request recovery rather than substituting
a generic Allow button. Busy/expired states and server errors remain explicit.
The existing web appearance and approved-design references are unchanged. See
[coverage and device acceptance](../features/watch-approval-types.md) for the native
SDK checks and the remaining physical-device/visual verification.

## Agent-created ordinary sessions

Owner replacement reuses the same transcript entry and `HomeDialog` review with
the previous-owner link, selected existing-chat link and **Approve & replace owner**.
Its copy explains preserved history/settings and changed current responsibility,
with no command or execution-permission transfer. The historical receipt says
**Owner replaced · execution not started**. Uncertainty keeps Check request and
Recover owner replacement; appearance, layout, focus and draft ownership are unchanged.

Work-bound Telos requests reuse this same originating-chat review. The exact
named work and Feature lead / Slice worker role precede the editable session
settings. `TelosLinkedContext` shows the retained brief, parent goal and explicitly
selected sources/materials in the existing scroll area. Missing or mismatched
review data disables approval. **Approve & create** allocates and assigns the chat;
it starts no model command. **Created & assigned** is a historical creation receipt,
not evidence of current execution or completion. Uncertain assignment retains
**Check request** and **Recover creation** for the original operation. The shared
dialog, transcript row, settings controls, appearance and focus/draft ownership
remain unchanged; there is no separate manual Telos linking journey.

An agent's pending session proposal uses a compact actionable transcript entry
in its originating chat. After a confirmed start, retain a linked transcript event
and a related-chat list entry; do not pin successful historical receipts above the
composer. Pending or unresolved starts remain discoverable through one compact
attention entry in the existing status owner. Review uses the shared `HomeDialog`,
existing account/model, agent and
execution pickers, semantic colors, type/spacing/radius scales and shared controls.
Title, handoff and configuration are editable before **Approve & start**; saving
the configuration as the persistent default is an explicit separate choice. The
original composer and draft remain mounted and approval does not navigate away.

The retained **Handover.md** reuses the shared filename group and `ShareButton`
file-options sheet. Authenticated bytes use browser Download or native Share/Save
to Files; no temporary path or raw native API anchor is used. Visible failures,
busy/retry ownership, focus return and touch geometry remain with that shared
component. Static startup limits appear before approval. Only a certified
pre-allocation refusal unlocks the existing pending review for editing; uncertain
delivery retains Check request. The offline `session-launch-recovery` fixture
covers these states without changing the approved settings hierarchy or tokens.

The existing Run on editor includes a labelled Execution host control using the
shared native select and semantic styles. It lists only server-observed routes
for the selected account and environment. The exact saved host remains visible
when unavailable, and selecting the same environment preserves it. Bound chats
keep the host locked. This adds host review inside the existing field editor;
the approved settings row order, environment cards and header stay intact.

The receipt distinguishes waiting for approval, created, starting, started,
cancelled, failed and unconfirmed states. **Open chat** uses the existing
`UiIcon` arrow geometry with a labelled touch-sized link. The new conversation
shows a named **Started from** link above its handoff and in existing Session
details. No emoji, second settings theme or change to the approved Chat settings
hierarchy is introduced. Uncertain mutations expose a read-only **Check request**
action rather than automatically repeating an approval.

The all-intercept `session-launch` fixture checks the shared review and receipt
on phone and desktop, dark Mint/System and light Teal/Georgia, including larger
text, narrow wrapping, 44px controls, Escape/focus restoration, full Local Mac
target retention and the original draft. These tests start no backend or model;
browser execution and capture evidence must be reported separately from fixture
availability.

## Reusable access grants

The existing Links & access sheet also contains a collapsed Capabilities
disclosure. Reuse its native disclosures and quiet fact rows for configured
helper support and scoped runtime observations. Unsupported, profile-excluded,
skill-restricted, unknown and expired states stay explicit. Route support never
implies execution verification or service permission. Refresh failures retain
earlier evidence. Keep helper names and detailed requirements inside disclosures;
preserve the sheet's navigation, focus, unsent drafts and appearance preferences.
See [scope and validation](../features/session-capability-visibility.md).

Links & access uses the shared compact sheet: observed chat context, recent linked chats,
New chat, Permissions, Connections and session details on request. The chosen
Design A review starts a new linked chat without navigating the originating chat
or retaining completed launch cards above its composer. An existing chat can be
linked or unlinked without changing either chat’s permissions.

Permissions opens pending approvals and reusable grants within the same sheet,
with Back. Grant creation, scope, expiry and revocation remain explicit actions.
Use quiet rows and progressive field editors rather than grouped access cards.
Unknown observations remain unknown; stale or unavailable evidence retains the
last observation while disabling access mutations until revalidation. Session
checkboxes show
the account, mode and workspace being approved. Capability and duration selectors
use semantic tokens, the shared type/spacing/radius scales and control height.
Active grants show their sessions, absolute expiry and a labelled revoke action.
Reuse in adds repository and same-login/account scope choices inside the grant
editor. Google account/resource and Telos item fields use the shared labelled inputs
and selects. The active grant identifies its exact resource and reuse scope. No
new surface, palette, spacing scale or approved-settings layout is introduced.
Authentication changes discard observations; unavailable, expired and uncertain
states require an explicit refresh. The approved Chat settings layout remains
unchanged. The intercepted `session-access` fixture covers keyboard actions,
phone/desktop, both themes, alternate appearance, 44px controls and draft retention.
See [scope and validation evidence](../features/approval-modes-reusable-access.md).

## Native Codex subagents

Keep one collapsed subagent count/status row within the spawning agent's activity.
Expand it to a quiet list of child names and states; inspect a child in the shared
HomeDialog with Back and Close. Use TextBubble and ToolPill for public output and
tool activity. Keep the task and recipient explicit, with Message and Stop in a
reachable footer and independent body scrolling. Preserve parent and sibling
drafts, restore focus to the originating child, and disable controls when live
authority is unavailable. Retain the existing composer, Terminal, context wheel
and Resources. Use semantic tokens, shared motion and 44px controls; the dialog
fills narrow phone widths. The approved mock and protected checks are recorded
in the codex-subagents entry of the approved design ledger.

The full-width phone inspection respects all four safe-area insets. Empty
inspections keep the recovery action, explicit empty-output state and compact
disabled composer together instead of reserving an empty transcript. Retained
output keeps independent scrolling. An unavailable inspection has one clear
status and Retry action; the stage and correlation reference use native Technical
details. Connection and retry errors remain visible inside an open inspection.
These repairs preserve the approved child row, modal navigation, targeted
Message/Stop, drafts, theme/font preferences and authority boundaries.

## Visible agent messages

Peer messages use one shared lightweight transcript-event presentation in mobile
and desktop chat; the existing `AgentMessageCard` component may retain its API.
Show direction and a readable linked chat name. Longer messages use an explicit
excerpt and expandable original text, without generated summaries. Replies keep
an exact-source quote with author/time and navigation to the original message.
If the source is unavailable, retain its reference and show that state explicitly;
never infer a target from the nearest message. Both participants can access the
complete original text, named conversation links,
recorded time, copy action and delivery state. Message/reply IDs remain available
in native details. Queued and uncertain explicitly differ from delivery to the
agent; delivery does not claim that a requested action was applied.

The event reuses the transcript typography, semantic colors, shared spacing,
controls and monospace identifier font. It adds no card shell, separate theme or
composer controls. Receipt changes update the original row. Offline regressions
cover both directions, failures, narrow/desktop layouts, light/dark appearance,
larger text, focus, full text and touch-sized conversation links.

## Session timer dialogs

Timers reuse `HomeDialog`, `UiIcon`, shared primary/secondary/danger controls and
semantic tokens. The list, form and details share one dialog: fixed heading and
footer, a scrolling body, wrapping prompts, labelled inputs with the shared
control height and base text size. Phone presentation uses the same bottom-sheet
surface. Closing restores the existing overflow trigger or desktop clock.

The Chats overflow contains **Timers**. **Schedule prompt** lives inside the
existing `ComposerTools` responsive container: mobile overflow and desktop inline.
All prior icons, status/settings surfaces and draft behavior remain intact.
The [feature record](../features/session-timers.md) contains the placement approval,
offline fixture and outstanding browser/visual verification.

## Combined composer status

Uncertain ordinary message rows use **Message delivery not confirmed**. The
existing status/details surface explains bounded delivery failures and preserves
the original Retry owner and command identity. See [delivery recovery and
validation](../features/command-delivery-recovery.md); this changes no layout,
tokens or approved controls.

Ordinary chats use the approved status row above the existing composer. It has
the shared control height, one-line overflow, semantic status colors and one
details action. Routine autosaving is silent. Queued drafts use the compact inline
tray immediately above the composer; recovery and error actions retain their
existing owners inside the shared HomeDialog. Opening details or reordering drafts
does not dispatch work. Multiple problems aggregate without growing the row. Routine busy
recovery does not replace a running agent's Working label, and actual approvals
and failures remain visible.

A single existing Retry/continuation action remains directly available in that
fixed row; multiple actions remain reachable through Review and details.

This reuses UiIcon, HomeDialog and the existing queued draft
tray. Correction uses the direct, icon-only lightning button beside Queue and Stop;
its accessible name and tooltip identify interrupt or native steering. No second
Send options overflow or visible button label is added. The remaining toolbar icons, keyboard
dispatch rules, message dates/copy/read-aloud controls and approved Chat settings
stay intact. See [the feature and validation record](../features/chat-composer-status.md)
and the `chat-status/above-composer-2026-11-04` ledger entry. The offline fixture
defines phone/desktop, both themes and alternate appearance, fixed geometry,
keyboard/focus, message controls and retained screenshot delivery checks. Local
browser execution is blocked by the host marker; matching CI captures remain
required visual evidence.

## Reviewed native continuation

Retained Responses conversations expose **Continue with Codex** beside the existing
composer on mobile and desktop. The shared `HomeDialog` keeps the source draft
mounted and flushes it before native admission or navigation. Its ordinary account,
execution, agent and repository controls reuse the existing pickers in an isolated
draft context; the approved Chat settings sheet and row order are unchanged.

Review displays the exact bounded historical text, the separate new request,
original and native execution choices, omitted-content counts and retained pending
command count. Context approval and applicable uncertainty/selection acknowledgements
are explicit. After an attempted commit, **Check admission** observes the same
review and command identity without starting another command. The login-cleared
session recovery hint retains this review across reloads; server authorization,
source revisions and native admission remain authoritative. If lineage confirms
that an expired or stale review never claimed a command, **Discard rejected
attempt and review again** atomically retires that review before reopening the
pickers. It preserves the new request and source draft, and requires fresh context
and uncertainty acknowledgements. Claimed or uncertain attempts remain observation
only. [Phone recovery](assets/legacy-native-continuation-preclaim-mobile.png) shows
the shared secondary action after a rejected review is restored across reload.

The continuation dialog keeps its heading and Close action outside the scrolling
form body. Standalone picker controls use the shared control height and base text
size so phone input focus does not zoom the page. A required repository picker
shows loading, unavailable and failed catalog states with a read-only **Retry
repository choices** action; retry never prepares a checkout or sends a command.
Optional repository pickers retain their existing enrollment behavior. Offline
captures show [phone setup](assets/native-continuation-setup-mobile-dark.png),
[large-text phone review](assets/native-continuation-review-mobile-large-light.png)
and [desktop catalog retry](assets/native-continuation-retry-desktop-light.png).
The fixture verifies successful native admission, catalog retry, preserved drafts,
non-overlapping review rows, readable inputs and reachable Close at 320px width.

Pre-runtime conversations with a retained visible transcript can be reviewed even
when they predate the private Responses history store. Review explicitly says that
earlier queued work cannot be counted and earlier commands will not run. Missing
private history always requires the existing uncertainty acknowledgement; it is
never synthesized into a provider checkpoint or queue. An explicitly bound runtime
with missing private history still refuses. Source changes invalidate the review.
The intercepted pre-runtime fixture covers metadata fallback, this warning and
successful simulated ordinary admission. [Phone review](assets/native-continuation-transcript-only-mobile.png)
shows the same shared review surface at larger text.

An OpenAI account alone does not identify a historical Responses conversation.
For pre-runtime metadata, offer continuation only after the server confirms that
no native Codex conversation exists. An existing native row or an unavailable
presence read suppresses the migration banner; server preview and commit rechecks
also exclude existing native conversations. This presentation check grants no
command authority and does not create a runtime binding.

The form uses semantic surface/text/border roles, shared spacing/type/radius tokens,
the shared code font and 44px checkbox rows. The all-intercept
`legacy-native-continuation` fixture renders the actual component at narrow phone
and desktop sizes, dark Mint/System and light Teal/Georgia. It checks bounded
context approval, uncertain receipt observation, source draft preservation,
reachable controls and horizontal overflow without a backend or model call.
Inspected captures: [phone review](assets/legacy-native-continuation-mobile-dark.png)
and [desktop review](assets/legacy-native-continuation-desktop-light.png).

## Sandbox inventory and removal

Sandboxes shows physical workspace totals separately from recorded conversations
and pool spares. Needs ownership review is a native disclosure over quiet grouped
rows; listing a resource does not enable destructive controls. Gateway failure
shows an unknown count rather than zero. Details separates checkpoint/stop,
explicit deletion, and automatic retention consent and date.

`SessionRemovalDialog` is shared by Chats and the session panel. It uses HomeDialog,
shared secondary controls and `home-inline-actions`. The common `home-danger`
modifier takes its foreground/border from the semantic danger token; it introduces
no palette, spacing or typography scale. Archive keeps resources, while deletion
requires a fresh lifecycle review and retains the dialog/chat on failure. Copy
explicitly states that saved history and recovery checkpoints remain.

Coordinated removal adds Stop and review deletion and Keep chat inside the same
action group. Preparation closes the runtime and cancels submitted queued work;
physical deletion remains a separate explicit action. Local workspace retention
is explained before confirmation and never described as reclaimed disk space.
The existing focus, scrolling, semantic controls and authentication scope remain
authoritative. See [coordinated chat removal](../features/session-resource-removal.md)
for verification and outstanding rendered-browser evidence.

Focused component/API/design checks and intercepted browser checks cover mobile
WebKit/Chromium and desktop Chromium, dark Mint/System and light Teal/Georgia,
44px controls, keyboard focus/restoration, narrow wrapping and failure states.
Inspected captures: [mobile removal](assets/sandbox-removal-mobile-dark.png) and
[desktop inventory](assets/sandbox-inventory-desktop-light.png). These use
synthetic fixture inventory and no backend, credentials or model calls. Full-app
build/type/layout acceptance remains CI validation when the local 1 GiB heap is
insufficient. See [sandbox lifecycle](sandbox-lifecycle.md) for operation semantics.

The sandbox ownership review and selected-cleanup dialogs reuse HomeDialog,
access-row-group, sandbox-check, sandbox-actions and existing semantic danger
controls. They add no palette, font or private motion. Ownership review links
saved chats and explains blockers; it exposes no adopt/delete action. Batch
selection appears only for exact currently inventoried managed resources. Every
selected item must pass review; an uncertain result stops the remaining batch,
retains the result list and refreshes inventory. Cancelling requires no mutation.
The all-intercept sandbox-cleanup-review fixture covers 320px WebKit/Chromium
phones and 1280px desktop Chromium, light/dark Teal/Georgia and Mint/System,
wrapping, keyboard focus, 44px confirmation controls, blocked resources and
refreshed physical counts. These fixtures use no backend, credentials or models. Inspected captures: [mobile batch review](assets/sandbox-batch-review-mobile-dark.png) and [desktop ownership review](assets/sandbox-ownership-review-desktop-light.png).

The Connections inventory is the starting point: quiet surfaces, clear type, grouped rows, restrained lavender actions, and detail views that expose context when requested.

## One theme source

The existing Agent field includes the code-owned Default Mitzo choice even with
an empty user Library. Built-in Agent Builder selections retain their namespace
in the control and chat URL. This changes option identity and availability only;
the approved chat-settings rows, shared controls, tokens, keyboard interaction
and motion remain unchanged. Offline picker and prepared-chat regressions cover
both built-ins on Host Mac API and subscription routes without model calls.

Default OpenShell chats use the existing composer status for workspace-specific
agent eligibility. An unsupported saved-context agent is explained before Send
is enabled; choosing Default Mitzo preserves the draft without sending it.
Explicit repository contexts retain their existing admission. Intercepted browser
checks cover both account routes, both themes and mobile/desktop layouts.
Inspected offline captures: [phone](assets/default-openshell-context-mobile-dark.png)
and [desktop](assets/default-openshell-context-desktop-light.png).

The existing Run on cards remain editable for a new draft when another owner has
retained delivery recovery or a previous conversation's running flag is present.
Only this draft's submitted command or prepared repository freezes its execution
choices. Editing never changes or retries a retained command; the outbox retains
its dispatch and recovery fences. Mobile and desktop share the ownership rule.
This changes editing eligibility only, preserving the approved sheet, controls,
tokens and motion. Existing chat-view and intercepted picker fixtures exercise
both environments and retain the original command without provider calls.

`frontend/src/styles/tokens.css` owns every app palette literal and font stack. It loads before component styles in the production and fixture entry points. Components use semantic variables in CSS and React inline styles. The old `--accent`, `--ui-font`, `--text`, `--bg`, and `--workspace-*` names are aliases to that same source; never give them a second palette.

- Actions and selection: `--color-accent`, with `--color-on-accent` for filled controls. Accent panels derive from the accent and background using `color-mix`.
- Surfaces and text: `--color-bg`, `--color-surface`, `--color-panel`, `--color-text`, `--color-muted`, `--color-border`.
- Meaningful states: `--color-success`, `--color-warning`, `--color-danger`, `--color-info`. Changing the action accent must not change the meaning of warnings or failures.
- Fonts: `--font-ui` and `--font-mono`. Form controls inherit the app font; source/code uses the code font.
- Rhythm: use the type/spacing scales, `--page-gutter`, `--control-height`, and radius tokens. Mobile controls have at least 44px touch targets.
- Light theme overrides the semantic values in this same file. Use paired foreground/background roles for contrast in both themes.

Stable agent identity colors use `--seat-color-*` in the same file. Persisted provider configuration is data, not a style declaration: the configuration adapter resolves the default identity color to the literal required by its existing API. Native status bars and browser theme metadata read the current background token rather than carrying their own copies.

Route loading keeps shared Home controls and dialogs in the application entry stylesheet. Component styles load with their route; their control heights must use `--control-height` independently of global CSS ordering. Static markup browser fixtures include the styles owned by the components they represent. Offline regression captures show [shared Updates controls](assets/startup-shared-controls-mobile-light.png) and [profile controls loaded with the chat route](assets/startup-profile-controls-mobile-dark.png).

If a route download fails, the existing error boundary explains the connection failure. Its Try Again control reloads the current document to clear rejected module promises; ordinary rendering errors retain the existing component reset. The offline route-recovery test blocks the Login chunk, restores connectivity and verifies sign-in after retry on all three browser projects.

Dynamic route JavaScript uses direct imports rather than Vite modulepreload links: WebKit can retain a failed modulepreload across reloads. Initial HTML preloads and route CSS loading remain enabled, and the likely landing route still starts alongside authentication. Recovery acceptance must use the production Vite bundle because an esbuild fixture does not reproduce this preload behavior.

## Appearance preferences

The existing adviser-account dialog reuses its shared secondary buttons and action
row for **Retry connection** when a retained ChatGPT grant needs attention. Recovery
is separate from **Sign in again** and does not open a browser or send terminal input.
The terminal offline fixture covers keyboard activation, mobile/desktop layouts,
dark/light themes and alternate accent/font preferences for this recovery state.

Settings exposes eight curated accents and seven locally available UI font stacks. Preset values live in the same token file, including the light/dark accent shades. The preference hook stores validated preset IDs in local storage and applies root data attributes immediately; startup restores them before React renders. The UI says these choices are saved on the current device. Code remains monospace, and Reset appearance restores System theme, Lavender accent and System font. Browser tests verify every accent pair meets 4.5:1 contrast for filled controls and that selections survive route changes and reloads.

## Mobile composition

`MobileShell` owns the full wordmark, its position and size, the safe area, and the bounded content viewport on collection routes. Individual collection pages never add another mobile logo. Conversation and item detail routes keep their focused back/navigation and keyboard layout.

Use `WorkspacePageHeading` for title, a short description, optional count and page actions. Titles describe the destination using the navigation vocabulary: Work, Inbox, Chats, Connections. Avoid competing product/internal names in the same heading. Describe the next useful action in direct language.

Use grouped bordered rows and quiet surfaces for lists. Put the most useful title first, concise context below, and secondary metadata last. Long technical names must wrap or be clamped in the list and remain available in the full detail. Destructive actions need visible labelled controls; Proposals opens its full content before reviewing it in a chat. Return to the filtered list without losing the query.

## Drafts and updates

Chats keeps search and status filters inside the conversation list's scrolling
area on phones and desktop. The page heading and desktop preview keep their
existing owners. Recency advances on a new user message, completion, or entering
an attention state; tool output, repeated status snapshots, history refreshes and
done-to-idle aging only update metadata. Promotions batch for 600ms with at least
2.5 seconds between batches. Scrolling, held pointers/touches, keyboard focus,
editing, swipe actions, search and open menus/dialogs defer moves. Browsing resumes
after a one-second idle interval; pending meaningful events survive later status
changes. New rows enter chronologically, including older pages; insertions during
browsing wait below existing rows until the pending batch is released.

Shared `MotionList` preserves keyed row identity, focus and the first visible
conversation while animating position changes through the standard 200ms motion
token. Swipe transforms remain on the inner row. Initial rendering and ordinary
metadata updates do not replay motion; interruption, unmount and Reduce Motion
cancel owned animations. Existing search, filter, row and preview styles and
shared tokens remain authoritative. Focused unit and intercepted session-library
browser regressions cover ordering, browsing, scrolling and motion. Rendered
validation requires the permitted macOS browser host; CI retains browser captures.

Chat load errors distinguish an initial request from a refresh of a previously loaded
list. A failed refresh retains its rows beside the existing error and Retry control,
including in Today's recent sessions. Routine draft writes remain silent in the
approved combined composer status row. Keep that row mounted and stable through
revision checks and background writes, including screenshot attachments. Failed
writes remain explicit alerts. These changes reuse existing list/error and
composer status styles.

Isolated actual SessionList and ChatInput renders were checked offline in mobile
WebKit at 320px and desktop Chromium at 1280px, dark/light themes and Mint/Georgia,
with retry, empty/saved/cleared states and retained composer focus. Captures show
[mobile refresh](assets/chat-refresh-mobile-dark.png),
[desktop refresh](assets/chat-refresh-desktop-light.png),
[mobile draft save](assets/chat-save-mobile-light.png) and
[desktop draft save](assets/chat-save-desktop-dark.png).
These focused renders omit the application shell; full-app offline fixtures cover
the corresponding routes and run in CI when host pressure prevents a broad build.

Chats shows Drafts as a counted collapsible list section alongside Pinned and Recent, using the same row hierarchy and separators. It has no standalone promotional card or generic explanatory subtitle. Expand to the latest drafts and retain an All drafts destination for the complete collection. The section disappears when the last draft is removed. The dedicated collection uses `WorkspacePageHeading`, `MobileShell`/`DesktopShell`, shared iconography and token-based quiet records. Each record leads with the message, shows the saved account/model/thinking context, and exposes a labelled discard action through `HomeDialog`. Draft text wraps or clamps in the list and remains editable in the ordinary composer. Save failures stay visible. New chat always starts fresh; switching drafts must never copy one draft's content or settings into another.

Empty messages with a repository preparation retain their exact receipt. Legacy preparations keep their account/model binding. New server-qualified READY preparations keep account and environment locked while allowing a supported first-message model before reservation; original source and preparation model stay recorded and the first reservation freezes the effective command. Discard confirms and releases unused preparations before removing the local draft; unavailable or uncertain cleanup keeps the draft and reports the error. Pending attachment imports remain fenced to their originating composer. Clearing an ordinary draft leaves an editable blank composer whose URL can be reloaded.

Settings owns the Updates destination and its availability summary. The dedicated update panel uses the shared surface, accent action and secondary controls; commit/build metadata remains secondary. Review update opens the existing configured prompt for user review. Loading, unavailable configuration and failed checks must remain distinct from an up-to-date release. Both pages inherit theme, accent, font, shell scrolling and navigation motion; neither defines another palette or wordmark.

Offline acceptance captures show [Chats with its Drafts shortcut](assets/chat-library-chats-drafts-mobile-dark.png), [saved drafts on a narrow phone](assets/chat-library-drafts-mobile-dark.png), [the light desktop collection](assets/chat-library-drafts-desktop-light.png), [mobile Updates](assets/chat-library-updates-mobile-light.png) and [desktop Updates](assets/chat-library-updates-desktop-dark.png). The all-intercept fixture checks 320px mobile and 1280px desktop, light/dark themes, Mint/Georgia and Teal/System, larger text, final-item scrolling, keyboard focus, modal dismissal and confirmation, missing account/model selections and loading/error/update states. The fixture starts no server, provider or model. Discard confirmation returns focus to the next draft or New chat.

## Icons

Use `UiIcon` for application controls, navigation, resources and status indicators. It renders decorative SVGs with a shared 24-unit viewbox, rounded 1.7-unit strokes and `currentColor`; use 16px in dense controls, 20px in navigation and 24px in empty states. These dimensions describe icon geometry, not a competing spacing scale. Keep touch targets at `--control-height` even when their visible icon is smaller. Filled stars distinguish pinned items; other icons use outlines. Busy icons respect reduced motion.

Internal destinations use `forward`/`back` chevrons; external destinations use `external`. Resource types use file, image, terminal, layers and connections shapes. `lib/status-icons.ts` owns task, outcome, session and progress mappings; retain visible status text or an accessible control label. Scope badges use Workspace, Personal and Built-in text. Never use emoji or font glyphs for UI controls: appearance fonts and platform emoji rendering must not change their meaning or weight. Brand assets, prose, keyboard shortcuts, user content and data visualizations retain their own rendering.

Decorative SVGs do not carry an accessible name or state. Name icon-only buttons, use `aria-pressed` for context selection and `aria-expanded` for disclosures, and expose nontext status indicators through a labelled wrapper (`role="img"`) or status text. Pinning must not hide an outcome's status from assistive technology.

The [approved before-and-after comparison](assets/icons-before-after.png) shows the icon treatments in reconstructed app snippets. Offline screenshots of the implemented app cover [dark Settings](assets/icons-settings-dark.png), [light Settings with Georgia](assets/icons-settings-light.png), [320px touch task controls](assets/icons-taskboard-mobile.png), [desktop task states](assets/icons-taskboard-desktop.png) and [light Connections](assets/icons-connections-light.png). Touch task actions wrap below the title and remain visible; keyboard focus also reveals actions on desktop. Header action groups wrap within the available width.

The bottom navigation shares its height token with the conversation composer and session tray. The shell owns the safe areas once. Inner lists scroll within the remaining viewport and keep their final item above navigation.

## Document editor controls

`DocumentEditor` owns the shared editing toolbar in Files and Knowledge. Group
Source/Preview/Split view selection separately from Standard/Vim editing keys and
relative line numbers. Place Undo/Redo and the six Markdown formatting actions in
a quiet icon row, with accessible button names and descriptions available on hover
and keyboard focus. Fullscreen retains its labelled action and the existing save
flow. Knowledge's general button styles must not override this shared pattern.

Keep the source editor, selection, draft, history and preferences mounted when
switching views. Compact desktop chrome uses the common control geometry; touch
controls retain at least `--control-height`, with wrapping or an independently
scrollable toolbar that keeps each control reachable. Visible Vim mode is status
text, distinct from the preference that enables Vim.

File-header actions use quiet secondary controls and a restrained accent for Edit
or Save. Discard remains a visibly labelled destructive action; Done remains
neutral. Save, loading, error and conflict states retain the existing behavior.
Colors, fonts, spacing, focus, radii and motion come from the shared token source.
Viewing keeps Back, a compact filename/branch column and file actions in one row.
Files uses the shared shell's branding: the full mobile masthead and the normal
desktop navigation wordmark. Its document toolbar has no separate M/home button.
Long names truncate visually while retaining their full text and title. On phones,
Read uses its named icon without a visible label; Edit stays labelled. Preserve
44px targets and let explicit editing actions wrap when required. The shell owns
the mobile safe area once. See [compact display validation](compact-display-validation.md)
for the preview and current verification limits.

## Saved document revisions

Saved Telos Markdown and HTML documents reuse the Files header, `DocumentEditor`,
draft status and conflict controls. Edit opens the existing editor; **Save new
revision** appends a revision and opens its pinned URL. Previous links retain their
original bytes. The revision status explains saving, and output provenance labels
human changes as Edited by user. Unsupported formats stay read-only. Existing
semantic tokens, focus, large-text wrapping, mobile touch targets, theme/font
preferences and shared toolbar motion remain effective; no new styling is added.

The all-intercept `telos-document-editing` fixture renders the actual page at
320px mobile WebKit/Chromium and 1280px desktop Chromium in dark Mint/System and
light Teal/Georgia. It checks keyboard focus, larger text, failure/reload recovery,
both conflict choices, new-revision navigation and sharing the saved bytes. Six
scenarios and two browser startup checks pass, alongside 155 focused unit/route
regressions, 107 design checks, frontend type checking and focused lint. The full
`test:ui` build exceeded the required local 1 GiB heap; full application build and
suite acceptance remain CI checks. The fixture isolates Files from the shell and
uses no backend, credentials or model. No staging or production activation occurs.

Inspected captures: [mobile dark editing](assets/telos-document-mobile-dark.png),
[mobile light editing](assets/telos-document-mobile-light.png),
[desktop light editing](assets/telos-document-desktop-light.png) and
[saved desktop revision](assets/telos-document-saved-desktop.png).

## Interactive HTML previews

Standalone HTML file links in assistant paragraphs use the shared `HtmlPreviewCard`
and open inline automatically. The header uses semantic surface/border/accent roles,
shared type/spacing/radius tokens, `UiIcon`, and 44px controls. Artifact content keeps
its own design on the existing neutral preview canvas. The bounded frame height is
structural viewport geometry; Open leads to the existing full Files viewer.

The disclosure uses `useMotionPresence` with retained DOM, so collapsing removes
input and accessibility access immediately while preserving the same iframe and
its local selections. A new file/session identity starts a fresh preview. Loading
uses a status announcement, failed reads expose an alert and Retry preview, and an
empty HTML file remains a valid blank document. Network, form submission and parent
access restrictions remain those of `HtmlPreview`.

The offline `html-mockup` fixture renders actual assistant Markdown and checks
inline loading, native keyboard/form interaction, variants, retained state,
read failure/retry, empty files, session-scoped reads and sandbox isolation on
320px mobile and desktop with dark/light Mint/Georgia appearance and larger text.
It intercepts every request and starts no backend or model.
Messages containing these previews bypass prose truncation so its fade and Show
more overlay cannot cover interactive content. Captures show the
[320px mobile dark preview](assets/html-mockup-mobile-dark.png) and
[desktop light preview](assets/html-mockup-desktop-light.png), both with Mint/Georgia
and larger host text. These isolated transcript checks omit the application shell;
full-app build/browser acceptance remains in CI when local memory pressure prevents
the broad suite. The sandbox blocks native form submission in Chromium before a
submit handler can run; simulated forms use button click handlers and local validation.
The capability guidance reaches ordinary owned Codex and Responses/Gemini routes
at their provider configuration boundary as well as the older shared chat prompt.
Frozen command/profile payloads stay unchanged. These boundaries have offline
mock-provider regressions, and their reviewed source fingerprints include the
shared capability contract.

The preview is an HTTP document at `/api/html-preview`, with a distinct restrictive
response CSP and `sandbox allow-scripts` in both header and frame. A `srcdoc`
document inherits the application's `script-src 'self'` policy, so its own meta
policy cannot enable prototype scripts. The application policy stays unchanged;
only the empty preview shell permits inline artifact scripts. The parent transfers
the already-authorized document once after load. The shell validates the sender
and message shape, removes its listener, then renders; it exposes no host command
bridge. Neither artifact content nor authentication tokens enter the frame URL.

`frame-ancestors` permits the app itself and exact configured CORS parent origins,
including Capacitor. The shell carries no user data and needs no bearer token;
the original file read retains its session/auth checks. Browser fixtures invoke
the same security middleware as the deployed app and exercise web and cross-origin
embedding. Both script elements and inline event handlers run inside the preview;
the host rejects inline handlers and preview network/parent access stays blocked.
Before delivering scripts, the client also installs a narrowing parent `frame-src`
policy for self and the configured application server. This closes frame-navigation
exfiltration in native webviews which lack the web host's response policy. The
build-constant policy remains installed because removing a CSP meta element does
not revoke it. Offline tests start the cross-origin parent with permissive frame
navigation, then verify the component blocks an attempted external navigation.

### Managing multiple mockups

**More → Mockups** opens a protected collection route with the existing chat list
and history search. Choose a chat before reading its saved messages; viewing never
attaches a provider or starts a turn. The route reuses `MockupCollection` and the
original session-scoped file reads. Search survives returning to the picker, late
history reads are fenced to their selected chat, and failed/malformed history has
an explicit retry state. MobileShell owns the mobile masthead and navigation;
More stays selected in both navigation layouts. PageRoute supplies DesktopShell.
The offline navigation fixture covers actual shells and pages at 320px/1280px in
both themes with Mint/Georgia, history failure/retry and working preview actions,
using intercepted requests only. Captures show the
[mobile chat picker](assets/mockup-navigation-mobile-dark.png) and
[desktop chat picker](assets/mockup-navigation-desktop-light.png).

Resources includes a per-chat **Mockups** collection. It reads finished assistant
Markdown file links from the available conversation history; discovery is a
reference, not proof of file creation or durable publication. Versioned paths
`mockups/<slug>/v001.html`, `v002.html`, etc. group by their full directory, with
numeric newest revision first. Unversioned HTML links remain separate entries.
The authoring skill creates the next unused revision instead of overwriting a
previous version. Distinct designs use distinct slugs.

The collection searches names/paths, shows eight designs per page and opens only
the selected preview. Returning preserves the search/page and restores focus.
Changing revisions creates fresh preview state; unavailable sources retain the
existing alert/retry behavior. Switching chats clears collection selection and
never carries file authority between sessions. The list uses existing resource
rows, semantic tokens, UiIcon, HomeDialog and HtmlPreviewCard; its five tabs wrap
on narrow screens. Files still depend on the original workspace being available.

Offline acceptance uses forty designs with three revisions each, no backend or
models, in light/dark themes on 320px mobile WebKit/Chromium and desktop Chromium.
It verifies bounded lists, lazy preview reads, search/paging, numeric revision
selection, working local interactions, unavailable versions, back/focus, Escape,
empty search/collection, readable tabs and session isolation. Captures show
[mobile collection](assets/mockup-collection-mobile-dark.png) and
[desktop collection](assets/mockup-collection-desktop-light.png).

## Token usage

The existing usage details include **Inspect context**, which opens `HomeDialog`
with the native snapshot contract. The ring, its recorded counters and composer
placement retain their existing owners. Per-agent inspection remains scoped to
that agent; the legacy recorded-usage endpoint is not a snapshot substitute.
Use quiet definition rows, semantic tokens and `MotionPresence` disclosures for
categories, source contributions and explicit full-detail consent. Show exact
numeric token values, observation time, accounting basis and freshness. Unknown
occupancy/capacity never becomes zero or a percentage. Contributions are not added
to occupancy, and opaque references do not open sources.

Opening reads saved evidence only. Summary refresh is explicit; full detail has
a separate unchecked consent for token-count API/network overhead and possible
charges. Close, chat change and authentication changes retire reads. There is no
automatic retry or polling. See [implementation checks and visual verification
limits](../evidence/context-snapshot-inspector.md).

The conversation token popover groups latest context/request capacity separately
from cumulative usage, with short explanatory notes. Native request totals and
session input-context observations retain their distinct labels. Runtime-reported
capacity is the effective context limit; unknown/stale capacity remains unknown.
The native `details` disclosure explains repeated input, cache reuse, compaction
and optimization without turning cumulative tokens into a cost estimate. It uses
shared type/spacing/radius/color tokens, a `--control-height` summary target and
visible keyboard focus. The existing `MotionPresence` and Escape behavior remain.
Popover width is bounded by the composer's toolbar and the page
gutters, including desktop layouts with both sidebars expanded. Its 70dvh maximum height is
structural viewport geometry; internal scrolling keeps expanded explanations and
reporting details reachable on short phones and with larger text.

Offline acceptance screenshots show [the separated usage figures on a narrow
phone](assets/token-usage-mobile-dark.png) and [expanded help with larger text,
Teal accent and Georgia font](assets/token-help-mobile-light.png). The offline
fixture covers keyboard disclosure, Escape, touch targets, scrolling and empty
usage on mobile WebKit and mobile/desktop Chromium. An 800px desktop regression
case verifies the collapsed and expanded popover stays inside the center panel
and composer, with both sidebars open. The [narrow desktop acceptance
capture](assets/token-usage-narrow-desktop.png) records that layout.

## Motion

The [shared motion contract](frontend-motion.md) applies to mobile and desktop.
`tokens.css` owns the 150ms feedback/menu and 200ms page/sheet/disclosure roles,
their easing, and the small popover/sheet travel distances. `MobileShell` supplies
navigation motion automatically. Reuse `MotionPresence` and `useMotionPresence`
for surfaces, preserving drafts, focus, and subscriptions. Streaming content does
not replay transitions. Reduce Motion disables animation and press scaling.
`npm run test:design` also rejects literal timings/easing, broad transitions, and
direct Web Animations calls outside the shared helper.

## Ordinary conversation runtime selection

Ordinary conversations use one compact top summary and one settings dropdown on
mobile and desktop. `WorkspaceControls` owns the compact opaque popover and the always-visible
Access action. Conversation context stays at the left; a content-sized Settings
button stays beside Access. The title leads, with agent, account, model, thinking
and execution location secondary; full settings remain in the trigger’s accessible name.
The composer contains the message and its existing toolbar, with no repeated picker.
The dropdown starts closed for each conversation, independent of previous open
preferences or attention states. Outside pointer interaction closes it without
preventing that interaction or taking focus. Escape, Close and Done restore focus
to the summary; only Done reviews the current execution intent.

`AgentSettingsFields` retains one mounted set of Agent, Account, Model/Thinking
and Run on controls immediately inside the top popover. Secondary mode, voice, web search,
collaboration and profile-draft controls live under **More settings**. Existing
account confirmation, runtime binding and preparation locks still apply.
The dropdown scrolls within the available space above the composer on phones.
The shared fields, motion presence, UiIcon, semantic colors, spacing/type/radius
scales and 44px control targets remain in use. New phone sessions and restored
drafts do not request keyboard focus on mount. While the software keyboard is visible, mobile navigation yields its height to
the conversation and composer. Native keyboard events or the browser visual
viewport determine that state; ordinary focus, browser chrome and pinch zoom
must not toggle navigation or shift the composer.

Workspace remains for conversation details and operational controls. OpenShell is
the default; Local Mac is deliberate. Resolve only pristine unselected target
intent from trusted inventory, and preserve stale/unavailable account, model,
thinking and target choices with a useful reason. Runs with describes the derived
software rather than adding another runtime control. An unbound retained
account whose exact reference is missing or changed displays a disabled confirmation
option in the existing Account select. Selecting the real catalogue account
explicitly confirms its current tuple in one step, retaining model, thinking and
draft content. Opening the control, changing other settings or reviewing execution
choices never confirms billing; bound accounts stay locked.

Bound ordinary Codex, Responses, Claude and Gemini conversations lock account, exact profile identity and execution target. Supported Codex/Responses/Claude scope enables model/thinking edits for future commands, normal guarded follow-ups and the native queue. Gemini shows its original-model/thinking constraint and retains changed intent with explicit refusal; it does not promise unsupported future settings. Each queued
request keeps its original settings snapshot. Consumed receipt settings are labelled Last submitted command, distinct from the future picker selection. Unsupported mode/context/web helpers
remain independently disabled. Metadata loading/failure never enables legacy
fallback; Retry preserves the conversation and draft.

Unconfirmed Local/OpenShell sends reuse the composer's existing status row with
one short failure message and one **Retry** action. The action asks the owning outbox
to check the frozen original request; it does not rebuild or automatically replay
edited draft content. Retry stays disabled while disconnected. No diagnostic panel,
repeated payload, account/model summary or duplicate delivery row is shown.
Unassigned optimistic progress stops on uncertainty; real conversation progress
keeps its owner and the edited draft remains intact.
Retained delivery belongs to its originating draft or conversation. New chat, a
different saved draft and a prepared conversation get independent first-send
controls and commands; an older uncertain attempt
cannot disable their Send button or substitute its payload. Opening the original
draft selects its exact recovery request without dispatching it. Only deliberately
submitted or explicitly retried entries enter the serial delivery queue.
Authentication loss retains queued first sends for manual recovery without replay.
Inspected current application captures: [phone initial send](assets/local-initial-send-mobile-dark.png)
and [desktop initial send](assets/local-initial-send-desktop-light.png). Traffic is
intercepted; these verify composer state and HTTP delivery, not a model response.

`ChatStatusMessage` shares this optional action pattern with `ChatInput`, using the
existing `home-secondary` control, semantic colors, shared spacing and 44px touch
target. All-intercept real application/shell checks cover all four local account
types, HTTP 409 and transport loss, exact keyboard recovery, 320px phones and
1280px desktop, dark Mint/System and light Teal/Georgia. Inspected captures show
[mobile retry](assets/local-command-recovery-mobile-dark.png) and
[desktop retry](assets/local-command-recovery-desktop-light.png).

New session elsewhere creates a separately owned blank draft with copied intent
and no inherited repository preparation. The explicit retained-intent flag keeps
that blank draft recoverable without changing ordinary empty-draft behavior. Its
separate preparation creates a separate checkout. The original conversation,
provider history, branch and pending work remain under their existing owners.
Unavailable cold custody is a visible server reason, not a replacement environment.

Repository preparation cards share the chat column's available flex space with
the non-shrinking composer. Long branch/details/actions scroll inside the existing
card instead of pushing attachments and the message field beneath navigation.
The Workspace disclosure observes that card's geometry; no fixed viewport-height
cap or reset of settings, focus or draft is required.

The existing motion boundaries, drafts and focus remain mounted. Expanded settings
must scroll at 390 × 844 and with larger text while shell navigation stays reachable.
Hosted all-intercept fixtures cover Local/OpenShell start, future thinking, guarded
queue snapshots and new-session intent. Source tests are offline; rendered hosted
CI evidence and live provider qualification remain separate. The approved source
archive is Telos artifact `3985777d901aa39cef7765f75b1277d6`, revision 1; its mock
catalogues illustrate layout and do not establish live route availability. See the
[completion checklist](session-runtime-continuity-checklist.md).

## Authentication recovery

The native splash yields to the rendered authentication status without waiting for a network response. A stalled check has a five-second deadline and reaches the existing token-styled unavailable alert and Retry action. Mobile shell navigation remains reachable. Retry starts a fresh check without clearing a valid login or requiring another tab; only an actual authentication denial redirects to Login with the original destination. Offline fixtures cover startup, tab changes, light/dark appearance and retry on mobile WebKit and mobile/desktop Chromium.

Transient failures also retry automatically with three bounded backoff attempts.
Returning to the native foreground, restoring network connectivity or making the
document visible restarts unavailable authentication without requiring a manual
Retry. Hidden apps do not send recovery attempts; duplicate wake signals are
coalesced. Verified routes remain visible, and denied authorization still goes
directly to Login. Recovery reuses the same status, alert and shared button styles.

## Verification

The token unit test scans production frontend source and rejects palette literals (including named CSS colors and RGB/HSL), CSS font-family/font shorthands and literal React fontFamily stacks outside the token file. It also rejects literal overrides of shared tokens, including spacing, type, radius and shell dimensions, in component CSS, embedded CSS strings/templates and literal inline custom properties. Font checks inspect the complete family value, including the family portion of shorthand declarations, rather than accepting any value starting with a variable. Existing scoped legacy color/text aliases and token-based color mixes remain valid when their inputs resolve to registered color tokens; spacing and font tokens are not color inputs. Shared scales, font roles and canonical color definitions cannot be reassigned by a page, even through another variable. Font-family references must resolve to registered shared font roles. Inline font checks inspect static expression branches, concatenation and template interpolation; preference IDs remain data. Only the canonical token-file path is exempt, so a feature cannot introduce a second palette by naming its stylesheet tokens.css. Synthetic preview data is excluded because it represents API payloads rather than app styling.

`npm run test:ui` builds the real app and runs `playwright.offline.config.ts`. The fixture router serves assets and responses entirely in the browser test process, denies mutations and external requests, and closes WebSockets. It starts no preview, backend, provider or model. It checks WebKit and mobile/desktop Chromium, narrow widths, shared wordmark geometry, accent and font substitution, light/dark surfaces, full proposal review and reachable collection endings. Existing browser regression suites remain separate.

## How subsequent sessions preserve the standard

Root `AGENTS.md` and `CLAUDE.md` require this contract before UI work. `frontend/AGENTS.md` carries the scoped implementation checklist, and `.cursor/rules/ui-design-system.mdc` is always applied in Cursor. Keep these entry points short; this document remains the detailed source of design decisions. Instructions travel with the accepted repository revision. An older checkout must incorporate the accepted instruction changes through its normal branch workflow; a rule in a new revision cannot retroactively update every existing session.

Before adding a page or control, find the nearest existing pattern. Reuse `MobileShell`/`DesktopShell`, `WorkspacePageHeading`, `UiIcon`, `EmptyState` and appropriate existing controls. Extend a shared component/style when the same pattern is needed again. A feature's business logic belongs to its feature; its visual language belongs to the shared system.

Use scale tokens for new or changed spacing, type and radii, even where older styles contain literal measurements. Do not establish another spacing scale in a page. Structural geometry such as borders, icon viewboxes and viewport calculations can require literal dimensions; explain intentional exceptions affecting rhythm in the PR. Adding a genuinely missing token or shared pattern means updating the common source, relevant tests and this contract together. Routine choices within the contract do not require another user approval.

For example, a new collection page should use the common heading and scale:

```tsx
<WorkspacePageHeading title="Reports" description="Review your recent reports." />
```

```css
.reports-list {
  gap: var(--space-3);
  padding: var(--space-4);
  border-radius: var(--radius-panel);
  color: var(--color-text);
  background: var(--color-surface);
  font-family: var(--font-ui);
  font-size: var(--text-base);
}
```

### UI acceptance evidence

The Today workspace shares `HomeDialog` for native modal focus, scroll locking and focus restoration; pin actions and nickname settings use the same quiet secondary controls and labelled search fields from `home.css`. The home, quote and nickname patterns use the canonical type/spacing/radius scales, `--control-height` and `--page-gutter`. The native dialog retains `margin: auto` against the global reset. Dialog and reading-column maximum widths, responsive viewport breakpoints, line clamps and focus-outline geometry are structural measurements; their spacing and typography remain token driven. Briefing details reuse the common heading, Markdown source/link renderer and account/model picker, with a compact captured-report label and expandable supporting sections. Conversation briefing source rows wrap long nicknames with canonical gaps/gutters and quiet 44px actions; source rows and retry alerts each own their gutter, so nested errors never double the inset. All collection routes retain the shell-owned wordmark and navigation.

Every PR changing rendered UI records the shared components/tokens reused, intentional exceptions and validation results in the PR template's UI design section. Inspect changed screens on narrow mobile (including 320px) and desktop, light and dark themes, and representative alternate accents/fonts. Check loading, empty, error and populated states; long content and larger text; keyboard focus and accessible names; 44px touch targets; final-item scrolling and keyboard/safe-area behaviour when relevant. Provide screenshots or a specific visual inspection record. Update the offline browser fixtures to cover new routes and interactions rather than relying on the existing route list to test a new page automatically.

Ordinary mobile and desktop conversations share `ChatArea` and its `AgentActivity`
disclosure. They do not render an Outputs panel in the transcript or fetch
output/contributor state automatically. The explicit Collaborate action in
Workspace opens selected work in the shared `HomeDialog`; closing it stops reads
and returns focus to the trigger. Its host lives above responsive screens so a
viewport change does not discard the requested work view. Changing conversation
closes it. The dialog owns its gutter once; staged account/model fields occupy
the full form width instead of inheriting compact inline-chat geometry.
Nested `HomeDialog` cancellation remains in the top form, including while its
submission guard refuses dismissal. Shared scroll-lock owners restore the original
body overflow only after the last dialog closes, including simultaneous navigation
unmounts; closing one dialog cannot unlock another active dialog.

The work view reuses `OutputContributorPanel`, ordinary `AccountModelPicker`,
optional Library guidance, existing source/delivery/retry/Stop APIs and their
eligibility reasons. It does not enroll accounts, convert the parent chat or
establish the full standard runtime picker/owned-driver cutover. Existing native
conversations retain their separate history and controls. Offline checks cover
mobile/desktop layouts, light/dark and alternate appearance, lazy reads, empty
and failed work, nested dialogs, restored focus and the quiet parent transcript.

Run `npm run test:design` for the static contract. CI runs it in a named step as well as the full suite. Run `npm run test:ui` for rendered changes, with additional component/behaviour checks appropriate to the feature. Document inapplicable checks rather than silently omitting them. Reviewers evaluate design consistency alongside correctness.

The static guard catches defined source patterns; it is not a complete CSS/JavaScript analyser. It protects token ownership but does not yet ban every raw margin/padding value or prove visual quality. Spacing/layout consistency also relies on shared component reuse and review evidence. Browser checks verify specific geometry and behaviour; they are not pixel screenshot baselines. New styling mechanisms need corresponding guard coverage. Do not weaken tests or expand fixture exemptions to bypass the contract.

## Inbox collection pattern

Adviser subscription management reuses `HomeDialog` for focus, dismissal and scroll containment, and its shared secondary controls. It stays behind the existing account/model/thinking picker. Account rows and labelled fields use semantic colors, spacing/radius scales and `--control-height`; no separate palette, font or page masthead is introduced. The sign-in action explicitly identifies the Mac where the system browser opens. Offline tests cover collapsed controls, deliberate sign-in, supported thinking selection, reachable dialog actions and unchanged terminal input on phone and desktop in dark and light themes with alternate appearance preferences.

Inbox reuses the shared collection rows, full-content inspector, heading, icons and notification request controls. Its named views are Needs you, Briefings, Proposals, All and Archive. Source, Type, Status and Date are secondary refinements, with removable active filters. Technical provenance appears in expanded details. Search crosses named views; pagination and list/detail return preserve the query. The navigation badge counts unresolved actionable requests, not unread files. Archive is recoverable and remains separate from reading and resolution.

Inbox keeps a reading surface of at least three shared control heights on phones. If the heading and refinements exceed the available vertical space, the collection itself can scroll while its list remains usable. Check short native viewports and large text with body scrolling locked.

## Earlier messages in a paged transcript

Opening a chat installs only the newest screenful of its history. While older
history remains on the server, `EarlierMessages` is the first transcript entry:
a full-width, unboxed divider row (the compaction-marker pattern, not a card)
with a `UiIcon`, accent text and a `--control-height` target. Reaching it loads
the next page automatically; its button stays available for keyboard and
assistive use. Loading disables the button and says so. A failure stays in the
row as an alert with an explicit retry and is never retried automatically.
Prepending a page keeps the reader on the same content (restoring the distance
from the bottom, since WebKit has no scroll anchoring); a reader following the
live bottom is unaffected. Reply quotes resolve from originals the server returns
with the page, and a compaction marker whose message is not loaded yet appears
with that page rather than at the end as position-unknown. The row disappears
once the history is complete.

## Chat activity disclosure

Composer utilities use quiet shared icons, with their names available to assistive
technology. Commands uses the shared list icon instead of a text slash; its
hover/focus label uses semantic surface, type, spacing and radius tokens. Narrow
composers retain visible labels in the More menu. Visible glyphs stay small while
their unboxed targets retain `--control-height`; changing the control does not
replace the draft or change command selection.

User-message context uses `ContextInjectionDisclosure` beside the readable prompt.
Selected names appear with the optimistic send; the recorded echo supplies the
injected reference bodies without replacing the user's draft text. Complete legacy
context envelopes are projected into the same disclosure during history recovery;
recognizable nested delimiter examples preserve the full original prompt.
The content starts collapsed and stays collapsed as metadata arrives. Its toggle
uses `UiIcon`, semantic colors, shared type/spacing/radius tokens, a
`--control-height` target, `aria-expanded`, and `MotionPresence`. Source paths wrap;
long reference headings wrap without displacing the touch-sized copy action;
each reference has a separate copy action and a keyboard-scrollable plain-text
body. The body cap of `min(40dvh, 24rem)` is structural viewport geometry that keeps
large injections from expanding the whole chat. Editing, copying and read-aloud
operate on the user prompt; opening context does not start prompt editing.
The offline context-injection fixture exercises selection, the live echo, replay,
large content, narrow mobile and desktop, theme/accent/font substitution, keyboard
disclosure and reduced motion with no backend or provider.

`AgentActivity` groups consecutive normalized thought/tool blocks between responses, including across provider message boundaries. Its one-line latest-activity preview uses the shared type/spacing/radius scales, semantic muted/error colors, `UiIcon`, a `--control-height` button with visible focus and `aria-expanded`, and `MotionPresence` for details. Failure counts, including failures inside delegated agents, remain visible when collapsed. Delegated agents stay inside the same shared disclosure, with their total and running count in its preview; nested cards use shared disclosure motion. Existing tool/thought controls retain full detail, while approvals, progress, web-access results and deduplicated setup cards stay outside the disclosure. Group identity follows the session and captured seat/account generation. Activity and thought content start open and remain readable while awaiting a reply, including between provider messages and after tool completion. Visible text from the same speaker collapses preceding activity; another speaker's reply and a new user turn cannot complete it. Manual reopening after a reply persists through further updates. No timer collapses thought content within this group. Empty or whitespace-only text does not split activity. Automatic collapse returns keyboard focus from closing details to the header while preserving focus elsewhere, including the composer, with both normal and reduced motion. No provider or account selects a separate visual treatment.

## Tool result readability

Generic tool input and output uses `ToolResultContent`: valid JSON objects and
arrays appear as labelled fields and expandable records. Records use their title,
name, message or commit message as a bounded preview. Each level initially shows
ten entries; Show more retains access to every later entry. Empty collections,
false, zero, null and empty strings remain visible. Numeric source tokens retain
their spelling so large IDs cannot be rounded by JSON parsing.

Readable/Raw controls and Copy use shared semantic colors, font roles, spacing,
radii, focus and `--control-height` targets. Raw and Copy preserve the original
bytes. Text and long identifiers wrap; the keyboard-scrollable result body is
bounded by `min(60dvh, 32rem)` to keep large results inside the transcript.
Nested disclosures reuse `MotionPresence`; indentation stops growing after the
first nested level to preserve narrow-screen reading width. Partial JSON and
results over 256 KiB fall back to wrapped text. Existing source-file, command,
diff, image, proposal and setup renderers retain their specialized presentation.

The `tool-results` offline fixture covers 320px mobile and desktop layouts,
dark Mint/System and light Teal/Georgia with larger text, keyboard expansion,
long values, raw access, paging, empty/error/running states and retained drafts.
Focused component and design checks pass locally. Browser execution and visual
inspection remain pending: this session's escalated launcher still reported
the macOS Seatbelt sandbox, and the repository guard refused before launch.

## Terminal output layout

The terminal retains the shell-owned masthead and uses one compact toolbar for its title, current destination, adviser, controls disclosure and options. Adviser and destination details start collapsed, preserving most of the remaining mobile viewport for output. The command composer retains its 44px controls; duplicate destination/input captions and routine connected metadata do not occupy a separate row. Connected status remains available to assistive technology; errors and reconnection actions remain visible.

Use the shared motion presence helper for terminal disclosures and options without resetting drafts, account selections or subscriptions. A token-styled **Live output** action overlays the output only while history is being browsed. Swipe and wheel gestures operate on retained shell history, with labelled alternatives and an unconditional return-to-live action in Terminal options, including after navigation. Offline checks cover the compact layout, unchanged masthead, narrow phone widths, alternate appearance preferences, keyboard behaviour, output movement and return to live output without shell input. The sr-only clipping geometry and bounded popover width are structural exceptions; spacing, type, colors and control heights use shared tokens.

### Terminal key bar and copy-out

A single horizontally scrollable **Terminal keys** toolbar sits directly above the phone keyboard: Ctrl (a one-shot latch shown with `aria-pressed` and the accent fill), Esc, Tab, the four arrows (shared `UiIcon` marks, never Unicode glyphs), Enter, ^C/^D/^R, Home/End, PgUp/PgDn and command history. Every key keeps a 44px square target, a labelled accessible name and visible focus; pressing one never moves focus, so the keyboard stays up. Keys send raw terminal bytes in the program's own cursor mode (xterm's application cursor encoding when the program requests DECCKM). With a drafted command, Tab hands the draft to the shell for completion and Enter runs it; otherwise they go straight to the terminal.

**Copy or send output** (toolbar copy icon, or a long press on the output) opens a `HomeDialog` sheet with native, selectable monospace text drawn from the shell's retained history. Range buttons choose **Last output**, **Since last command** or **All**; a range is disabled when no command boundary can be found, and a history failure says plainly that only the visible screen is shown, with Retry. Copy copies the native selection when there is one. **Send to chat** reuses the shared search field and 44px rows to pick a chat (or a new chat) and places a fenced block in that chat's message box, after any unsent draft, for review before sending. The sheet width/height bounds are structural; spacing, type and colors use shared tokens.

## Ordinary chat Access

`WorkspaceControls` accepts always-visible actions alongside its collapsed summary.
Access uses this slot on mobile and desktop so pending approval overlays cannot cover
its entry. Its read-only observation and nested Connections view reuse `HomeDialog`,
Connections grouped rows/facts, `UiIcon` and shared tokens. Returning leaves the
composer mounted. Unknown availability and stale observations remain explicit; viewing
Access cannot authorize a tool or start a session.

On phones the Workspace summary truncates long text while its accessible name keeps
the full account/model details. The expanded settings panel measures the space before launch actions or the composer and
scrolls within that space. When desktop flow cannot fit the fixed header, Done action
and a settings row, it switches to the same bounded overlay used on phones. The
overlay may overlap part of a tall composer and remains above visible navigation
and the chat/desktop center's clipping boundary, including its separate status row.
Closing it restores access to the retained draft.
The settings body owns scrolling between those actions. A 60dvh cap is
the fallback before measurement, bounded by the viewport. These bounds are structural overlay geometry;
colors, type, spacing and controls remain shared.

## PDF imports

The existing Attach action accepts PDFs alongside images. PDFs render locally into
ordered page images, preserving scanned pages and diagrams through the existing
provider image transport. Imports share the ten-image/page message budget and
reject PDFs over 20 MB or rendered pages over 12 MB without silently truncating a
document. Filename/page labels survive saved drafts and image edits and accompany
the submitted prompt.

This reuses ComposerTools, the thumbnail strip, SessionResourcesDialog,
ImageAttachmentEditor and the existing composer status row. No palette, type,
spacing, motion or approved Chat settings layout changes. Loading blocks submission;
errors preserve the question and prior attachments. Pending work remains bound to
its originating composer. The all-intercept PDF fixture checks actual PDF.js worker
rendering, text/vector and scanned pages, preview, errors and submitted page count
in 320px mobile WebKit/Chromium and 1280px desktop Chromium, dark Mint/System and
light Teal/Georgia, using the deployed CSP. It invokes no backend or model.

## Draft image preview and drawing

The shared composer opens draft images from its thumbnail strip and Sources drawer
through `ImageAttachmentEditor`. The editor extends `HomeDialog` with a fullscreen
class, retaining native modal focus, Escape dismissal, scroll locking and focus
restoration. This interaction uses the same attachment state for every runtime.

Keep preview selection separate from the labelled removal button: the image is a
preview action, and its remove control has a distinct 44px target at the corner.
Composer thumbnails use shared control/spacing tokens and are slightly larger than
the prior 64px treatment. Drawer rows expose the same preview action without
nesting the remove button inside it.

The fullscreen surface uses semantic background/text/border colors, shared type,
spacing and radius tokens, and the device safe areas. Drawing tools use `UiIcon`
and labelled controls for Draw, Undo, Clear and pen color. Toolbars wrap or scroll
within narrow and larger-text viewports; no action can fall below the safe area.
Canvas dimensions follow the image aspect ratio, and pointer positions map to the
original pixels rather than the displayed size. This is structural image geometry,
not a new spacing or palette scale.

Drawing remains a local draft until Save image exports a PNG attachment. Closing
or cancelling preserves the original image and message text. Apply changes by
attachment identity within the current conversation; removing that attachment or
switching conversations must invalidate an outstanding edit. Preview keyboard
input cannot submit or interrupt the chat behind the modal. Offline component
and browser checks cover these behaviors across runtimes, mobile and desktop,
light/dark themes, alternate appearance preferences and larger text.

Offline acceptance captures show [the larger composer thumbnail and separate
removal control](assets/image-composer-mobile-dark.png), [drawing on a narrow
phone with larger text and alternate appearance](assets/image-drawing-mobile-light.png),
and [the full-screen desktop preview](assets/image-preview-desktop-dark.png).
The intercepted browser fixture checks saved PNG pixels and the exact attachment
bytes submitted across four runtime bindings on mobile WebKit, mobile Chromium
and desktop Chromium, without backend or provider calls.

## Approval cards

`PermissionBanner` uses a quiet token-styled surface and compact outlined
44px actions in one row. Allow once, Allow for session and Deny remain explicit; durable
integration grants keep their existing conversation label alongside session
retention. The server supplies the human scope explanation when available.
Request details start open in a native labelled disclosure with `UiIcon`,
keeping full long input accessible and collapsible. Visible Once, Session and Deny
labels retain full accessible action names. Shared CSS
entrance motion remains in effect. The card body scrolls independently while
its decision row stays reachable on narrow phones and with larger text.

Structured questions retain their choices and written answer fields, Send answer
and Cancel. They do not offer session authorization. Response progress disables
duplicate decisions; errors retain the card and allow retry. Local expiry removes
the card without submitting a user denial; the server owns timeout resolution.
Inbox request details use the same quiet action labels and server-owned scope
caption, with Allow for session available for each authorization and no retention
for questions. Native notification actions revalidate displayed input and scope;
the Watch rechecks the complete reviewed request through its authenticated phone
relay before submitting a session decision. Ordinary Watch chat uses a quiet
44px Review request entry into that same complete review surface; it never
approves from a truncated preview. A successful or expired review clears only
the matching pending card, preserving a newer request. Watch questions expose
Cancel and direct answers to the full iPhone form.

Offline approval fixtures cover 320px mobile WebKit/Chromium and desktop Chromium,
light/dark themes, Mint/Georgia appearance, larger text, long request details,
keyboard focus and 44px controls without a backend or model call.

Reviewed Telos mutations use the same ordinary `PermissionBanner` on desktop and
mobile, selected only by the host's `reviewKind` marker. Outcome creation opens on
the latest available exchange and prepares its exact source preview automatically.
The brief and included source text remain visible before **Create outcome** saves
them. **Change saved context** is optional; it exposes completed public messages,
earlier-message paging and retained materials. Changing that selection invalidates
its preview. Adding source to an existing item retains explicit selection and
Once. The exact compiled text, boundary, brief and version pins remain inspectable.
Outcome creation offers **Create outcome**, **Request changes** and **Cancel**.
Request changes opens an inline, labelled feedback field, with **Send changes**,
**Back to proposal** and **Cancel**. Going back preserves unsent feedback and
returns focus. The primary action occupies the full footer row; the other two
retain reachable shared control-height targets. Feedback uses the existing
question-written controls and base text size. The footer stays outside the
scrolling body. Source adoption retains Once and Deny; a session allowance cannot
approve unseen future source selections. Other tools retain their scope/actions.

Sending feedback retains the original proposal and exact feedback request,
returns it to the original waiting agent and creates no Telos work. The agent's
revised proposal needs fresh review and approval. Delivery uncertainty locks the
same feedback for retry; the old proposal cannot be saved. Once saving has begun,
revision is unavailable and original save recovery remains authoritative. Cancel
abandons creation. Expected feedback and cancellation results remain readable
outside Activity without becoming creation failures on the native route.
The source controls reuse shared fieldsets, semantic tokens, normal disclosure
and the card's independently scrolling body with reachable 44px decisions. Late
reads are fenced to the request/session/login. An uncertain save locks its exact
request for recovery, even when the pending card resolves before its HTTP reply.
Only the host can replay a prepared save as a recovery card. It restores its
original packet after an authenticated read and offers Retry same save and
Dismiss. Recovery continues that reviewed attempt; Dismiss neither undoes an
uncertain item save nor discards its retained evidence. A fresh approval still
uses its original deadline and explicit final save. Source context and
the proposed brief stay hidden until authentication is rechecked and clear on
authentication loss. Retained source text wraps beside bounded native checkboxes;
labels and decisions keep the shared touch target while the card body scrolls.
Save to Telos leads with one structured brief in the existing Outcome, Why this
matters, Done when and Milestones language. Source text, actual author/date and
material title/revision/source lead the review; raw proposals, IDs, hashes and
native generation/configuration proof stay under a closed Source details
disclosure. Missing native provenance does not create unknown seat/configuration
rows. Ordinary tools keep their original heading, raw request and scope controls.

A failed initial source read offers **Retry source review** within that same
approval. This only retries authenticated reading/preview, never creation. Failed
outcome tool calls keep their actual result visible outside collapsed Activity,
using `ToolResultContent` and existing semantic error styles; an unconfirmed save
is never labelled as proof that nothing was written. See
[the outcome creation checks and limits](../features/telos-outcome-creation.md).

## Artefact sharing links

Markdown Telos artefact links reuse `FileShareLink` and a compact file-options
surface. Ordinary file links retain their primary in-app opening action and one
quiet options trigger; previews group Open, Download and Share behind that same
trigger. Telos filenames open their read-only saved revision inside Files and retain one
quiet options trigger, following the same pattern as ordinary files. Choices appear only on request using `HomeDialog`, its focus/scroll
ownership, shared control-height targets and motion-presence helper. The action
state stays with the trigger so closing/reopening cannot duplicate a pending
operation. Successful actions dismiss the options and restore focus. A returning composer
only takes initial focus when no other control owns it. On iOS, the system Share sheet also offers Save to Files. The offline
artefact fixture checks compact closed controls, revealed choices, Escape/focus
restoration, exact revision and original bytes across mobile/desktop appearances.

## Agent profile draft cards

Pending profile proposals appear after the transcript inside the existing ChatArea
scroll surface, even with Workspace closed. Empty drafts and manual seat drafting
remain available through Workspace. The cards reuse SymposiumProfileProposals, its
labelled controls, shared profile styles and semantic tokens. New proposals receive
an opaque generated ID; users edit the agent's name and guidance. Internal role and reviewer recipe controls
are available under the native **Advanced profile settings** disclosure. Explicit Save
confirms the profile is in the Agent Library and provides a Library link. Editing
never saves automatically. Offline fixtures cover direct save, empty/error states,
long instructions, keyboard activation, 320px/390px mobile and desktop, dark/light
themes and alternate accent/font preferences.

### Task proposals in ordinary chat

The native `AgentProposeTask` tool result opens detailed review in the Library,
with a return to its originating ordinary Builder conversation. The tool disclosure
uses the existing text-link treatment; it does not embed a task form, card or dialog
in the transcript. Opening review performs an authenticated proposal read and no save.

The Library reuses `AgentTaskEditor`, `AgentSettingsPicker`, account/model and
execution controls. Task details have the quiet bordered surface, heading/Close
and Save/Cancel placement shown in the original approved Library reference.
Workspace/source references and notifications remain editable in a native disclosure.
The task owns its retained execution intent independently of Builder settings.
Shared semantic tokens, control-height targets and normal navigation motion remain
in use. Proposal reviews and independent manual task drafts retain separate input.

Published profile detail opens with readable Instructions, Expected output and
Success criteria. Edit profile retains the full identity, instructions, context,
tools and prompt-preview editors; drafts open in editing mode. The Library preserves
Tools, import/export, search, version history and the existing taskboard link while
keeping its primary Profiles / Tasks & schedules navigation together. Secondary
catalog and import/search actions live in the native Library options disclosure;
they do not squeeze the primary collection tabs into a vertical stack on phones.

Explicit Save task returns its exact task identity and revision and links to the
Library task. Confirmed receipts survive chat reload. Failed validation preserves
editable input; a definitive owner rejection permits editing or discard. An
uncertain save keeps its exact reviewed request for retry. Cancel save wait ends
waiting and fences late responses without claiming that an accepted save was
undone. Reads verify exact session/proposal/task/revision identity. Human Save uses
current interactive operator and retained-owner authority; it can outlive a stopped
Builder. A revoked or failed save retains its original request for an authorized retry.
No control runs a task or enables its paused schedule.

Offline actual-chat checks cover task creation/editing, independent Builder and
task settings, validation, failure/retry, cancellation/revocation and reload.
The 53-check Builder/settings matrix covers mobile WebKit/Chromium and desktop
Chromium, dark/light with Teal/Georgia, 320px, larger text, keyboard activation,
44px controls and the existing deleted-chat/discarded-draft/late-receipt regressions.
Matched System/Lavender captures were inspected against the frozen references:
[published profile](assets/agent-library-published-profile-mobile-dark.png),
[desktop profile](assets/agent-library-published-profile-desktop-light.png),
[native chat result](assets/agent-builder-native-task-result-mobile-dark.png),
[Library task review](assets/agent-library-task-review-mobile-dark.png),
[task actions](assets/agent-library-task-review-actions-mobile-dark.png),
[retained retry](assets/agent-library-task-retry-mobile-dark.png) and
[exact saved receipt](assets/agent-library-task-receipt-mobile-dark.png).
The Library uses its normal page scroller; top/actions captures show separate
viewport positions rather than claiming a full-page image of the internal scroller.
The active `quick-sheet-2026-10-17` ledger references and protected checks remain
unchanged. Browser evidence uses intercepted traffic and inert ordinary drivers;
it does not establish live continuation, completion or runtime admission. Original
approved references govern the layout; implementation captures are validation evidence.

## Google Workspace policy status

`GoogleWorkspaceControls` retains the existing Connections surface and controls,
shared tokens and focus behavior. Copy distinguishes Docs authoring, legacy
read-only Docs access, and unavailable Docs policy evidence; credential readiness
remains a separate status. It exposes no new write toggle. The inventory lists
Docs editing only when the effective policy was checked.

Isolated, fully intercepted component views were inspected on 320px mobile WebKit
with Dark/Mint/Georgia and 1280px desktop Chromium with Light/Teal/System for
enabled, legacy and unknown Docs policy. They preserve keyboard focus without
horizontal overflow. Captures show [mobile Docs authoring](assets/google-docs-mobile-dark.png)
and [desktop legacy Docs access](assets/google-docs-desktop-light.png). These
component checks use no backend, credential, or model. The full-app offline fixture
also covers enabled and legacy policy on mobile WebKit/Chromium and desktop
Chromium; broad build/browser acceptance runs in CI when local memory pressure
prevents the full suite.

## Historical explicit Local first-command selection

This section records the guarded first-command checkpoint. The current ordinary
conversation contract above applies to qualified continuation routes; these limits
remain the fallback for unsupported or unqualified scopes.

The gated ordinary-chat entry extends the existing Workspace disclosure and
account/profile pickers with controlled metadata and Run on. It uses native labelled
selects, existing account-model fields and chat-agent-profile styles; color, spacing,
type, radii, control heights, focus and disclosure motion remain shared. It adds no
page theme. An untouched enrolled draft retains OpenShell; unavailable choices
retain their labels and reasons. Explicit Local uses a separate strict first-command
HTTP route while existing event-stream transcript and permission handling stay shared.
Configuration metadata never establishes runtime readiness. The shared settings
disclosure scrolls within the remaining space after repository and composer controls
on desktop, with a viewport cap. Its mobile overlay stops before
the first repository or launch action and updates when that action appears, retaining
keyboard focus and the existing disclosure motion.

Mobile and desktop write the same account/profile/target/capability intent into
saved drafts. Model/thinking and published revisions are never silently replaced
when unavailable. Local requires a prepared repository, a published agent and the
original permission policy. It disables unsupported context additions, command
pickers, worktree toggles, web grants and subsequent sends; attached context remains
removable without deleting draft text or images. Bound conversations display the
Local first-command limit on reload and keep account/profile/runtime choices fixed.
Unknown conversation metadata also blocks helper starts and context/model/mode/profile
mutations until Retry resolves its binding. A recovered Local binding shows First command
without inferring account readiness. On phones the status uses a shrinking grid column
and an 8ch structural cap beside the always-reachable Access action; its full text stays
in the accessible description and tooltip. Readonly findings, history and safe Stop
remain available; review action controls stay disabled.
Persisted account/model/thinking hydration remains separate from user edits, so
metadata arriving before the runtime check still supplies the actual conversation
settings without replacing device defaults. Running Local conversations expose Stop
and retain follow-up drafts and existing queues, while queue creation and draining
remain blocked. The composer validates the complete command envelope, including
UTF8 metadata and attachments. Shared product budgets allow 100 images or PDF pages,
64 MiB of decoded attachments combined, 10 MiB per image, and 8 MiB of UTF-8 message
text. The encoded command envelope allows 192 MiB for base64, JSON escaping and
metadata; it is not the decoded attachment budget. PDF imports accept files up to
50 MiB and render every page or reject the whole document before adding it.
Recovery shows the original command tuple and resends its retained envelope only
on a deliberate operator action. Authentication restoration does not replay it.

The intercepted Local browser fixture covers review, preparation, immutable POST,
bound settings and disabled-gate draft restoration on mobile and desktop in light
and dark appearance with alternate accent/font settings. Screenshot evidence goes
to the Playwright artifact output paths for review. Component/hook/client regressions
require no backend, credential, native provider or model. Rendered browser acceptance
and inspection remain required in hosted CI when local memory pressure precludes
building or browser execution; fixture presence alone is not visual acceptance.

## Approved Agent settings fidelity checkpoint

The earlier composer mock `mitzo-agent-picker.html` in the runtime separation
handover is superseded by the single top disclosure described above. Source implementation and behavioral qualification are separate from
rendered fidelity. The hosted offline runtime fixtures now target the approved
composer hierarchy, card descriptions, dismissal/focus, retained images and
settings, bounded internal scrolling at 390 × 844 and 320 × 740 with larger
text, and desktop light/dark Mint/Georgia with Reduce Motion. Final current-head
hosted screenshots, visual inspection and independent acceptance remain pending;
this source checkpoint is not a claim that the approved layout has passed.

### Explicit collaboration control inspection

The isolated actual collaboration controls were inspected offline in 320px mobile
WebKit and 1280px desktop Chromium, dark/light themes, Mint/System and
Teal/Georgia. Checks cover bounded dialog geometry, full-width staged account
fields, nested dialog dismissal and focus restoration. Captures show
[mobile selected work](assets/collaboration-entry-mobile-dark.png),
[desktop selected work](assets/collaboration-entry-desktop-light.png) and
[mobile contributor setup](assets/collaboration-add-mobile.png).
The isolated inspection omits the application shell. The all-intercept app
fixture separately covers lazy work reads, ordinary account selection, exact
output/digest submission, empty/error/retry and the quiet transcript; hosted
`npm run test:ui` remains required CI evidence. No backend or model is used.

## Single conversation settings verification

Focused offline browser checks render the actual WorkspaceControls and shared
agent fields on 390px/320px mobile WebKit and mobile/desktop Chromium in dark/light
appearance with Mint/Georgia and Reduce Motion. They check a closed initial state,
outside interaction, Escape and focus, retained selections and message text,
secondary disclosure, 44px fields, narrow viewport bounds and typing navigation.
They start no backend or model. Page regressions separately verify that settings
are mounted only in the top disclosure, including prepared and saved drafts.
Full-app `npm run test:ui` remains CI acceptance; isolated component captures do
not establish acceptance of unrelated routes or native keyboard behavior.

Component captures show the [clear mobile composer](assets/chat-settings-mobile-dark.png)
and [desktop settings disclosure](assets/chat-settings-desktop-light.png). The
[short mobile capture](assets/chat-settings-short-mobile-dark.png) verifies reachable
settings and fixed actions over a tall draft. The same fallback is checked inside
the real DesktopShell at 300px height, with its separate status row, in the
[short desktop capture](assets/chat-settings-short-desktop-light.png). Existing mobile
conversations retain their full account/agent/model/thinking/execution/workspace
details in this top panel, including legacy conversations without a runtime binding.

## Approved conversation composition

Host Mac chat exposes Terminal in the existing composer actions before and after
session creation. New-chat navigation retains the saved draft return route; an
existing conversation keeps its server-resolved workspace destination. An unsent
OpenShell draft has no host-terminal fallback. Loading conversation metadata
keeps actions unavailable.

Ordinary host Commands reuses SlashPicker and its existing shared typography,
semantic colors, motion and keyboard behavior. Supported skills insert their name
into the retained draft; Send remains separate. Skills requiring unsupported tool
restrictions show a disabled choice and a reason, including restricted dependencies.
The catalogue stays scoped to the selected runtime/workspace, with a load failure
message instead of old choices. Legacy app commands retain their existing route.

Focused composer, destination, resolver and design tests pass. The intercepted
`chat-runtime-tools` fixture covers new/existing host chats, mobile/desktop,
dark Mint/System and light Teal/Georgia, command insertion, unavailable reasons,
terminal navigation and retained drafts. Browser execution remains pending CI:
the host guard still reports Seatbelt after the approved escalation. No browser
was launched and no visual inspection is claimed. Source and validation details
are in [the feature record](../features/chat-runtime-tools.md).

Conversation chrome keeps Account, Model and Thinking first in the single top
settings disclosure, followed by Agent and Repository. Run on is a primary field in the approved compact popover; repository preparation
retains its account-bound controls, and session details stay on request. Repository keeps the existing account-bound catalogue,
preview and preparation flow; it does not accept an arbitrary unverified checkout.
The ordinary collaboration entry stays beside Resources in the composer. Unsupported
Terminal and collaboration actions explain their unavailable state rather than
opening a runtime they cannot control. Send, queue, interrupt and command actions
use distinct shared UiIcon shapes and accessible names.

Settings group headings, Access, Resources, the welcome wordmark and selection
accents all resolve the Settings appearance picker's `--color-accent`. Semantic
warning/error/status colors keep their existing roles. There is no second chat
palette. OpenShell and GitHub marks are monochrome masks using currentColor,
from the official [OpenShell brand asset](https://github.com/NVIDIA/OpenShell/blob/main/docs/brand/assets/openshell-mark-mono-white.svg)
and [GitHub Octicons](https://github.com/primer/octicons/blob/main/icons/mark-github-16.svg).

Resources uses the shared native HomeDialog with Sources, Context, Outputs and
References tabs. Sources preserves submitted context content when recorded;
Context includes reviewable boot/session context and selected next-prompt blocks.
Outputs only lists registered session outputs. References retains multiple roles
for the same URL (shared by you, found during research, linked by the agent,
created by the agent, workspace), groups by website, and pages eight groups/links
at a time. Search, category, scroll position and opener focus survive a detail
view. PR state comes only from a successful structured publication snapshot;
checks/reviews remain unreported without evidence, with no background polling.

The usage wheel distinguishes current model occupancy from cumulative request
usage and shows user turns, agent requests and compactions. Positioned compaction
markers and Context history share a detail view. The durable lifecycle endpoint
reads bounded compaction events, not the transcript, and refreshes on lifecycle
changes. Exact condensed ranges, retained summaries or token figures remain
explicitly unavailable when the adapter did not report them. If execution ends
during compaction, its marker records interruption or an unknown outcome, clears
the active wheel state, and never claims successful context reduction. Historical sessions
can have counts without positioned records. Access likewise explains Unknown
when the selected runtime cannot report live access evidence.

Access uses provider-independent Unknown guidance: configured accounts and
services do not establish live access. The runtime-readiness foundation expands
session identity and permission observations across ordinary provider families;
unmeasured commands, attachments and service operations remain unknown. The copy
reuses the existing HomeDialog, muted text and token-based cards without changing
controls, layout or motion. Focus restoration, scrolling, overflow and the changed
paragraph were checked in isolated actual-component Chromium renders at 320px and
1280px, light/dark themes, Teal/Georgia and Lavender/System. Captures show the
[mobile light dialog](assets/runtime-readiness-access-mobile-light.png) and
[desktop dark dialog](assets/runtime-readiness-access-desktop-dark.png).
The full intercepted browser fixture also covers this state; complete application
build/browser acceptance remains a CI check. The local complete frontend bundle
exceeded the required 1 GiB heap; isolated renders and unit/design checks passed.

Offline checks render actual shared controls on mobile WebKit/Chromium and desktop
Chromium, with light/dark appearance, Mint/Teal accents, Georgia and Reduce Motion.
They cover word-by-word italic live transcription, command insertion without draft
loss, nested boot review, PR back navigation, bounded references, compaction
position/evidence and composer placement. Captures show the
[mobile conversation](assets/approved-chat-mobile-dark.png),
[accent-aware settings](assets/approved-chat-settings-teal.png) and
[desktop context](assets/approved-chat-context-desktop-light.png).
These are intercepted fixtures; no backend, model or production service is used.

## Saved contextual launch ownership

Unsent briefing, meeting preparation, Work and Inbox launches are saved device drafts
before navigation. Their exact prompt, source snapshot and selected account belong to
that draft URL. New chat and opening another conversation release the active launch,
so its briefing header, launch panel and composer guidance cannot follow the user.
Drafts restores that launch only when its own record is opened. Acceptance consumes
only the submitted draft revision; failed sends keep it, and outstanding sends stay
locked across reloads when their draft is reopened, using the original command ID.
Briefing and generic launch commands share durable recovery across tab replacement;
each remains a separate new conversation even after a client restarts.
Generic launch drafts retain account/model edits; acceptance preserves unsent
follow-up text as a separate draft, including pending composer saves. These changes reuse existing draft rows,
conversation controls and briefing surfaces without new styling or motion.

Offline launch regressions passed on mobile WebKit and mobile/desktop Chromium
in dark/light appearance with Mint/Georgia. Inspected captures show the
[fresh mobile chat](assets/fresh-chat-mobile-dark.png) and
[fresh desktop chat](assets/fresh-chat-desktop-light.png), with briefing chrome
restored only through the saved draft. No backend or model is used.

## Agent Builder entry from Library

Agent Library creation and refinement enter the existing ordinary Agent Builder
chat. The Library keeps its manual profile editor, draft/publication lifecycle,
version history and assigned tasks; it no longer stacks a separate advisor and
adviser-only account setup above that editor. The shared ordinary settings own
Agent, Account, Model, Thinking, Run on, derived Runs with and workspace controls.
No alternate chat renderer, composer, account inventory or settings pattern is
introduced.

A retained ordinary draft carries the exact profile/draft source snapshot through
the existing source-context transport. Source context is disclosed in the ordinary
chat and Resources; it stays separate from the editable short request. The normal
conversation's profile proposal cards, approval controls and lifecycle remain
available. Source content grants no runtime or publication authority. Setup never
sends a model turn. Back navigation, repeated entry and acknowledgement retain
the original draft/conversation rather than silently allocating another one.

Changes reuse existing shells, WorkspacePageHeading, UiIcon, shared source/context
and resource controls, semantic tokens, motion and touch targets. Focused offline
fixtures render the actual Library and responsive ordinary chat, with all traffic
intercepted; broad application build and browser acceptance remain CI evidence.

The focused Library/ordinary-chat fixture passes 17 checks across 320px mobile
WebKit/Chromium and desktop Chromium in light/dark with Teal/Georgia. It covers
exact source review, settings and draft retention, unavailable routes, accepted
first command, proposal save failure/retry and acknowledged conversation reentry.
Captures show [mobile source review](assets/agent-builder-mobile-source-dark.png),
[shared mobile settings](assets/agent-builder-mobile-settings-light.png),
[the saved proposal receipt](assets/agent-builder-mobile-saved-dark.png) and
[ordinary desktop chat](assets/agent-builder-desktop-chat-light.png).
These are intercepted fixtures, not live provider/device qualification. The saved
receipt capture uses an intentionally first-command-only historical runtime to
prove platform profile review remains available while unsupported sends stay
blocked. Its inert event source leaves Stop visible. The shared narrow settings
body retains an internal horizontal scrollbar; document bounds and 44px controls
pass, and no Library-specific settings layout is introduced.

## Agent Library tasks and shared settings

Agent Library extends its existing profile workbench with Profiles and Tasks &
schedules, plus Assigned tasks within profile detail. Use in session delegates to
ordinary setup with the selected immutable revision. Assign task retains an exact
published binding. The full editor, context, import/export and history remain;
Symposium selection stays inside a session.

Task setup uses AgentSettingsPicker, controlled AccountModelPicker and
ChatExecutionPicker with the ordinary runtime catalog. Its retained selection is
separate from Builder conversation and session defaults. The shared panel measures its own
available space outside chat, keeps fields mounted when closed, scrolls internally,
and restores trigger focus on Escape/Done. Library actions use quiet outlined or
soft surfaces; type, spacing, radius, focus and touch heights use shared tokens.
Collection/profile tabs support arrow keys and Home/End. No palette, font or motion
scale is added. Existing shell and panel bounds remain structural geometry.

Task input stays recoverable through navigation, refresh and failed/conflicting
writes. Paused schedule intent and unavailable execution/history/next-run state
remain explicit. Offline fixtures cover 320px phones and desktop, light/dark,
alternate accents/fonts, larger text, keyboard focus and exact retry requests.
Isolated actual-page renders include MobileShell/DesktopShell and shared controls;
full-app offline acceptance remains the hosted CI test:ui gate.

Inspected captures show [mobile task settings](assets/agent-task-settings-mobile-dark.png),
[desktop task settings](assets/agent-task-settings-desktop-light.png) and
[the mobile assigned-task collection](assets/agent-tasks-mobile-light.png).
They render the actual page, shells and controls using intercepted data only.
The 320px settings body scrolls while Close/Done remain reachable above navigation;
Escape restores summary focus. Save failure/reload retries retain identical input,
profile ID/revision/hash, selected account, model/thinking and target.

Task-local working copies also retain incomplete model choices when another task
is opened. A newer saved task revision leaves those choices intact until explicit
Reload saved task; catalog hydration/review changes no task revision or retry key.
Native task selects reuse the context editor's explicit token-based height because
WebKit ignores their minimum height; offline geometry checks require 44px targets.

## Session library and context summaries

Activity additions use shared `SessionActivityStatus` and `ActivityBars` in the
existing collection, search, pins, preview and sidebar. Open chat enriches the
approved single composer-status row. Explicit elapsed/waiting/completion labels
use observed clocks; **Updated** identifies saved metadata when message timing is
unknown. Tool updates do not reorder chats; meaningful freshness batches wait for
browsing and action controls, with an explicit show-latest action. The existing
menus, settings, message actions and composer keep their owners and layout.
See [chat activity and validation](../features/chat-activity-freshness.md) and
`chat-activity/additive-freshness-2026-11-06`. Browser evidence remains pending
because the host marker prevented launching the approved offline command.

Recent/search rows lead their secondary metadata with the recorded model choice
and account label. The saved picker selection takes precedence over the original
binding model; live-only rows receive identity through activity updates. Missing
model records stay absent rather than inheriting an engine name or global default.
Inactive search hits outside the loaded history page receive their recorded model
and aliased account directly from search, including the selected desktop preview.
Search-provided account aliases remain authoritative when the same chat also has
a live activity record; the live model choice still takes precedence. The clicked
desktop preview reuses that same search projection. These fields reuse the muted
type scale and wrap long identifiers within the row.

The Chats **Needs you** filter and overview badges count confirmed permission
(including structured question) and review requests. Finished assistant replies,
uncommitted changes and generic blocked/dependency waits do not establish a user
request. Rows retain their specific Permission needed, Review needed or Blocked
state. A pending review anywhere within the selected goal subtree remains an
explicit request even when another task makes the aggregate goal blocked. Paused
spec approval also remains visible; unrelated goals do not contribute and pending
permissions retain priority. The broader Today attention feed keeps its existing notice semantics.

Focused nested-tree and spec-approval regressions cover the producer state and
request precedence. Intercepted browser checks verify search/activity alias
collisions without changing controls, tokens or layout. Inspected captures:
[phone search alias](assets/session-search-live-alias-mobile-dark.png) and
[desktop search alias](assets/session-search-live-alias-desktop-light.png).

Offline session-library checks cover model/account labels, the explicit-request
count and clearing answered requests in mobile WebKit/Chromium and desktop
Chromium, dark Mint/Georgia and light Blue/Arial. Focused regressions and design
guards pass. The full `test:ui` frontend type build exceeded the required local
1 GiB heap, so broad build/integration acceptance remains in CI. Inspected
captures: [mobile model metadata](assets/session-model-mobile-dark.png) and
[desktop model metadata](assets/session-model-desktop-light.png).

The off-page search regression passes 199 route/component/identity checks, 108
design guards (one existing skip), and eight offline browser/startup checks across
both themes and all three browsers. Inspected search captures:
[mobile search identity](assets/session-search-model-mobile-dark.png) and
[desktop search identity](assets/session-search-model-desktop-light.png).

Today pins outside the recent page read their recorded observation by session ID, without resuming a provider. Disabled context display makes no extra reads; obsolete requests abort, and missing or failed observations remain explicitly unavailable. Confirmed deletion clears the selected preview, and a confirmed rename updates off-page pin snapshots and the selected title. Failed mutations preserve the saved selection and title.

Today renders the latest recorded context observation separately from cumulative
request usage. A measured count without current model-capacity evidence keeps its
limit explicitly unreported; absent counts never become zero and stale capacity evidence never establishes a
percentage. Session pins and recent sessions share `SessionContextUsage`. The
visibility switch lives in Settings → Appearance, retains the existing device
preference key, and propagates across mounted views and browser tabs.

The library reuses `DesktopShell`, `MobileShell`, `UiIcon`, `HomeDialog`, shared
motion presence and semantic palette/type/spacing/radius tokens. `SessionActions`
provides the same full-width icon rows in the mobile history sheet and the web
context menu, including the separate conversation and Today pin actions. The
context menu supports right-click, Shift+F10, arrows, Home/End and Escape with
focus restoration; the mobile sheet retains the 500ms hold and cancels on movement.

`ConversationPins` is shared by Chats and the desktop chat sidebar. Device pins
retain a title for sessions outside the loaded page, with up to four rows visible
and additional pins scrolling inside the group; collapse state persists. Main list
titles wrap fully. Sidebar/pin rows retain bounded titles with the full title in
their accessible name and saved-history reader. Deleting histories removes device
shortcuts only after the server accepts deletion.

Desktop Chats uses the available width with a saved-history inspector. The
labelled vertical separator supports pointer drag and keyboard adjustment, retaining
a 26–52% preview width. History reads are abortable and selection-fenced, show only
saved user/assistant text and never attach or resume a provider. Repository paths,
branches, IDs and cumulative usage live in details. A work link requires an exact
recorded `telosTaskId`; a repeated folder name is not a task association.

Desktop conversations keep the conversation sidebar on the left and the command
center (Telos/tasks) on the right, collapsed by default. In Chats, a single click
previews a recent, pinned or search-result conversation; a double-click opens it.
Enter or Space on a recent/search row opens it directly. Row action buttons keep
their separate behavior. Mobile continues to open with one tap and uses its
existing long-press preview/actions. The shared iOS UI ships in the separately
built Capacitor bundle; deploying the web app does not update an installed app.

Mobile details retain cumulative token usage, including recorded zero totals;
unknown totals remain absent. This uses the existing muted detail text and compact
formatter, separately from context occupancy.

The mobile history sheet bounds its reader and keeps its action group on screen;
long headings/details remain scrollable. Geometry exceptions are the separator's
1px rule and 3px grip/meter, its percentage bounds, and viewport-constrained scroll
areas. Colors, typography, action rhythm and radii stay on the shared scale. The
token guard now rejects undefined session-library scale references.

The focused offline fixture mounts the production list, sidebar, shells, Today and
Appearance components with intercepted traffic. It passed mobile WebKit,
mobile Chromium and desktop Chromium in dark Mint/Georgia and light Blue/Arial,
including 320px overflow, long titles, four visible pins plus overflow, collapse,
long press, right-click, resize, keyboard dismissal and the Appearance preference.
Unit regressions cover touch cancellation/tap suppression, empty/error/loading
history, stale selection, pin persistence and missing/stale context limits.
No backend, provider turn or model call was used. This is component-route evidence;
full app integration remains with CI. Canonical staging and its pipeline are stood down; this work performs no deployment.

Inspected captures: [desktop library](assets/session-library-desktop-dark.png),
[light desktop](assets/session-library-desktop-light.png),
[mobile library](assets/session-library-mobile-dark.png),
[mobile history/actions](assets/session-preview-mobile-light.png),
[mobile cumulative usage](assets/session-preview-usage-mobile-light.png),
[desktop Today context](assets/session-context-desktop-dark.png),
[mobile Today context](assets/session-context-mobile-dark.png) and
[Appearance preference](assets/session-appearance-desktop-light.png).

Local validation: 267 focused unit regressions, the design contract and six browser
scenarios (plus two browser startup checks) pass, along with frontend type checking,
workspace package builds and 152 route tests. Full frontend build and broad server
type checking exceeded the required 1 GiB local heap; those checks are deferred to
CI without increasing the local limit. No production or staging changes were made.

## Agent tool selection

The editor and Tool library project the catalog’s supported local API and local
Codex routes consistently. Codex-only tools can be selected; unknown or unsupported
routes remain disabled. Task tools still require a current delegated task and the
existing runtime and permission checks. This changes compatibility text and existing
Add-button availability, with the same rows, controls, tokens and motion.

Agent Library keeps its advisor above the editor. The Tools tab and Tool library
view reuse the existing collection heading, tabs, form controls and grouped quiet
rows. The inline picker uses MotionPresence, labelled search and Add/Remove
actions, Escape/Done focus return and the existing control-height touch targets.
Colors, type, spacing, focus and radii come from tokens.css. Compatibility and
connection requirements are visible beside each tool; selection does not grant
access. Offline Agent Library fixtures cover selection recovery, publication,
exports, usage references and the picker at 320px and desktop across light/dark
themes with Lavender/System and Teal/Georgia.

Focused actual-page tool selection checks passed on mobile WebKit/Chromium at
320px and desktop Chromium at 1280px, dark/light with Lavender/System and
Teal/Georgia. The fixture verifies keyboard Escape/focus return, 44px touch
actions, search, removal, recovery, publication/export, usage references and
catalog error/retry. Inspected captures show [mobile selection](assets/agent-tools-mobile-dark.png),
[desktop selection](assets/agent-tools-desktop-light.png),
[mobile tool browsing](assets/tool-library-mobile-light.png) and
[desktop tool browsing](assets/tool-library-desktop-dark.png). These isolate the
actual page from the shell, use a fixture checked against the real registrations,
and start no backend or model. Full-app fixtures remain a separate CI gate.

The Tool library keeps profile creation actions in the Agent library view. Profile
usage remains unavailable while its catalog loads or fails; the shared status and
error patterns show loading or an explicit Retry profiles action before usage
references or an empty result appear. The actual-page offline review fixture
`tests/offline/agent-tool-library-review.spec.ts` covers pending, failed, retried,
referenced and unreferenced states on 320px mobile WebKit/Chromium and 1280px
desktop Chromium in both themes, Lavender/System and Teal/Georgia. Inspected
captures show the [mobile profile usage error and retry](assets/tool-library-profile-error-mobile.png)
and [desktop profile usage loading state](assets/tool-library-profile-loading-desktop.png).
These isolated renders use intercepted requests and no backend or model. The
full-app Agent Library fixture retains its separate CI acceptance journey.

## Sandbox controls

More → Sandboxes uses `WorkspacePageHeading`, `MobileShell`/`DesktopShell`,
`UiIcon`, `EmptyState`, grouped Connections rows/fields, `HomeDialog`, shared
secondary controls and disclosure motion. Settings use Save/Cancel with retained
failed drafts and a revision fence. CPU/memory resource controls inherit shared
type, spacing, radius and control-height tokens. WebKit selects use that token as
an explicit height as well as a minimum; the native appearance remains intact.
Disk stays visibly unavailable when the native adapter cannot enforce its limit.

Spare details keep provider/account unassigned; conversation cleanup retains the
existing ownership, checkpoint and retention policies. Failed actions remain
visible inside the active dialog. Late cleanup previews are fenced to their
selected conversation. Opening inventory cannot allocate a sandbox or start a
model. The page has no private palette, font, wordmark or navigation height.

The fully intercepted sandbox fixture verifies configuration, refusal/confirmation,
More navigation, modal dismissal, long titles, final-row access, 44px touch targets
and bounded scrolling at 320px mobile WebKit/Chromium and 1280px desktop Chromium,
in dark Mint/System and light Teal/Georgia with larger text. Inspected captures:
[mobile dark](assets/sandbox-controls-mobile-dark.png),
[mobile light](assets/sandbox-controls-mobile-light.png),
[desktop dark](assets/sandbox-controls-desktop-dark.png) and
[desktop light](assets/sandbox-controls-desktop-light.png).
These are mocked component-route checks; native runtime qualification and full-app
build/browser acceptance remain separate. See the
[pool operating contract](../operations/openshell-warm-pool.md).

## Tool catalog browsing

Tool browsing uses the shared `ToolLibraryCatalog` collection component. Quiet
cards lead with a category icon, tool name, a two-line description and behavior
badges. Required tools and unavailable explicit selections remain visible.
Native Details disclosures retain the full description, version, runtime,
permission requirements and profile references. Search and Category combine,
announce result counts, offer an explicit empty state and Clear filters, and
survive switching between library views. Profile usage loading/error/retry
remains separate from an unused profile result.

The component reuses `UiIcon`, `EmptyState`, the collection heading and existing
labelled form controls, shared semantic colors, type/spacing/radius scales,
`--control-height`, focus styles and native disclosure motion. The 22rem grid
minimum is structural responsive card geometry, bounded to the available width;
two-line clamping is a list preview with the complete text in Details.

Offline actual-page acceptance checks 28 registered tools on 320px WebKit and
Chromium phones and 1280px desktop Chromium, dark Lavender/System and light
Teal/Georgia. Checks cover category/search combinations, no results/reset,
keyboard disclosure, 44px controls, retained filters, usage loading/failure/retry,
profile references, larger text and final-card scrolling. The existing profile
selection/recovery/publish/export fixture remains covered. Inspected captures show
[mobile dark cards](assets/tool-library-cards-mobile-dark.png),
[mobile light cards](assets/tool-library-cards-mobile-light.png),
[desktop light cards](assets/tool-library-cards-desktop-light.png) and
[desktop dark cards](assets/tool-library-cards-desktop-dark.png).
These fixtures intercept all traffic and start no backend or model. Component
checks, the design guard, frontend type checking and focused lint pass. The full
`test:ui` command passed package/frontend type checking but its production Vite
build exceeded the required 1 GiB local heap; full app build acceptance remains
with CI. Shell-owned masthead/safe-area behavior is unchanged; these focused
captures isolate the actual page without the shell. No deployment is performed.

Configured stdio discovery extends this same card collection and editor. The
explicit Refresh configured servers action uses existing compact actions, status,
error/retry and cancel controls; reading the page starts no server. Source names
distinguish duplicate tool names in cards and accessible Add controls. Details
show unavailable-source reasons and new-session guidance. Discovery never changes
an editor's selected receipt or a published revision.

The intercepted `configured-tool-selection.spec.ts` actual-page matrix covers
refresh failure/retry/loading, duplicate sources, category filtering, keyboard
Escape/focus, publication and portable revision export in mobile WebKit/Chromium
at 320px and desktop Chromium at 1280px, both themes, Lavender/System and
Teal/Georgia. Six page checks plus two startup checks pass with one worker.
Inspected captures: [mobile dark](assets/configured-tools-mobile-dark.png),
[mobile light](assets/configured-tools-mobile-light.png),
[desktop dark](assets/configured-tools-desktop-dark.png),
[desktop light](assets/configured-tools-desktop-light.png). These isolated actual
page renders omit shell-owned navigation; full-app checks remain a separate CI
gate. No new CSS, palette, motion or layout scale is introduced.

Verified obsolete warm spares retain Replace, confirmed Remove and Recheck in the
existing Sandboxes `HomeDialog`, including paused and manual pools. The server's
fresh retirement capability is independent of recipe compatibility; unknown or
unsettled physical ownership exposes only Recheck. These controls reuse existing
secondary/destructive buttons and shared focus, spacing and motion. Facts stack label above value on mobile and retain the existing desktop grid,
keeping larger type readable. Offline rendered checks cover
320px mobile WebKit/Chromium and 1280px desktop Chromium, dark Mint/System and light
Teal/Georgia with larger text, desktop tab navigation, mobile focus/touch targets,
confirmation, failure preservation and replacement. Captures show
[mobile dark](assets/sandbox-obsolete-mobile-dark.png),
[mobile light](assets/sandbox-obsolete-mobile-light.png),
[desktop dark](assets/sandbox-obsolete-desktop-dark.png) and
[desktop light](assets/sandbox-obsolete-desktop-light.png).

## Symposium participant presentation

### Starting-context source selection — 21 November 2026

Dimitri explicitly requested compact selectable message cards, actual author/time/type,
formatted expansion, search/author filters, collapsible recorded progress and stable
selection/count review for finding18. The existing Starting context editor reuses
quiet labelled selection rows, `MotionDetails`, sanitized Markdown, `HomeDialog`
and the shared color/type/spacing/control tokens. Preview is separate from selection;
links and images in previews cannot fetch files or remote content. Filters change
visibility only; selected missing messages and exact artifact revision/hash pins remain
visible and removable. The existing frozen Before joining review remains authoritative.

Only existing source metadata supplies author, time, type and artifact availability.
Unknown author/access and unrecorded progress classification stay explicit; the UI
does not infer them from prose, paths or membership. The existing retained-artifact
catalog is read lazily for an already shared source. A source without retained
membership explains its unavailable catalog rather than beginning sharing on preview.
Selection creates no file capture, access grant or automatic reply inclusion.

The focused offline fixture covers keyboard disclosure/focus, exact pins, filters,
touch geometry and narrow layouts in both themes with alternate appearance choices.
Fixture availability is distinct from rendered verification; see
[finding18 evidence and remaining gates](../evidence/symposium-starting-context-2026-11-21.md).

### Continuous ordinary discussion — 14 November 2026

Sharing an ordinary chat extends its existing `ChatArea` and `ChatInput`: one
scrolling transcript and one mounted composer. Rich ordinary blocks, live replies,
permissions and recovery controls retain their original owners. Source echoes use
conversation/message/command identity; independent equal text remains visible.
Transcript order follows retained sequence, without comparing independent clocks.
Within one ordinary source, start sequence orders finished and live rows together,
even when completion or reload supplies them out of order. Exact command and source
aliases connect these rows to shared history; an ambiguous multi-prompt packet does
not supply an invented reply target. Completed replies retain the canonical quoted
prompt so the link survives reconciliation and reload.
Automated assignments display their retained agent origin separately from operator
authorization in Message details. Historical records without that origin are not
retroactively attributed. Shared seat accents use first membership order, retaining
removed seats' slots across reload. Additional slots derive from the shared palette
and semantic text token. The same assignment feeds bubbles, recipient marks and
seat labels. Activity headers identify their actual speaker and use readable tool
summaries; technical arguments remain in the existing expandable tool detail.
Native delivery packets are suppressed by exact command identity; each projected
operator body keeps its own identity. Source rows awaiting reconciliation follow
their command rather than moving into the pre-sharing history.
The fifty-message live window does not retire earlier bodies or command anchors.
On reopen, existing authorized event pages reconstruct retained sequence history
before native rows are exposed; later refreshes read only the new event delta.
Failed or cancelled reads preserve the prior complete presentation and its recovery
controls without publishing a partial reconstruction.
Opening a joined participant's history requires the server's verified begin and
continuous linked-join relation. That route shows only the participant's native
history, canonical delivered prompts and its replies, with exact packet suppression.
It preserves the draft and existing tools/Stop owner, while Open shared conversation
returns replies to the source conversation. History inspection cannot join, send,
interrupt or edit shared policies through that relationship-selection surface.
Imported SDK history with no current shared association stays in its ordinary
transcript and composer after a server-proven `ordinary_history` observation.
That observation does not create a discussion or authorize joining or inference;
an imported session with a current association still requires safe qualification.
Check original request also recognizes exact durable SDK cancellation before input
dispatch. It releases the pending operation while retaining later draft edits,
without manufacturing SDK acceptance or replaying the request. A missing echo,
an error label or generic cleanup alone remains uncertain.
The responsive input portal retains draft, attachments, context, selection and focus
through status qualification; its routing updates independently of source activity.
An exact current send's correlated assignment or fork transfers the existing input,
later edits and remaining queued prompts. Unrelated navigation retires that input's
dispatch fence; late assignments cannot transfer it to another conversation. The
original agent's Stop and a retained shared request's Stop keep separate owners
behind one selected-agent Stop action, including when a reviewer request is
uncertain while the original agent runs. Selected running agents can receive
an exact-command correction through Steer; each agent retains its own receipt.
The initial explicit recipient remains the original agent. Saved empty choices stay
empty, with Choose who replies focusing the inline recipient controls. Screenshot
attachments retain ordinary paste, preview and delivery behavior. Refresh checks
stale state; uncertain sends and Stop keep their original request identity.
The ordinary shared recipient trigger displays @ with stable selected-agent color
marks. Recipient names expand and collapse inline without a popup; the default
collapsed toolbar retains its existing icons. On narrow widths the optional names
strip can use a second line and remains collapsible. Agent activity, sharing
policies, preview, Details, Chat settings and Add agent stay in the top Agents
dialog; the composer does not duplicate that activity roster. Send occupies the
existing Stop slot while the selected agents run. Lightning steers; the existing
Queue icon sends a follow-up through the shared delivery owner. These action
buttons remain icon-only with explicit accessible names and tooltips. An uncertain
request prevents conflicting delivery to its recipients while other agents remain
selectable. Replies integrate the agent name and stable agent accent inside their
existing bubble; timestamps use recorded source time. Keep
the existing microphone, resources, tools and context wheel mounted. Until
per-agent usage is available, the wheel identifies its original agent explicitly;
changing reply recipients must never relabel that agent's usage as another's.
Composer draft changes must not rebuild unchanged transcript inputs or trigger a
scroll-to-bottom effect. New reply content still follows the retained reader intent;
reading earlier replies and source navigation keep their scroll ownership.
Active ordinary sharing also keeps participant names visible in its existing header
action. On phone the named trigger takes the former metadata summary's space;
settings retain those details. The bot, back, access, settings and new-chat controls
keep their owners and touch targets. The existing name/count container rules reserve
the readable source-name track and collapse additional names at narrow widths.
At enlarged text sizes the existing heading actions wrap within the chat width;
the compact name track reserves room for the adjacent participant count.
This restores the approved `symposium-fresh-agent` surface using existing controls
and tokens; it introduces no new visual theme or dispatch authority. See
[slice 1 evidence](../evidence/symposium-integrated-conversation-2026-11-14.md).

### Phone setup and deliberate sharing — 13 November 2026

Dimitri's phone test rejected the long Add agent form and its unexplained disabled
review button. The ordinary application setup now reuses the compact settings rows
and `QuickSettingsChoices` within its own navigation scope. Name and purpose appear
first; Agent, Account, Model, Thinking, Where it runs and Starting context open their
existing editors on request. Back, Done and Escape return to the originating row.
The configured ordinary default repository is used without a separate repository
choice (Dimitri's explicit correction, 16 November 2026). The server resolves a
fresh account-bound preparation before freezing the review; an alternate repository
remains optional in Where it runs. Missing defaults or unavailable preparation keep
the review visibly unavailable. The built-in Default Mitzo selection is pinned explicitly before
capture; an empty library selection must never stand in for that reviewed identity.
Legacy retained/reference surfaces preserve their existing owner and expanded fields.

Unknown sharing policies use disabled indeterminate checkboxes and an explicit
unchecked-evidence message. Future-reading/default-reply choices do not prohibit a
later deliberate share of earlier messages. The ordinary transcript's Share excerpt
action opens Send selected messages with explicit recipients. This uses the existing
context-review and forwarding owners, excludes automatic readers from that deliberate
audience, preserves the prompt draft and cannot attach the forwarding review to a prompt.
The dialog stays mounted independently of the active composer. Previously selected
unavailable agents remain removable, and a retained uncertain send exposes its recovery
controls after reload even without a fresh source review. A separate Review message
delivery status action stays outside the composer switch, including while an ordinary
reply streams. It opens the original recovery controls without requiring a new send.
The compact setup bounds its grid children to the dialog body and flattens the ordinary
paired picker wrappers into full-width rows. Phone browser checks require contained
inputs and vertically stacked Model/Thinking rows; screenshots exposed the missing
wrapper rules even though the earlier interaction assertions passed.
Review failures retain a readable error and collapsed Technical details with stage,
stable code and original request reference. Private exception payloads are not rendered
or logged. Earlier approval references and protected checks remain intact; source checks
and synthetic application tests do not establish physical-device acceptance.

The shared `ConversationAgents` surface follows the approved fresh-agent mock:
compact participant header, one Agents dialog, inline Reads future discussion /
Replies by default, a separate read-only conversation preview, and fresh Add agent
setup. `HomeDialog`, `useMotionPresence`, `UiIcon`, ordinary account/profile fields
and shared color/type/spacing/radius/control-height tokens own its presentation.
The dialog body scrolls independently of the heading/footer; narrow participant
names truncate instead of increasing header height. Checkbox/radio geometry is
explicitly bounded so the shared full-width input rule cannot push labels offscreen.

Participant dialogs own their profile, account/model and repository editors.
`ConversationAgents` clears the source chat's quick-settings navigation context
at its boundary: React portals retain context, and otherwise these editors can
project into the source chat's hidden settings slots. Verify Add agent inside
`WorkspaceControls`, as well as in standalone dialog fixtures. Closing or editing
participant setup must preserve the source chat's settings and drafts.

Ordinary chat retains its actual `ChatInput`, voice, attachments, commands, resources,
queue and lifecycle controls. `ComposerResponders` adds an explicit stable-ID @
selection without replacing that input. The retained native adapter also renders
`ChatInput`, but keeps text-only single-recipient approval and its original Stop /
uncertainty ownership. It does not acquire ordinary dispatch or multi-recipient
support through this presentation change. Existing native settings remain on request.

Policy changes require an actual supplied owner. Fresh setup uses the ordinary
catalog and retains editable intent; its review action stays disabled without
trusted source/capacity/preparation composition. No preview content is represented
as a frozen server review. Exact artifact selection, joining-brief confirmation,
ordinary allocation/delivery and full shared-conversation composition remain later
integration work. Opening setup and previews does not call a model.

The 7 November shared-composer candidate connects ordinary collaboration owners
to these controls. After joining, it retains ordinary history and adds the shared
`CollaborationTranscript` and existing `ChatInput`. It uses the existing tokens,
focus/motion behavior and Agents dialog; no new visual variant is introduced.
The bounded text-only route requires one explicit @ responder and current server
readiness. Refusal leaves the draft editable; uncertain delivery exposes Check
original request. Rendered acceptance of this integration remains outstanding.
The approved fresh-agent ledger and reference images retain their accepted bytes.

The all-intercept `symposium-approved-design` fixture renders the actual mobile /
desktop chat screens with simulated data. It checks WebKit, mobile Chromium and
desktop Chromium, 320/390/1280px, light/dark, Mint/Georgia and Teal/System,
body overflow, reachable footers, separate recipient drafts and history previews.
The fixture-only preview banner is hidden during captures so it cannot cover the
actual header. Captures are UI evidence, not live admission or provider qualification.

Inspected captures: [mobile conversation](assets/symposium-conversation-mobile-dark.png),
[mobile Agents](assets/symposium-agents-mobile-dark.png), and
[desktop fresh setup](assets/symposium-setup-desktop-light.png).

Native excerpt sharing remains in Message actions, guarded by exact source identity /
membership generation and explicit recipients. Agent Details retains reusable-profile
drafting through its original owner. Opening either action does not deliver context
or grant account access. Retained native conversations direct fresh-agent setup to a
new ordinary chat; no existing history or provider thread is moved.

The integrated retained transcript shows speaker and role first. Its native Message details disclosure preserves the exact historical account/model/thinking/artifact provenance on request; it never substitutes the agent's current settings for a past reply.

Agents and Share excerpt use the established portalled-dialog motion pattern: `useMotionPresence` retains the dialog body for exit, while `HomeDialog.inactive` immediately removes the closing portal from interaction and accessibility. The Agents opener receives focus explicitly so WebKit can restore it after a pointer-opened dialog closes.

Retained recipient selection is locked while its queue receipt is pending, keeping the submitting shared composer mounted. A confirmed receipt clears only the submitted draft; edits made meanwhile remain. Read-only agent previews include both authored replies and that agent's delivered prompts/excerpts with their original receipt states.

## Compact chat settings (16 October 2026)

The approved compact popover supersedes the earlier full-width settings layout.
It reuses WorkspaceControls, AgentSettingsFields, the real account/model/agent
pickers and ChatExecutionPicker. Account and Model/Thinking come first, followed
by Agent and the two OpenShell/Local Mac controls. Repository preparation retains its existing
account-bound controls. The original monochrome
OpenShell asset stays visible. Existing account confirmation, repository locks
and bound-runtime rules remain authoritative; display changes grant no capability.
The 24rem popover width is structural component geometry, bounded by shared page
gutters. Its opaque surface uses the common tokens, with one scrolling body and
reachable close/Done controls. Short-screen bounds are measured in rendered pixels.
Settings motion uses the shared popover presence and retains the mounted fields.
The trigger’s accessible name includes its visible Settings label and selected context.

The 17 October restoration brings back the earlier approved **Account & model**
and **Agent & workspace** groups and accent-colored heading from
[the retained approved design](assets/approved-chat-settings-teal.png).
The compact popover geometry, full-width composer and primary Run on controls
remain in place. Account defaults, clear-default and model refresh live in the
closed **Account options** disclosure; required account confirmation and catalog
warnings remain visible. This reuses `chat-settings-group`,
`chat-settings-advanced`, `UiIcon` and the existing semantic/spacing/type tokens.
Opening settings starts its scrolling body at Account while preserving mounted
selections, confirmation state and composer drafts. Both mobile and desktop use
the same field set.

The restoration passes 107 design checks, 83 focused component/page regressions
and 17 intercepted browser checks including browser startup. The browser fixture
uses the real `AccountModelPicker` with synthetic catalog responses and covers
saved defaults, refresh, account/model/thinking selection, dismissal/focus,
retained drafts and reopening at Account. Inspected captures show
[390px mobile dark](assets/restored-chat-settings-mobile-dark.png),
[1280px desktop light](assets/restored-chat-settings-desktop-light.png),
[320px mobile with larger text](assets/restored-chat-settings-short-mobile-light.png)
and [300px-high desktop with larger text](assets/restored-chat-settings-short-desktop-dark.png).
Constrained panels reduce header/footer padding using the shared spacing scale
to keep a complete runtime row reachable while retaining 44px actions. Themes,
Mint/Teal accents and Georgia/System fonts remain effective. Workspace builds and
frontend TypeScript checks pass; `npm run test:ui` reaches Vite but exceeds the
required local 1 GiB heap, so full production build acceptance remains with CI.
These fixtures start no backend and make no model calls.

New and existing composers use the full chat pane with the same shared gutters.
Commands, image attachment, Terminal, Resources, collaboration, context, voice and
send/queue/interrupt controls retain their original order and behavior. Resources
keeps its icon, accessible name and resource count, without a visible text label.
The rounded composer row owns focus feedback; the textarea has no second square
focus box. Appearance preferences and larger text remain effective.

Missing web-access controls settle into an explicit unavailable state after bounded
attachment retries. A ten-second deadline bounds the complete read, including
response bodies and provider metadata, aborts stalled transport and restores Check
again. Late results cannot replace a newer retry. Check again exposes its pending
state, leaves the explanation visible and does not change permissions. Native
Symposium activation and integrated
review controls appear only in authoritatively classified native Symposium chats;
ordinary chat retains its separate existing collaboration action. An unavailable
native collaboration can copy its unsent text to a fresh saved chat draft. The
original conversation is retained; no provider binding or repository authority is
silently migrated.

Reusable profile drafts opens the existing editor in HomeDialog, including a real
empty or error state. The portal keeps the same editor and catalog revision when
moving between pending transcript cards and the dialog. Opening/closing performs
no save, preserves edits, and releases native modal/scroll ownership when closed.
HomeDialog’s optional open property supports this retained form; existing callers
keep their conditional modal behavior.

Offline component and intercepted browser checks cover dark/light Mint/Georgia,
320px/390px phones, 1280px desktop, 300px desktop height, keyboard dismissal, retained
selections/drafts, account and execution choices, icon-only Resources, rounded
focus feedback, opaque bounds and scroll-to-final-action. The real voice/commands/
resources/context fixture remains in coverage. No backend, credential or model is
used. Full application build and the complete UI suite remain CI acceptance.

Inspected captures: [desktop popover](assets/compact-chat-desktop-dark.png),
[desktop composer](assets/compact-chat-desktop-light.png),
[short phone settings](assets/compact-chat-mobile-short.png) and
[retained profile draft editor](assets/compact-chat-profile-drafts.png).

The shared Symposium transcript always uses All independently of the legacy compact-seat selection. Expanding an anchor-only chat must retain every agent’s finished and streaming replies. Independent previews refresh after completed replies, delivery changes and a five-second fallback; closing cancels their read and removes their timer/listener. Refreshing retains the existing history while the next page is read.

## Retained Telos source navigation

`TelosItemSources` keeps originating exchanges in Sources and preserves unknown
legacy selection, author and dates explicitly. The existing output list excludes
`source_capture` packets. Opening a reviewed source resolves its retained proof
and navigates to the full ordinary chat at its recorded exchange; it creates no
session and changes no account, model or assignment. `TelosSourceWorkLink` reuses
`SessionWorkLink` in one compact contextual row with shared gutter, control-height,
spacing and text tokens. It adds no second back action or settings surface.
Generic conversation associations remain available in Resources through
`ConversationWorkLinks`, including every item sharing one original discussion.
S8 composes this same association into the complete approved item/chats/work row.
Source navigation fences late responses on chat/item changes and leaves the
ordinary transcript, composer, Resources, settings and history intact. Offline
source browser fixtures cover narrow mobile and desktop, light/dark appearance,
alternate accent/font, source anchoring and the return link.

The originating transcript also shows one reciprocal created-item link at each
retained creation's exact message/provenance boundary. Ordinary chat discovery
reads canonical origin associations and their immutable source packets with four
bounded readers; it does not choose a latest global item or label adopted sources
as creations. The explicit inspected snapshot retains its own loading/unavailable
fence. The inline link uses the existing receipt row, UiIcon, semantic tokens and
44px control; its title is the retained creation summary and its target is the
canonical item identity. Confirmed same-chat source saves invalidate these reads
immediately through the shared source-save notification; the notification itself
supplies no creation card or access authority. The caption states the recorded selection mode and
message count. Durable event sequences are not presented as message ordinals or
a contiguous range for sparse selections.
Shared collaboration transcripts do not discover ordinary origins using their
aggregate ID; their existing per-message author/source scope stays intact.

The selected tree path reveals ancestors as canonical records hydrate. Each newly
arriving ancestor opens once; normal refreshes preserve manual Collapse and
Collapse all. Reopening the chat tree reveals the selected path again, with the
original same-chat composer/draft and shared focus/motion retained. Focused
component/design/type checks and intercepted mobile WebKit/desktop Chromium
light/dark Mint/System and Teal/Georgia captures cover these changes. These are
synthetic component fixtures; matching official-build actual application retakes
and full combined CI remain separate acceptance evidence. Approved references,
ledger revisions, palette, typography and geometry are unchanged.

## Frozen Symposium joining review (16 October 2026)

The owner-driven Before joining surface follows the approved
`symposium-fresh-agent-review.html` flow and `06-fresh-agent-context-review.png`:
back/title/close, fresh-session separation, context mode and counts, an attributed
included-context disclosure with exact saved artifact versions and filenames,
the editable joining brief and its original explanation, the flat Agents policy
row, and left-aligned Back / Join conversation. Brief edits request a new frozen
review in the same screen; no extra review step or manual freeze control is added.

`HomeDialog` supplies an optional shared back affordance. Existing callers retain
their header layout. The review uses `UiIcon`, shared semantic colors, fonts,
spacing/type/radius/control-height tokens and existing dialog focus/motion owners.
The 32.5rem maximum width reproduces the approved 520px structural dialog geometry;
the content height subtracts its two 1px borders to prevent an outer scrollbar.
The body scrolls independently while the heading/footer remain reachable.
Review-only typography, button and field rules preserve the other accepted dialogs.

The application must explicitly supply the authenticated source/capacity/ordinary
preparation owner. No production owner is installed by this presentation slice;
ordinary setup therefore retains its explicit unavailable review state. Display
metadata must identify every exact artifact pin before confirmation. Confirmation
uses the exact server-returned snapshot, settings and request identity; uncertain
review/confirmation retries retain their original complete request. Back / Review
resumes the edited frozen brief when setup is unchanged; closing and reopening
also retains failed initial review attempts and their Check again action. Only an
explicit setup change creates a new review intent. Pending joins
recheck their original receipt. Only an authoritative linked receipt closes the
review and permits a new fresh setup. Full application restart discovery remains
with the future ordinary owner; this UI introduces no receipt/session store.

Focused offline hook/component/HomeDialog/design checks pass (144 tests), with
focused ESLint and source-alias TypeScript checks. Runtime manifest/source-closure
checks also pass (164 tests including the focused UI checks). Correlation IDs and
review hashing use the shared browser-crypto helper on supported remote HTTP
without secure-context UUID/SubtleCrypto APIs. The intercepted browser fixture
uses synthetic callbacks and no backend, credentials or model. An independent
reviewer compared the final code and five actual component captures against the
approved HTML and screenshot: [desktop dark](assets/symposium-joining-desktop-dark.png),
[desktop light](assets/symposium-joining-desktop-light.png),
[320px mobile top](assets/symposium-joining-mobile-dark.png),
[320px mobile scrolled](assets/symposium-joining-mobile-dark-bottom.png), and
[390px mobile light](assets/symposium-joining-mobile-light.png).
Desktop/mobile checks cover light/dark, Mint/Georgia and Teal/System, exact context
content, long brief scrolling, pinned/reachable controls and retained edits.
The full browser acceptance run is recorded separately with the PR checks.
These captures qualify this bounded presentation, not application admission,
saved-file artifact access, all-account/runtime operation or native iOS behavior.

## Native biometric enrollment

Native login offers an unchecked **Enable Face ID on this device** option (or the
device's biometric label). Its description states that the passphrase is saved in
secure device storage and protected by the enrolled biometrics. Failed legacy
unlocks explain how to enroll after signing in. Enrollment failures remain visible
and let the user continue with passphrase login by unchecking the option. This
uses the existing login form and buttons, shared semantic color/type/spacing
scales, and a checkbox label with the shared minimum control height. No new
palette, font, motion or dialog pattern is introduced.

The all-intercept `login-biometric` fixture renders the actual login component
with a synthetic native bridge, at 320/390px mobile WebKit/Chromium and 1280px
desktop Chromium. Dark Mint/Georgia and light Teal/System checks cover unchecked
consent, keyboard toggle, wrapping, horizontal overflow, visible actions, minimum
label height and protected storage arguments after login. Inspected captures:
[mobile dark](assets/face-id-enrollment-mobile-dark.png) and
[desktop light](assets/face-id-enrollment-desktop-light.png).
These offline checks use synthetic credentials and no backend or model calls;
real iOS Keychain/Face ID prompts still require separately authorized device testing.

## Cold launch and offline quote handoff

`StartupScreen` is the single full-screen brand surface while `ProtectedRoute`
validates the existing session. The underlying application root is inert only
while this surface is visible; authentication success or login redirection restores
normal interaction immediately. The decorative animation does not grant access,
retain a ready page, or change existing timeout/retry/logout rules.

`LiquidLogo` samples the existing wordmark into bounded round droplets. One fall,
a shallow spread, and a gathering rebound resolve into the original wordmark.
Sampling, theme color and geometry happen once; animation frames perform no
layout reads. Device pixel ratio is capped at two, and resize, backgrounding,
unmount and Reduce Motion stop the animation. The shared motion helper contracts
the wordmark into the quote mark and flies that mark to the actual Today quote
link if it appears within a bounded window. Input never waits for either flight.

The sixteen approved absurd phrases are selected once and retained through retry.
After the introductory motion, a locally available attributed literary quote
appears. Published daily selections and the quote visibility preference are cached
by API origin. After Today loads, optional, cancellable reads prepare the next
seven server-selected dates. A bundled approved quote covers first launch or a
cache miss without claiming to be that day's server selection. No workspace data
or credentials enter this cache. Real connection failures retain an explicit
message and Retry below the quote.

The new decorative liquid/quote/handoff timings live in `tokens.css`. All colors,
fonts, spacing and text sizes use the existing semantic tokens; the logo's 256:94
geometry and bounded 32rem reading width are structural. The entrance phrase keeps
its position when the quote appears. The standalone launch surface owns viewport
coverage; it adds no second visible collection masthead or navigation.

Offline actual-component browser checks cover 320px mobile WebKit/Chromium and
1280px desktop Chromium, dark Mint/Georgia and light Teal/System, fast success,
slow success, retry, missing cache, expiry/login redirection, Reduce Motion,
larger text, scrolling, keyboard Retry, 44px touch controls and uninterrupted
input during the home handoff. These fixtures intercept all requests and use no
backend, credentials or model. Inspected captures:
[mobile logo](assets/startup-logo-mobile-dark.png),
[mobile quote](assets/startup-quote-mobile-dark.png), and
[desktop quote](assets/startup-quote-desktop-light.png).

Focused unit/design checks, workspace package builds and frontend type checking
pass. `npm run test:ui` reached the production Vite build and exhausted the required
1 GiB local heap; the full build/application browser suite remains CI validation.
This verifies frontend behavior, not a measured iPhone cold-start speedup. Physical
Face ID/Keychain and device startup timings remain separately authorized device
checks. Staging and production are untouched.

## Reviewed API tool configuration

Tool library retains its compact cards, filters and profile usage. Configure API
tool opens an inline `MotionPresence` disclosure with the existing labelled
fields, quiet actions and status/error patterns. The first template reads one
Home Assistant entity. Connection selection reuses existing managed connections;
there are no endpoint, method, code, header or credential editors. Implementation,
input/output mapping and documentation are available on request. Published cards
retain their reviewed template, source path and fingerprint in Details.

Save draft, Verify API read and Publish tool remain separate actions. Verification
explains its API read and reuses the existing app reauthorization. Failed saves
and verification retain input. Editing invalidates local proof; Escape/Done
returns focus and closing preserves the mounted draft. Cancel aborts verification through the retained-owner IPC boundary; owner drain waits for the actual request cleanup. Request cancellation and its deadline use AbortController with listener/timer cleanup so supported older WebKit does not require newer static AbortSignal helpers.
Colors, fonts, spacing, focus, control height and motion use shared styles; no
new CSS or palette is introduced.

The all-intercept actual-page fixture covers 320px mobile WebKit/Chromium and
1280px desktop Chromium in dark Lavender/System and light Teal/Georgia, keyboard
focus, retained edits, failure/retry, publication, 44px actions and scrolling.
These checks use fake responses without backend, credentials or models. Full-app
build/browser acceptance remains a separate CI gate. The application shell and
advisor/editor placement are unchanged.

## Approved interface contracts

The [approved-design ledger](approved/README.md) records human approvals and pinned
references separately from implementation captures. Read it before changing an
existing surface or resolving a UI conflict. Feature work and rebases preserve the
active design; intentional changes need a new explicit user approval and an appended
revision. Tests and reference hashes are protections, not baselines to rewrite when
an unrelated feature changes the screen.

Chat settings uses the shared `QuickSettingsField` pattern: an ordered summary list
opens one retained editor at a time. Back and Escape return through the sheet and
restore focus. Account/model locks, explicit confirmation, repository preparation,
existing action callbacks and unavailable choices retain their original authority.
Summary rows are portaled into ordered slots so visual and keyboard order agree.
The header and surfaces use neutral tokens; Done uses the selected action accent.
`SettingsBrandMark` uses the existing OpenShell mask and vendored OpenAI/Claude SVG
marks (LobeHub icon assets); unknown model identities remain unbranded. The 18px mark
is icon geometry; controls still use the shared 44px minimum. Claude's brand role
is defined for both themes in tokens.css and is independent of the user's accent.

## Telos ordinary role setup

Telos role entry reuses the existing item detail actions and opens the full ordinary
chat settings, renderer, composer and Resources. It adds no settings menu, reduced
advisor form or alternate runtime. Item/lead return links use the shared chat context
row; exact reviewed pins are available in its native details disclosure. The context
region is bounded to 35vh as structural viewport geometry so the ordinary transcript
and composer remain reachable at large text sizes.

Advisor proposals reuse RepositoryChatPicker controls inside the ordinary transcript.
Its transcript modifier prevents flex shrinking and delegates scrolling to the chat,
so proposal fields and Save remain reachable rather than collapsing into an inner
scroll strip. Existing semantic tokens, type, focus, control geometry and appearance
preferences remain effective. The ordinary draft owner retains text/images/context
through silent role binding and first-send consumption.

On the supported Local Mac OAuth Codex route, Repository None prepares an ordinary
workspace from the server’s readiness receipt. Other execution choices retain their
selected intent and an actionable refusal. The existing primary control confirms
role setup after review; readiness and rendering never start a command. Draft storage
retains the exact preparation, immutable reviewed settings, presentation and request
identity across reload and unknown outcomes. Device-storage failures keep replacement
locked. Only an exact durable pre-allocation rejection permits explicit re-review and
a fresh confirmation. This reuses the existing setup card, status/alert text, composer
and controls, with no new style or motion pattern.

A bound ordinary workspace uses the same chat settings, transcript and composer.
Its prepared first command keeps the original account, model, thinking, agent and
execution choices fixed. A matching consumed receipt refreshes its command phase;
future model/thinking choices then use the existing continuation controls. Unknown
delivery keeps the original command and draft for explicit recovery in More options.
Workspace details say Conversation files and show that a Git branch does not apply.
No new settings, storage owner or motion pattern is introduced.
The shared compact Agents control clips its flex label with the existing ellipsis
pattern, preserving its full accessible name, fixed icon space and shared control
height at narrow widths and large text sizes.

Ordinary conversation files reuse the existing viewer, optimistic editor and file
options. Root discovery retains the selected chat; verified ordinary metadata
withholds Git/worktree controls, while unverified metadata withholds root choices.
Loading a different chat or document retires the previous UI read and callbacks,
including a return to a previously selected chat. Server file admission remains
authoritative. Existing editor drafts, conflict review, download and return links
keep their original session/path scope without a new editor or storage owner.

The scoped offline role fixture checks source-only lead setup, full refinement/child
advisor chat, uncertain setup/reload recovery, normal settings, retained unsent draft,
expanded context pins and proposal saves at 320px WebKit/Chromium and desktop Chromium,
dark Mint and light Teal/Georgia, larger light-theme text and keyboard activation.
Traffic is intercepted; real transaction/admission behavior has separate inert-driver
regressions. See [S4 ownership and qualification](../features/telos-s4-role-bindings.md).

The combined branch preserves the separately approved ordinary Quick sheet and its
protected checks. Current captures: [320px mobile settings](assets/telos-role-settings-quick-sheet-mobile-dark.png)
and [desktop settings with larger text](assets/telos-role-settings-quick-sheet-desktop-light.png).
These are implementation evidence; all approved Telos and settings references remain unchanged.

Initial S4 captures: [mobile ordinary settings](assets/telos-role-settings-mobile-dark.png),
[desktop settings with larger text](assets/telos-role-settings-desktop-light.png),
[mobile proposal fields](assets/telos-advisor-fields-mobile-dark.png),
[mobile child Save](assets/telos-advisor-save-mobile-light.png), and
[desktop refinement Save](assets/telos-advisor-save-desktop-light.png).
Leaf work items retain Choose worker and Refine item; Add child is reserved for
explicit parent kinds. This follows the frozen leaf Overview/Work distinction,
using canonical kinds rather than inferring kind from a child count. Fresh captures:
[320px dark leaf](assets/telos-leaf-mobile-dark.png) and
[desktop light leaf](assets/telos-leaf-desktop-light.png).
The expanded run passed 24 route scenarios plus two browser startup dependencies;
the startup checks are not additional role journeys.

A durable server proof that a reviewed request was rejected before allocation
retains its original input in device history and enables Review updated brief in
the same primary control. Reload does not review or allocate automatically. An
explicit review precedes a fresh confirmation and new request identity. Unknown
or late conflicts retain the original request for exact replay; failed device
storage keeps replacement locked. These states reuse the existing alert text,
primary control, ordinary settings and composer without a new surface or tokens.

## Retained Telos context readability

`TelosLinkedContext` presents Overall goal, Parent outcome, This item and Done when
in that order within its existing native disclosure. Human text explains the work;
opaque source/message/block identifiers and hashes stay in retained context and
exact navigation/material actions. Existing payloads without parent/material titles
use truthful Parent item and Retained material revision labels. This presentation
does not enrich the immutable DTO with guessed names or dates.

Navigation reuses `session-work-link`; retained-material actions reuse
`home-secondary`, both with the shared control height. The existing bounded chat
context region leaves the ordinary composer reachable. The isolated actual-component
fixture checks 320px WebKit/Chromium and desktop Chromium, dark Mint/System and light
Teal/Georgia at 160% text, keyboard disclosure, scrolling, exact retained links,
material error visibility and unchanged unsent composer text. Captures:
[mobile context](assets/telos-linked-context-mobile-dark.png),
[large-text material error](assets/telos-linked-context-mobile-light-error.png),
[desktop context](assets/telos-linked-context-desktop-light.png).
These focused renders omit the application shell. Final full-app context names,
combined-source UX and S5a acceptance remain separate checks; frozen references and
the approved Quick Settings sheet remain unchanged.

New reviews retain human names in a separate immutable presentation, pinned to
the complete reviewed selection. The existing disclosure uses authorized goal
and parent titles, retained source title/date, and exact material revision
title/filename/date. Source-capture records use Reviewed source record as their
readable filename label; their original filename and exact download remain intact.
Missing historical presentation retains the generic labels above. A present
invalid presentation displays Reviewed context labels unavailable and never
fetches current replacements. The versioned review envelope and setup wrapper
leave retained role selections, guidance and task hashes unchanged. Focused
canonical-data mobile/desktop light/dark renders cover the labels and existing
actions; whole-shell qualification and complete S5a acceptance remain separate.

An active Telos role setup omits the empty-chat welcome decoration on both
layouts. Its canvas/wordmark must not overlap the preparation notice, review or
recovery controls, including when navigating from an ordinary empty chat with
normal motion. The ordinary empty chat retains its existing replay animation;
settings, composer and drafts keep their existing behavior.

## Telos numeric priority

The approved additive priority amendment uses `TodoPrioritySelect` in the current
item header and a compact `P<n>` badge in each recursive item card. The native
select inherits the shared font, semantic colors, control height and focus rule.
Pending saves disable the field; failures announce uncertainty beside the field
and preserve the last confirmed value. The item route owns this pending/error
state across the legacy-to-canonical header handoff. Hydrating a canonical record
must not discard a refusal warning or enable another write while one is pending;
the current record remains authoritative for the displayed confirmed value.
Existing grouping, sorting and navigation
remain unchanged. This is not the later S7/S8 workspace implementation.

The intercepted `telos-priority.spec.ts` fixture covers the actual responsive workspace
on 320px WebKit/Chromium and desktop Chromium in dark Mint/System and light
Teal/Georgia with larger text, keyboard focus, save/reject/reload and matching
badges after navigation and immediately in the mounted desktop tree after saving.
The list cache publishes confirmed changes to all consumers; per-item writes
remain ordered across detail remounts. See [the amendment](../features/telos-priority-scale.md)
for API/persistence ownership and its relationship to the frozen r1 design.

Inspected implementation captures: [phone header](assets/telos-priority-mobile-dark.png),
[phone badge](assets/telos-priority-tree-mobile-dark.png) and
[desktop with larger text](assets/telos-priority-desktop-light.png). These preserve
synthetic fixture evidence rather than replacing the approved reference.

## Device continuity

Phone and web remain subscribed to the same conversation when a new message
moves runtime control between them. Handoffs keep pending approvals, streaming
content and the local composer draft. Legacy `session_takeover` notices produce
no transcript card or local idle transition. Reconnect restores delivery without
displacing a connected driver; exact command retries cannot displace a live newer
driver. A disconnected driver can still be recovered.

The isolated offline `device-continuity.spec.ts` fixture uses the actual protocol
parser, message reducer, ChatArea, permission card and ChatInput. All six checks
pass on 320px WebKit/Chromium phones and 1280px desktop Chromium in light/dark
with Teal/Georgia. It verifies live and replayed notices, retained approvals,
continued streaming, composer content and keyboard focus. Inspected captures show
[phone continuity](assets/device-continuity-mobile-dark.png) and
[desktop continuity](assets/device-continuity-desktop-light.png). These focused
renders omit the shell. The full-app activity fixture also covers a legacy
handoff during a reply; broad app builds and browser acceptance remain in CI
under the host's 1 GiB local heap limit. No backend or model is used.

Live approval requests, resolutions, expiry and abort events use the same current
v2 subscriber list as both interfaces, alongside the owner and legacy observers.
Physical attachment identity deduplicates decorated transports. Offline harness
and real chat-registry fixtures resolve pending approvals after handoff, deliver
later requests to both devices, and cover joining/unwatching subscribers, closed
or failing sockets and expiry/cancellation. The browser continuity fixture also
verifies resolved/expired cards disappear while the draft, focus and live reply
remain intact. No approval scope or decision authority is added by subscription.

## Research activity

Ordinary tool use and reasoning share the existing Activity disclosure. Only groups
with real delegated agents use Agents at work. The summary prefers the latest tool
and its readable destination; reasoning-only groups use a short plain heading.
Reasoning details start collapsed, including during streaming. Completed successful
website reads join the group, while pending reads, errors, access decisions and
search results (including Google suggestions) stay visible. Existing speaker
boundaries, reply collapse, shared MotionPresence, focus restoration and setup cards
remain in place. No new tokens, palette, layout scale or motion were introduced.

Offline fixtures use the real ChatArea and shared styles on mobile WebKit/Chromium
and desktop Chromium, dark Mint/System and light Teal/Georgia, including 320px,
large text, keyboard activation and reduced motion. Inspected captures show
[mobile activity](assets/research-activity-mobile-dark.png) and
[desktop activity](assets/research-activity-desktop-light.png). These isolated
renders use intercepted traffic and no backend, credentials or model calls.

Operator-origin pause receipts use the existing control card, stage labels and
recorded evidence. They explicitly say “Requested by operator”; null coordinator
conversation and priority identities do not become placeholder names or record
requests. These cards retain actual requested/acknowledged/applied/released stages
and publication revalidation warnings. Their root-wide Resume action belongs to
the lifecycle controls; an individual card does not expose the coordinator-only
“Release held leads” action for an operator pause. Existing coordinator cards keep
their priority, conversation and release behavior.

## Telos outcomes and item workspace (S7)

The approved r1 Telos tree remains pinned by artifact identity and SHA-256 in
[telos-workspaces/README.md](telos-workspaces/README.md). `TelosOutcomesTree` uses
shared `UiIcon`, semantic tokens, spacing/type/radius scales, control height and
keyboard focus. All outcomes stays first; category pins, discovery, query and
expansion persist on this device. Categories come from canonical records, while
legacy profile filtering remains available in the explicit original-record fallback.
That fallback fills the desktop shell with one compact heading/action bar; it does
not inherit the old fixed mobile page width after the focused-route migration.
Kind labels never come from child counts or source profiles. Current-role links
are read through the existing work client; the row enters the workspace Chat tab
and the existing role owner performs setup. It never allocates from a tree read.
Canonical discovery reads the full collection independently of the legacy profile
filter. Recovery, direct navigation state and item Back retain cross-profile All
outcomes while the filtered fallback keeps its own profile preference. Refresh
rechecks both cache-backed collection owners; identical URLs share one HTTP read.

Home work pins start a fresh explicit item trail and retain their Home URL and
opaque route state. Back pops parent items first, including while the child record
is loading or unavailable, then restores that validated Home context. Direct item
opens keep the collection fallback; ordinary session pins keep their conversation
route. Files, saved outputs and source-chat returns carry the same navigation state.

Task review uses the existing TaskNode controls and raw evidence fields. A named
inline-size container wraps titles, summaries and actions in narrow panes; evidence
preserves literal text with shared mono/type/spacing tokens and wraps long paths.
Controls and optional session links retain the shared 44px minimum. The focused
fixture checks the original 379-byte report, pending/done states, keyboard actions
and narrow/enlarged layouts; it is separate from actual application acceptance.

Mounted conversation rows in the collection and the focused item's Overview/Work
child trees share the canonical record owner's refresh generation. This prop is
required through the detail workspace, tree and row so omitted callers fail typing.
Refresh Telos, item updates and visible resume recheck failed reads, assignments
and kinds without remounting the row or creating another event subscription.
Superseded reads remain abort-fenced, including transports that resolve after abort.

`TelosItemWorkspace` retains the original brief beside its content on desktop and
below it on phones. One Back chevron returns through item history or the retained
collection. Back retains the expanded collection's scroll offset after discovery
and canonical records hydrate, including later row layout growth. Restoration
stops on user input and does not restart for the same collection visit. The item trail is retained for this session independently of artifact-selector
route state, so Files/dialog reloads preserve Back to the originating item. A fresh
collection entry resets that trail. The focused desktop item stays inside `DesktopShell`; `MobileShell`
continues to own collection branding/navigation. Parent kinds and legacy unclassified records with actual children expose Work; leaves
expose Overview, Chat and Materials. Existing role, source and saved-output owners
supply those entry points. Source exchanges, retained bytes and external links
remain distinct. The shared output title selects one exact ID/revision/hash dialog on the Work URL.
The workspace owns this dialog independently of the selected tab, so direct saved
links also open or report unavailable versions with Chat or Work remembered. Closing
removes only the saved selector and retains the current tab. The output list retains
its route owner by default for legacy detail views; canonical tabs share exactly one
workspace owner. Its File options Open bridges to the existing Files editor and preserves that Work
selection on Back. Output title/selector/version/close navigation and Files URL updates
carry the same collection scroll/profile/item-history state. Saving a new revision
in Files retains the original pinned return selector. Explicit saved-document references continue to use Files links and carry the same
collection return state through Files Back and item Back.
The output disclosure shows exact revision/hash, recorded save
time and source identity; unavailable author/date facts remain explicit. The original Context
section is a native, initially collapsed disclosure with populated readable labels.
New item restores an unsent planning prompt in the full ordinary chat composer.
Canonical record views invalidate on item events and visible resume. The published
priority owner supplies the selector, numeric projection and ordered confirmed-save
notifications; S7 consumes them in the header and P<n> tree badges, fences older
reads and retains acknowledged values through failed record refresh. The first
successful read admitted after acknowledgement reconciles that value even when
another client has since changed it. The existing work router promises private,
no-store responses from a fresh canonical transaction; synchronous invalidation
fences every earlier read. Numeric equality and timestamp guessing are not used as
a convergence condition. On phones the
priority control occupies a separate header row rather than collapsing beside long titles.
The item itself is a query container: below 48rem of available reading width, the
20rem brief stacks beneath the work area, including constrained desktop shells and
enlarged text. The boundary leaves room for both reading columns plus gutters;
viewport width alone cannot establish that room. Controls are checked against their
main-column bounds so clipped overflow cannot hide an overlap.

The October 21 corrective increment keeps the outcomes shell during initial
record discovery, publishes ready records while sibling reads remain pending and
retains the mounted workspace during refresh. Detail navigation without an original
snapshot uses a loading frame; a retained original snapshot stays usable during
pending reads, including the accepted Home/parent/Milestones return contract. Failed reads retain their item IDs,
API status/code or validation/identity category and explicit retry; available
original fields remain navigable alongside ready records. These diagnostics do
not establish the cause of a production failure.
When all canonical reads fail, the original cards remain the primary content.
A compact control row pairs a visible unavailable summary and retry; it includes
a failure count only when individual failed records are known. The native
disclosure starts collapsed; exact IDs/status/codes remain
available inside. Partial failures keep their failed original titles and diagnostics
upfront. Text retries use the shared labelled secondary action, whose width follows
the label, rather than the collection's square refresh-icon control. This keeps
original item actions reachable while preserving error visibility and recovery.
Search/category/filter context reveals matching paths initially; explicit collapse,
expand and collapse-all choices override that reveal and persist with the context.
Changing the context clears those collapse overrides.
The user-requested mobile item masthead now uses `MobileShell`'s existing branding,
top safe area and tab clearance. Its detail body stays inside that shell's available
height. Long titles retain the chosen UI font, wrap at the shared title scale and
have explicit line height. Overview sections have scoped shared type/spacing;
missing intent reads “Not recorded” rather than leaving two adjacent headings.
Focused component/read-owner tests cover state and semantics; S9 owns independent
actual-App/mobile geometry verification against the final official bundle.

The brief's 20rem column is structural reading geometry. Search wraps before the
actions at phone widths and uses five shared control heights as its preferred
basis. Output actions move below the copy so full hashes cannot squeeze titles.
On phones the existing row metadata/actions may wrap onto another line; short
priority/status tokens remain intact rather than shrinking into split words beside
a longer coordinator entry. Type size, indents and shared control height are retained.
Category discovery and recursive branches use shared `MotionPresence` disclosures; Escape restores the category trigger focus. Category discovery keeps its decoration inside an unstyled flow-root boundary so its border, padding and spacing collapse together, with no final layout jump on unmount. Native output disclosures require no extra animation lifecycle. No palette, typography,
shared settings reference or frozen approval changed.

Inspected all-intercept captures: [phone tree](assets/telos-s7-tree-mobile-dark.png),
[desktop tree](assets/telos-s7-tree-desktop-light.png),
[phone materials](assets/telos-s7-materials-mobile-light.png),
[desktop materials](assets/telos-s7-materials-desktop-light.png) and
[repository-backed brief](assets/telos-s7-software-desktop-dark.png) and
[900px shell with enlarged text](assets/telos-s7-workspace-narrow-enlarged-light.png),
[desktop retained-version dialog](assets/telos-s7-dialog-desktop-dark.png) and
[phone retained-version dialog](assets/telos-s7-dialog-mobile-light.png).
The focused fixture exercises actual pages/shells, schema-validated record/work
DTOs and the accepted canonical projector, with an inert protocol transport.
Checks cover 320px WebKit/Chromium, 1280px Chromium, light/dark, Mint/System and
Teal/Georgia, touch geometry, bounded copy/search, failure/retry, empty states,
recursive context search, pin persistence, navigation and reload. It makes no
backend, credential or model calls. These captures document interim implementation,
not a new approval or final CT13 acceptance.

Accepted MGMT `3077b7b4` fresh/upgraded schema exports are pinned in the narrow
S7 accepted-owner read test. It exercises the actual record router/client with
synthetic rows, preserving original IDs/dates, ordered categories and priorities
1–10. This proves read-side compatibility, with no live migration or new writer.

Accepted dependencies now include priority #1009, canonical records #1027,
recovery #1029, incident handling #1028, S5a reviewed presentation #1030 and
Shared B saved-artifact/privacy fences #1020. The consumer preserves their
published contracts; role setup and runtime ownership remain with foundation.
S5a owned CT01–06 acceptance does not establish parent UX or live runtime acceptance.

Open integration boundaries include the accepted S5b runtime contract, final CT14
persistence and independent acceptance on the combined sources, the work API's
missing authoritative attention classification (Needs you stays unavailable),
collection-wide record/category projection (currently bounded per-record reads),
and coordinator setup from its existing owner. S8 owns the chooser, ordinary
header and collapsible chat tree. Full application builds and browser checks run
in CI under the host resource limits. S7 and parent acceptance remain open; the
fixture evidence does not establish staging, production or live runtime qualification.

## Retained artifact inspection

Work output titles open the shared `SavedArtifactDialog` through an exact
artifact/revision/hash selector on the existing route. The dialog uses HomeDialog,
UiIcon, shared motion and semantic tokens. Its bounded body scrolls while the
header and native file actions remain reachable. The saved-version selector uses
custom control geometry so WebKit retains the 44px touch target. Preview follows
the existing safe document renderer policy; unsupported formats remain explicit.
Provenance is collapsed until requested. The real Work link and Files editing
bridge preserve existing associations and exact selected revisions across reload.
Native export is separate from agent-delivery receipts.

Focused synthetic actual-owner/browser checks cover 320px WebKit/Chromium and
1280px desktop Chromium in dark Mint/System and light Teal/Georgia, large text,
keyboard focus return, reduced motion, final-provenance scrolling and pinned Files
Back navigation. Inspected captures show [mobile provenance](assets/symposium-artifact-mobile-dark.png)
and [desktop inspection](assets/symposium-artifact-desktop-light.png). These are
implementation evidence. The approved full Symposium participant-sharing flow
still requires the core durable delivery contract and its own acceptance.

## Telos chat chooser and collapsed tree (S8 components)

`TelosChatList` shares unique conversation counting with the direct-entry rule.
Current assignment labels come only from accepted assignment records; origin,
advisor, reviewer and other role links remain separately attributable. The list
has no initial selection and delegates ordinary setup through separate New chat
and assignment-replacement callbacks. `TelosChatFrame` retains the ordinary
header/transcript/composer in slots, with one slim item/chats/work row and a
closed-by-default tree. It uses shared semantic tokens, spacing/type/radius,
control height, `UiIcon`, focus rules and `MotionPresence`. Tree closing restores
the full transcript and trigger focus. The 20rem tree column and 48rem available
width boundary reuse the existing Telos reading geometry.

Six intercepted component-adoption scenarios exercise 320px mobile WebKit/Chromium
and desktop Chromium in dark Mint/System and light Teal/Georgia with larger text.
Actual `ChatArea` and `ChatInput` preserve independent worker/reviewer drafts across
selection, Back and reload. These isolated components are not adopted by the full
chat pages yet; combined S5b/Symposium integration and CT15/CT16 acceptance remain
open. See [the adoption contract](telos-workspaces/s8-chat-components.md) and
[scoped checks](../evidence/telos-s8-components/checks.json). The approved settings
ledger and frozen Telos reference remain unchanged.

The bounded S8 review correction permits explicit valid external-origin inspection
without ordinary direct entry. Its closing tree leaves grid flow while shared
normal-motion exit retains it, preserving transcript height/width, draft and focus.
Six normal-motion browser scenarios sample that exit in addition to the original
six reduced-motion scenarios. See the [correction evidence](../evidence/telos-s8-components/review-corrections/checks.json).

## Telos ordinary route adoption

The ordinary coordinator control consumer uses the existing transcript-card slot,
shared type/spacing/semantic tokens and quiet receipt rows. Priority selection
chooses an exact directly attached outcome for this control; it does not change
the item's numeric priority. Publication, new-worker-dispatch and safe-point scopes
remain distinct. Human request/read/release actions use the existing signed operator
route; recipient acknowledgement and host application come only from retained backend
evidence. Missing recipients, uncertainty, refusal and current-main revalidation
remain explicit. Session storage retains only the exact pending retry envelope,
with no automatic submission or control authority. Receipts reload from the server inbox.

The chat work panel scopes its approved compact tree treatment through
`.telos-chat-tree`: node icons and the full assignment sidecar are omitted there,
while the amended `P<n>` badge stays visible as a compact token. Canonical item
status flows beneath the kind metadata, separately from execution-task state. Titles,
kind badges, nesting and disclosure navigation retain reading room.
The `compact` prop alone does not select this treatment: Overview/Work child
trees retain their numeric priority, status and role-entry controls. Font and
indentation use the existing type/spacing scales; no shared tree rule changes.
The focused offline `telos-chat-compact-panel` fixture checks both scopes at
320px and 1280px, light/dark, and retains keyboard close/focus and draft state.

The chooser follows the approved primary hierarchy: conversation title,
role/account/model, then profile/execution target/conversation-created date.
Creation uses the exact persisted session timestamp exposed by the existing
identity-checked metadata read. Missing or invalid dates remain unavailable;
link time and last-modified time never substitute for creation. All recorded
role-link authors/times and retained source provenance remain in a native
**Conversation provenance** disclosure outside the chat-opening button. It reuses
the existing native-disclosure pattern, semantic tokens and 44px focusable summary;
technical identifiers remain readable on request rather than filling the primary row.
Native disclosure summaries share the App keyboard-dismiss exemption with other
interactive controls, so keyboard activation keeps focus through opening and closing.
The current-item read is keyed to the route item independently of related
collection membership. Parent/child hydration and related errors update their
regions without replacing an active same-item workspace or its native disclosure.
Manual, event and resume refresh retain the existing abort/identity/priority owners;
real item navigation and authoritative primary unavailability keep their reset behavior.

The S8 adoption candidate wires its chooser into the real item Chat tab and its
slim item/chats/work row into the existing mobile and desktop ordinary headers.
It retains the approved settings, Access, Resources and composer owners. The
frame remains structurally stable during async association hydration and refresh,
so an unsent draft is not remounted. Unlinked chats retain their original layout.
The tree uses the canonical Telos records/priorities and exact attempt/task
associations; Awaiting review and Task done remain distinct from outcome completion.
Role rows, counts and canonical records revalidate after reconnect and resume.

Full-shell intercepted checks cover 320px WebKit/Chromium and desktop Chromium,
dark Mint/System and light Teal/Georgia, repository/non-code records, distinct
worker/reviewer settings, Resources, Back, reload and retained drafts. Shared
tokens, focus rules and MotionPresence remain effective. See the [route adoption
contract](telos-workspaces/s8-route-adoption.md) and [actual checks/captures](../evidence/telos-s8-adoption/checks.json).
These are candidate UI results; complete S5b/native/peer and accepted-main
qualification remain separate.

## Telos worker creation receipt

`TelosWorkerReceiptCard` renders the frozen Telos mock's worker material row inside
its originating lead transcript: message icon, child title, retained profile/account/
model/target metadata, creation provenance and the approved arrow to the worker conversation.
The complete row links to the exact ordinary worker conversation; rendering it
keeps the user and composer in the lead. Creation provenance describes the event
without asserting current worker execution status. There is no execution action
or automatic navigation.

The row preserves the mock's `messagesSquare` and `arrowUpRight` shapes through
`UiIcon`, with shared semantic colors, typography, spacing, focus and
control-height tokens. Historical receipts without display metadata show a generic
worker title. Wrong lead/child identities, malformed or failed results,
and noncanonical paths produce no link. The intercepted actual-ToolPill fixture
covers mobile/desktop, dark Mint/System and light Teal/Georgia, wrapping, keyboard
navigation, retained lead draft and reduced motion without a backend or model.
Implementation captures are review evidence, not a claim of pixel equivalence.

Focused checks pass: 53 receipt/ToolPill/ChatArea unit checks, 108 design checks (one existing
skip), and six intercepted browser scenarios plus two startup checks. Mobile
WebKit/Chromium use actual touch navigation; desktop Chromium checks Tab/Enter.
Inspected captures: [320px dark mobile](assets/telos-worker-receipt-mobile-dark.png)
and [light desktop with Georgia](assets/telos-worker-receipt-desktop-light.png).
The fixture renders the actual ChatArea, ToolPill and receipt components with a synthetic
lead draft; full application shell and broad production build acceptance remain
separate CI checks.

The receipt's own row preserves the frozen `mock.r1:81–84` structural measurements:
10px gap, 13px vertical padding, and a 30×36px icon enclosure with 6px corners.
These bounded reference dimensions are a structural exception to the usual shared
spacing/radius scale; they do not establish a new palette, font or reusable scale.
Browser assertions protect these exact dimensions while shared control-height and
focus rules remain effective.

The ordinary Files metadata guard also withholds Git/worktree discovery when a
matching modern runtime projection lacks both workspace identities. A retained
runtime binding or command-scope flag cannot establish legacy repository scope.
Repository identities must satisfy the existing command UUID schema. Valid explicit
repository identities and legacy metadata without runtime routing remain
on their existing Files path. This does not change server file permissions.

## Queue recovery status

Submitted text leaves the input as soon as its send owner accepts it locally;
the existing transcript and Sending status show progress while the server works.
The original draft data remains retained until an exact delivery receipt. Rejected
or uncertain delivery reveals it again, while later typed or dictated text remains
its own draft and cannot be cleared by the older receipt.

Local command recovery retains an opaque composer revision alongside the exact
outbox command. An authenticated consumed receipt journals that revision before
retiring the outbox, so a later WebView reload can finish clearing its submitted
text and attachments. Newer edits, including identical retyped text, retain their
own revision; changed saved settings or context also prevent older cleanup.
Historical commands without revision proof retain their draft. Ambiguous delivery
uses the existing quiet status row with **Delivery not confirmed.** and Retry;
confirmed failures keep their existing error treatment.

The intercepted `composer-receipt` fixture renders the actual ChatInput, client
store and durable outbox without a backend or model. It covers complete document
replacement while no composer is mounted, exact accepted cleanup, retained
same-valued newer edits and no resend, at 320px mobile WebKit and 1280px desktop
Chromium in dark Mint/System and light Teal/Georgia. Captures are retained as
`test-results/offline/*/composer-receipt-{dark,light}-{accepted,newer}.png`.

`ChatStatusMessage` gives send progress, conversation loading and composer-blocking
reasons one shared quiet treatment: semantic muted text, UiIcon, UI font and shared
spacing/type tokens. Both chat pages place delivery feedback beside the composer;
the queue owner gives active recovery priority over duplicate delivery progress.
Normal progress has no bordered warning panel. The queue uses its existing actions
with shared control-height targets and a close icon. Only current action failures,
failed turns ready for review and exhausted/inspection-required recovery get the
quiet outlined attention treatment. No generic earlier-step warning or successful
restart/continue notice outlives the work it describes. Transient background
reattach failures remain represented by current recovery metadata.

A newer assistant snapshot clears preparation progress even if its message_start
was lost during reconnect; foreign and older snapshots do not. This changes only
UI progress, never a delivery receipt or permission decision. Drafts, queue review,
cancellation, keyboard focus and genuine errors remain available.

The intercepted actual-composer queue-status fixture covers mobile
WebKit/Chromium and desktop Chromium in dark Mint/System and light Teal/Georgia,
recovery, keyboard fallback activation, cleared status, quiet preparing progress
and retained drafts. Shared motion supplies the loading icon and reduced-motion
fallback. These checks use synthetic metadata, no backend and no model calls.

Inspected captures: [phone progress](assets/chat-progress-mobile-dark.png) and
[desktop progress](assets/chat-progress-desktop-light.png). These show isolated
actual composer/status components, not a live chat or a change to approved settings.

Pending chat-type qualification renders only pure progress/error feedback beside
the disabled input; it does not mount the ordinary queue or send owner early.
Outline warnings use the semantic warning foreground on a transparent background;
filled controls retain their existing paired foreground contrast checks.

## Private secret relay setup

Private relay requests reuse the existing connection setup card, focused page,
authorization and return-to-chat flow. Destination summaries retain the quiet
connection surface; request templates are native keyboard disclosures. New styles
use shared spacing, type, monospace and control-height tokens. The entry stays
masked, clears after submission/route changes, and never enters browser storage.
Ready requests expose a labelled revoke action. LAN HTTP disclosure appears before
entry. No approved Chat settings surface or reference is changed.

The all-intercept relay fixture covers mobile WebKit/Chromium and desktop Chromium,
light/dark themes, alternate accent/font, 320px wrapping, disclosure focus, scrolling,
44px actions, private submission and revocation. See
[the feature evidence](../features/private-secret-relay.md#offline-verification-and-design-evidence)
for inspected captures and the limits of local checks.

Browser and MQTT relay adapters reuse `SecretRelayDestinations` inside the same
private setup surface. Account, topic, transport, reviewed browser actions and
request rules are available before capture; details use native disclosures and
the existing monospace role. A masked one-time-code field and existing primary
button continue the private sign-in, with the same reauthorization and route
fences. No new CSS, palette, font, motion or approved settings change is needed.
The intercepted adapter fixtures cover the code form, keyboard focus, 44px actions,
320px wrapping and scroll on mobile WebKit/Chromium and desktop Chromium, dark
Mint/System and light Teal/Georgia. See the private relay feature evidence for
inspected captures; all values and service responses are synthetic.

## Repository settings editor

The ordinary Repository editor uses the current Chat settings sheet's surface,
padding and scrolling owner. Its settings variant removes the nested repository
card and duplicate heading, uses the shared secondary controls and semantic
type/spacing/radius tokens, and puts branch/commit metadata in the existing native
Checkout details disclosure. Pending preparation shows the original repository,
its status and read-only refresh action without repeating source-selection or
prepare controls. The main approved settings rows and ledger revision are retained.

Local Mac offers the repositories already configured on the host through the same
editor. Use repository fetches upstream main and selects the local checkout; no
GitHub connection, source preview or import step is shown. The existing workspace
owner creates a linked worktree for the command and retains it for continuation.
The editor displays the repository's name and keeps branch/commit details in the
shared disclosure. This workspace behavior is independent of the account provider.
Selecting a repository is optional for a new local chat: first send uses the
configured default checkout and creates its isolated worktree. Clearing a local
selection therefore says Use default repository. The composer validates this
path before a repository is selected. OpenShell also permits a new chat without a
repository: the existing runtime manager builds the configured mgmt-enabled
sandbox. Selecting a repository instead prepares that source for the task sandbox.
The Repository editor and approved settings hierarchy remain unchanged.

The all-intercept repository-preparation-recovery browser fixture renders the real
responsive chat route, MobileShell/DesktopShell, settings, picker and composer. It
covers 320px mobile WebKit/Chromium and 1280px desktop Chromium, dark Mint/System
and light Teal/Georgia, fresh defaults without repeated account confirmation,
runtime-change invalidation, lost-response recovery, keyboard focus, reachable
44px actions and retained draft text. Its local-settings-default and
local-repository captures are retained by the existing Local first-command CI
artifact upload. These are offline application renders, not live provider evidence.
The existing-local captures additionally cover ChatGPT, OpenAI API, Claude Vertex
and Gemini selections in the same real mobile/desktop routes and themes.
The same fixture verifies first send without a selected repository for all four
accounts and preserves the draft when the intercepted send loses its response.
Inspected final captures: [local phone](assets/local-repository-mobile-dark.png)
and [local desktop](assets/local-repository-desktop-light.png).

The default-OpenShell fixture additionally checks API and subscription first sends,
restored drafts, optional Repository settings and lost-response draft retention
in both themes on all three browsers. It renders the actual responsive app and
intercepts all traffic; it does not start a live sandbox or call a model. The new
workspace-default capability is explicitly negotiated so existing client builds
retain their supported inventory shape. Inspected captures: [OpenShell phone](assets/default-openshell-mobile-dark.png)
and [OpenShell desktop](assets/default-openshell-desktop-light.png).

## Telos lifecycle actions

The [Telos lifecycle workspace controls](telos-lifecycle-ui.md) reuse the quiet
shared action menu, `HomeDialog`, semantic danger controls and existing motion.
The item row follows the retained heading; the tree's native sort selector uses
shared type, surface, radius and control-height tokens. Original order, hierarchy,
priority, unknown dates, navigation context and owner-reported pause stages remain
explicit. Destructive reviews close when authentication changes; uncertain requests
retain their original verified login/server scope. Source-level fixture evidence
and pending matching-source App/browser qualification are recorded separately.

## Model and thinking settings during a response

The existing Chat settings editors allow model and thinking choices for the next
message in an established ordinary chat, including legacy Codex sessions while a response
is running. Older SDK sessions explain that their model/thinking are fixed; retired
API sessions point to the reviewed Continue with Codex flow. The server supplies
these restrictions separately from the account catalog. Submitted messages keep
their settings. Unsent entries in an older chat's local queue use the choices
current when sent; the settings note explains that boundary. Preparation, metadata, briefing
and unsupported-continuation locks remain authoritative and explain their reason
inside the editor. Failed metadata or briefing lookups offer **Retry settings**
without unlocking unverified choices, including when no choices could load. Native
conversations with fixed model settings retain their restriction message.

This uses `QuickSettingsChoices`, `AccountModelPicker`, the existing note style,
buttons and sheet navigation. No new palette, type, spacing, motion or layout is
introduced; `chat-settings/quick-sheet-2026-10-17` remains the approved revision.
The all-intercept `chat-model-settings` fixture covers 320px mobile WebKit/Chromium
and 1280px desktop Chromium, dark Mint/System and light Teal/Georgia, keyboard retry,
Escape/focus restoration, retained drafts, wrapping and editable next-message settings.
Inspected captures: [mobile error](assets/chat-model-settings-error-mobile-dark.png)
and [desktop choices](assets/chat-model-settings-ready-desktop-light.png).

## Ordinary first-command failure feedback

Ordinary and new-chat composers surface refusals through their existing
`CodexQueueStatus` and `ChatStatusMessage` beside retained draft content. Preparation, authentication, conversation-scope and queue
refusals preserve the draft and display bounded public copy; raw provider and
storage exceptions never enter the UI. This reuses shared status typography,
semantic danger/text roles and composer layout, without changing Chat settings.

The all-intercept first-command-feedback fixture exercises the real store, outbox,
ordinary conversation wrapper and composer with text and an image. It proves that
a storage refusal sends nothing, retains the draft, and allows exactly one later
explicit send after recovery. Mobile WebKit, mobile Chromium and desktop Chromium
pass in dark Mint/System and light Teal/Georgia. Inspected captures:
[phone](assets/first-command-feedback-mobile-dark.png) and
[desktop](assets/first-command-feedback-desktop-light.png). Full-app builds and the
complete offline matrix remain CI gates; these checks use no backend or models.

Large chat input retains the existing composer, attachment editor and status styles.
Drafts and per-command outbox payloads over 256 KiB use IndexedDB with small Web
Storage references. Startup hydrates those references before rendering the app.
The composer shows Saving while a write is pending and Saved only after commit;
a failed write keeps the draft visible. Dispatch and receipt adoption await the
same durable storage barrier. No layout, palette, motion or approved settings
revision changes. Offline fixtures exercise six PDFs (12 complete pages), a
screenshot above the former 1 MiB command limit, and exact large-payload recovery
through real browser IndexedDB.

Inspected captures: [12 PDF pages on mobile](assets/chat-large-input-mobile-dark.png)
and [12 PDF pages on desktop](assets/chat-large-input-desktop-light.png). These
isolated fixtures exercise dark Mint/System and light Teal/Georgia without a
backend, credentials or models. Actual IndexedDB tests also verify recovery after
a failed large legacy-draft migration; no source is deleted before its replacement
commits. Production-bundle acceptance remains a CI check under local memory pressure.

Retained native transport uncertainty uses the existing `CodexQueueStatus` quiet
status row and explicit reconnect action. Its text comes from the current durable
command's derived outcome: ambiguous effects require checking the interrupted turn;
completed commands do not retain an uncertainty warning. Queue previews, drafts,
focus and reconnect controls retain their existing owners. There is no automatic
resume or new execution action. The intercepted queue-status fixture covers 320px
mobile WebKit/Chromium and desktop Chromium in dark Mint/System and light
Teal/Georgia, retained queued content and wrapping; unit tests verify no recovery
request occurs merely from displaying this state.
A completed response with unfinished effects keeps its completion state and shows
**The response completed. Check unfinished work before continuing.** in that same
row. The derived effect state can neither mark the response failed nor dispatch a
retry. The same intercepted fixture verifies this transition with retained queue
content on all three browser projects.
When the original follow-up owner has observed success, the same row offers the
existing explicit reconnect action to verify that receipt under current authority.
It still sends nothing until the user activates the control. Truly unknown effects
keep continuation and retry controls withheld; a completed response is never
relabelled as failed. The fixture covers all three states and retained queued work.

An ordinary chat keeps this recovery row available while Send is blocked by a
retained outcome. Route identity and metadata loading still withhold controls.
Successful explicit recovery refreshes shared conversation settings, retaining
the next draft and model/thinking choices. Unknown effects never trigger a
background reattachment. Existing status controls, tokens and layout are reused;
mounted phone/desktop regressions and the intercepted queue fixture cover this path.
Inspected captures: [phone recovery](assets/chat-recovery-mobile-dark.png) and
[desktop recovery](assets/chat-recovery-desktop-light.png).

## Telos brief readability

The 30 October first-use review requested readable work details rather than the
same handoff repeated in two columns. `ReadableBrief` uses the existing sanitized
Markdown policy and a bounded text excerpt; Full brief reveals the complete saved
text without model summarization. Details & context retains rationale, acceptance
criteria, dates and original evidence in a native collapsed disclosure. Work and
Materials use the available reading width. Shared typography, semantic colors,
spacing and the native disclosure motion/focus behavior remain authoritative.

Saved documents use the existing `SavedArtifactDialog` at a document-sized 75rem
maximum width, retaining its shared header/footer, scrolling, focus return and
exact revision selector. Markdown uses scoped reading rhythm; provenance remains
collapsed. Saved PDFs use a local PDF.js canvas reader with page and zoom controls.
Only the selected page is rendered, canvas dimensions are bounded, retained bytes
are fetched once per open, and page changes make no file request. Import and
inspection share one bundled worker/font configuration and run no PDF action or
annotation layer. The canvas retains its geometry while hidden during rendering
to prevent scrollbar/resize feedback. PDF bytes stay on the authenticated app path.

Unclassified backlog items retain their canonical unknown kind. Tree rows offer
Open chats without fetching relationship history to rediscover that kind. Item
Overview explicitly says when no dedicated conversation is linked and exposes
ordinary New chat setup; this prepares an unsent contextual draft and grants no
worker assignment or model execution. The original conversation stays provenance.

## Queued messages and corrections

Ordinary chat preserves its existing header, model/account controls, toolbar icons
and dispatch/error/retry notices. Queue, lightning (steer) and Stop use icon-only
buttons with accessible names and tooltips. The lightning action is directly
reachable beside Queue and Stop, with restriction explanations in its tooltip.
Native Codex corrections accept screenshots and images with the existing shared
attachment limits. Context changes still require a new message. Exact attachment
bytes remain part of the saved correction identity, including uncertain delivery
checks, and cannot be replaced or sent to a successor turn on recovery.
Dispatch guards release independently of animation frames; delivery receipts keep
their existing duplicate-prevention authority. Expand grows the composer inline and
uses the existing composer tools menu on narrow screens. Expanding or shrinking
returns focus to the input and preserves its draft and reply selection.

Enter or Queue during a response saves an unsent draft in **Up next**. The tray
supports multiple prompts, editing, reordering, removal and pause/resume. It sends
one prompt after each response; Stop pauses the tray. Reload and navigation never
automatically dispatch saved drafts. Attachments and reply references persist in
the existing IndexedDB-backed chat storage. Admission is durable before clearing
the edited composer; a late save cannot clear a newer draft or another chat.
The approved compact queue uses single-line previews with a small dispatch-state
line and no card shell. Its list scrolls within 14dvh or 2.5 shared control heights,
whichever is smaller. Inline editing/full attachment and reply details temporarily
allow 28dvh or five control heights. Shared MotionPresence owns disclosure motion.
Minimize keeps one header with count, next-preview, reorder and pause controls.
Reorder exposes direct earlier/later controls; Make next changes the first pending
draft without sending it. Numbered order feeds the existing shared composer drain
across engine/runtime owners. Failed order persistence holds automatic draining
with a visible error and explicit retry. Unconfirmed rows cannot move or be crossed.
The existing status row, toolbar, runtime capability checks and guarded steering
adapters remain authoritative; unavailable steering displays its reason in the tray.
See [approval, scope and validation](../features/compact-chat-queue.md).
Each queued draft keeps one stable command identity across views. Its dispatch
retry fence commits before any send or correction; the existing backend admission
guard coalesces duplicate views under that identity. Definite refusals stay editable
behind explicit review, while uncertain delivery stays fenced. Cold fenced rows
expose an explicit delivery check using the same command identity; native corrections
retain their original target command and cannot steer a successor. Authoritative
request progress clears a recovered fence without a new dispatch. Generic auth or
storage denials preserve its original identity; only a matching native refusal
releases recovered steering for editing. Legacy interrupts use a read-only
same-chat receipt check, so recovery cannot interrupt a successor turn. Releasing a
definite refusal preserves dirty local work and fresh peer edits. The brief
queue/correction hint sits between the tray and text input.

Phone swipe-right, desktop right-click and keyboard context menu offer Reply,
Copy and Read aloud on complete ordinary messages. Touch/pen holds and context
menus belong to native text selection. Active selection cancels reply gestures
and dismisses the app menu without moving focus. A labelled **Message actions**
overflow button beside each bubble's existing copy/voice controls gives touch and
keyboard users explicit menu access. It uses UiIcon, shared semantic tokens,
control height and focus styling; the existing MotionPresence owns menu motion.
Escape returns focus to the invoking button. Footers keep their action buttons
together and wrap the date onto its own row
when narrow widths or larger fonts need more space. No control or date may
extend outside its bubble. The shared footer uses the existing spacing scale.
Ordinary footers reserve the voice/copy/menu area before metadata enables those
controls, so hydration cannot change row height or timestamp wrapping and move
the restored transcript away from the bottom.
Offline `message-text-selection`
fixtures cover both speakers, phone/desktop widths, light/dark appearance,
alternate accents/fonts, reduced motion, selection and 44px controls without
backend or model calls. OS selection callouts still need physical iOS verification.
Each message shows a date and time, with full local
date/seconds/timezone in its menu. A selected reply appears above the input with
Cancel; queued drafts retain that selection. Transcript quotes scroll to and focus
the exact source. Routine request lifecycle state collapses into Activity; existing
delivery, retry, failure and uncertain notices remain available.

The server resolves the reply ID from completed visible text in the same chat and
freezes that reference for recovery. The model continues with its native history;
only the selected ID, role and a bounded 1,200-character head/tail excerpt are
added to the new user prompt. It does not replay the transcript or duplicate a long
answer. Excerpts are explicitly reference data, not new instructions or permission;
compacted or omitted text is not claimed to be available. Private reasoning, tool
output, contributor seats, incomplete messages and cross-chat references cannot
be selected as reply context.

Corrections retain exact text, reply ID, request ID and active-command ID before
dispatch. Uncertain acknowledgements permit only checking the same correction;
a changed target cannot silently replay it. The active turn keeps its settings.
Viewing, reloading and metadata refresh never send a correction.

The intercepted `chat-queue-steering` fixture exercises the actual composer,
transcript, parser/reducer, correction storage and HTTP delivery at 320px on WebKit
and Chromium phones and desktop Chromium, dark Mint/System and light Teal/Georgia.
It covers durable unsent queue admission, editing/reordering, pause/Stop, reply
selection and exact-source delivery, inline expansion, icon-only 44px controls,
reply navigation, focus and horizontal bounds without backend/model calls.
Inspected captures: [phone](assets/chat-queue-steering-mobile-dark.png) and
[desktop](assets/chat-queue-steering-desktop-light.png). Full builds and the complete
offline suite remain CI gates under local memory pressure.

## Context compaction details

The existing `CompactionMarker` and `HomeDialog` show lifecycle status, start/end
and elapsed/duration, request number, model and context limit. Nearby usage uses
**Last observed before** and **First observed after**, with observation times;
explicit runtime compaction sizes keep **Reported before/after** labels. The
readings are not described as exact compaction sizes. Waiting has no invented
percentage or timeout failure. Missing summary content has one quiet explanation
rather than an empty disclosure.

The details reuse semantic text/muted roles, shared type/spacing scales, the
existing dialog focus/Close behavior and native disclosures. The two-column
metadata grid wraps long model names at 320px and supports larger text. A local
one-second elapsed timer runs only while active details are mounted; it does not
poll the backend or animate progress. The intercepted `compaction-dialog` fixture
covers waiting, completion and interruption, mobile WebKit/Chromium and desktop
Chromium, dark Mint/System and light Teal/Georgia, wrapping, 44px Close geometry,
Escape/focus restoration and draft preservation without a backend or model calls.

Inspected captures: [mobile completion](assets/compaction-mobile-dark.png) and
[desktop completion with larger text](assets/compaction-desktop-light.png).

## Retained Claude delivery recovery

Mobile and desktop reuse the same recovery control in the existing composer
status owner. **Review delivery** opens the shared `HomeDialog`; **Retry original
message** resends only the frozen request. **Withdraw and review** asks the
authenticated owner to durably fence an unadmitted command ID. It submits no
replacement message, keeps the composer mounted and preserves later edits.
An already admitted command remains under its original receipt/recovery owner.
Unconfirmed withdrawal retains the draft and recovery control.

The shared sheet uses `home-inline-actions` and `home-secondary`, with existing
focus restoration, reduced motion, semantic tokens and mobile touch targets.
Async results belong to their original chat/review scope. Withdrawn envelopes
remain in a separate per-command archive, outside active outbox capacity; they
are not accepted-delivery markers and cannot clear the composer.

## Permanent seat entry points (CoS seat mockup v002, location A)

Seats are user-managed: any number, in the operator's order (Mitzo, Work CoS
and Personal CoS are only the default seeds). Today shows a **Seats** section
heading with a text **Manage seats** action, then one compact card per active
seat, as one full-width band above Needs you and Pinned to Today. No seats shows
a muted status card with **Add a seat**.

Layout answers the Today grid's own width (container queries), never the
viewport, because side panels can leave a wide window with a narrow page. The
band is an auto-fit grid of cards at least 18rem wide (three across a desktop
page, two on a tablet; a lone card stops at 28rem) and, below 37rem, one
swipeable scroll-snap row of 85% cards (at least 17.5rem, so full width at
320px). Cards in a row share a height, with counts and actions on a common
baseline. A seat title is one line with an ellipsis and its full name as the
tooltip; the state badge sits under it. Count tiles have one-line labels
(**Queue** for Merge queue; the full ledger name is the tile's accessible name
and tooltip; larger text falls back to an ellipsis inside the tile). The
term/context line clamps to three lines at its intrinsic height; the counts
absorb the free space. From 56rem of Today width, Needs you sits beside the
Morning briefing, with Pinned and Recent below Needs you. The offline layout
sweep checks 0, 1, 3 and 8 seats at 320, 390, 768, 1024, 1340 and 1920px for
mid-word breaks, horizontal overflow, tiles inside their card, title lines,
tile widths, equal row heights and placement.

Each card is a
distinct actionable unit approved in mockup v002: state badge, a Seat info
button, term, the term chat's name, context use (with the shared seat meter)
and next check-in, then Needs you, Merge queue and Incidents counts and **Open
seat** / **Ledgers**, or **Choose a chat** when no term exists. Counts link to
the term chat with a `ledgers` parameter that the seat chat's Ledgers
page/panel owns. Stuck-turn state appears once term rotation reports it; the
card never invents it. One Needs you list follows the cards. Chats and the
desktop session panel pin every active seat as their first rows, reusing the
pinned-row geometry with the outline `seat` (briefcase) icon. No tab or rail
item is added.

Inside the term chat a seat row sits under the header like the Telos context
row: 44px chips for **Ledgers** (needs-you count), **Term N** with the seat
meter (a 2px tick at 75%, warning colour from 65%) and the next check-in. The
header, Conversation status rail and composer are unchanged. Ledgers is a
fixed page over the chat on phone (Back or Escape, focus starts on its
heading) and the desktop right panel while the term chat is open; ledger and
You/Agents switches are `aria-pressed` buttons, rows follow the Inbox row
pattern and a muted provenance line names revision, last writer and time.
Seat info and the chat ⋯ menu's **Seat…** reuse `HomeDialog`; every term or
worker change shows its effect and needs an explicit confirm, and refusals
stay visible as alerts. A chat's pending binding request is a warning banner
under the header with the same confirm.

**Manage seats** and the seat editor reuse `HomeDialog` (page on phone, modal on
desktop) and the `.seat-list` row pattern, not cards. Active rows carry 44px
icon buttons to move up or down (labelled with the seat name), Edit, Archive
and Delete; archived rows follow under their own heading with Restore. Delete
is a two-step confirm with destructive styling; a `seat_in_use` refusal stays
in place as an alert and offers **Archive … instead**. The editor groups class,
labels and rotation in fieldsets with native radios, a checkbox and selects.
The class fieldset is disabled with an explanation once the seat has history.
A **Repositories** fieldset lists owned repositories as `.seat-repository-row`
groups ("Repository N"): an owner/name field (`aria-invalid` and a danger
border when malformed; a malformed row is refused before sending), an optional
comma-separated paths field, a **Sequences landing turns here** checkbox and a
44px remove icon button named after the repository, then **Add a repository**
(at most 20). Fields wrap to one column on a phone. A `seat_merge_order_conflict`
refusal stays as an alert naming the seat that holds the order.
A stale edit is refused, never overwritten. Seat info offers **Edit seat** and
**Manage seats**, lists the seat's repositories (with "sequences landing turns")
or says none are recorded, and an archived seat shows a muted read-only notice
instead of the term chooser and worker form. Choosing the first term chat of a
seat with empty ledgers says the new term will be asked to seed them before its
first check-in.

Seat info's **Charter** section shows, as `.seat-kv` rows, where the term and
worker charters come from (Built-in default for this seat, Generic default,
Default or Edited) with a one-line preview, and **Edit charter** (**Read
charter** when archived). The charter editor reuses `HomeDialog` with Back to
Seat info: a `.seat-pills` pair of `aria-pressed` buttons switches between Term
and Worker charter (an unsaved charter shows an accent dot with a screen-reader
"(unsaved)"), then one full-width labelled text field (`.seat-charter-field`,
at least 18rem tall for long instructions) prefilled with the effective text,
with a character count against the 8000 limit in the error colour when over it.
**Save charters** sends only changed charters with the revision the editor
opened from; emptied or default text saves as the default. A newer copy is
absorbed when it doesn't clash: unrelated seat edits, a charter this editor
didn't change (it takes the latest text) or this editor's own write arriving by
refresh. Only another change to a charter this editor changed keeps the draft and
offers **Use the latest** or **Keep my draft** in a `.seat-confirm` alert; Keep
my draft still takes the latest copy of any charter it didn't change. **Restore the default** and **Done**/**Discard changes**
follow; an archived seat's field is read-only with a muted notice. The offline
sweep (`tests/offline/cos-seat.spec.ts`) opens it from Seat info at 320px and
desktop, checks overflow, the field width and 44px controls, and the saved body.

Needs you below the cards is the one place for every pending approval, question
and Inbox request across chats. It uses rows, not nested cards: what is asked,
a one-line excerpt, the chat name, type, age and expiry, soonest deadline first,
with expiry under two minutes marked urgent. Each row has a 44px jump to its
chat (or Inbox). Rows come from the seat store's Needs you view, whose `respond`
descriptor decides what can be answered in place. Expanding such a row shows the
existing Inbox `RequestDetail` with the complete request, narrowed to the
permitted Allow once and Deny; the answer is Inbox's interactive
`{sessionId, decision}` request to the existing notification respond route (native
push-action fields are never sent). A repeat after an unconfirmed reply is safe:
the route refuses an already-settled request. Questions,
host reviews and conversation access open their chat. A refused or unconfirmed
decision stays visible with its reason and never claims an outcome.

Seat data comes only through `lib/cos-seat.ts`. A missing route, store error or
malformed reply shows **Unavailable** with unavailable counts and Try again,
never an empty or green card; no seat shows **No seats** with **Add a seat** and a seat without a
term shows **No term**. A failed refresh keeps the last values with a stale
warning. While the seat store is unavailable, Needs you reads Inbox directly
with the same conservative answer rule, so approvals stay reachable. Offline
captures cover phone and desktop, dark and light, ready, review and unavailable
states (`tests/offline/cos-seat.spec.ts`).

### Seat term banner (term rotation)

The seat row shows `SeatTermBanner` above the term chat's chips, on phone and
desktop, reusing the seat row's `.seat-banner` with a `data-tone`. It reads the
rotation state carried by the seat list the row already loads; it makes no
request, so ordinary chats and screens make no extra calls. Copy comes only from
`lib/seat-term-banner.ts`:

- **Stuck turn:** danger tone, `role="alert"`, the time the outcome became
  unconfirmed and when the automatic new term starts ("in N min"). **Start it
  now** is enabled; **Settle and continue** stays visibly disabled with its
  reason until settling a stuck seat turn is supported. The stuck turn is never
  retried.
- **Rotation failed:** warning tone, "New term failed · retrying" with the
  reason, next attempt time and who holds the seat; **Retry now** starts the
  same rotation.
- **Rotation in progress** (including a new chat still starting): info tone
  with the handover id.

A former term keeps slice 3's read-only chip and adds an **Open Term N** link to
the current term; sending there is refused with the same link. The Today card's
state badge shows Stuck, New term failed · retrying or Starting new term from
the same model. Buttons reuse `.seat-primary` / `.home-secondary`; a failed
Start it now shows its reason inline.
