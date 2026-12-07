# Approval modes and reusable access

As of 7 November 2026, native Local Codex Auto selects `mitzo-native-auto`:
workspace writes and command networking are enabled. Agent keeps workspace
writes and restricted networking. Ask retains read-only workspace access.
Every named profile retains the same read ceiling, credential deny globs and
protected runtime files. Mode selection reaches thread creation and subsequent
turns; a mode change applies at the next turn. Historical profiles require fresh
admission before selecting the new profile set.

Automatic approval review remains unqualified: schema support does not establish
a working reviewer model, account or billing route. Native execution explicitly
uses `approvalsReviewer: user` and `approvalPolicy: on-request`. The Access dialog
reports that human review handles remaining requests. This does not change
Centaur's independent PR review or authorize publication, merge or deployment.

## Operator-selected grants

### Repository and source reuse, 7 November 2026

The Access dialog now offers **Reuse in**. Selected conversations retains the
original behavior. Development access can instead cover future chats and managed
host workspaces for the same repository, login and AI account. Membership comes
from the private repository claim ledger and physical source/task directory
identities, never matching remote URLs or a model-supplied path. Multi-repository
sessions and unmanaged workspaces retain selected-conversation grants. This
changes consent only; each chat retains its own admitted filesystem roots.

Development access covers arbitrary sandboxed project commands, tests, builds,
local commits and networking through `TaskExecution`. Its authorize operation
reuses matching consent for every selected worker. Requested GitHub repositories
also need their own matching read consent; otherwise the complete task still
requires review. A derived task retains parent grant IDs and cannot outlive,
replace or revive them. Revocation cancels running derived operations; invalid
derived tasks disappear from active status and remain explicitly revocable.
Native callbacks reuse development consent only for explicit network-only command
overlays. Opaque escalations, stdin and new filesystem access still require review.

GitHub repository reads, Google reads and Telos progress can be shared with future
chats using the same signed login and AI account. Google scopes are an exact
account email plus one file, Drive file listings, or one calendar. A file grant
covers its Drive/Docs/Sheets/Slides reads; listing permission covers metadata,
not file content. Folder-subtree grants are not implemented. Google uses its
existing private credential/provider owner and validates consent at reads,
retained-page access and native response delivery. Google reads currently use
the admitted Local Codex route.

Separately from Access grants, `GoogleWorkspaceRead` follows the chat mode as of
11 November 2026: Auto reads without a prompt, while Agent and Ask offer **Allow
for session** scoped to the chat and Google email. Writes keep per-request
approval. See `docs/google-workspace-cli-contract.md`.

Telos progress is a distinct capability for one item: evidence notes and existing
active/acknowledged/completed status transitions through `TelosUpdateItem`.
It does not grant general brief edits, archive/delete, source adoption, child
creation or lead assignment. The native Local Codex lead must still have its
current canonical role and item relationship. Consent is rechecked inside the
canonical mutation guard; revision conflicts and unfinished descendants remain
blocking. Since 5 December 2026 the session mode below admits routine Telos
writes on every route; this per-item grant still removes the Agent-mode card for
status changes.

## Telos operations by session mode

As of 5 December 2026 (Dimitri's direction: Auto must not raise cards for routine
Telos progress, which were expiring and losing updates while he was away), the
session mode governs routine Telos writes the same way it governs workspace edits.
One pure classifier, `server/telos-operation-policy.ts`, maps each call to an
operation class and each class × mode to _proceed_ or _review_. The shared
`decideTelosApproval` consumes it for every route: Claude SDK (`telos-sdk-tools.ts`),
the stdio Telos MCP server path in `chat.ts`, and Codex native, backlog and
OpenShell routes in `codex-chat-session.ts`.

| Operation class   | Calls                                                                                                                                                                                                                                                         | Ask       | Agent   | Auto    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------- | ------- |
| `read`            | `TelosGetItem`, `TelosListItems`, `TelosSearchItems`, `TelosFindArtifacts`, `TelosReadArtifact`, `TelosManageItem`/`TelosManageTeam` read, `TelosWorkControl` read/inbox                                                                                      | proceed\* | proceed | proceed |
| `progress_note`   | `TelosUpdateItem` / `TelosManageItem update` without `status`                                                                                                                                                                                                 | deny      | proceed | proceed |
| `progress_status` | `TelosUpdateItem` / `TelosManageItem update` with `active`, `acknowledged` or `completed`                                                                                                                                                                     | deny      | card    | proceed |
| `artifact_save`   | `TelosSaveArtifact`                                                                                                                                                                                                                                           | deny      | card    | proceed |
| `child_linked`    | `TelosCreateChild` under a parent the chat is linked to: a work link (origin, lead, advisor, worker, reviewer) or creator on the parent or any ancestor                                                                                                       | deny      | card    | proceed |
| `create_other`    | `TelosCreateChild` under an unlinked parent; `TelosCreateFeature`                                                                                                                                                                                             | deny      | card    | card    |
| `governed`        | `TelosManageItem` edit/archive/unarchive/restore; `TelosManageTeam` mutations; `TelosCreateSession` (including `replaceOwner`); `TelosStartSlice`; `TelosWorkControl` request/acknowledge/release; `TelosCreateOutcome`; `TelosAdoptSource`; any unknown tool | deny      | card    | card    |

