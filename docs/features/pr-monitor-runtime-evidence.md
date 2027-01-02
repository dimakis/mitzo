# Passive PR Watch: application integration and qualification

21 November 2026. Ordinary contributor `f0616a37-9e94-8c40-9291-f6ea0d459dac`,
slice `f33fa8e53e954ec3`. This is a dependent implementation draft on
[PR #1427](https://github.com/dimakis/mitzo/pull/1427), whose candidate remains
`f9c4286135f0621ffd53474f70d7d300bef4f7e7`. It does not change historical Telos
allocations or delivery/UI/merge ownership. The original observation evidence
document describes that earlier candidate; this document supersedes its runtime,
Centaur and event-retention gaps only as described below.

## Delivered behavior

The application now composes the observation controller from the existing
EventStore, connection store, interactive authentication, account binding and
authenticated native GitHub GET owners. `SessionPromptService` supplies its
existing tick, maintenance hold, removal and drain lifecycle. No additional
scheduler, command admission or model-generation port is introduced. Construction
and registration do not enable Watch. An explicitly reviewed, expiring Watch is
required before background reads; Auto-fix and Merge remain separate.

Registration reads `/user` and the canonical PR twice, checking current managed
read-only connection assignment, account and repository scope before and after
each read. It persists a paused subscription with numeric authenticated principal,
canonical repository/PR identity and a frozen execution scope. The same registration
request is idempotent. Scope mutation and a transport that ignores abort are tested.

Retained ordinary admission supplies the background conversation fence without
reopening a browser or starting a provider. Removed/hidden/stopped conversations,
account revision loss, workspace/mode/binding changes and connection changes fail
closed. Cold SQLite/auth restart tests reconcile a missed force-push and prove
persisted logout blocks subsequent reads even without an in-memory browser login.

Watch revocation first commits a separate durable pause/checkpoint, then updates
authority. An injected SQLite authority-write failure leaves Watch paused across
restart and exposes the exact pending request for retry. Current interactive
operator authentication can inspect retained status and revoke after execution or
account context disappears. Issuance still requires current reviewed scope.

Centaur evidence supports the repository's actual head marker, `Centaur Review`
heading and structured Convergence fields, from both review and issue-comment
records. The configured `CENTAUR_REVIEWER_LOGIN`, or repository owner fallback,
is compared case-insensitively. Stale heads, ineligible authors, ambiguous reports
and unsupported human-decision reports cannot produce automatic actionable work.
A blocking report becomes one bounded report-level finding with a digest and exact
source reference. Prose is not retained as a command; a clean report is not merge
authorization or the independent final landing review.

The `Centaur final LGTM` commit status counts only when its creator is the
dedicated status App named by the host variable `CENTAUR_STATUS_APP_LOGIN`
(the exact `slug[bot]` login, the same value as the repository's Actions
variable). Statuses from any other identity are ignored. Without the host
variable the gate is reported `unverified` and nothing is gate-ready.

Each refresh allows at most `PR_MONITOR_MAX_REQUESTS` = 32 actual authenticated
HTTP calls in 20 seconds. The principal is re-attested only on the opening and
closing PR reads. A refresh uses 9 calls (two attestations, two PR reads, one
check-runs page per 100 checks, one commit-status page per 100 statuses and three
review pages), however many workflows run; one that would exceed the cap stays
partial with no actionable outbox.
Quota discovery, pacing, headroom, concurrency limits and backoff remain enforced.

Every one of those reads is conditional on what the process last saw of the same
endpoint (account, connection revision and endpoint; 1,024 entries, 32 MiB). An
unchanged PR answers 304 throughout and costs no quota. The cache is in memory,
so the first refresh of each PR after a restart is charged, about 6 reads.

Due PRs are read in this order, re-evaluated before each one for up to 20 seconds
per pass:

1. a PR whose recorded wake is held back by delayed evidence;
2. the first read of a new Watch;
3. the longest overdue, where a PR whose owner chat has no live session yields
   five minutes to the others.

While a PR's evidence stays unchanged, its interval grows to a twentieth of the
quiet time, up to ten minutes. A change returns it to 1 or 2 minutes.

**A quota refusal is not a failure of the PR.** Nothing was read, so its evidence,
outbox and schedule stay, and there is no growing backoff. The observer pauses
that connection until the quota owner's own retry time (15 to 60 seconds for the
background share) and then resumes the same PR; what it had already read answers 304. The diagnostic and the log carry the limit that refused as `cause`:
`background_share`, `minute_window`, `in_flight`, `reserve`, `retry_after` or
`unmeasured`.

**A recorded wake needs current evidence.** Evidence is current when the last read
was complete and its next one is at most a minute overdue. If a wake is otherwise
deliverable, delivery asks for its PR to be read next (`pr_wake_refresh_requested`),
outside the background share but inside the minute window and the 20% reserve. The
same head then delivers the wake; a new head cancels it as `stale_head`.

**First read.** Findings that were already there when a standing Watch started are a
silent baseline. Findings GitHub dates after that start are actionable, however late
the first read was. Merge conflicts carry no date and stay silent.
Each reset epoch's background pacing starts with a burst of one whole collection
(`GITHUB_READ_BACKGROUND_BURST` = 32), still bounded by the principal's allocated
background share.

