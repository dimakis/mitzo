# Launch integrity without blocking the event loop

Status: **proposal, decision requested from Dimitri** (9–10 December 2026).
No code changes yet. Recommendation: option (a), done in two steps.

## Problem

`FrozenHostCodexExecutable` verifies native Codex bytes with SHA-256 in
`inspect()`, which reads in 1 MiB `readSync` chunks and hashes on the
server's main thread. The hash is synchronous whatever the file size. The
size (the 0.171.0 macOS executable is over 256 MiB, under the 384 MiB cap)
only sets how long each block lasts. While a hash runs, no other request, SSE
write, timer or liveness probe runs.

A **content pass** below means one full `assertLaunchCurrent()` (phase
`native_launch_integrity`). It hashes the source and the owned copy, plus
`codex-code-mode-host` when present.

### Hash passes per launch today

| Launch path (`server/frozen-host-codex-bootstrap.ts` `bootstrap_executable` onwards)                     | Synchronous hashing before spawn                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retained conversation: `reopen()` → `companionUpgradePlan()` → `launchIsolated()`                        | **3 content passes**: `reopen` ends in `assertLaunchCurrent()`; `companionUpgradePlan()` starts with `assertLaunchCurrent()`; `launchIsolated()` calls it again before `launchHost`                                                                                                         |
| New adoption reusing a process bundle: `captureReusable()` → `reopen()` → `launchIsolated()`             | 2 content passes                                                                                                                                                                                                                                                                            |
| First adoption: `captureReusable()` → `capture()` → `launchIsolated()`                                   | Copy plus hash of the source, hash of the owned copy (and the companion, `native_capture`), then 1 content pass                                                                                                                                                                             |
| Explicit companion upgrade (once per conversation, on top of the retained row's `reopen` and plan check) | 3 content passes plus the companion capture: `completeHostRuntimeBundle` (`codex-conversation-store.ts`) calls `companionUpgradePlan()`; `completeRuntimeBundle` calls it again, runs `captureFile`, and ends with `assertLaunchCurrent()`. Step 1 merges these duplicated plan checks too. |

The API resume and API login launch paths (`launchIsolatedApiResume`,
`codex-app-server-client.ts`) also run one content pass just before spawn.

### Evidence

| Source                                                                            | Measurement                                                                                                                                                                                            |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CI, #1599 run 48194190121, macOS joined shards (9 Dec)                            | `native_launch_integrity` 566–885 ms, `native_capture` 673–708 ms and `bootstrap_executable` 567–891 ms per logged phase. Only phases ≥ 500 ms are logged, so passes per launch in CI are not counted. |
| Same runs, `CI_BROWSER_RESOURCES`                                                 | load 13.6/23.0/15.1 on 3 CPUs; server process at 98% CPU                                                                                                                                               |
| Local Mac (Apple silicon, Node 24.23, warm cache), one content pass = 2 × 300 MiB | 231–235 ms; **event-loop max delay 233–239 ms**                                                                                                                                                        |
| Same two hashes in worker threads                                                 | 135–173 ms; **event-loop max delay 6–13 ms**                                                                                                                                                           |

The local benchmark uses `monitorEventLoopDelay` at 5 ms resolution over 3
runs (script kept with the worker's investigation notes, not in the
repository).

Extrapolated from one measured pass, not measured end to end: a retained
launch stalls the loop for about 0.7 s locally. On a saturated CI runner it
is up to roughly 3 × 0.6–0.9 s.

Observed consequences:

- **#1608, CT10 (9 Dec):** the client's idle liveness probe gives
  `POST /api/chat/probe` 1 s to settle, then resets the transport
  (`liveness_probe_timeout`). The probe-side fix is #1624. These stalls are
  the second contributor (traced by the macOS flake worker).
- **Slow joined requests:** `/first`, `/send` and Telos delegate run
  2.5–8.8 s, dominated by the native `bootstrap` phase, which contains these
  passes.
- **Production:** every native launch pauses every other user's requests for
  the same time.

### CI CPU profile (10 Dec): what this note does and does not fix

Source: the first CI CPU profile from #1625's instrumentation (main run
48526057345, attempt 2, job 149101744470, "CPU profile hotspots"
annotation). It covers the `qualified-local-repository-materializer` rerun on
macOS: 330.8 s sampled, 78.8 s idle.

| Self time                | ms     |
| ------------------------ | ------ |
| `lstat`                  | 47,651 |
| `realpathSync`           | 25,157 |
| better-sqlite3 `prepare` | 19,293 |
| `structuredClone`        | 7,018  |
| `lstatSync`              | 3,847  |