\* Since 7 December 2026 Ask reads Telos without a card: Ask permits read-only
work. The host classifies the exact call as a read (`hostPolicy.readOnly`), which
is the only way a tool outside the harness read-only list crosses Ask's ceiling,
and only through the no-card admission. Ask's ceiling still denies every
mutation before any card or grant.

Admission rules:

- _Proceed_ passes a host-owned `hostPolicy` to the shared permission handler.
  It applies only after the Ask ceiling, skill policy, workspace guard and
  session/runtime authority checks pass, and is re-observed synchronously at
  admission. If the mode drops during the check (including a pending lower
  mode), the handler refuses without a card and `decideTelosApproval` re-decides
  once through the ordinary path, so retained per-item consents apply and one
  call shows at most one card. A drop after admission re-decides the same way. A
  change between calls applies on the next call. Revoked or replaced session
  authority still denies.
- Each admitted write records a `policy` permission audit event in the session's
  event history (`approvalScope: telos-mode:<mode>:<class>`, session ID, tool and
  call ID; no arguments). Canonical item updates and creations also record the
  originating conversation, so nothing proceeds silently. Reads keep only the
  handler's existing `evaluated` event, so read-heavy agents do not grow history.
- _Proceed_ never creates or reuses a session grant. Revision conflicts,
  unfinished-descendant checks, assigned-lead scope for `TelosGetItem` /
  `TelosUpdateItem`, LifeOps exclusion and canonical mutation guards are
  unchanged. Source adoption and outcome creation keep their exact reviewed receipt.
- Progress updates are not limited to linked items: a worker routinely records
  evidence on its parent outcome. Creation is limited to linked parents because it
  expands the backlog; creating under an unrelated item still asks. Revisit if
  Dimitri wants Auto to cover any item.

