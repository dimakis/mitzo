# Symposium: current direction and source guide

Updated 18 December 2026. Start here for Symposium product work.
Existing Telos item: `c0851ba23fcc5d04`; reuse it rather than create another parent
or a task for every document. Tracker closure and source landing do not prove
runtime acceptance or authorize deployment.

## Standing workspace consultation grants — 18 December 2026

The main worker flow is a free open-model implementer plus an Opus
planner/reviewer consulted through SymposiumConsult. Each worker chat
previously raised its own authorize card, so starting a worker cost two
approvals. An operator can now create a **standing grant** (Agents → Standing
grants, next to Model policy): a workspace-scoped rule that covers an
authorization request when all of these hold, skipping only the per-chat card:

- the request's repository and connection are in the grant's list;
- every requested route (role + account + model) is in the grant's routes, and
  the autonomy each route will run at is within that route's approved
  `permissionMode` ceiling (ask < agent < auto). A route that omits its mode
  is covered at the grant route's own ceiling; a request for anything wider
  keeps the per-chat approval card;
- the request's duration, consultation allowance and context cap fit the
  grant's per-chat bounds;
- the requesting chat was launched with one of the grant's pinned Agent
  Library profiles, or its session ID is listed explicitly (seat chats);
- the grant is active and today's UTC consultation budget is not exhausted.

A covered authorization pins the grant (grantId + revision) on its policy.
Every consult re-checks the pin inside the reservation transaction and counts
against the daily budget; a pre-dispatch refusal refunds its slot on the day
it was charged. Grant-covered routes also skip the redundant Ask admission
card; Off in model policy still refuses first. Revocation, expiry, a grant
revision change and the daily limit refuse with named
`standing_grant_revoked`, `standing_grant_expired`, `standing_grant_changed`
and `standing_grant_daily_limit` diagnostics, and an uncovered request keeps
the ordinary approval card. The consult catalog lists current grants and
today's usage.

This is deliberately configuration, not a flow engine: a worker profile in
the Agent Library carries the standard brief, StartSession presets
account/model/mode, and the grant replaces only the authorize card.
Configurable flow definitions remain specified under the mitzo-core kernel
(S7) and can absorb the grant pin as a policy-scoped fact.

Consultation permission modes follow the operator's standing rule that every
agent starts in Auto: at authorize time a route that omits `permissionMode`
is stored with the covered grant route's approved ceiling, or with Auto when
its role is planner or reviewer, because Ask mode cripples those consultants
to read-only (no shell, search or sub-agents) and defeats the point of an
independent review. Other roles keep the Ask default, and an explicit mode is
always honored as given. The role-based default is authorize-time only:
dispatch, admission and card display read the stored mode, and a legacy
stored route with no mode keeps dispatching as Ask, exactly as its operator's
card showed, instead of silently widening to unreviewed Auto. A grant route's
`permissionMode` is required at save and is the approved ceiling: a covered
authorization may run at that mode or any narrower one (ask < agent < auto),
and a request for anything wider keeps the per-chat approval card instead of
inheriting unreviewed autonomy. The same ceiling is re-checked at consult
admission. A grant save whose expiry is not in the future is refused
outright; replaying the same save requestId after its expiry still returns
the stored result, so an operator retry always learns whether the original
save landed. A repository-source outage in the grant panel surfaces as a
`grantSourcesUnavailable` flag rather than a silent empty list.

Evidence: `server/__tests__/specialist-standing-grants.test.ts` (store:
idempotent save/revoke, coverage matching, autonomy-ceiling binding, future
expiry refusal, expiry-safe save replay, uncapped grant lookup, UTC-daily
charge/refund),
`server/__tests__/specialist-consultation-application.test.ts` (covered
authorize skips the card, uncovered requests keep it, Ask admission skipped,
named refusals, HTTP routes),
`server/__tests__/specialist-catalog-repository-reasons.test.ts` (source
degradation flag) and
`frontend/src/components/__tests__/SpecialistStandingGrantSettings.test.tsx`.

## Seat approvals in the shared conversation — 1 December 2026

Dimitri reported that a seat's tool or command approval never appeared in the
Symposium, so the seat stalled until the two-minute approval expiry refused it.
Cause: each seat is a separate ordinary session. Its live `permission_request`
goes only to devices watching that seat's session, and the client store drops
events for any session other than the one on screen. The server already records
every pending approval as an Inbox `approval`/`question` notification
(`permission:<permId>`), the same record Inbox and Needs you read.

The shared conversation now reads that Inbox record for every other participant
(`useSeatApprovals`) and shows it with the ordinary `PermissionBanner`, labelled
with the seat's name (`Approval required · Reviewer`). Answers go through the
existing `POST /api/notifications/:id/respond` with the seat's own session ID;
the server re-checks that the exact request is still pending for that seat, so
no new authority is introduced. The source chat's own banner keeps precedence;
other waiting seats stay named in the composer status with a Review action.
Requests the route does not answer in place (conversation-scoped grants, Telos
source reviews, recovery) are named with an Open chat action. A failed Inbox
read, a refused or unconfirmed response, and a request answered elsewhere each
produce a named status instead of a silent stall. Refresh follows
`notifications_changed`, reconnection, visibility and a 20-second fallback.

Evidence: `server/__tests__/symposium-seat-approval-inbox.test.ts` (unwatched
seat → Inbox record → exact-seat response; wrong participant refused) and
`frontend/src/components/__tests__/SharedConversationSeatApprovals.test.tsx`.
Rendered mobile/desktop screenshots come from `tests/offline/symposium-seat-approvals.spec.ts`
in CI. This is source work; deployment and phone acceptance remain separate.

## Account-scoped repository source reasons — 19 November 2026

A Symposium catalog offered no repositories to the Claude subscription and
anthropic-api accounts. The cause was operator configuration, not a code defect:
a connection offers its repositories only to accounts named in the connection's
account scope. Codex and every local Claude provider are treated identically; the
provider type never decides eligibility.

`repositoryWorkspaceSourceInventory` now returns a named `reason` whenever an
account has no source, and the catalog forwards it into `unavailable` with the
`accountId` that needs the assignment:

| Reason                              | Meaning                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `repository_workspaces_disabled`    | Repository-backed chats are off for this runtime.                          |
| `repository_connection_unavailable` | No active `github-readonly` connection with a repository list.             |
| `repository_scope_not_assigned`     | The connection is active but its account scope omits this account.         |
| `repository_connection_unverified`  | The assigned connection has no verified identity.                          |
| `repository_scope_ambiguous`        | Two assigned connections claim the same repository, so neither is offered. |

