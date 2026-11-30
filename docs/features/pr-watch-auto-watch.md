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
3. **No new admission identity.** A standing authority carries the owning
   chat's operator login, so wakes are admitted under that login exactly as
   scheduled timers are. While that login is lapsed, wakes block and ask the
   operator to sign in. Observation (reads and evidence) continues while the
   connection is valid.
4. **Stop is one tap**: an authenticated same-origin request with no recent
   reauthorisation (unchanged from #1432).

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