Regressions: `server/__tests__/telos-mode-policy.test.ts` (classifier table and
the real shared handler: Auto/Agent/Ask, mode change, in-flight downgrade with
deny/approve/retained-grant variants, revoked authority, audit; the stdio route
helper `decideTelosStdioPermission` used by `chat.ts`, including reviewed
outcome/source cards; the OpenShell routes' base options),
`telos-sdk-tools.test.ts` (end-to-end Claude SDK route against the canonical
store) and `codex-chat-session.test.ts` (Codex backlog and OpenShell routes
receive the same policy; archive and Agent status stay carded).

All broader scopes expire within eight hours and end on server restart. The UI
shows the resource, reuse scope, actual enrolled sessions, absolute expiry and
revocation. No new folder, credential, publication, merge or deployment authority
is added. Focused regressions exercise repository/account/login mismatches,
source replacement, command variants, parent revocation, Google resource
boundaries, Telos mutation revocation and Access form submission. Full compiler,
production build and rendered browser evidence remain required CI gates; local
full compilation/build exceeded the prescribed 1 GiB heap on 7 November.

Access → Reusable access → Manage reusable access offers:

| Capability                          | Scope and consumer                                                                                                                                                                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Development commands and networking | TaskExecution commands and local commits; native Local Codex command approval with an explicit network-only overlay inside an admitted workspace. No filesystem expansion, opaque escalation, stdin consent or policy amendment.                                                           |
| GitHub repository reads             | `GitHubRead`, including retained output, for the exact selected `owner/repository`. Public reads remain credential-free; authenticated reads use their existing credential owner. No GitHub writes or shell networking.                                                                    |
| Public websites                     | Credential-free HTTPS reads on public DNS hostnames at the standard port through `RequestWebAccess`. Private/local addresses, custom ports, authenticated browsing and charged provider searches retain separate approvals. Redirects and address retries retain the grant and DNS checks. |

The operator explicitly selects conversations and a duration (15 minutes, 1 hour,
4 hours or 8 hours). The list shows every covered session and the absolute expiry.
Revocation from any member retires the entire grant. Grants live only in the
server process and do not survive restart. Their identity binds the signed login,
live session object, runtime owner, account binding and workspace paths. Local
workspaces also bind physical directory ancestry, including directory birth
identity; remote workspaces use their retained runtime identity and path metadata.
Account/workspace changes,
Ask mode, abort, replacement owners, expiry and revocation invalidate receipts.

Interactive browser authentication and a mutation-intent header protect the
operator routes. A grant request must also match the exact session context hashes
shown in the inventory; changing an account or workspace between review and grant
creation refuses the request. Agent tool inputs and internal tool credentials do
not create grants. An uncertain browser mutation requires an explicit inventory
refresh before another attempt. Authentication changes discard the dialog's
retained observations and selections.

Consumers check consent before effects and before delivery. Both web fetchers
recheck after DNS and immediately before each connection; native web/GitHub
callbacks register a final synchronous RPC delivery fence. Development consent
returns only `decision: accept` for one command's explicit network overlay, with
the existing native grant and callback fences. Later commands require fresh
validation. Expiry/revocation attempts to interrupt the unchanged development
owner; it cannot undo effects of a command already admitted. The command-only
contract avoids issuing a turn-wide overlay that could silently authorize later
commands after expiry.

Existing exact-command consent remains separate and bound to its command,
directory, access profile, account and thread. This feature reuses PR #1240's
accepted directory-identity checks and redacted audit stream.

The 11 November [approval notification change](approval-notification-churn.md)
adds explicitly displayed repository-read consent for recognized GitHub CLI
commands, shared by Codex and Claude/Vertex. Different CI jobs/logs reuse that
scope; unrelated commands retain exact consent. It also consolidates approval
delivery and suppresses repeated unread-chat alerts. Automatic review remains
unqualified; source implementation and offline tests do not prove deployment.

## Auto mode admissions beyond Telos

On 7 December 2026 Dimitri asked for a review of approval noise in Auto ("an
approval for reading telos is nonsense"). An audit of production permission
audit logs (5 Dec 13:41 to 7 Dec 17:07) found 202 cards in Auto chats, none
denied and 45 expired. After #1544, the remaining Auto sources were these.
Dimitri approved the following changes ("yes to all"):

| Operation                                                                                                                       | Ask  | Agent | Auto                      |
| ------------------------------------------------------------------------------------------------------------------------------- | ---- | ----- | ------------------------- |
| `Agent` / `Task` sub-agents                                                                                                     | deny | card  | proceed (tier `elevated`) |
| `AgentCommunication` send                                                                                                       | deny | card  | proceed, `policy` audit   |
| `TaskExecution` authorize from a Local Mac chat: this chat only, network none/loopback, only repositories attached to this chat | deny | card  | proceed, `policy` audit   |
| `TaskExecution` authorize otherwise (other workers, internet, unattached repositories, OpenShell or unowned chat)               | deny | card  | card                      |
| `Monitor`                                                                                                                       | deny | card  | card                      |

- Sub-agents add no authority: each tool a sub-agent calls passes this session's
  handler. They were previously untiered (`unknown`), which cards in every mode.
- `Monitor` was also approved for Auto, but review found its command skips the
  `Bash`/`Shell` worktree guard and the sandbox-flag refusal, so it stays
  untiered and carded (2 cards in the audit window).
- Both `hostPolicy` routes share `server/mode-admission.ts`: admission applies
  after the Ask, skill, workspace and authority checks and is re-observed there.
  If the chat leaves Auto during the check, the call re-decides once through the
  ordinary grant or card. Neither creates a session grant.
- An Auto send uses scope `agent-communication-mode:auto:send`. If the chat
  leaves Auto before delivery, the send's `assertCurrent` fails.
- An Auto authorize uses scope `task-execution-mode:auto:self-offline`. A Local
  Mac chat in Auto already runs commands on this host in its own workspace, so
  this adds no authority. OpenShell chats keep the card because task commands run
  on the host, outside their sandbox. Named repositories grant only read-only GitHub GETs for those repositories
  (no checkout, folder, push or write). They qualify only when each is attached
  to this chat (`repositoriesWithoutLocalRoot` is empty); the match is by the
  attached checkout name, not a verified remote URL. Any other repository keeps
  the card. The grant is
  still stored with its operator, chat, scope and expiry.
- Every admission keeps its `evaluated` audit row; the two `hostPolicy` routes
  also add a `policy` row (who, tool, call ID, scope and time; no arguments).
- Telos reads in Ask use `hostPolicy.readOnly`, which the harness honors only
  for Telos tool names.

Still carded in Auto: connection access, publication, merges, credentials,
governed Telos operations, `Monitor` and the `TaskExecution` grants above.

## Recovery and validation evidence

Recovered session `3950b08a-f0bc-8b83-85f2-da1096714c99` held local commits
`bd76e0c9c`, `ed3aecd6f` and `c53413d78`, plus ten uncommitted consumer/router
files. The original checkout is preserved. The implementation was copied into
the current task workspace and reconciled against main `10f84e3a9b1f`, including
merged PR #1240 (`9c71ab7`). Its nested-directory command consent and approval
audit changes are retained; the older competing audit store was excluded.

Focused regressions cover mode compilation and thread/turn selection, receipt
validation, exact-command scope, selected-session ownership, context changes,
expiry/revocation, directory recreation, protected filesystem requests, web
revocation during DNS and final RPC delivery, and UI authentication/uncertainty.
The intercepted `session-access` browser fixture exercises the real dialog on
phone and desktop, both themes, alternate accents/fonts, keyboard actions,
44px controls, wrapping, grant/revoke and preserved composer text. It uses no
backend or model calls. Local focused checks use one worker and a 1 GiB Node
heap; compiled application, full browser matrix and combined-result validation
remain CI evidence. These tests do not claim a live native kernel/model round-trip.

The UI reuses HomeDialog, MotionPresence, existing grouped cards, semantic
surface/text/border/danger roles, and shared spacing/type/radius/control-height
tokens. It adds controls inside Access and preserves the approved Chat settings
hierarchy and references. Matching CI screenshots remain required visual review
evidence before readiness is reported.