Retained event history keeps all current-generation identities up to 1,000 events
or 1 MiB, and up to 100 superseded-generation events or 128 KiB. Capacity pauses
Watch with `retention_limit`; it never silently forgets current-head deduplication.
Compacted generations cannot recur: returning to an older SHA creates a new
generation. `compactedEvents` and lifetime distinct-event counters expose this.
The public event projection remains limited to 20 references/16 KiB.

## Shared consumer contract

All endpoints are beneath `/api/sessions/:id/access-grants`:

- GET `/pr-monitor` returns `executionAvailable`, nullable `executionDigest` and
  bounded `PrMonitorProjection[]` subscriptions. Current interactive operator
  authentication and a visible ordinary conversation are required. Retained status
  remains readable when execution is unavailable.
- POST `/pr-monitor` registers a paused subscription. Input is `requestId`,
  `connectionId`, numeric `connectionRevision`, `owner`, `name`, `pr`,
  `expectedExecutionDigest` and recent-authorization `csrf`. Response contains
  `projection` and exact `reviewedScope`. It requires same-origin JSON, existing
  Access intent/live ownership, recent reauthorization and a five-per-minute limit.
- POST `/pr-watch/:subscriptionId` issues/renews explicit Watch with existing
  revision/scope/duration/CSRF fields. POST its `/revoke` suffix retains the existing
  revision/request fields; revocation does not require an available account.

Protocol owner: `packages/protocol/src/pr-monitor.ts`. The projection adds numeric
`compactedEvents` and nullable `revocationPending` containing request and expected
revision fields. Reference kind includes `comment`, using an exact GitHub
`#issuecomment-N` URL. UI must not infer current execution availability from an old
successful snapshot. Delivery must independently revalidate freshness, authority,
head/generation, eligibility revision/digest and outbox timing through its own owner.

## Offline validation

287 tests across 16 focused files passed using one Vitest worker and a 1 GiB Node
heap. This includes the original 12-file suite plus controller, application fence,
Centaur parser and scheduler lifecycle tests. Protocol/harness/client builds and a
focused server TypeScript check passed, as did changed-file ESLint, Prettier and
`git diff --check`. Full root TypeScript previously exhausted the permitted 1 GiB
heap; full application/repository checking remains CI work. No paid model calls,
live collector activation, production deployment or merge was performed.

Atomic implementation commits (tests and implementation together):

| Commit                                     | Increment                                           |
| ------------------------------------------ | --------------------------------------------------- |
| `2ed6d6ceca7eeaf7260984ce0591d97d9490f308` | Existing scheduler lifecycle integration            |
| `9268baf61585bc37e7ec0238d68bd581f6556910` | Canonical paused registration and connection fences |
| `dcb60d7462f9d12ed139e17dc8fa8ca0ab68a53f` | Access registration/projection routes               |
| `33fca587e7f74994af41649a21847947a0429704` | Application owner wiring and retained admission     |
| `e9c1ca10e5cfa2e65bc114bb89aeb41ec4d4edab` | In-flight mutation and abort fences                 |
| `bc9d92be944f086bdf710b562ffea7cf9344cf27` | Durable failed-revocation checkpoint                |
| `e9d380309b86ad8082d5a9b0fca034254d9ca322` | Actual bounded Centaur format parser                |
| `170de98d3dfbac848668aa560d7d948648c96dce` | Review/comment collection and author policy         |
| `cec99fcce3631a8363d980486dfaa97af4c4a189` | Bounded multi-workflow refresh                      |
| `af6082349deb9adc6c06a9ba81b9a0d0ea10d4b6` | Retained status/revocation after account loss       |
| `cc6f67645c0364474d23c4886e433e1330704044` | Cold restart and multi-page qualification           |
| `cc8fca029efa1a52a6cb7533900adceac4124c54` | Replay-safe bounded event history                   |

Regression tests were first observed failing for the new implementation increments.
Additional cold-restart and exact-budget tests qualify already implemented paths.

## Explicit remaining gaps and landing gates

- UI controls/reconnect rendering and delivery/Auto-fix/merge are other slices.
  This delivers the passive backend path and shared projection, not a completed
  end-user feature or any native execution authority.
- Registration, background observation and ordinary authenticated
  GitHubRead/TaskExecution reads share one EventStore quota owner, including
  registration's three foreground reads (see
  [shared quota evidence](github-read-quota-evidence.md)). Reads made outside
  Mitzo (Centaur, agents' native `gh`) still draw on the same account budget
  without coordination.
- Event payload retention is bounded, and quota reservation receipts use durable
  epochs with replay-safe compaction. Multiple-controller leases are a separate
  slice; a single application scheduler is assumed here.
- The revocation test proves failure after the initial pause checkpoint commits.
  Storage rejecting that first checkpoint cannot be claimed durable; the in-process
  consent owner blocks capture and returns unconfirmed revocation.
- Actions jobs and bounded Centaur/strict JSON findings are supported. External
  commit statuses/check suites, verified push/webhook hints and automatic detection
  of reopening a closed PR remain open. Closed PRs require explicit renewed Watch;
  large fanout or unsupported evidence remains partial.
- CI and exact-current-head independent Centaur final LGTM/merge recommendation
  remain mandatory landing gates. Neither PR is authorized to merge or deploy.
