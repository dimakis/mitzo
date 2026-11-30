# Shared authenticated REST quota and reservation retention

Started 21 November 2026 as a dependent of PR #1432. #1432 landed on main on
30 November (squash `95f99abb`), and this branch has merged main since, so it
now applies directly to main. It does not change Telos assignments.

## Behavior

The existing EventStore `githubReadQuota` now admits explicit PR registration,
background observation and ordinary authenticated `GitHubRead`/TaskExecution
reads. Public reads retain their separate transport and consent boundary. The
credential owner remains the existing trusted native GitHub reader. No second
database, scheduler, credential owner or UI is introduced.

Registration's `/user`, opening PR and closing PR reads each reserve and consume
one charged receipt. Identical concurrent registration requests coalesce through
the existing controller. Registration still creates a paused subscription; it
does not issue Watch consent or activate observation. CSRF, recent interactive
authorization, current account/connection/execution fences and the five-per-minute
route limit remain in place. No live registration or Watch activation was run.

Before a trusted numeric identity exists, one durable identity escrow probe is
allowed per minute under the same global concurrency bound. Failed or cancelled
probes retain debt. A successful trusted `/user` response attributes that debt to
`github:N`; the request's caller cannot choose the attested principal. Later
identity probes use the last attested principal for admission and verify the
actual numeric identity again. A changed identity conservatively charges the new
principal as well, without refunding the original admission. Unknown-identity
Retry-After survives restart. Ordinary authenticated repository reads therefore
perform a charged `/user` attestation followed by a charged endpoint read.

Foreground/background requests share 20% headroom, half the available background
allocation, a paced background burst of `GITHUB_READ_BACKGROUND_BURST` (32),
60 requests/120 points per minute, four global in-flight reservations and two per
connection. The observer retains its own per-refresh request cap. The adapter
charges each actual transport call rather than assuming a fixed refresh cost;
additional external-CI reads consume that same bound. Partial or invalid quota
metadata produces backoff, and Retry-After is retained independently of whether
quota metadata is usable.

A successful response with no `x-ratelimit-*` headers at all is charged but is
not a throttle signal. GitHub serves CI job logs by redirecting to blob storage,
and `gh api --include` reports only that final response. Such a read neither
defers the principal nor fails; it leaves quota freshness unchanged and releases
its completed probe gate, so the next read may probe again (still one at a time).

A refused reservation carries the earliest time it could be admitted when that
is known: a free in-flight slot (rechecked every 250 ms), the end of a running
probe, the one-minute window or a retained Retry-After. Interactive
`GitHubRead`/TaskExecution reads and registration wait, abortably, for up to
10 seconds when that time falls inside the bound, minting a new request ID per
attempt. Longer delays, including the headroom floor, fail at once with
`quota_delayed`. Background observation never waits; its scheduler retries on a
later tick.

## Retention contract

- New IDs are `q1:<durable epoch>:<uuid>`, minted by the quota owner.
- An exact `reserve` retry returns the original ID and expiry. Conflicting inputs
  fail. A separate durable `start` claim allows at most one HTTP dispatch; finished,
  consumed, absent or expired receipts cannot dispatch again.
- At capacity, minting compacts only receipts outside the full minute accounting
  window whose expiry has passed, and advances the epoch in the same SQL
  transaction. Forgotten old IDs cannot become fresh reads. Retained old receipts
  still return their original expiry and one-use state.
- New admission bounds the ledger to 4,096 reservations. Each request/principal/
  connection field is bounded to 200 UTF-8 bytes; the reservation logical payload
  stays below 4 MiB. The shared EventStore database/WAL is not claimed to have that
  physical file-size bound. Principal state is capped at 128 rows and is not
  silently forgotten. Capacity fails closed with a retained-quota diagnostic.
- Legacy reservations migrate as already consumed. Uncertain expiry and finish
  never refund charges. Unknown-identity debt survives receipt compaction.

Event payload history and `pr_monitor_requests` authority receipts are untouched;
their replay and retention obligations are different. Multiple-controller leases
and the initial revoke-checkpoint storage failure remain outside this work.

## Validation

Offline harness: **19 focused checks pass** (re-run 2026-11-30 on this branch
after #1432 landed on main). They use Node 24's SQLite implementation and the
actual quota/admission/parser source, with one worker and a 1 GiB heap. They
cover:

- shared foreground/background contention;
- concurrency, request, point, headroom and burst bounds (the burst check
  admits exactly `GITHUB_READ_BACKGROUND_BURST` requests and refuses the next);
- unfinished restart, exact and conflicting retry, one-use and expired dispatch;
- compaction at capacity, old-epoch replay, row and logical-byte bounds;
- SQL transaction rollback;
- transport failure and cancellation, changed authority or account;
- missing or stale metadata, HTTP-date Retry-After and bootstrap backoff across
  restart.

Reproduce with:

```sh
NODE_OPTIONS=--max-old-space-size=1024 node --experimental-transform-types \
  --test --test-concurrency=1 scripts/verify-github-quota.offline.mts
```

The harness adapts Node SQLite's synchronous transaction boundary to the
production owner's API, so it does not qualify better-sqlite3 by itself. The
Vitest suites do. Locally on this branch (2026-11-30), with a workspace-local
dependency install:

- github-read-quota and github-read-admission;
- task-execution-log-consumer (fixture now meters through the shared quota);
- trusted-native-operation, native-tool-executor and pr-monitor
  github/controller/application;
- related GitHubRead and TaskExecution consumers;
- `npm run compile:server`, `npx tsc --noEmit`, ESLint on changed files and the
  reviewed source artifact check.

Host-only suites (sandbox `listen`/git restrictions) were run through
TaskExecution while its grant was valid. Full CI on the exact head is the
authority for everything else.

No paid or live model tests, live Watch, merge or deployment were performed by
this validation. CI and the exact-head Centaur final LGTM and merge
recommendation remain landing requirements.
