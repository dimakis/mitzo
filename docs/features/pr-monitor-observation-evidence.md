# PR monitor observation: implementation and qualification

Status on 21 November 2026: **tested implementation draft, not live activation or a completed feature**.
Ordinary contributor conversation `f0616a37-9e94-8c40-9291-f6ea0d459dac`, Telos slice
`f33fa8e53e954ec3`. Historical allocation and canonical ownership are unchanged.
Base: `805fbd9c9e4ce4fed60da643bf73e6a48f5c3772`.
Accepted architecture evidence: slice `d55d0cc700b64680`, design commit
`5b40118c96d882767f39c897d7e17dc5edad9eab` (read from its retained checkout; not in this branch).

## Delivered contracts

- `packages/protocol/src/pr-monitor.ts` defines versioned subscription, scope,
  snapshot, finding, retained observation and bounded projection types. Operator,
  conversation, connection revision, canonical repository/PR and head generation
  remain separate identity fences. Review text supplies no command fields.
- `EventStore.prMonitor` borrows the existing SQLite owner. It atomically retains
  subscriptions, request fingerprints, Watch consent, snapshots, event identities
  and eligibility/outbox changes. `projection(operatorId, conversationId, id)`
  bounds event evidence to 20 references and 16 KiB; `hiddenEvents` reports omitted
  history. Internal `read`/`list` include retained history and must not be returned
  directly as a public UI response.
- `PrMonitorConsent` extends the existing Access owner. The controller must supply
  current interactive-login provenance, persistent logout checks, live conversation
  validation and attested connection scope. Restart reconciliation checks the
  original persisted login, expiry, connection revision and current Watch revision.
  Removed/merged subscriptions cannot be renewed. A reopened closed PR requires a
  newly reviewed Watch, which establishes a fresh baseline.
- Existing Access routes add POST `pr-watch/:subscriptionId` and
  `pr-watch/:subscriptionId/revoke` beneath the conversation Access router.
  They require its existing live owned-session context. Issue additionally requires
  recent same-origin authorization and exact reviewed scope. Without the optional
  consent adapter they return `pr_watch_unavailable`; these routes do not register
  a new subscription or activate a controller.
- `PrMonitorObserver` collects bounded GET evidence, checks the canonical PR again
  before publication, coalesces concurrent requests for an exact subscription
  revision, and reconciles retained due subscriptions. It has no model-generation,
  delivery, command or merge port. Deadline: 20 seconds; budget: 10 actual HTTP
  requests; page: 100 entries/1 MiB. Pending/pass newer workflow attempts suppress
  older failures, including queued runs without jobs. Eligible review authors are
  an explicit finite policy. Incomplete refreshes withdraw outbox eligibility while
  preserving the last successful snapshot. Backoff is retained and diagnostics are
  fixed codes, not raw GitHub/review/error text.
- `createPrMonitorGitHubReader` uses an injected authenticated transport, validates
  `/user` principal, reads exact attempt/job references, and accepts only a strict
  versioned JSON finding report for eligible actionable reviews. Arbitrary review
  text is never interpreted as execution authority. `executeTrustedGitHubReadResponse`
  extends the existing fixed native GitHub GET owner to retain bounded status/quota
  metadata, filtering response headers.
