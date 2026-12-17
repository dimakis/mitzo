# Seat authority follows the newest operator login

Status: implemented (`server/seat-authority.ts`). Decision: Dimitri, 17 Dec 2026
18:24Z, option A (seat decision `seat-authority-follows-newest-login`, incident
`seat-authority-pinned-login-2026-12-17`).

## Problem

On 17 Dec 2026 at 18:08Z the Mitzo seat rotation (handover h-59fd3f9c) failed
with "No current operator login for this seat" while the operator was signed
in, and the seat check-in timer had been blocked for about 55 h with "Timer
authorization expired or was revoked". Seat authority was a pinned login
`{id, expiresAt}`: the login recorded when the seat was created, a term was
bound or approved, or Start it now was tapped, plus the logins pinned on the
seat's check-in timers. Logins end after `COOKIE_MAX_AGE_HOURS` (72 h), so seat
automation stopped within 72 h of the last consent action, whatever newer
logins the operator had.

## Rule

- **Consent** stays pinned: the seat's `seat_rotation_authority` login and the
  logins behind the live check-in timers in the seat's chats record that the
  operator enabled the seat's automatic work. Without consent, no login acts
  for the seat.
- **The acting login** is the newest current login of the same operator:
  `newestOperatorSession` (shared with PR Watch renewal, #1650), the verified
  `user` subject only, never expired or revoked, newest by expiry.
- A consent login that **expired** no longer stops the seat while a newer
  login exists. **Revoked** logins are never used: signing out everywhere
  leaves no current login and stops seat automation until the operator signs
  in again. Revoking one device's login while another login is current does
  not stop it (the same rule as PR Watch renewal). A stronger "revocation ends
  consent" rule would need a durable revocable operator grant (option B), which
  is out of scope: revocation records expire with their login, so it could not
  be enforced past the revoked login's natural expiry.

## Rotation

`authority(seatId, chatIds)` (seat-rotation-runtime.ts) resolves consent and
the newest current login with `resolveSeatAuthority`. With no current login the
rotation fails with `login_required` (logged with stage `seat_rotation_step`,
the code, seat id, rotation id and handover id; one Incident row) and retries on
its usual backoff, so signing in on any device is enough; Start it now is not
needed.

## Seat check-in timers

Each prompt-queue tick, before dispatch, `renewSeatCheckInLogins` moves seat
check-in timers (`seatCheckIn: true`) of a **current seat term** whose login is
no longer current to the seat's acting login, under a new timer revision:

- an active check-in moves before it would be refused;
- a check-in blocked because its login lapsed (`loginLapsed`, recorded when a
  refusal happened while the delivery's login was not current; older blocks are
  recognised by their login refusal message) resumes and checks in now;
- a queued check-in keeps its identity under the new login; a dispatching or
  uncertain one is left to its receipt;
- paused timers and timers blocked for any other reason are unchanged.

Each move logs `seat_checkin_login_renewed` or `seat_checkin_login_resumed`
with the timer, chat and hashed login references (`authLoginRef`). A failing
pass logs `seat_checkin_renew_failed` and changes nothing. With no current
login, check-ins are refused and block with their ordinary error, as before.

**Scope: seat check-ins only.** Other agent-created timers keep the login they
were created or resumed under. Option A is a decision about seat automation;
the seat has a consent record and the warning below, while an arbitrary chat's
timer has neither, so extending every agent timer under newer logins would
widen standing authority beyond the decision. The store filter is the only
difference, so the general case remains a one-line change if it is decided.

## Warning before lapse

Needs you shows one `seat_authority` row ("Sign-in") for a seat with consent
when its acting login ends within 12 h ("Seat automation stops in 5 h unless you
sign in"), or "Seat automation stopped: sign in to Mitzo" when no login is
current. It is derived at read time and clears when the operator signs in
again. A failing source marks `seat_authority` unavailable in the view.
