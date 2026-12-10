# Operator login lifetime and runtime authority

Status: proposed (spec only). Decisions from Dimitri, relayed by the Mitzo seat
(CoS term 4, chat `cb37b968`) on 9 Dec 2026 ~15:15Z. Decisions 1, 4 and 7
updated by Dimitri, 10 Dec 2026, via the Mitzo seat (seat term chat
`5916305b`); he confirmed 7 and the no-login case of 4 on 10 Dec ~01:30Z
("Yes on all the defaults"). Incident evidence: dimakis/mitzo#1609.

## Problem

Every owned runtime (Claude SDK and local Codex) keeps the operator login that
admitted it (`retainAgentContextAuthority`) and stops when that login expires
or is revoked. On 9 Dec 2026 at 00:39:28, one login reached its expiry and
stopped 30 chats at once, including sessions approved nine minutes earlier.

The phone appeared continuously signed in. iOS Face ID does not renew a login:
when the login is lost, the Login page unlocks the Keychain passphrase and calls
`POST /api/auth/login`, which mints a **new** login. Runtimes stay bound to the
old one, so they still stop at its expiry. Login creation and expiry are not
logged.

## Terms

A login carries two kinds of authority: **request authority** (its token
authenticates requests and transports) and **runtime authority** (owned
runtimes bound to it may keep running). This spec ends a login in three
distinct ways:

- **Signed out** (4): request authority ends. Runtime authority continues until
  the login's original expiry, or until its runtimes re-bind (3).
- **Superseded** (2): request authority ends after renewal has re-bound its
  runtimes to the new login; nothing stops.
- **Revoked** (7): request and runtime authority both end at once. Runtimes
  bound to it stop without re-binding.

In the decided behaviour below, "revoke" always means (7). Today all three go
through the single `revokeOperatorSessions` path, whose listeners stop runtimes,
so the "Today" column says "revokes" for sign-out. Delivery slice 2 separates
them: sign-out must not stay on a path that stops runtimes.

## Current behaviour

