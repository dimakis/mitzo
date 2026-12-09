# Operator login lifetime and runtime authority

Status: proposed (spec only). Decisions from Dimitri, relayed by the Mitzo seat
(CoS term 4, chat `cb37b968`) on 9 Dec 2026 ~15:15Z. Incident evidence:
dimakis/mitzo#1609.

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

## Current behaviour

| Item              | Today                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------- |
| Login lifetime    | `COOKIE_MAX_AGE_HOURS`, code default `24`. Production value is set in host `production.env`. |
| Renewal           | None. Face ID re-login runs only after the login is lost, and creates a new login.           |
| Runtime authority | Fixed to the admitting login. An explicit send re-binds Codex only (`reauthorize`).          |
| Expiry            | Every runtime bound to that login stops, "stopped unexpectedly" (named by #1609).            |
| Sign-out          | Revokes the presented login(s); runtimes bound to them stop.                                 |
| Logging           | No login, renewal or expiry events.                                                          |

## Decisions

1. **Lifetime 48 h.** The code default becomes `48`. The production value is
   whatever `COOKIE_MAX_AGE_HOURS` in host `production.env` says; it must be
   read and reported before changing anything (agent sandboxes cannot read it).
2. **iOS Face ID renewal after about 6 h.** When the native app becomes active
   and its current login is at least 6 h old, it unlocks the enrolled Keychain
   passphrase with Face ID and logs in again. The result is a new login with a
   full window. Success is silent: no toast and no typed password. Cancel,
   lockout, a missing enrollment or a network failure keeps the current login,
   shows nothing new and retries no sooner than 30 min later. A pending logout
   suppresses renewal. Browsers are unchanged.
3. **Runtimes follow the operator's current login.** A successful operator login
   (passphrase or Face ID) re-binds every live owned runtime in the primary
   operator realm (`ordinaryOperatorOwnsConversation`) to that login. Re-binding
   reuses the Codex `reauthorize` pattern: retain the new login, then release the
   old listener, so there is never a moment with none. A session approved at
   hour 47 therefore lives as long as the operator keeps renewing. The superseded
   login is not revoked, since other tabs or devices may still use it.
4. **Sign-out still stops everything at once.** An explicit sign-out or
   revocation stops every owned runtime of the operator immediately, whichever
   login it is currently bound to. The settlement names it `operator_signed_out`
   (#1609).
5. **Expiry without renewal still stops.** If no renewal happens before the
   bound login expires, the runtime stops as `operator_login_expired`. The
   requesting chat or seat is woken and a Needs-you item is raised (separate
   change, decision (a)).
6. **Observable.** Structured `auth` logs: `operator_login_created` (with
   `otherCurrentLogins`; more than zero means a renewal, because Face ID logins
   omit the old credential), `operator_login_expired` and
   `operator_login_revoked` (with `bound`, the transports and runtimes that
   relied on the login; warn when nonzero), plus
   `owned_runtime_authority_rebound` with a runtime count. Logs carry a one-way
   login reference (a salted SHA-256 prefix of the login ID), `expiresAt` and
   counts. No token, passphrase or raw login ID. Delivered in #1612.

## Invariants

- Authority never outlives every current login: a runtime stops when no login it
  could follow remains valid.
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
2. Runtime re-binding on login, and sign-out stops all (3, 4), with tests through
   the real login route, the auth core and an owned runtime: renew, then expire
   the old login, and the runtime survives; sign out and it stops at once.
3. Default lifetime 48 h and docs (1), after the production value is reported.
4. iOS Face ID renewal at about 6 h (2), with unit tests and a native-flow test
   for silent success and for cancel without a prompt loop.

## Open question

Decision 4 follows the literal direction: signing out anywhere, including an old
browser tab, stops agents started from the phone. The alternative is to stop
only runtimes bound to the login being signed out. With re-binding, that is
usually the most recent login. Default: literal, until Dimitri says otherwise.
