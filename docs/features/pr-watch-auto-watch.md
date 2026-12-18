# PR Watch auto-Watch (v008 backend)

Status: implemented on `feat/pr-watch-auto-watch` (PR #1501), awaiting CI and
review. Product direction: Dimitri,
2026-11-30 (UX handoff Telos artifact `43b8cad5e3ca55919d875b43b7b488bf` rev 2,
mockup v008), plus the auto-wake decision in the PR Watch stack chat. This
replaces the passphrase-gated, time-boxed Watch consent shipped in #1432 for
_reading_ PR status. Acting (Auto-fix, merge) keeps its own authority.

## Decisions

1. **Reading needs no approval.** When a chat's agent opens or pushes a PR
   through the managed GitHub publisher, or the operator uses "Watch a pull
   request", Watch starts immediately. There's no consent prompt, duration
   picker, passphrase or register-paused step.
2. **Auto-Watch implies wake** for the chat that owns the subscription:
   actionable events only, at most 3 wakes per conversation per rolling hour.
   Stop, a PR merge or close, chat removal and connection loss all end it.
   Delivery and the cap are owned by the wake-up slice (#1493).
3. **No new admission identity.** A standing authority carries a current login
   of the operator, so wakes are admitted under that login exactly as
   scheduled timers are. When that login ends, the Watch renews by itself
   (see "Self-renewal" below); wakes block only while the operator has no
   current login at all. Observation (reads and evidence) continues while the
   connection is valid.
4. **Stop is one tap**: an authenticated same-origin request with no recent
   reauthorisation (unchanged from #1432).
5. **Controls name the action, not the state** (9 Dec 2026). A switch reading
   "On" was taken for "turn on" and stopped an expired Watch. The Watch state
   is plain text; its buttons say "Watch this PR", "Renew watch" or "Stop
   watching". A standing Watch whose issuer login no longer admits wakes is
   **Expired**, needs you, and offers a primary one-tap **Renew watch** on the
   PR page and its Links & access row. The application reports
   `watchOwnerCurrent` with the same `isLoginCurrent` check delivery uses
   (expired _or revoked_, for example by logout), plus `watchOwnerExpiresAt`;
   older servers fall back to a wake blocked with `authority_expired`. Only
   wakes lapse: GitHub is still observed, so freshness keeps its own state.
   Renewal re-issues the standing authority under the current login (the
   ordinary Watch route); it never stops the Watch. Controls are disabled
   while a change for that PR is queued.

## Self-renewal (14 Dec 2026)

Dimitri, 14 Dec 2026 (relayed by the Mitzo seat term): "I shouldn't have to go
manually approve to rewatch anything; agents should be able to do that". Open
dimakis/mitzo Watches showed **Expired** for days: logins end after a fixed
age, and a standing Watch kept the login it started under, so wakes stayed
blocked until the operator pressed Renew on each PR. A connection outage parked
a Watch (`lifecycle: unavailable`) with no next check, so it never resumed by
itself either.

`PrMonitorController.renewWatches()` runs on every passive tick, and for one PR
when its chat publishes or pushes it again (`autoRegister`, "agent activity").
The pass itself never reads GitHub and never widens scope:

- **Lapsed login**: a live standing Watch whose issuer login is no longer
  current is re-issued under the chat's own current login, else the
  operator's newest current login (`newestOperatorSession`). Either must be a
  current authenticated operator login: the verified `user` subject of this
  signing realm, never another subject or a bare session ID. Same authority
  id, scope and grant; a new authority revision, so wakes blocked meanwhile
  are collected again. Evidence and baseline are kept. With no current login
  it waits and logs `pr_watch_renew_waiting` once.
- **Moved PRs**: when another chat holds a live Watch on the same PR (the PR
  moved to a new owner chat), the passive tick leaves the former owner's lapsed
  Watch's login alone (`pr_watch_renew_skipped_covered`), so only one chat is
  woken. Only the login renewal is skipped: a parked connection is still
  checked, deferred or resumed as below. The former owner's own publish or
  push still renews it.
- **Audit**: every renewal writes a durable `pr_monitor_authority_audit` record
  in the same transaction (the Watch, authority revisions, both issuers with
  their logins, the reason `login_expired` | `login_revoked` |
  `legacy_time_box_expired` and the trigger `tick` | `agent_activity`), and
  logs `pr_watch_renewed` with hashed login references (`authLoginRef`).
- **Legacy time-boxed Watch** (pre-v008, at most 8 hours) is the operator's
  explicitly bounded consent. The passive tick never extends it. Agent
  activity on that PR (the trigger that starts a standing Watch on any new PR)
  converts it into the standing Watch (`grantedBy: agent-publish`).
- **Parked connection**: a `connection_unavailable` failure schedules the next
  check with the observer's backoff (1, 2, 4, 8, 16, then 30 minutes, shown as
  `nextRefreshAt`). When it is due and the same connection is usable again, the
  Watch resumes (`pr_watch_connection_resumed`); while it is not, the next
  check moves forward, so a Watch is never shown as due when nothing will run.
  A resumed Watch's observation reads GitHub through the shared quota owner,
  so after `PR_MONITOR_AUTO_RESUME_LIMIT` (8) consecutive failed observations
  no further check is scheduled. The operator's Renew, or agent activity on
  the PR, resumes it once. A Watch parked before these checks existed (no
  `nextRefreshAt`, fewer failures than the limit, no
  `connection_revision_changed` cause) is treated as due on the first pass,
  which resumes it or schedules its next check (`parkedConnectionDue`).

Every change requires the Watch's recorded scope to equal its live connection
(same connection, revision, principal, repository and PR). A connection changed
by more than an added repository gets no next check and records
`connection_revision_changed`, so the view says Renew cannot resume it (#1640
re-pins additive changes). A stopped Watch, a Stop in progress and a finished PR
stay the operator's. Adding a repository to a connection still needs the
operator's approval card.

Decision: Dimitri approved the newest-login fallback on 14 Dec 2026 at 17:10Z
(seat decision `pr-watch-rewatch-no-approval`, relayed by the Mitzo seat term).
His conditions: the same `user` subject only, every renewal audited and logged
with the Watch, both logins and the reason, and a cross-family review of the
authority re-pin and backoff before the Centaur review.

## Authority contract (shared with #1493 and #1495)

`PrMonitorAuthority.issuer` is a union keyed on `realm`:

- `ordinary` (unchanged): `{ realm: 'ordinary', subject: 'user', authSessionId, authExpiresAt }`.
  `expiresAt` is required and must be ≤ `authExpiresAt`.
- `standing`: `{ realm: 'standing', subject: 'pr-owner-chat', grantedBy: 'agent-publish' | 'operator', grantedAt, authSessionId, authExpiresAt }`.
  `expiresAt` is `null`, and the authority is bounded by `scope` (the live
  connection), the subscription lifecycle and `revokedAt`.

`PrMonitorAuthorityReference.expiresAt` (`subscription.watch`) becomes nullable.
Revoke keeps contracts (a) and (b): after Stop, `watch` keeps its reference
with a bumped revision and lifecycle `paused`; mutations use
`expectedAuthorityRevision` = previous revision, or 0.

Login source for `authSessionId`:

- agent-publish: the owning chat's live ordinary runtime owner login, else the
  login that owns the local session, resolved through the auth owner's
  `authenticatedOperatorSession` (current, unrevoked logins only);
- operator: the current Access login.

## Slices on this branch (all done)

1. Schema union and nullable standing expiry; consent `startStanding()`;
   observation capture accepts standing authorities.
2. Registration starts standing Watch immediately, without the passphrase
   capability (same-origin, Access intent header and rate limit stay). The
   Watch route resumes as standing; duration and reviewed scope are removed
   and rejected with 400. A lapsed owner login gets 403
   `watch_login_unavailable`.
3. Agent-publish hook: after a managed PR create or update succeeds, the
   publishing tool notifies one application listener. The listener runs after
   the result is settled and never changes it. `autoRegister()` then registers
   the PR and starts standing Watch (`grantedBy: 'agent-publish'`) under the
   single active read-only GitHub connection allowing the repository for the
   chat's account. With no login, or no or ambiguous connection, it refuses
   and logs a `pr_watch_autostart` diagnostic. Repeated pushes reuse one
   registration, and a PR already registered in the chat (including one the
   operator stopped) is left alone.

Operator-initiated publication (`requestOperatorGithubPublication`) does not
auto-start Watch; v008 scopes auto-start to the chat's agent.

## Branch discovery (native pushes and repository-task worktrees)

`server/pr-monitor-branch-discovery.ts` scans each live chat's checkouts (its
working directory and `.repository-tasks/*`) every 30 seconds, without
network access, and looks up open PRs for pushed branches through the shared
quota owner (`discoverBranch`, at most 3 lookups per scan).

- **Attribution.** A branch counts only when this checkout pushed it: its
  remote-tracking ref's reflog says `update by push`. Fetching or checking out
  another chat's PR never makes this chat its owner.
- **Repository-task worktrees.** A Mitzo repository-task worktree is
  `repo-<workspace id>` and its feature branch `mitzo/repo-<workspace id>`.
  That branch is unique to the workspace, so it is attributed without a
  reflog. Pushes from a linked worktree (its shared Git storage is
  write-protected) or through the managed publisher leave no remote-tracking
  ref, so when the ref is missing the checked-out local head is used
  (`localOnly`). The lookup then registers only an open PR whose head is
  exactly that commit. A head still equal to a remote branch (the base) is not
  looked up. Local-only lookups retry at most every 10 minutes until the PR
  appears, for up to 3 days after the commit.
- **Not watchable.** With no single active read-only GitHub connection whose
  allowed repositories include the repository, the lookup refuses
  (`connection_unavailable` or `connection_ambiguous`). Discovery logs one
  warning per repository and retries every 30 minutes, so adding the
  repository to the connection takes effect without a new push.
- **Repository coverage approval.** When exactly one read-only connection is
  assigned to the chat's account and only its repository scope is missing
  (`repository_not_in_connection_scope`, typically a repository created from a
  chat), discovery asks `server/pr-watch-coverage.ts` for one operator
  approval card per repository (retained in `pr_watch_coverage`, a Needs you
  notice, and listed in All pull requests and the chat's Links & access).
  Approving requires the same recent-reauthorization step-up (passphrase
  capability, re-checked inside the mutation) as Connections' own scope
  change; declining needs none. It adds exactly that repository to the
  connection recorded on the card through the audited additive Connections
  operation (`addGithubRepository`; no credential, identity, network policy or
  base-branch change) and retries the repository's branches on the next scan.
  The card names every effect: PR Watch reads the repository, and chats on the
  connection's accounts can acquire (check out) it, because the connection's
  repository scope is shared by both. It does not grant publication:
  `github.publish-pr` keeps its own per-repository approval. A declined card is
  not raised again (the remedy is Connections). An unanswered card expires
  after 24 hours and a new push asks again. A connection whose id, verified
  identity or name changed since the card was raised fails the card rather
  than extending it; a later scope addition alone (revision advanced) does
  not. Decline and expiry are refused while an approval is being applied.
  A momentarily unknown chat account or connection keeps the card pending with
  an explicit refusal. Settled outcomes are retired once the repository is
  covered (for example after adding it in Connections) and are listed for at
  most 7 days. Every outcome is logged with a stable code and shown by PrStatus
  (`notWatched.reason`, `remedy`, `approval`). No or several connections are
  not fixable by one approval and raise no card; PrStatus names them
  (`connection_unavailable`, `connection_ambiguous`), and reports
  `coverage_unknown` when the calling chat has no retained account. Only a
  busy read-only GitHub connection that could serve the chat's account delays
  lookups; a lookup refused as transient for over 10 minutes is logged once
  (`pr_watch_lookup_stalled`).