| Item              | Today                                                                                        | Decided                                                       |
| ----------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Login lifetime    | `COOKIE_MAX_AGE_HOURS`, code default `24`. Production value is set in host `production.env`. | 72 h (1).                                                     |
| Renewal           | None. Face ID re-login runs only after the login is lost, and creates a new login.           | iOS Face ID renewal after about 6 h (2).                      |
| Runtime authority | Fixed to the admitting login. An explicit send re-binds Codex only (`reauthorize`).          | Follows the operator's current login (3).                     |
| Expiry            | Every runtime bound to that login stops, "stopped unexpectedly" (named by #1609).            | Re-binds to another current login; stops only if none (3, 5). |
| Sign-out          | Revokes the presented login(s); runtimes bound to them stop.                                 | Signs out the login(s); runtimes keep running (4).            |
| Revocation        | No separate action. Sign-out is the only way to revoke a login.                              | Stops the runtimes bound to the revoked login (7).            |
| Logging           | No login, renewal or expiry events.                                                          | Structured `auth` events (6).                                 |

## Decisions

1. **Lifetime 72 h (3 days).** This supersedes the earlier 48 h decision (9 Dec
   2026). The code default becomes `72`, and the production value follows. The
   production value is whatever `COOKIE_MAX_AGE_HOURS` in host `production.env`
   says; it must be read and reported before changing it (agent sandboxes
   cannot read it).
2. **iOS Face ID renewal after about 6 h.** When the native app becomes active
   and its current login is at least 6 h old, it unlocks the enrolled Keychain
   passphrase with Face ID and logs in again. The result is a new login with a
   full window. Success is silent: no toast and no typed password. Cancel,
   lockout, a missing enrollment or a network failure keeps the current login,
   shows nothing new and retries no sooner than 30 min later. A pending logout
   suppresses renewal. Browsers are unchanged. A renewal is an ordinary
   passphrase login (the Face ID-unlocked Keychain passphrase, checked exactly as
   today) that also presents the current native bearer and says it is a
   renewal. A bearer alone never mints a login, so a leaked token cannot extend
   itself. The server treats it as a renewal only while that presented login is
   still current. It mints the new login,
   re-binds runtimes (3), then ends the presented login as **superseded**, so
   a renewing device holds one valid login rather than accumulating them. A
   request whose presented login is not current is an ordinary login.
3. **Runtimes follow the operator's current login.** A successful operator login
   (passphrase or Face ID) re-binds every live owned runtime in the primary
   operator realm (`ordinaryOperatorOwnsConversation`) to that login. When the
   login a runtime is bound to expires and another current operator login
   exists, the runtime re-binds to the one that expires last instead of
   stopping. Re-binding reuses the Codex `reauthorize` pattern: retain the new
   login, then release the old listener, so there is never a moment with none. A
   session approved at hour 71 therefore lives as long as the operator keeps a
   current login. Only a renewal supersedes the login it replaces (2); other
   devices' and tabs' logins are left alone.
4. **Sign-out does not stop active sessions.** An explicit sign-out (the logout
   route) signs out the presented login(s): their request authority ends, so
   their transports close and their tokens stop authenticating requests. It
   does not revoke them (7), and it must not use a path that stops runtimes.
   Owned runtimes keep running and follow
   the current valid login. A runtime bound to a signed-out login re-binds to
   another current operator login if one exists, by the same rule as expiry
   (3). If none exists, it keeps running on the signed-out login's runtime
   authority, which no client can use, until that login's original expiry. The
   next operator login re-binds it (3); if none arrives before then, it stops
   at that expiry as `operator_login_expired` (5). Dimitri confirmed this
   no-login case on 10 Dec 2026. Superseding a login at
   renewal (2) is not a sign-out: it happens after re-binding, closes only that
   login's own transports (which reconnect with the new login) and stops no
   runtime. Today sign-out still stops the runtimes bound to the signed-out
   login, settled as `operator_signed_out` (#1609); that changes with delivery
   slice 2.
5. **Expiry with no current login still stops.** If the bound login expires and
   no other operator login is current, the runtime stops as
   `operator_login_expired`. This includes a runtime kept after sign-out (4).
   The requesting chat or seat is woken and a Needs-you item is raised (separate
   change, decision (a)).
6. **Observable.** Structured `auth` logs: `operator_login_created` (with
   `otherCurrentLogins`, a plain count that cannot tell a renewal from a second
   device), `operator_login_renewed` (only for an accepted renewal request (2),
   with the superseded login's reference), `operator_login_expired` and
   `operator_login_revoked` (the event name #1612 ships for any ended login's
   request authority, with `bound`, the transports and runtimes registered on
   the login, and a reason: `signed_out`, `superseded` or `revoked`; only
   `revoked` ends runtime authority, and it warns when that stops runtimes), plus
   `owned_runtime_authority_rebound` with a runtime count and trigger (`login`,
   `expiry` or `sign_out`). Logs carry a one-way login reference (a salted
   SHA-256 prefix of the login ID), `expiresAt` and counts. No token, passphrase
   or raw login ID. Created, expired and revoked are proposed in #1612; renewed,
   the revocation reason and re-binding follow with (2), (3) and (4).
7. **Revocation stops the runtimes that depend on the login.** Revoking a
   login because its device can no longer be trusted (for example a lost
   phone) stops every owned runtime bound to that login immediately, without
   re-binding to another login. This is distinct from sign-out (4), which keeps
   them running. Revoking all of the operator's logins therefore stops every
   owned runtime. Confirmed by Dimitri, 10 Dec 2026.

## Invariants

- A live runtime is bound to exactly one operator login at every moment and
  never runs past that login's expiry. When the login ends by expiry or
  sign-out, the runtime re-binds to another current login if one exists (3, 4).
  Otherwise, at expiry it stops (5), and after sign-out it runs on until the
  signed-out login's expiry, unless a new login re-binds it first (4).
- A signed-out login authenticates no request or transport. Only the runtimes
  already bound to it keep its authority, and only until its expiry.
- Revocation (7) stops the runtimes bound to the revoked login at once, without
  re-binding. No runtime runs on an expired login or on a login revoked under
  (7). A signed-out or superseded login is not revoked in this sense.
- Renewal does not accumulate credentials: each renewal supersedes the login it
  replaces (2), so a renewing phone holds one valid login.
- Re-binding grants nothing new: same operator realm, same runtime, and the same
  tool, account and workspace grants.
- Custodian and isolated realms, agent or internal tokens and Symposium never
  re-bind through operator logins.
- A failed re-bind leaves the runtime on its current login and is logged. It
  never stops a healthy runtime.

## Stopped-chat follow-up (decision (a))

When a live turn is settled as interrupted (any cause), the stopped chat must
not be the only place that knows:

- **Needs you and push, always.** An inbox row `stopped:<sessionId>:<commandId>`
  with `needsAttention`, naming the chat, the cause and "open it to continue".
  It is pushed to the operator. This needs no login, so it works even when the
  login expired. The row resolves when the chat's next turn is admitted. It is
  attributed to the requesting seat (the seat term, or the term of the seat
  whose chat proposed the launch) so it appears in that seat's Needs you, not
  only in the unscoped view.
- **Wake the requester, when a login is current.** The requester is the
  `sourceSessionId` of the approved StartSession launch (`SessionLaunchStore`).
  If it is a chat (not a seat-rotation source) and an operator login is
  current, a session prompt (`SessionPromptStore.message`, sender = the stopped
  chat, `requestId` derived from the command) tells it which chat stopped, why,
  and whether tool calls are uncertain. Seat addresses forward to the current
  term. With no current login (as at 00:39), the wake is skipped and logged
  `interruption_wake_deferred`; Needs you and the push carry it until the
  operator signs in.
- Nothing is re-run and no authority is granted. A failure to notify is logged
  with a stable code and never blocks settlement.

## Delivery (small PRs, tests first through real paths)

1. Auth event logging (6).
2. Runtime re-binding on login, expiry and sign-out (3, 4, 5), and revocation
   stops the runtimes bound to the revoked login (7), with tests through the real login route, the auth core and an
   owned runtime: log in again, expire the old login, and the runtime survives;
   with a second current login, the bound login's expiry or sign-out re-binds
   instead of stopping; with none, sign-out leaves it running, a new login
   re-binds it, and the signed-out login's expiry stops it; revoke its login and
   it stops at once without re-binding. Revocation ships in the same change as
   the sign-out change, so there is always a way to stop every runtime. Today
   the logout route is the only way to revoke a login, so this slice also adds
   a revocation action distinct from sign-out.
3. Default lifetime 72 h and docs (1), after the production value is reported.
4. iOS Face ID renewal at about 6 h (2): the server renewal request (presented
   current bearer, re-bind, then supersede) with route tests, and the native
   flow with tests for silent success, cancel without a prompt loop, and a
   stale presented login falling back to an ordinary login.

## Answered questions

All open questions are answered (Dimitri, 10 Dec 2026, via the Mitzo seat):

- The login lifetime is 72 h (1).
- Sign-out does not stop active sessions (4). After the last login signs out,
  runtimes keep running until that login's original expiry, then stop as
  `operator_login_expired` unless a new sign-in has re-bound them.
- Revoking a login does stop the runtimes that depend on it (7).