- `EventStore.githubReadQuota` retains REST reservations by authenticated principal:
  conservative remaining/reset observations, headroom, background allocation,
  bounded probes, pacing, request/point/concurrency limits and no refunds. Each
  reset epoch's background pacing starts with a burst of one whole collection
  (`GITHUB_READ_BACKGROUND_BURST`, which also caps a collection's requests), still
  bounded by the background allocation, so multi-workflow heads are not withdrawn
  after every hourly reset.
- `createPrMonitorObservationRuntime` composes consent, quota, reader and observer.
  Its `reconcileDue`, `stopConversation` and `close` hooks belong to the existing
  scheduler/controller lifecycle. Construction performs no reads and starts no timer.
  A composed offline test verifies eight authenticated transport calls, eight quota
  charges, retained projection, zero model turns and shutdown fencing.

## Offline evidence

234 tests passed across the following 12 files, one Vitest worker, Node heap capped
at 1 GiB. No paid model requests, live GitHub collector activation or staging tests
were run.

```sh
NODE_OPTIONS=--max-old-space-size=1024 node node_modules/vitest/vitest.mjs run \
  packages/protocol/__tests__/pr-monitor-store.test.ts \
  packages/protocol/__tests__/github-read-quota.test.ts \
  server/__tests__/pr-monitor-consent.test.ts \
  server/__tests__/pr-monitor-observer.test.ts \
  server/__tests__/pr-monitor-github.test.ts \
  server/__tests__/pr-monitor-runtime.test.ts \
  server/__tests__/session-capability-router.test.ts \
  server/__tests__/session-capability-grants.test.ts \
  server/__tests__/interactive-auth-core.test.ts \
  server/__tests__/github-log-read.test.ts \
  server/__tests__/github-native-read-projection.test.ts \
  packages/protocol/__tests__/event-store.test.ts --maxWorkers=1
```

Protocol/harness/client `tsc -b` passed. A focused server check extending the root
tsconfig and including `server/pr-monitor-*.ts` and `server/github-read-response.ts`
passed with `--noEmit` at 1 GiB. The full root server check exhausted that heap;
full-repository typecheck remains a CI gate. Changed TypeScript files were checked
with ESLint and Prettier, plus `git diff --check`.

Tests were written and run failing before their implementation increments. The
initial persistence test failed on the absent owner. Later regressions reproduced
an oversized combined batch, stale eligibility after failed collection, baseline
replay, a general comment incorrectly clearing blocking review state, old workflow
failures surviving a queued replacement, a missing bounded projection and renewal
of a deleted conversation. Tests and implementation are committed together:

| Commit                                     | Increment                                     |
| ------------------------------------------ | --------------------------------------------- |
| `445ba8d5933369dbd1a33ea6afd8ac3e539dd557` | Atomic persistence and event eligibility      |
| `cb59c99c0b9effce25f1a031d10eba4a1e4f63fa` | Durable Watch consent/logout fences           |
| `34f3e51cbe85a1c87fe4a35be2e5a19c554ebd15` | Bounded current-head collector                |
| `2245d8fb376ff4011936feff48860385eedd6351` | Durable principal quota                       |
| `a2654efd6531622250b5ba9b5594112dc29b99ac` | Authenticated GitHub normalization            |
| `d66858d4b612c57087b6eae784d3ef2d0f50a726` | Batch/lifecycle/reconciliation bounds         |
| `18c05cfbfb79d9f64e99044c871aa7d75a90f178` | Review supersession and guarded Access routes |
| `5b998774431987db33953ccc3ba23465edee8fd7` | Runtime composition and drain                 |
| `4a68aef9fc8e28adbcf3b2a0986be64069a707e0` | Incomplete eligibility and renewed baseline   |
| `0101fcf1273aa22c2f38b0af908ec0f97d57ed49` | Queued workflow supersession                  |
| `4230195a5c106fce788864964c25f66b9b916cb7` | Bounded versioned projection                  |
| `de33e58345fd66f698d3aef4e4023868ec951a7a` | Removed-subscription renewal fence            |

## Remaining work before activation or completion

1. Install the factory through the existing authenticated GitHub/connection owner
   and scheduler lifecycle, including owned subscription registration, current
   conversation/account loss checks and UI projection endpoints. The app currently
   constructs Access grants without this adapter. Do not create another scheduler.
2. Route other authenticated GitHub readers through the same principal quota and
   qualify cross-consumer fairness/capacity. Oldest-attempt rotation is bounded but
   is not a proof of the architecture's shared-consumer fairness requirements.
3. Qualify the strict JSON review report against actual accepted Centaur findings
   and resolution evidence. Unstructured eligible blocking reviews remain partial.
   Actions jobs are covered; external commit statuses/check suites are not. Large
   fanout or unsupported evidence remains partial rather than reporting success.
4. Add verified webhook hints, preserving bounded authenticated reconciliation.
   Closed subscriptions currently stop polling and require explicit renewed Watch
   after reopening; automatic reopen detection is not delivered.
5. Qualify durable history/request/quota retention and compaction at capacity. The
   public projection is bounded; the internal retained event history still grows.
   Add injected database-write-failure/restart qualification, especially unconfirmed
   revocation. Transaction rollback is tested; crash-safe revocation failure handling
   is not claimed. Multiple-controller collection leases are not implemented.
6. Delivery slice `6f5b37ed09bead30` must revalidate current authority, freshness,
   head/generation, eligibility revision/digest and outbox availability before its
   own native admission. It owns cancellation/uncertainty, Auto-fix and merge gates.
   Nothing in this observation slice grants a command or merge permission.

A same-account Astra specialist review failed during preparation, remained uncertain
after recovery and was stopped without a contribution. It is not an LGTM.
Exact-current-head Centaur final LGTM/merge recommendation and all required CI remain
landing gates. This draft grants neither merge nor production deployment.

## One shared observation per pull request (December 2026)

Incident evidence (PrStatus, 14 Dec ~23:30Z, dimakis/mitzo-core): two Watches of
one PR held different observations (#60: the retired owner's Watch fresh at head
1f4e4570, the live owner's stale at 9e527ea7 waiting for quota), and the retired
owner's lapsed Watch asked the operator to renew it while the new owner's was On.

- **Shared observation.** `pr_monitor_observations` holds one row per (operator,
  repository, PR): snapshot, freshness, read diagnostics (`rate_limited`,
  `read_failed`, `head_changed`, `incomplete`, `quota_delayed`), their failure
  count and the PR's refresh schedule. `due()` returns one reader per due PR;
  `publishShared` applies a read once and fans its findings out to every watching
  Watch's own wake state. Watch rows keep the subscription, lifecycle, authority,
  head generation, events, outbox and Watch-owned blockers (authority, chat,
  connection, busy, retention), which a view shows instead of the shared state.
  The same codes at the publish stage (applying evidence to one Watch, for
  example an event conflict) stay with that Watch.
- **Migration.** On open, a PR without a shared row takes the freshest complete
  observation of its Watches (latest last success) and its read diagnostic.
  Idempotent and rollback-safe: Watch rows are not rewritten, and each publish
  keeps a copy of the snapshot on every Watch it updates, which only the
  previous release reads. Remove that copy once rollback past this release is
  no longer needed.
- **Owner change.** When a chat's push starts its Watch, other chats'
  agent-publish Watches of that PR are retired (authority revoked, `supersededBy`
  set) and their Merge queue rows pass to the new owner. Operator-granted Watches
  stay. A lapsed Watch covered by another chat's live Watch reports `coveredBy`.
  Both show "Watched in another chat": never Expired, Renew or Needs you.
  A push from a chat whose Watch is already on retires the others the same way.
- **Watch limits.** At most 100 Watches run per operator and 20 per chat. Only a
  row that is read (`watching`), returns to being read by itself (`unavailable`)
  or awaits its first start takes a place. Superseded, stopped, closed, merged and
  removed rows are history: nothing reads them, and nothing ever marked a
  superseded row finished when its PR merged, so counting them filled the limit
  for good. The places are computed from each row's state, so existing rows
  stopped counting without a migration. Starting any such row again takes a place
  and is refused (`subscription_limit`) at either limit, so running Watches never
  exceed it. PrStatus names a full limit, and so do Watch this PR and Renew.
- **Seat reassignment.** When the seat term or the operator newly lists
  a PR on a Workers row (`prs`, a PR-shaped `owns` entry, or `landing.pr`), the
  owner Watch follows in one store transaction (`transferOwner`), so there is no
  moment with zero or two owner Watches: a new owner that already watches keeps
  its Watch; otherwise the current owner's running row moves to the new chat
  with its wake state (pending findings and queued wakes are not lost),
  replacing a row the new chat kept only as a retired former owner. Other owner
  Watches retire as above and the Merge queue row passes to the new owner in
  every case. Operator-granted Watches stay. No GitHub read. Nothing changes,
  and nobody retires, with no running owner Watch to follow (the new owner's
  own push starts one), when the operator stopped the PR's Watch in the new
  chat, when its row there is finished, when the Watch's connection does not
  serve the new chat's account, at the per-chat cap, or when the PR's owner
  Watches all belong to chats that were never in the writing seat
  (`owner_outside_seat`: a typo or another seat's PR moves nothing); each is
  logged with a stable reason. "Live" includes the issuing login being
  current, so a lapsed Watch is neither kept as the owner nor moved. A new
  owner chat that is admitting a command or not started yet, or a connection
  change in progress (`conversation_busy`, `conversation_unavailable`,
  `connection_busy`), leaves everything as it is and queues the reassignment
  durably (one per PR, the newest wins); the PR Watch tick retries it (30 s,
  doubling to 10 min) for a day, then reports `pr_watch_owner_transfer_expired`.
  A chat whose row moved away registers under a fresh row ID
  when it pushes the PR again. A worker listing a PR on its own row is not a
  reassignment, nor are host writes (worker rotation and idle-retirement
  resume, which run inside their own transaction).
- **Renew.** Starting or renewing a Watch changes the subscription only and never
  waits on GitHub; during a shared quota or rate-limit backoff it adds no read.
  Refusals return a stable `cause` and message; confirmations and refusals are
  logged (`watch_start_confirmed`, `watch_scope_changed` with `cause`).
