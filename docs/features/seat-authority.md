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

- **Consent** stays pinned. The seat's `seat_rotation_authority` login, plus
  the logins behind the seat's **own** live timers in its chats, record that the
  operator enabled the seat's automatic work. A timer is the seat's own when the
  operator created it, or a chat of the seat's term lineage did
  (`seatOwnsTimer`): any current or former term, or a recorded predecessor.
  Rotation moves a term's own check-in together with its source, so a check-in
  keeps its consent across rotations (the live seat check-in is one).
  A timer that a worker or any other chat scheduled grants the seat nothing,
  even when it targets the term chat or is flagged `seatCheckIn`. Without
  consent, no login acts for the seat.
- **The acting login** is the newest current login of the same operator:
  `newestOperatorSession` (shared with PR Watch renewal, #1650). It is the
  verified `user` subject only, never expired or revoked, newest by expiry.
- A consent login that **expired** no longer stops the seat while a newer
  login exists. **Revoked** logins are never used: signing out everywhere
  leaves no current login and stops seat automation until the operator signs
  in again. Revoking one device's login while another login is current does
  not stop it (the same rule as PR Watch renewal). A stronger "revocation ends
  consent" rule would need a durable revocable operator grant (option B), which
  is out of scope. Revocation records expire with their login, so such a rule
  could not be enforced past the revoked login's natural expiry.

## What shares this authority

- **Term rotation** (`authority(seatId, [term, successor])`).
- **Worker rotation**: the preflight, the flush prompt and the successor
  launch (`authority(seatId, [worker])`). Worker rotation is seat automation,
  and the operator approved the worker's registration. Its consent is the
  seat's pinned login, or a timer in the worker chat that the operator or a
  seat term created. The worker's own timers are not consent.
- **Seat check-in timers** (below).

With no current login, a term rotation fails with `login_required`. That
failure is logged with stage `seat_rotation_step`, the code, seat id, rotation
id and handover id, and writes one Incident row. It retries on its usual
backoff, so signing in on any device is enough; Start it now is not needed. A
due worker is not flushed. It gets one `worker-rotation-unavailable-<chat>`
Incident (`login_required`), which resolves once a login is current.

## Seat check-in timers

Each prompt-queue tick, before dispatch, the renewal pass runs in two steps:

1. `seatCheckInRenewalCandidates` is a read with no transaction. It lists
   `seatCheckIn` timers whose login is no longer current and that could move
   to a newer one, so a tick with nothing to renew writes nothing.
2. For each candidate, the runtime hook returns the seat's acting login. It
   does so only for a check-in of a **current seat term** that the seat owns.
   `renewSeatCheckInLogin` then moves that one timer in its own transaction,
   rechecking every condition, under a new timer revision:
   - an active check-in moves before it would be refused;
   - a check-in blocked because its login lapsed resumes and checks in now.
     The lapse is recorded as `loginLapsed` when a refusal happens while the
     delivery's login is not current; older blocks are recognised by their
     login refusal message;
   - a queued check-in keeps its delivery id under the new login and revision;
     a dispatching or uncertain one is left to its receipt;
   - paused timers and timers blocked for any other reason are unchanged.

Each move logs `seat_checkin_login_renewed` or `seat_checkin_login_resumed`
with the timer, chat and hashed login references (`authLoginRef`). A failing
timer logs `seat_checkin_renew_failed` once per cause; other timers continue,
and `seat_checkin_renew_recovered` follows when it succeeds again. With no
current login, check-ins are refused and block with their ordinary error, as
before.

**Scope: the seat's own check-ins only.** Other agent-created timers keep the
login they were created or resumed under. Option A is a decision about seat
automation. The seat has a consent record and the warning below; an arbitrary
chat's timer has neither, so extending every agent timer under newer logins
would widen standing authority beyond the decision. Remaining gap, left to
option B: non-seat agent timers, such as workers' landing and check-in timers,
still stop when their own sign-in expires.

## Warning before lapse

Needs you shows one `seat_authority` row ("Sign-in") for a seat with consent:

- when its acting login ends within 12 h: "Seat automation stops in 5 h unless
  you sign in";
- when no login is current: "Seat automation stopped: sign in to Mitzo".

It is derived at read time and clears when the operator signs in again. A
failing source marks `seat_authority` unavailable in the view, and the Needs
you provenance says "seat sign-in couldn't be checked".

## Known limitation: after a restart

`newestOperatorSession()` reads the logins the server has seen authenticate
since it started. After a restart or deploy, it knows no login until the
operator's browser or app makes an authenticated request, even if their cookie
is still valid. In that window, the seat acts only under consent logins that
are still current. If those have expired, check-ins block (`loginLapsed`) and
rotations fail with `login_required` until the operator opens Mitzo. Both then
recover on their own. An overnight restart can therefore still stall the seat
until the operator's next visit. #1650's PR Watch renewal shares this
limitation. A durable record of current logins (or option B) would close it.