The eligibility predicate that produces the offered list also decides the reason,
so the refusal cannot disagree with the fact. Existing `{harness, code}` entries
keep their exact shape; only the new entries carry `accountId`, deduplicated per
account. The `SymposiumConsult` authorize refusal repeats the same reason, and the
reviewed diagnostics keep the operator next action unchanged.

Operator fix, per unlisted account: open Connections, select the GitHub
connection, open AI accounts with access, and tick the account. The assignment
takes effect without editing repositories. Anthropic providers additionally
need the ordinary local Vertex gate (`MITZO_ORDINARY_LOCAL_VERTEX_ENABLED=1`) and
an inventory entry for the same account revision, which no Connections change can
supply. Local `runOn: 'local'` inventory is unaffected except for the disabled
reason.

## Shared composer repair — 16 November 2026

Dimitri requested one cohesive repair, retaining the default-repository work.
Ordinary shared chats use inline recipient buttons and @ without a popup.
One Stop action targets the selected agents through their original command owners;
Steer sends exact-command corrections and retains independent per-agent receipts.
Uncertain sends and corrections remain recoverable without preventing work with
unrelated selected agents. Reload never automatically replays these controls.
Screenshot attachments use ordinary previews and the native image delivery path.
Replies identify their agent inside the bubble with its stable accent and recorded
timestamp. Status notices update in place in the existing composer status rail.

Revision 3 was explicitly approved on 16 November. Status and recipients share
the existing information line above the composer. The rainbow context wheel opens
each ordinary agent's recorded usage, with unavailable measurements and retry
visible. Recorded message dates, Copy, Read aloud, Reply and reviewed Forward stay
available. Canonical shared messages use their exact public discussion source,
without reading another agent's private provider history. Forwarding alone starts
no model; the unchecked Ask for a reply choice sends a separate journaled prompt.
Accepted durable sends clear only the submitted draft revision, including pending
or uncertain delivery; newer edits and original recovery remain intact.

This is source implementation, not production activation. The earlier context
inspector items `05f51bcee39031b1` and `5e5b6f6cbc37df2e` still need delivery and
runtime acceptance reconciliation; this change supplies the approved scoped UI.
No unreported measurements or combined context percentage are invented. See
[the validation record](../evidence/symposium-shared-composer-2026-11-16.md).

## Configured default repository — 16 November 2026

Dimitri explicitly requested that Add agent start in the configured ordinary
default repository (mgmt on this installation), without requiring another repository
choice. The existing compact Where it runs row keeps alternate repository selection.
The public review intent distinguishes the default from an explicit preparation;
an invalid or missing explicit preparation never silently becomes a default.
The server uses ordinary account/runtime qualification and primary-repository
selection, then freezes its concrete preparation in the review. An exact retry
recovers that preparation, and editing the joining brief retains it. No source-chat
directory, session or command is borrowed. Joining and review start no inference.
The ordinary preparation/admission owners continue to govern task isolation,
knowledge context and later repository changes; this does not expand filesystem
permissions or qualify additional engines/environments.

Focused offline regression evidence covers default selection, exact retry and brief
edits, explicit alternate intent, missing defaults and unsupported environments.
Source landing, rendered verification and production acceptance remain separate.

## Phone repair candidate — 13 November 2026

Dimitri's current phone test reached a disabled review action, unknown sharing shown
as unchecked, and a generic failed joining review after entering a purpose. The UI
had supplied a null default profile even though both capture and the ordinary server
review require an explicit profile identity. The repaired form pins the built-in
Default Mitzo revision, checks repository preparation before review, places purpose
beside the name and reuses compact settings rows with actual tappable choices.

The ordinary history's Share excerpt action now opens explicit selected-message and
recipient review. Its audience is independent of automatic reading/default reply
policies; forwarding starts no reply and preserves the unsent prompt. This entry is
for the original ordinary transcript. Shared projection messages with no ordinary
source identity are not made forwardable by inventing a source selector; broader
cross-source message selection remains a separate gap. Forwarding retains the existing
review, preparation, confirmation and uncertain-delivery controls.

The selection dialog remains available while the original agent is running. Selected
agents that become unavailable or leave the conversation remain visible and can be
removed. After reload, a retained uncertain forward keeps its recovery controls even
when the original source can no longer be read; checking the original receipt does
not prepare another forward or start a model reply. A separate Review message delivery
action remains visible beside the active composer after reload. The durable source
reader freezes the completed prefix before the earliest unfinished ordinary reply;
partial replies and later interleaved material stay outside that reviewed boundary.
Source validation, authority and exact retained hashes still apply to the whole prefix.

Regression evidence includes the real authenticated application review accepting the
pinned built-in default, setup gating, indeterminate policy state, isolated picker
choices, exact targeted audience across restoration, and message-action composition.
Package compilation and design checks pass locally. The local full frontend typecheck
exceeded the required 1 GiB heap. Both normal and explicitly approved browser commands
were rejected by the runtime's macOS sandbox guard, before launching a browser.
Hosted compilation and all phone/desktop browser partitions passed at `22d81647e`.
Its unit suite exposed the old application journey retaining an obsolete profile select;
the journey now uses the compact settings controls and passes locally. Current-head CI,
trusted review, source landing and phone/runtime acceptance remain required; this
candidate changes no production deployment.

## Source-acceptance checkpoint — 12 November 2026

GitHub merge receipts were checked on 12 November. The table updates source
acceptance; the dated checkpoints below retain their original test results,
qualification limits and preparation-stage wording.

