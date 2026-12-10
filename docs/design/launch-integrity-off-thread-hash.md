# Launch integrity without blocking the event loop

Status: **proposal, decision requested from Dimitri** (9–10 December 2026).
No code changes yet. Recommendation: option (a).

## Problem

Before every native Codex launch, `FrozenHostCodexExecutable` re-hashes the
whole retained executable with SHA-256, synchronously, on the server's main
thread:

- `assertLaunchCurrent()` (phase `native_launch_integrity`) hashes the source
  and the owned copy, plus `codex-code-mode-host` when present. It runs before
  every `launchIsolated` / `launchIsolatedApiResume` / API-login launch
  (`server/codex-app-server-client.ts`), on reopen, and in the companion
  upgrade.
- `capture()` / `captureFile()` (phase `native_capture`) copies and hashes the
  source, then re-hashes the owned copy.

`inspect()` streams in 1 MiB `readSync` chunks. The 0.171.0 macOS executable
is larger than 256 MiB (the cap is 384 MiB), so every launch blocks the event
loop for the whole hash. No other request, SSE write, timer or liveness probe
runs during that time.

### Evidence

| Source                                                                                     | Measurement                                                                                                     |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| CI, #1599 run 48194190121, macOS joined shards (9 Dec)                                     | `native_launch_integrity` 566–885 ms; `native_capture` 673–708 ms; `bootstrap_executable` 567–891 ms per launch |
| Same runs, `CI_BROWSER_RESOURCES`                                                          | load 13.6/23.0/15.1 on 3 CPUs; server process at 98% CPU                                                        |
| Local Mac (Apple silicon, Node 24.23, warm cache), 2 × 300 MiB like today's source + owned | 231–235 ms total; **event-loop max delay 233–239 ms**                                                           |
| Same file, same two hashes in worker threads (option a)                                    | 135–173 ms total; **event-loop max delay 6–13 ms**                                                              |

The local benchmark measures event-loop delay with `monitorEventLoopDelay` at
5 ms resolution over 3 runs. Script: `bench.mjs`, kept with the worker's
investigation notes, not in the repository.

Observed consequences:

- **#1608, CT10 (9 Dec):** the client's idle liveness probe gives
  `POST /api/chat/probe` 1 s to settle, then resets the transport
  (`liveness_probe_timeout`). A 0.6–0.9 s synchronous hash on a saturated
  runner is enough to push it past 1 s. The probe-side fix is #1624; this
  hash is the second contributor (traced by the macOS flake worker).
- **Slow joined requests:** `/first`, `/send` and Telos delegate run 2.5–8.8 s,
  dominated by the native `bootstrap` phase, which contains these hashes.
- **Production:** each launch stalls every other user request by the same
  amount (~0.2–0.25 s on this Mac when the binary is cached, more when cold).

## Today's guarantee

These properties must be preserved:

1. **Content.** The bytes hashed equal the recorded `sha256` for both the
   source and the owned copy. The owned copy is never a hardlink alias
   (`nlink == 1`), and its mode is exactly `0o500`.
2. **Identity bracketing.** `inspect()` takes `lstat` metadata before opening.
   It opens with `O_NOFOLLOW` and checks `fstat` against that metadata. The
   checked fields are dev, ino, size, mtimeNs, ctimeNs, uid, mode and nlink.
   `assertCurrent()` then re-checks the source, owned and directory identities
   against the recorded ones, before and after hashing.
3. **No interleaving before spawn.** `launchIsolated` runs
   `assertForLoginHome`, `assertLaunchCurrent` and `launchHost` (the spawn) in
   one synchronous stack. No other JavaScript in this process runs between the
   last check and `spawn`.
4. **Fail closed.** Every mismatch, read error or malformed header throws
   `Host Codex runtime unavailable`, and no launch happens.

Not guaranteed today either: a _different process_ writing the file between
the end of the hash and `execve`. Property 3 only excludes in-process
interleaving. External writers are caught through identity: any write changes
`ctimeNs`, and any replacement changes `ino`. That is what the existing
`assertCurrent()` recheck relies on.

## Options

### (a) Hash off-thread, keep the synchronous identity check before spawn (recommended)

1. **`verifyLaunchContent(signal)`** (async; phase `native_launch_integrity`):
   - synchronously snapshot the full identity (as `metadata()` does) of the
     source, the owned copy and the companion, plus directory identities;
   - in a worker thread, open each file with `O_NOFOLLOW`, check `fstat`
     against the snapshot, stream-hash it, check `fstat` again and return the
     digest;
   - back on the main thread, require each digest to equal the recorded
     `sha256`, and re-snapshot identities, requiring equality with the first
     snapshot;
   - return a one-use **launch proof** bound to that identity snapshot.
