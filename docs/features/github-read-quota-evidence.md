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

## Agent `gh` reads through the same owner (1 December 2026)

#1447 left agents' native `gh` outside this owner. On 30 November the account
reached 0 remaining twice and on 1 December burned about 4.5k calls/hour, shared
by the server, Centaur and about twelve agent chats.

- **Broker.** `GitHubReadBroker` (`server/github-read-broker.ts`) sits on the
  existing admission and trusted reader under its own connection
  (`trusted-native-github-agents`), so chat polling cannot take
  GitHubRead/TaskExecution's two per-connection slots. It keeps a 10-second
  shared cache (256 entries, 1 MiB each, 32 MiB total), coalesces identical
  in-flight reads across chats and revalidates with `If-None-Match`.
- **304 is uncharged.** GitHub does not count a 304 against the REST limit
  (verified live on 1 December: a 200 and the following 304 for the same
  repository both reported `X-Ratelimit-Remaining: 1670`). The quota owner now
  settles a started, unfinished receipt answered 304 as uncharged, exactly once.
  The read leaves the minute window and its debit returns to `remaining`.
  Since January 2027 a background read's debit also returns to its paced share,
  and PR Watch's own reads are conditional (see
  [PR Watch load](#pr-watch-load-january-2027)).
  Uncertain outcomes are still never refunded; legacy rows stay charged.
- **Identity attestation is conditional.** Every dispatch still performs a
  trusted `/user` round trip, now with the cached ETag. A 304 proves the same
  representation, so the same numeric account. A mismatch retries once without
  the validator. GitHubRead/TaskExecution use the same attestation.
- **Bounded, named waits.** The broker waits, visibly, up to 60 seconds for a
  known admission time. Longer or unknown delays, and GitHub's own exhausted
  403/429, become `GitHubQuotaWaitError`. That error names the cause (reserve
  floor, minute window, slots, Retry-After) and the next admission time.
- **Chat route.** At startup the server creates a read-only `gh` front and an
  owner-only Unix socket under `~/Library/Caches/mitzo-github-read`. A random
  per-process capability gates the socket. Only launches that already receive
  the host GitHub login get the front on `PATH`, the socket and the capability,
  so no chat gains read authority it did not already hold. The Claude SDK
  sandbox allows exactly that socket (`allowUnixSockets`) and denies writes to
  the front. Codex receives it only when its native profile can read and cannot
  write the front, which excludes it from runtime temp roots and workspaces.
- **What is routed.** Only `gh api` GET reads of `/user` and `/repos/...`
  (`--jq`, `--include`, `--silent`, JSON `Accept`) use the broker. Writes,
  `gh pr view`/`gh pr checks` (GraphQL, a separate budget), pagination, fields,
  `{owner}` placeholders and other hosts run the real `gh` unchanged. An
  unreachable broker or rejected capability falls back to the real `gh` with a
  visible `mitzo-gh:` notice. Authentication for direct `gh` is unchanged.

### Calls per PR check cycle

Measured with the GitHub-semantics fake in `github-read-broker.test.ts`:

| Scenario                                               | Before             | After                                                                          |
| ------------------------------------------------------ | ------------------ | ------------------------------------------------------------------------------ |
| 12 chats read the same PR at once                      | 12 charged         | 2 charged (1 `/user`, 1 PR)                                                    |
| The same 12 chats again within 10 s                    | 12 charged         | 0 calls                                                                        |
| Later poll, PR unchanged                               | 1 charged per chat | 0 charged (two 304s)                                                           |
| GitHubRead/TaskExecution read, identity unchanged      | 2 charged          | 1 charged + 1 uncharged 304                                                    |
| REST status rollup (`pulls/N`, `check-runs`, `status`) | 3 charged          | 1 GraphQL query via `gh pr view --json statusCheckRollup`, off the REST budget |

### PR Watch load (January 2027)

On 31 December and 1 January the server logged 668 `quota_delayed` refusals over
55 Watches while GitHub still reported 4,392 of 5,000 reads left. The log did not
say which of Mitzo's limits refused. `GitHubQuotaDelay.limit` now does.

Replaying 80 watched PRs and 20 agent reads per minute for 50 minutes, through
the real observer, admission and quota owner against a fake GitHub
(`pr-monitor-load.test.ts` holds the harness):

|                                  | Before | After |
| -------------------------------- | ------ | ----- |
| Charged PR Watch reads           | 1,699  | 481   |
| Complete refreshes               | 119    | 618   |
| PRs never refreshed              | 47     | 0     |
| Refusals by the background share | 348    | 70    |
| Refusals by the minute window    | 224    | 4     |

The background share bound first, then the minute window. Two things multiplied
it: re-reading an unchanged PR cost 9 reads, and every refusal doubled that PR's
wait, up to 30 minutes, although the share admits a read every two seconds.
No limit was raised. The one-a-minute probe no longer spends the reserve while the
same rate-limit hour lasts: the budget cannot have grown before the reset.

### Limits

- OpenShell chats reach GitHub through the OpenShell gateway's injected provider.
  They have no route to the host socket and are not covered here.
- `gh run view`/`gh run list`/`gh run watch` and `gh pr diff` are REST
  commands that `gh` issues internally. They still run directly; guidance
  steers agents to PR Watch, GraphQL rollups and `gh api`.
- A shell profile that re-prepends the real `gh` directory, or an absolute
  path to `gh`, bypasses the front. That is the same behaviour as before.
- The socket tests need Unix socket binding, which Claude/TaskExecution
  sandboxes refuse. CI is their first execution.

## Retention contract

- New IDs are `q1:<durable epoch>:<uuid>`, minted by the quota owner.
- An exact `reserve` retry returns the original ID and expiry. Conflicting inputs
  fail. A separate durable `start` claim allows at most one HTTP dispatch; finished,
  consumed, absent or expired receipts cannot dispatch again.
- At capacity, minting compacts only receipts outside the full minute accounting
  window whose expiry has passed, and advances the epoch in the same SQL
  transaction. Forgotten old IDs cannot become fresh reads. Retained old receipts
  still return their original expiry and one-use state.
- New admission bounds the ledger to 4,096 reservations. Reservations record
  whether admission debited `remaining` and whether a 304 settled them uncharged. Each request/principal/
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