| Inclusive time                                                                               | ms      |
| -------------------------------------------------------------------------------------------- | ------- |
| `assertSync` (`frozen-host-codex-bootstrap.ts`, the bootstrap's composite synchronous check) | 145,661 |
| `composeOwnedLocalNativeExecutionPolicy`                                                     | 139,726 |
| `assertCurrentSync` (`prepared-repository-barrier-read.ts`)                                  | 127,037 |
| `current` (`local-repository-native-reader.ts`)                                              | 97,168  |
| `assertPreparedRepositoryBoundaryCurrentSync` (`owned-local-codex-chat-admission.ts`)        | 90,951  |
| `realpathSync`                                                                               | 73,256  |

What it shows:

- `assertSync` checks runtime, selection, profile, login and executable
  identity. Inclusive totals alone cannot show nesting order between it and
  the barrier, reader, admission and policy checks.
- The macOS flake worker's trace places the `lstat`/`realpathSync` self time
  inside `executable.assertCurrent()`: `canonical()`, `sameDirectory()` and
  `metadata()` on about six paths, about 8 µs per call. It is reached
  repeatedly through those nested fences.
- SHA-256 hashing (`readSync`, `hash.update`) is **not** among the top
  self-time entries, so content passes are not this test's cost.
- The cost is the **number of calls** to identity-only checks, not their
  per-call cost or the launch hash. Receipt re-parsing was ruled out: zod
  parsing is about 7 s.

Consequence for this decision:

- (a) still removes the per-launch event-loop stall measured above, which
  affects probes, requests and production users.
- (a) is **not** a fix for the materializer flake. That needs fewer
  repeated synchronous barrier and identity checks per operation, owned by
  the macOS flake work (6a950fdc). Candidate fixes there are one check per
  bounded batch (before and after, so every effect is still preceded by a
  fresh full check), or deduplicating identical checks within one synchronous
  stack, which needs integrity review. Neither changes this note's options;
  (a) leaves `assertCurrent()` itself unchanged.
- (b)'s identity-keyed cache would not help either: identity checks are what
  is being repeated.

## Today's guarantees

1. **Content.** At capture and before an explicit launch, the bytes hashed
   equal the recorded `sha256` for the source and owned copy. The owned copy
   is never a hardlink alias (`nlink == 1`), and its mode is exactly `0o500`.
2. **Identity bracketing.** `inspect()` takes `lstat` metadata before
   opening, opens with `O_NOFOLLOW`, and checks `fstat` against it. The fields
   are dev, ino, size, mtimeNs, ctimeNs, uid, mode and nlink. `assertCurrent()`
   re-checks source, owned and directory identities.
3. **No interleaving before spawn.** `launchIsolated` runs the last content
   pass and `launchHost` (the spawn) in one synchronous stack.
4. **Fail closed.** Every mismatch, read error or malformed header throws
   `Host Codex runtime unavailable`, and nothing launches.

### Threat model

The class comment already scopes this: streamed and effect boundaries use the
identity tuple; full hashing is reserved for capture and explicit launch; a
privileged same-UID launch mutation is out of scope
(`frozen-host-codex-executable.ts`, the class doc comment).

An unprivileged process cannot set `ctime`. Rewriting the file changes
`ctimeNs`, and replacing it changes `ino`. So the identity tuple defends every
window equally against the in-scope attacker. Nothing in this proposal
weakens it.

The options differ in **how long content is trusted on identity alone**, not
in the attacker class:

- **Today:** only from the last content pass to `execve`, a few
  microseconds. In-process code cannot run in between.
- **(a):** from a content pass in a worker to a synchronous identity check in
  the same stack as the spawn. The window is one hash duration.
- **(b):** indefinitely, across launches and server restarts, until the
  identity changes.

Under (a), property 3 changes from content-checked to identity-checked
immediately before spawn. Content is still checked on every launch, bound to
the same identity snapshot.

## Options

### (a) One content pass per launch, off the main thread (recommended)

**Step 1, cheapest: remove the redundant passes.** This is synchronous and
changes no threading.

- A bootstrap verifies content once per launch.
- `reopen()` and `companionUpgradePlan()` inside a bootstrap check identity
  only (`assertCurrent()`). The single content pass is the one before spawn.
- `reopen()` outside a launch keeps its current full check.
- The companion upgrade computes its plan once (store and executable share
  it), so it does one content pass after the new companion's capture,
  instead of three.
- Effect: a retained launch goes from 3 content passes to 1, roughly
  0.7 s → 0.23 s of stall locally (same extrapolation as above). Property 3 is
  unchanged.

**Step 2: move that pass, and `capture()`'s copy and hash, into a worker.**

1. `verifyLaunchContent(signal)` (async, phase `native_launch_integrity`):
   - synchronously snapshot the identity of the source, owned copy and
     companion, plus directory identities;
   - in a worker, open each file with `O_NOFOLLOW`, check `fstat` against the
     snapshot, stream-hash it, and check `fstat` again;
   - on the main thread, require each digest to equal the recorded `sha256`,
     then re-snapshot and require equality;
   - return a one-use **launch proof** bound to the snapshot.
2. `launchIsolated(..., proof)` stays synchronous. In the same stack as
   `launchHost`, `proof.assertStillCurrent()` runs `assertCurrent()` and
   compares every identity field with the snapshot. Any mismatch fails closed.
   A proof is single-use, and is refused for a different executable or login
   home.
3. First adoption runs `capture()`'s copy and hashes in the worker too. The
   main thread keeps the exclusive-create, fsync and identity steps that
   publish custody.
4. Worker failure, abort, timeout or digest mismatch fail closed. Each reports
   the existing structured phase failure with a stable code (for example
   `native_launch_integrity_worker_failed`), so the cause is visible.

**Left on the main thread after both steps:** `lstat`/`fstat` identity checks
and custody bookkeeping, about a millisecond. On first adoption, the
exclusive-create and fsync of the owned files.

**Not addressed:** CPU cost. A saturated runner still spends the same CPU on
hashing, just not on the event loop.

| Property                          | Today                                          | (a) after step 2                                  |
| --------------------------------- | ---------------------------------------------- | ------------------------------------------------- |
| Content verified on every launch  | yes, up to 3 times, on the main thread         | yes, once, in a worker                            |
| Identity bracketing               | yes                                            | yes, plus full snapshot equality before spawn     |
| Check in the same stack as spawn  | content plus identity                          | identity (snapshot equality plus `assertCurrent`) |
| Fail closed                       | yes                                            | yes (worker errors added)                         |
| Event-loop stall, retained launch | about 3 × one pass (0.7 s local, extrapolated) | about 1 ms                                        |
| CPU per launch                    | about 3 passes                                 | 1 pass                                            |

### (b) Cache the digest by full identity

Skip content passes while the identity tuple is unchanged since the last
verified hash. Against the in-scope attacker this is as strong as (a), since
both rely on the same tuple. The difference is duration. (b) trusts identity
indefinitely: across launches, restarts and any filesystem behaviour that
fails to update `ctime`. That gives up the "fresh bytes at every launch"
property the class doc reserves for explicit launch. Not recommended unless
that property is deliberately dropped.

### (c) Status quo

Keep up to three synchronous content passes per launch. The probe fix
(#1624) tolerates the stall in CI, but every native launch still pauses
other users' requests.

## Test plan for (a)

Each test is written before the code, extending
`server/__tests__/frozen-host-codex-executable.test.ts`,
`codex-app-server-client.test.ts` and `frozen-host-codex-bootstrap.test.ts`.
All checks are deterministic. Timing is recorded as observational evidence
only, never asserted, in line with the repository's test-cost policy.

1. **One content pass per launch (step 1).** Spy on `inspect()` and count
   one content pass per bootstrap, for retained, reused and first-adoption
   launches.
2. **Digest mismatch → refused**, no spawn.
3. **Write during hashing → refused.** A test hook holds the worker after its
   first chunk; the test rewrites the file. The post-hash snapshot and the
   pre-spawn check both refuse.
4. **Inode swap → refused.** Rename a byte-identical replacement in place
   between the proof and the launch.
5. **Metadata-only change → refused.** A `chmod` round-trip (same mode, new
   ctime) between the proof and the launch.
6. **No await between the check and spawn.** Order:
   `assertStillCurrent` → `launchHost`, with no microtask boundary between
   them.
7. **The main thread runs while hashing (deterministic).** While the worker
   hook is held, a main-thread timer and a microtask scheduled after
   `verifyLaunchContent` started both run before the hook is released. The
   test asserts the hash runs in a worker thread.
8. **Worker failure, abort and timeout fail closed** with a visible
   structured phase failure and stable code; no spawn and no leaked worker.
9. **Proof misuse refused:** reuse, a different executable, or a different
   login home.
10. Existing tests stay unchanged and green: size ceiling, streamed
    measurement, the changed-during-measurement source refusal,
    multiply-linked refusal, script refusal and exact-custody reopen.

**After landing (observational):**

- compare `native_launch_integrity` and `bootstrap_executable` against the
  slow-request lines on the macOS joined shards;
- track the joined-shard `liveness_probe_timeout` rate for a week.

## Decision requested

Choose (a), (b) or (c). Under (a), step 1 is a small synchronous PR (one
content pass per launch). Step 2 is a second PR (worker plus launch proof,
covering `launchIsolated`, the API launch paths and `capture()`). Tests come
first, as above.