| Behavior                                                                                 | Source change and checked state                                                                                                                                          |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Fresh Local Codex joining, directed replies and long-history delivery                    | Accepted #1261 (`878317bd`), #1276 (`8978f4a1`) and #1279 (`048b3e05`).                                                                                                  |
| Multiple responders, independent outcomes, ordinary Stop and attributed streaming        | Accepted #1280 (`14fb28b0`).                                                                                                                                             |
| Reviewed one-prompt context and frozen artifact preview                                  | Accepted #1281 (`0b8b94f1`).                                                                                                                                             |
| Exact saved-artifact selection, UTF-8 delivery and recovery/navigation                   | Accepted [#1282](https://github.com/dimakis/mitzo/pull/1282), `d61ae5b25677df50a8b00470f9c01e4a15aaa661`, after green combined CI and final exact-head Centaur approval. |
| Context-only forwarding from the current discussion                                      | Accepted [#1284](https://github.com/dimakis/mitzo/pull/1284), `33bed3962a26d7ce21208610d11b0e85e1aa106d`, after green combined CI and final exact-head Centaur approval. |
| Personal Claude through the ordinary SDK owner, alongside a separate API-key participant | Source in this change, [#1289](https://github.com/dimakis/mitzo/pull/1289); its current CI/review and eventual merge receipt govern source acceptance.                   |

Production application fixtures exercise real authentication, stores, routing and
ordinary owners with external execution/account effects replaced at their boundary.
Intercepted browser fixtures establish UI behavior and rendering separately. The
[living evidence map](../evidence/symposium-integration-acceptance.md) records their
sources and limits. These increments do not by themselves close every milestone
criterion or unfinished child.

Other-conversation and separate Telos-artifact picker UI remain beyond the current
forwarding controls. Full live account/runtime parity, OpenShell qualification,
physical iOS acceptance and production activation remain separate work.

## Personal Claude alongside an API-key participant — source candidate

The replacement owner's provider candidate uses the existing Local Mac ordinary
Claude SDK owner and personal subscription custody. A fresh participant can be
prepared silently with the selected account, agent and repository, then start
only on an explicit request. It does not substitute an Anthropic API credential
for personal Claude sign-in. A separate configured API-key participant keeps its
own account, native owner and private execution evidence.

Exact SDK input acceptance, final reply identity, terminal settlement and Stop
claims are retained privately against the original ordinary command. Late events
from a retired SDK run cannot acquire a queued successor's identity. Unknown tool
effects remain uncertain; a cancellation acknowledgment does not prove settlement.
Final synchronous authorization follows asynchronous credential/source checks.
Recovered shared commands without their original source-authorization observer
are refused before admission and final SDK input. Their retained context cannot
silently bypass the sharing fence after restart.

The offline real HTTP application journey exercises both personal Claude and a
separate OpenAI API-key participant: silent joins, first/later attributed replies,
exact retries without extra inputs, an exact older saved artifact, independent
Stop claims and terminal settlement, complete restart without replay, and explicit
cold continuation of the same personal Claude session. Only external credential
and provider processes are synthetic; application authentication, account routing,
admission, stores and source delivery remain real. The Add-agent repository picker
now carries the selected supported harness instead of hard-coding Codex; remote
SDK and unsupported routes remain unavailable.

This is source qualification. Hosted CI, browser evidence, trusted current-head
review and gated landing remain required. No real subscription/API test, account
enrollment, deployment or runtime acceptance is claimed. The context-only forwarding
sheet is implemented in the preceding PR; its durability correction is integrated
here with the shared send/Stop recovery owner. Explicit requests for responses
continue through ordinary prompt admission.

## Accepted multiple-responder source

[PR #1280](https://github.com/dimakis/mitzo/pull/1280) merged into main as
`14fb28b0d03a0d780b663f1ef0697699ec546b88` on 11 November. CI run 43008032180
attempt 2 and Centaur review 5858244434 qualified its exact source head with
LGTM, a merge recommendation and zero blockers. The strict accepted-base,
dedicated-App and read-only MGMT gates passed before guarded merge.

The accepted source enables the approved Defaults, All and multiple `@`
selections through the existing shared composer. Every selected recipient must
pass ordinary readiness before a new request is accepted. The original intent
and receipt keep their identity across selection changes, partial results,
reload and exact retries.

Per-recipient completion, failure, interruption and uncertainty are observed from
the exact ordinary command and native effects owner. Visible answer text alone
does not retire an outstanding request. Failed recipients remain visible beside
successful answers; a later explicit selection can ask only the failed agent.
Unknown native outcomes retain the original request and never automatically resend.

The existing Stop control now requests interruption of each retained reply command.
It uses the ordinary native owner's exact turn comparison and durable interruption
claim. Repeated requests never reissue a claimed interrupt or target a successor.
Stop intent survives reload; a cancellation ACK does not establish terminal outcome
or release uncertain effects. Late control responses cannot affect another prompt.

The shared conversation also displays attributed live text from each exact accepted ordinary
command. A read-only, authenticated projection includes visible text and excludes
private reasoning, tool data and provider identifiers. Partial text recovers after
remount without inference; finalization replaces only that exact live source.
Auth loss clears it immediately, and only verified restoration renews observation.

An observer without a local send also renews the authorized finalized transcript
on each live sample, including turns that finish entirely between samples. Remote
membership drift discards mismatched live text and renews the view before observing
its new audience. Background reads keep draft controls usable and yield synchronously
to an explicit read; they grant no inference or command control. The application
observer regression covers a live-to-final handoff, a remote membership change and
a fast external reply with no local request journal or manual refresh.

Offline application evidence covers two independent same-account sessions,
partial failure, an explicit selected retry and uncertainty after reload. Retained
desktop/mobile light/dark responder renders were inspected. Per-prompt reviewed
context #1281 is accepted at main `0b8b94f1dd6519f7fcfb5b9eafdb352f03dc475e`.
Saved-artifact selection, forwarding and personal Claude remain in the
dependent landing sequence #1282, #1284 and #1289. Each successor must be
integrated and qualified against actual accepted main. Broader milestone
qualification remains open. No deployment or live inference is qualified.

## Reviewed context for one prompt — source candidate

The next slice connects the existing source compiler to the shared composer's
context control. Select ordinary source messages or the conversation so far,
enter a purpose and brief, inspect the exact frozen material and recipients, then
attach it to one explicit prompt. Review allocates no agent and starts no turn.
The ordinary dispatcher receives each message's exact retained context, including
before a reader's later requested reply. Accepted context is detached from the
next draft while the original send keeps its snapshot for uncertainty and retries.

Lost review responses retain selectors and request identity rather than private
snapshot text. Reload requires checking the original review; audience, policy or
settings drift requires explicit review again. Source privacy, full-prefix and
artifact witnesses are renewed before dispatch. Verified primary-operator login
renewal preserves accepted pending context without rewriting historical provenance.
Distinct pending snapshots are inventoried against each recipient's encoded byte
budget before compiler witnesses are retained; the complete packet still has its
512 KiB admission check. Capacity remains honestly unverified until ordinary admission.

The actual application journey and 127 other focused checks pass locally with
external-only synthetic transport. Browser fixtures include review/edit/refreeze,
keyboard focus, touch controls and theme captures; hosted renders and current-head
review/CI remain required. Explicit saved-artifact version selection, exact
forwarding and broader milestone qualification remain open. Conversation-so-far
review can include referenced artifact versions through the existing compiler.
Both prompt and joining reviews display each included artifact's frozen contents,
with the exact version label. UTF-8 text preserves whitespace and renders markup
literally; binary or malformed historical bytes remain inspectable as Base64.
Reference-only historical snapshots explicitly say that saved contents are absent.
Regression checks cover the real prompt review hook and the rendered browser fixture.
No deployment, live inference or installed-runtime acceptance is established.

## Saved artifact selection — source candidate

Selected prompt context now lists the source conversation's registered saved
versions through a bounded, authenticated metadata projection. Check an exact
version, review its frozen pin with the selected messages, then attach that
review to one prompt. Unavailable versions stay visible and disabled. The
browser retains selectors and original request identity, without artifact bytes.

The ordinary text adapter receives exact decoded UTF-8 content, including Unicode,
BOM and line endings, instead of opaque base64. It verifies canonical encoding,
size and hash first. Unsupported formats, missing content or malformed bytes
refuse visibly before prompt acceptance or command claims. The complete encoded
packet budget and renewed source/artifact witnesses still apply. A later reader
receives the same accepted artifact material.

This is artifact selection for reviewed prompt context. Explicit forwarding from
other conversations or retained Telos artifacts, its public application controls,
and broader milestone qualification remain open. Offline application tests use
synthetic external transport; hosted CI, rendered evidence and trusted review
remain required. Source publication does not establish deployment or live acceptance.

## Exact forwarding application adapter — source candidate

The authenticated application can prepare and confirm exact ordinary source
messages, registered transcript artifacts, or independently retained Telos text
versions for selected existing participants. Preparation and confirmation start
no model turn. Confirmation records context for the recipients' next explicit
ordinary turn; the existing dispatcher delivers the complete verified material,
then records the original context receipt against that exact command. Unsupported
formats and oversized packets refuse before acceptance rather than deliver a note
without its selected content.

Retained artifacts borrow the configured canonical store in read-only mode. Every
read and effect fence renews its actual physical owner, current operator scope,
item eligibility, exact version and bytes. Source-capture artifacts remain outside
this generic path. Unexpected storage failures remain observable and return a
visible failure; they never become an empty successful selection.

Lost preparation responses have a read-only request-ID observation route. Exact
confirmation and send retries retain their original identities. The offline
application journey covers an older retained version, a newer saved successor,
storage failure, complete application restart and actual ordinary native input
with synthetic external transport.

The current source candidate also provides context-only forwarding in the shared
composer's existing context review. Inspect exact source messages, frozen artifact
versions and all reviewed recipients, prepare the forward, then explicitly confirm.
The prompt draft stays unsent. A later explicit ordinary prompt requests a response.
Original-context reinspection recovers a retained preparation independently of newer
prompt edits; lost confirmation responses preserve the original request identity.
The real application UI regression covers this path and read-only recovery with
synthetic external transport. See the [forwarding evidence](../evidence/symposium-forwarding-ui-2026-11-11.md).

This UI selects material from the current source discussion. A cross-conversation
chooser and separate retained-Telos-artifact picker are not supplied. API coverage
does not establish those UI paths. Final accepted-base CI, trusted review, combined
rendered verification and broader qualification remain open. This candidate does
not establish deployment or live acceptance.

## Accepted shared composer and reply recovery

Accepted PR #1279 removes the display-page limit from new sends. Pending
discussion is enumerated per recipient in bounded keyset pages, including older
attributed replies, and checked against the complete encoded 512 KiB packet limit
before acceptance. Already claimed context stays with its original command; an
older unclaimed reply request cannot be adopted by a later send. The
[merged PR #1279](https://github.com/dimakis/mitzo/pull/1279) retains focused
offline/application evidence and its integration with accepted Claude main `f7fd876a`.
Defaults/multiple responders and streaming are accepted through #1280 above.
New reviewed per-prompt context, exact forwarding and the remaining milestone
qualification are still in progress. See the
[current evidence](../evidence/symposium-integration-acceptance.md).

PRs #1252 and #1261 are merged. Current source supports server-owned recipient
readiness, silent joining, first and later explicit Local Codex prompts through
the shared composer, attributed finalized replies, exact observational retries
and retained uncertain sends. This is bounded source acceptance, not installed
runtime or live user acceptance.

The remaining unique recovery behavior from draft #1244 is ported into the
accepted messaging owner: finalized answers recover independently of unrelated
history size/interleaving and the recent shared-message page. Malformed or
oversized sources refuse individually; later eligible answers remain readable.
Full-prefix joining/snapshot qualification and ordinary provenance remain intact.
See the dated [evidence map](../evidence/symposium-integration-acceptance.md).
The old #1244 dispatch/UI paths are superseded; recommend retiring that draft
after its unique recovery replacement lands. #1242's relevant production fixes
are already accepted through #1266/#1272 and are not an outstanding prerequisite.

The replacement also repairs two gaps exposed by the complete application UI
journey: a parent echo of the pending repository ID cancelled its own preparation,
and initial context review omitted the required joining brief. The real Add-agent
controls now prepare the repository, review/edit/refreeze context, join silently,
refresh stale readiness and send a directed prompt yielding an attributed answer.
The same application UI test then explicitly addresses a second joined agent on
the same account. Its independent native turn receives the first prompt and reply
with attribution, and acknowledges their retained context exactly once.
That offline application test substitutes external native metadata and RPC only;
it does not qualify a live account. Existing request cancellation, changed-model
restoration and exact edited/retry bytes remain covered.

Hosted browser renders and independent visual comparison pass for the corrected
mobile and desktop presentation. The approved design controls and references are
unchanged. Hosted visual review found an
Add-agent footer note shrinking below its approved 72px minimum at phone width;
the component restores that readable track with shared spacing tokens and retains
wrapping. A separate browser regression preserves the original protected checks.
The dated evidence map links those rendered artifacts; keyboard/recovery behavior
has separate offline interaction coverage. Screenshots do not establish live
runtime, physical-device or complete milestone acceptance.
No source merge establishes deployment,
physical iOS or full runtime/account qualification. The dated candidate records
below describe their original checkpoints.

## Shared composer — 7 November candidate

PRs [#1237](https://github.com/dimakis/mitzo/pull/1237) (silent joining) and
[#1252](https://github.com/dimakis/mitzo/pull/1252) (directed prompts and replies)
are merged. Candidate `feat/symposium-shared-composer` starts from accepted main
`44e872c8a615e30bd75ac9738101dfbfaa1d6aa7` and connects their application owners
to the existing Agents surface and composer. It contributes to child
`c3ac6bfcc3b29e20` under active milestone `358d56cb7e4352ff`.

The bounded route requires one explicitly selected responder. An authenticated,
observational server check verifies current membership, settings, reviewed context
and ordinary Local Codex availability before enabling Send. Dispatch repeats its
existing authority checks. A fresh participant's reviewed name appears in Agents,
the responder picker and its finalized reply. The existing repository preparation
picker supplies the fresh target; opening a conversation allocates no session.

The shared draft retains the exact request before sending. Accepted sends clear
the text while preserving recipient intent and recovery metadata. An uncertain
response keeps the original request across remounts: Check original request only
observes its receipt and finalized reply, and never dispatches it again. The
original ordinary history remains visible. Finalized replies refresh through the
existing collaboration projection; no streaming or response loop is introduced.

The actual-app UI test sends through the production composer after the real API
review/join/restart prerequisites. It proves one native turn, exact reviewed
content, attribution and remount retention. The complete Add agent / edited review /
refreeze / join journey still needs a combined UI acceptance run. The offline
browser fixture covers light/dark, desktop/mobile, refusal, send and retained
drafts, but its local execution stopped at the host sandbox guard before launch;
rendered acceptance remains a CI or permitted host-runner gate. See the dated
[evidence checkpoint](../evidence/symposium-integration-acceptance.md).

This candidate does not qualify an installed runtime. Defaults/fan-out, streaming,
Stop/restart coverage, forwarding, long-history paging, other providers and physical
iOS remain outside this slice. The approved design ledger and reference images
are unchanged. Source review, CI, acceptance and deployment remain separate.

## Directed prompt/reply application increment — 7 November candidate

Candidate branch `feat/symposium-directed-replies`, based on accepted main
`3079701d8f714945f8478508382e17ff20c61299`, connects authenticated group message
submission to the ordinary dispatcher already used by session prompts. An explicit
request can consume the original silent preparation receipt. Timers retain their
existing refusal to start unused sessions. No scheduler, provider client, account
system or database is added.

The bounded application route supports repository-backed Local Codex participants
without context recipes. It delivers the original reviewed joining context and
authorized pending discussion with the explicit prompt. Ordinary preparation and
admission retain their safeguards; the existing native lifecycle supplies a final
source/settings/authorization fence and exact provider acknowledgement. Queue
admission alone does not mark context delivered. Exact concurrent retries observe
the original message/command instead of dispatching again; ambiguous failures stay
uncertain. Finalized visible ordinary replies use the existing private command
mapping and reply owner, including projection reconciliation during group reads.
Reading or projecting replies starts no model turn.

The actual-app test in `server/__tests__/collaboration-application-messaging.test.ts`
reuses the existing review/join/restart journey, real login, HTTP routes, Git/SQLite,
ordinary admission/driver and source projection. Only synthetic external source,
account/runtime declarations and the recording native process are substituted.
It proves exact reviewed content, attribution, concurrent request replay, rejection
of changed retry/unknown recipients/unsupported snapshots, and source revocation
during ordinary preparation without a second provider turn. This qualifies no
installed account/runtime. See the dated entry in the existing
[requirements-to-evidence map](../evidence/symposium-integration-acceptance.md).

This increment does not enable the shared composer: its execution projection stays
disabled pending recipient readiness/UI integration and qualification. Live owners
created outside this dispatcher cannot yet accept group lifecycle callbacks; they
refuse explicitly. New per-prompt snapshots, retained forwarding, older pending
discussion beyond the bounded view, full fan-out/failure/Stop coverage, streaming
projection, physical iOS and runtime parity remain outstanding. No merge, staging,
deployment, live inference or complete-feature acceptance is established here.

## Silent joining: first simplification increment

The user-approved [5 November simplification plan](https://github.com/dimakis/mgmt/blob/c558a7cfe23c8b198d98a806a5d9db2d208f70fa/architecture/discussions/mitzo/symposium-simplification-plan.md)
supersedes the exact-native-request preflight dependency for joining in the historical
section below. It preserves the approved UI and ordinary authorization/admission.
Messaging prerequisite [#1222](https://github.com/dimakis/mitzo/pull/1222) merged
5 November at `6bb45e9b4f81e7b49767f14a47f866f4711a33e9`.

This increment is implementation candidate source on `feat/symposium-ordinary-joining`,
integrated with accepted main `ddd35972a91023e318d6596576b50d20d0070d23`.
It is not evidence of merge, deployment or live account qualification.
`CollaborationApplicationReview` resolves the actual unused repository target and
ordinary account/model/profile/settings. `createApplicationCollaborationJoining`
connects that retained review to `OrdinaryCollaborationJoining` and
`RepositoryWorkspaces.prepareOrdinarySession` through the existing authenticated
collaboration routes. It creates no model request, queue, account system or database.

Joining can retain **unverified** capacity when its exact settings belong to a
trusted completed review. Explicit refusal or a required narrower/reviewed summary
still blocks. The original frozen visible content, operator, profile, credential
and repository authority are checked again before preparation/linking. Exact retries
recover their original join and allocation; membership conflict uses explicit
reconciliation. No future provider request is measured or certified at join time.
Unlinked recovery renews repository grants and source qualification against the
existing workspace allocation fingerprint, including a crash before the session
receipt exists. OpenShell's ready reservation retains its original session ID
without claiming or starting a sandbox. A prepared session that already admitted
its first command cannot be newly linked; already-linked retries remain observational.
Prompt delivery remains disabled, and its later implementation must preserve
ordinary admission, exact authorized content and uncertainty handling.

The approved `symposium-fresh-agent` ledger revision remains
`fresh-agent-review-2026-10-18-test-syntax`. The existing Before joining action may
confirm unmeasured capacity after review; its screens, layout, reference bytes and
protected checks remain unchanged. The existing capacity status explains the limit.

Evidence checked 6 November 2026 with synthetic Local Codex and OpenShell account/runtime metadata,
real Git/SQLite/ordinary preparation and no inference:

Focused OpenShell tests in `server/__tests__/collaboration-application-joining-openshell.test.ts`
cover confirmation, both allocation crash windows, a reopened EventStore and
revoked repository access. External runtime declaration and account readiness are
substituted; no OpenShell runtime is created or qualified. The application joining
tests also cover source mutation during qualification, grant revocation between
authorization checks and allocation-operation mismatch. Both Centaur findings
`CEN-63DFDEB538A7` and `CEN-27D8517FBA74` require current-head verification before merge.

| Existing milestone requirement                            | Evidence and remaining boundary                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Actual application composition and zero-inference joining | `server/__tests__/collaboration-application-joining-integration.test.ts` imports the real app, authenticates and uses the typed HTTP client. Review, one silent allocation, exact retry, reload and restart pass. The test fails when joining is omitted from app wiring. It now runs in the regular suite.                                                    |
| Retained authority, recovery and reconciliation           | `server/__tests__/collaboration-application-joining.test.ts` covers changed operator/settings, hidden source, revoked login/source access, crash after allocation, frozen source after later discussion, and membership reconciliation using the original session. Existing joining/storage/router regressions remain required.                                |
| Approved joining behavior                                 | Hook/component tests cover unmeasured joining, explicit refusal, edited/refrozen brief, retained draft and original recovery. Design contract checks pass. The offline browser fixture adds the unmeasured state; local Playwright stopped at its sandbox guard before launch. Final rendered comparison remains outstanding in CI or a permitted host runner. |
| Type checks                                               | Protocol/harness/client TypeScript builds and focused semantic checks of the application joining/review/owner/router modules pass. The full server check exceeded the mandated 1 GiB local heap; full server/frontend builds and broader tests remain for CI.                                                                                                  |
| Explicit group prompt and attributed reply                | Still outstanding. `tests/acceptance/symposium-application-wiring.repro.ts` reuses the passing application journey and retains the required failing delivery/reply continuation. Reuse #1222's ordinary dispatcher when implementing it.                                                                                                                       |

The bounded resolver currently uses the existing silent repository-backed Codex
route without context recipes. These offline observations qualify no installed
account or runtime. Responses/Claude/Gemini parity, full web/device comparison,
physical iOS, fan-out/reader delivery and live qualification remain separate work.
Keep parent `c0851ba23fcc5d04` and milestone `358d56cb7e4352ff` active. Staging
remains stood down; no runtime activation or production deployment is authorized.

## Historical application foundation — 17 October

The native-preflight dependency below is historical and superseded for joining by
the 5 November direction above. Its retained native findings remain evidence;
they do not add a dependency to silent ordinary-session preparation.

PRs #987 (ordinary preparation and exact context acknowledgements) and #990
(authenticated silent joining and durable recovery) are source-accepted at
`02196e5d8ad7ee0f253c23c831d3fc8540866336`, runtime source v1.0.274. Their
acceptance does not establish complete application joining, configured runtime
qualification, native UI acceptance, activation or deployment. The inherited
source-save findings were repaired in accepted #997 and are not open blockers.

The [native request preparation contract](symposium-native-request-contract.md)
is the next implementation dependency: immutable expansion through final transport
transformations, authoritative counting with enforced output reservation, and
one-use consumption of the same request by ordinary dispatch. It records the
review-context versus future-command boundary and the native distribution
dependency. Initial immutable-request, count-transport, durable-consumption and
private review-witness primitives are retained in the linked source bundle.
Native pure expansion and actual ordinary dispatch integration remain incomplete;
these primitives do not qualify a capacity adapter or install application joining.
The user selected an OpenAI Responses API account as the first route on 17 October,
with HTTP as the initial transport through the existing ordinary Codex owners.
This does not select a concrete account or authorize live qualification.

The 16 October source prerequisites landed in PRs #984 (frozen joining review),
#982 (ordinary visible source/compiler adapter), and #983 (ordinary reply
attribution/private projection), reconciled at accepted main
`09f1090fd5be8b1167188a178dca2186eb445795`. Historical checkpoints below do not
supersede those merged sources or establish complete application joining.

The ordinary Codex host packet constructors are shared with actual thread and
turn dispatch. This covers resolved guidance, dynamic tools, context fragments,
replay text, images and RPC policy fields. It does not measure the complete
native-expanded provider prompt. The pinned native runtime has no authoritative
nonmutating exact-capacity port; native instructions, discovered project
documents, tools and provider framing still need an exact measurement contract
bound to the actual dispatched input. Model ceilings, byte estimates, host-frame
hashes and post-response usage cannot establish this proof.

The ordinary OpenShell source pin is Codex `0.160.0` (`rust-v0.160.0`, commit
`a956835d020762cb2b570053af06f643a11c0ecc`). Inspection of that source confirms
that history token counting uses `approx_token_count`; model metadata provides
ceilings without an authoritative tokenizer/framing contract, and the native
Responses request has no enforced output-reservation field. Its HTTP and WebSocket
paths also transform requests after prompt construction. A preview at the prompt
builder alone would therefore miss changes before serialization. This is source
evidence, not inspection or qualification of any installed runtime.

Closing this boundary requires immutable native request preparation through the
actual final transport transformations, authoritative selected-model measurement
including provider framing and an enforced output budget, and consumption of that
same prepared request at dispatch. Missing authority must remain unverified.
Adding a host adapter or freezing native JSON alone cannot make capacity ready.

OpenAI documents an authoritative
[Responses input-token counter](https://developers.openai.com/api/docs/guides/token-counting)
for the same request payload, including structural framing, tools and images.
That provides a potential measurement path for compatible API accounts; it does
not establish support on a ChatGPT-backed native route. The pinned native runtime
still needs to expose and consume the exact immutable request and enforce its
output budget. No provider endpoint or account was exercised for this source
investigation, and no configured runtime is qualified by the documentation.

`OrdinaryCollaborationReview` composes the existing source/compiler with durable
EventStore review requests. It persists the exact operator, source pins, brief and
ordinary settings before asynchronous reads. Exact completed retries recover the
original immutable snapshot before recompilation, including after restart.
Recovery does not reauthorize confirmation or delivery. Missing exact capacity
remains unverified and cannot confirm a join.

`RepositoryWorkspaces.prepareOrdinarySession` reserves the actual ordinary
workspace and persists a distinct application session under a stable allocation
operation. The receipt contains no fabricated initial command or provider thread.
The first explicitly requested command uses a separate prepared-session admission
transition in the existing Local/OpenShell Codex owners. Ordinary new-session and
continuation guards retain their original behavior. Recipe-bearing profiles and
queue-creating API/SDK preparation remain unavailable for this silent path.

`OrdinaryCollaborationJoining` composes that preparation owner with the existing
durable join transitions. Confirmation reauthorizes the exact review before
creating a join; preparation and membership linking have renewed authority
checks. Recovery uses the original allocation receipt even when preparation
committed before the join recorded its allocation. Membership conflicts retain
that session. The optional authenticated router port exposes confirmation and
explicit recovery, while ordinary GET retrieval remains read-only. The production
app does not install this port without real source/settings/capacity authority;
snapshot compilation and message dispatch remain unavailable on the public router.

`OrdinaryCollaborationDelivery` claims exact retained discussion receipts only for
an explicitly admitted ordinary command. Pending reader context stays pending
until that command; reading alone does not invoke a send method. The existing
native preparation and final dispatch barriers recheck source/access authority.
Only the exact acknowledged combined context creates a durable acceptance record,
from which individual delivery outcomes can recover after restart. Existing
knowledge/recipe observers retain their original base-context identity. Reply
attribution remains with `OrdinaryCollaborationReplies` and the original private
native command/turn mapping.

Public execution and a production `ConversationJoiningOwner` remain unavailable.
No configured account/runtime combination is qualified by these host contracts.
The complete application flow, independent integrated design audit and actual
web/native-iOS inspection remain acceptance work. Staging remains stood down;
live target qualification and production activation require separate authorization.

## Product direction

The user approved the revised fresh-agent flow on 16 October. Start ordinary chat,
then configure a fresh ordinary agent with Conversation so far or Selected context,
a purpose and a reviewed frozen joining brief. Existing-chat import and cross-group
enrollment are deferred. Fork remains a separate optional follow-on. The compact
header and one Agents view retain inline Reads future discussion / Replies by
default controls; explicit `@` selection chooses responders for one prompt.
Setup, joining and reading alone invoke no model.

[Slice 2 conversation contracts](symposium-conversation-contracts.md) extend accepted
PR943 membership with policy revisions, durable message/delivery identities,
immutable review objects, pending fresh allocation, authenticated API reads and
offline client projection. Public preparation/send routes remain explicitly disabled;
application wiring and account-by-runtime qualification remain outstanding.

The UI fidelity correction is a separate frontend checkpoint before further backend
integration. Ordinary chat now exposes one Agents view; retained native conversations
use the compact participant header and shared ordinary composer instead of a permanent
All/agent tab bar and recipient form. Native approval, Stop and recovery remain with
the original native owner. Fresh setup is editable but review/confirmation remains
unavailable until trusted source, capacity and ordinary preparation are installed.
This is not acceptance of joining, shared delivery, artifact-version selection or
all-account/runtime parity. The approved mock remains the product acceptance reference.

Canonical staging and its pipeline were stood down by the user on 15 October.
Historical staging procedures below do not authorize checks, enqueue, recovery,
restart, recreation or deployment. Use offline tests, review and CI. Live work
requires a separately selected authorized target; production activation is separate.

Keep this item related to existing Telos outcome `4f55b423d0731750` (conversation-first
work, durable outputs and access). They have separate acceptance criteria and a
shared identity contract: ordinary chat comes first; work/artifact/Telos identity
can outlive any contributing session; sessions and work can have explicit
many-to-many associations. Similar titles or shared participants never imply work
membership. This source records the relationship; it does not update the live tracker.

Artifacts are the enduring pieces of work. Agents and their sessions contribute
to selected artifacts; they do not define those artifacts' lifetime. Begin with
ordinary chat, without mandatory profile, outcome or artifact setup. Register
useful work when requested, then associate it with a Telos outcome when appropriate.
Registration, independent retention, review, publication and outcome verification
are separate facts.

An artifact set may contain a planning document, an inline draft, an external
document and a code change set. Hundreds of changed files belong to a change set,
with Git as the canonical source and exact revision/snapshot evidence for review.
An external link does not establish retained content, current revision or agent
access. Findings attach to the exact package and revisions inspected.

Contributors use explicitly selected accounts, models, context and permissions.
Reuse the existing Mitzo ordinary chat/resume route and existing session identities,
while keeping each contributor's thread, context and execution binding independent.
Enabling collaboration must not require a new account, login or execution environment.
The bounded Codex candidate below covers an earlier output-contributor adapter;
it does not yet join arbitrary existing sessions through all ordinary command drivers. The native
Symposium adapter remains a separate execution boundary. Preserve credential
boundaries, admission, cancellation, provenance and uncertain-operation reconciliation.

Reuse existing membership, directed delivery, attribution, findings and review
history. Do not introduce another account store or scheduler. Basic collaboration
must not depend on completing the broader automated review/fix/publication workflow.

The October 7 **Design Session UX for Approvals** discussion
(`01a1182e-922e-7533-a627-9afab2ec77ad`) supplies the artifact-centered direction;
the October 10 **Explain Symposium Account Separation** discussion
(`01a123b1-df7a-7082-a0ef-7480820b07c8`) adds ordinary account/session reuse and
guidance cleanup. Mockups and reviewed plans do not establish live capabilities.
The candidate's transcript references do not establish independent content retention
or artifact migration; preserve existing storage restrictions.

## Bounded candidate and next validation

### Existing-session association slice

`/api/session-collaborations` persists revisioned associations between existing
ordinary sessions in the EventStore database. A collaboration has its own stable ID,
independent of a parent session, work item or artifact. It carries participant IDs,
not copied transcripts, account credentials, runtime configuration or execution grants.
Each session retains its original account, model, workspace and provider history.
One session can participate in several collaborations without combining their work.

Interactive operators can create or revise membership with an expected revision,
read it after restart, and rediscover it from a participant session. Exact last
mutation retries do not append revisions; competing updates conflict. Missing,
hidden, internal helper and legacy native Symposium identities cannot be added.
Existing unavailable references remain visible until explicitly removed. Unlinking
does not stop or delete any session. Future links to artifacts or Telos must use the
existing work association owner and explicit revisioned targets, not infer work
identity from a group or its first participant.

This is backend association only. It does not dispatch turns, merge context, expose
a new chat UI, retire legacy paths or prove any account/runtime ready. The remaining
slices are directed ordinary execution, unified attributed chat, stop/reconnect/resume,
then live account-by-environment qualification. Those slices reuse existing execution,
delivery and lifecycle owners rather than build another session system.

### Earlier output-contributor adapter

[PR #837](https://github.com/dimakis/mitzo/pull/837) records the bounded implementation
for exact finalized transcript references and independently admitted
ordinary Codex-backed contributors per selected output. Child-thread continuity,
attributed replies, optional durable guidance and Stop/recovery have offline test
coverage. The shared service permits multiple contributors, including reuse of one eligible
account, with separate allocation receipts, child conversations and directed messages.
Each child still passes ordinary account, dispatch and runtime admission; output
membership does not grant runtime capacity. Independent content retention, output
revision editing and Vertex contributor adapters remain outside this bounded slice.

The ordinary contributor adapter also admits existing OpenAI API accounts when
the normal dedicated OpenShell Codex route is configured and the selected account
already has its sandbox provider binding. Select Agent or Auto mode, as required
by that ordinary route. Responses execution and named retained sandboxes do not
provide this contributor admission. Account and route compatibility are checked
again before dispatch; no Symposium-specific account or target registry is added.
Offline tests cover startup, independent continuation, replay, attribution and
uncertain Stop. These checks do not establish live provider enrollment or runtime
adoption. Ordinary chat remains free of automatic output-workflow setup; this
backend capability does not add that workflow to the composer. An explicit
Workspace Collaborate action opens the bounded work view on request; it does not
establish standard owned-driver parity or dedicated native setup retirement.

PR #899 records the ordinary OpenAI API admission extension. The independent
contributor extension must also pass its own exact-head CI and review before
source acceptance. Source acceptance and review evidence remain separate from live proof.
Verify freshly accepted main before selecting a runtime candidate. The next work
is validation against the actual runtime, followed by separately authorized live
qualification; do not reimplement the already-written adapter.
Canonical staging enrollment and live qualification remain unproven. Source
acceptance, runtime adoption and live acceptance are separate; no deployment
is established by this guide.
Use the [current acceptance checklist](symposium-integrated-acceptance.md) and
[ordinary entry-point map](symposium-ordinary-entry-map.md).
The UI follows the [shared design contract](../design/ui-design-system.md): show
the work prominently, with discussion, contributors and Access in supporting roles.

## Profiles and reusable reviewer recipes

Reusable guidance remains separate from credentials and session-specific grants.
The Agent Library and existing profile draft/catalog controls are source features;
saving a profile does not activate it or prove provider availability. Profiles are
optional guidance. Select account, model, context and authority for the contributor.

Native Codex Symposium API and subscription seats reject pack recipes before provider setup, and native Claude seats reject all context recipes. Choose a profile without a context recipe for either native seat. Native Gemini Symposium dispatch is unsupported. Ordinary Claude SDK, OpenAI Responses and Gemini/Vertex chats support packs. Native pack delivery integration is preparation: Codex requires a reviewed native build and enrollment with a trusted source-authority barrier before every provider continuation. Application tool callbacks or project-instruction settings alone do not establish that barrier.

Ordinary chat's context-recipe compiler is accepted source. The candidate contributor
adapter does not compile or authorize recipe context sources and explicitly rejects
recipe-bearing saved profiles. Use Default Mitzo or a compatible saved profile without
a context recipe. Accepted compiler source does not prove runtime context adoption.

## Artifact route composition ownership

`server/symposium-artifact-route-composition.ts` owns the publication, review and
source mounts between ordinary GitHub publication and the Director. It uses the
existing stores and resolves the current host, source capability, review runtime,
publication registration and repository configuration at request time. `app.ts`
retains store lifetimes, host/runtime installation and publication approval hooks.
Reviews retain their own operator middleware and request-action authority;
publication and source retain their outer operator middleware and existing
reauthorization/JSON checks. No native or legacy path is retired by this extraction.

## Director route composition ownership

`server/symposium-director-route-composition.ts` owns the Director mount directly
after the artifact routes, with the existing outer operator middleware. It adapts
current account validation, grant operations and event-store perspectives for the
Director. Host readiness, account catalogs and verified runtimes are resolved at
request time; the safety orchestrator remains available independently of a verified
runtime. `app.ts` retains construction, installation and teardown of all borrowed
stores, grants, registry, hosts and runtimes. Unbound Director selections retain
their existing validation behavior; host grant construction still requires a binding.

The configuration family is owned by `server/symposium-director-configuration.ts`:
draft, selection, activation, seat revision, configuration updates and operation
receipts. The Director router registers these handlers directly in their existing
positions. Operator-bound receipt replay precedes current runtime/account/revision
checks, preserves exact canonical requests and returns the original committed
configuration without minting new grants. The legacy identical-config retry remains
separate from keyed operation proof. Mutation-started flags retain their existing
uncertainty semantics. Membership uses the same cross-account predicate; safety,
recovery, perspectives and dispatch remain in the Director router.

## Reference map

| Question                                                    | Read                                                                                                                                                                   |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Current direction, candidate and next validation            | This guide and the current acceptance checklist                                                                                                                        |
| Live staging or enrollment                                  | [Canonical staging](../operations/canonical-staging.md), then [Symposium singleton staging](../operations/symposium-singleton-staging.md) for the selected operation   |
| Existing native credentials, mounts, artifacts or ownership | Relevant `docs/operations/symposium-*` contract and current code owner                                                                                                 |
| Prior implementation and acceptance evidence                | [Archived feature snapshot](../archive/symposium/2026-09-symposium.md) and [archived acceptance plan](../archive/symposium/2026-09-symposium-integrated-acceptance.md) |
| Full review, fixes, criteria or publication                 | Relevant authority contracts when selected; not prerequisites for the first collaboration slice                                                                        |

Operating documents describe narrow contracts, not competing roadmaps. Read only
what the selected operation needs. Historical pins, inventories, candidate hashes
and receipts must be freshly reconciled before use.

## Superseded tracking and evidence

`6403fb22f9bb743c` and its seven children were superseded as execution instructions
on October 3 by `c0851ba23fcc5d04`. Their records and completed foundation work remain
historical. Old phases and task hints do not create current work or authorize
replaying diagnostic recipes. Administrative closure is not feature completion.

The former PR #678 checklist and larger package sequence are archived. PR #750
consolidated source and #806 added diagnostics; neither establishes this new
integration or a current working release. Consult exact receipts for prior claims.
The existing native implementation still has a dedicated host/account path; the
shared route has not been accepted by this documentation change.

Production activation, provider enrollment and retained-owner/resource settlement
remain separate, operation-specific requirements. Live model tests explicitly
use a supported Luna model with the exact charged account announced beforehand.

## Source review follow-up — 12 November 2026

The personal Claude candidate preserves current SDK peer/user steering, ordinary
sender checks and Symposium command lifecycle fences together. A shared command
recovered from the durable queue cannot dispatch without its original live source
observer. Recovery preserves the queued command and reports uncertainty; a new
continuation does not grant permission to replay its private context.

The recording-transport application journey now queues B behind A, stops and
settles A, restarts, and requests an explicit cold continuation. It verifies that
B gets no execution admission or provider input when its observer is unavailable.
The owner-level refusal and application outcome were observed failing before the
correction and passing afterward. Earlier fresh joining, independent personal/API
participants, attributed replies, exact artifacts, Stop and normal cold continuation
remain in the same journey. These are offline source checks, not live account,
device, deployment or full-feature acceptance.