2. **`launchIsolated(..., proof)`** stays synchronous. Immediately before
   `launchHost`, in the same synchronous stack as the spawn, it calls
   `proof.assertStillCurrent()`. That method runs `assertCurrent()` and
   compares every identity field with the snapshot, so any mismatch fails
   closed. A proof is single-use and refuses a different executable or login
   home.
3. Worker failure, abort, timeout or digest mismatch all fail closed. Each
   reports the existing structured phase failure, with a stable code such as
   `native_launch_integrity_worker_failed`, so the cause is visible.

| Property                                           | Today                                              | (a)                                                                             |
| -------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------- |
| 1. Content hash on every launch                    | yes, main thread                                   | yes, worker thread                                                              |
| 2. Identity before/after hashing                   | yes                                                | yes, plus a full-snapshot equality check                                        |
| 3. No in-process code between last check and spawn | hash + identity in the same stack                  | identity check (`assertCurrent` + snapshot equality) in the same stack as spawn |
| 4. Fail closed                                     | yes                                                | yes (worker errors added)                                                       |
| Event-loop block per launch                        | the whole hash (0.23 s locally, up to 0.9 s in CI) | identity `lstat`s only (~1 ms)                                                  |
| CPU per launch                                     | unchanged                                          | unchanged (same bytes hashed)                                                   |

**What changes:** the content check and the spawn are no longer in one
synchronous stack. The time in between is the hash duration. A modification
during that window still changes `ctimeNs` (and `ino` on replacement), so the
final same-stack identity check refuses the launch. That is the same mechanism
that already protects the gap between `execve` and the previous check today.
The TOCTOU guarantee against in-process interleaving moves from the content
check to the identity check. Since content is bound to identity by the
bracketed snapshot, the protected property is unchanged.

**Not addressed:** CPU cost. On a saturated 3-CPU runner the worker still
competes for CPU; (a) removes the event-loop stall, not the work.

### (b) Cache the digest by full identity

Skip re-hashing when dev, ino, size, mtimeNs, ctimeNs, uid, mode and nlink
are unchanged since the last verified hash. This is cheapest, but it replaces
"fresh bytes on every launch" with "identity unchanged". Today's code
deliberately avoids that (its comment says "every measurement still streams
and hashes fresh bytes"). It weakens property 1 against an attacker who can
restore timestamps, so it is not recommended without a stated threat-model
change.

### (c) Status quo

Keep the stall. The probe fix (#1624) tolerates it in CI, but every native
launch still pauses all users' requests.

## Test plan for (a)

Each test is written before the code, extending
`server/__tests__/frozen-host-codex-executable.test.ts` and
`codex-app-server-client.test.ts`.

1. **Digest mismatch → refuse.** Bytes differ from the recorded sha256; no
   spawn.
2. **Write during hashing → refuse.** A test hook pauses the worker after
   its first chunk, then the test appends to or rewrites the file. Both the
   post-hash snapshot and the pre-spawn check refuse.
3. **Inode swap → refuse.** Rename a byte-identical replacement in place
   between proof and launch; the identity mismatch refuses.
4. **Metadata-only change → refuse.** A `chmod` round-trip (same mode, new
   ctime) between proof and launch is refused.
5. **No await between the check and spawn.** Spy order:
   `assertStillCurrent` → `launchHost` with no microtask boundary between
   them, asserted via a queued microtask that must run after the spawn call.
6. **The event loop stays responsive.** With a 64 MiB fixture, a 5 ms
   interval timer keeps firing during `verifyLaunchContent`. The test
   asserts `monitorEventLoopDelay` max < 100 ms; the same test against the
   synchronous path documents the regression bound.
7. **Worker failure, abort and timeout fail closed** with a visible
   structured phase failure and stable code; no spawn, no leaked worker.
8. **Proof misuse is refused:** reuse, a different executable, or a
   different login home.
9. Existing tests stay unchanged and green: size ceiling, streamed
   measurement, the changed-during-measurement source refusal, multiply-linked
   refusal, script refusal and exact-custody reopen.

**After landing:**

- compare `native_launch_integrity` against the slow-request lines on the
  macOS joined shards;
- confirm event-loop utilization on slow requests drops, if the event-loop
  measurement on the `feat/request-event-loop-load` branch has landed;
- track the joined-shard `liveness_probe_timeout` rate for one week.

## Decision requested

Choose (a), (b) or (c). Under (a), implementation is one PR: the
`verifyLaunchContent` worker and launch proof, plus the call-site changes in
`codex-app-server-client.ts` and the companion upgrade. Tests come first, as
above.
