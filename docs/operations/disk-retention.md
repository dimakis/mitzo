# Disk retention, free-space floor and logger recovery

Mitzo owns the disk it allocates. Four mechanisms keep the host from filling up
and make every decision visible.

## Free-space floor

Before a new workspace or sub-agent is allocated, Mitzo checks free space on the
target volume. Below the floor it refuses with `disk_space_below_floor` and a
message that names the free space and the floor.

| Allocation                                          | Where it is checked                                              |
| --------------------------------------------------- | ---------------------------------------------------------------- |
| Session worktree                                    | `createWorktree`, `createWorktreeAsync`                          |
| Repository preparation, task claim, host task claim | `RepositoryWorkspaces.prepare`, `claim`, `claimReservedHostTask` |
| Ordinary chat workspace                             | `OrdinaryWorkspaceCustody.claim`                                 |
| Claude sub-agent (`Agent`/`Task` tool)              | the SDK permission callback in `chat.ts`                         |
| Approved chat, worker or reviewer launch            | `SessionLaunchService.approve`, before it reserves anything      |

The floor is `MITZO_DISK_FLOOR_GB`, or by default the smaller of 20 GiB and 5%
of the volume. `MITZO_DISK_FLOOR_GB=0` disables it. If free space cannot be read,
the allocation proceeds and a warning is logged; the floor must not become an
outage itself.

### How the floor shows

Below the floor the state is named everywhere it can be hit, so a refusal never
looks like a broken chat:

- **Chats:** the composer shows `Not enough disk: N GB free, need 20 GB`, with
  a link to the Disk page, for as long as free space is below the floor. One
  app-level reading of `GET /api/disk/floor` (live free space, floor,
  `belowFloor`) serves every composer.
- **A refused first message:** the failure is reported as the reviewed runtime
  failure `disk_space_below_floor` instead of `runtime_unavailable`, so the
  retained send shows "Not enough disk space" with its reference. A Claude chat
  whose first command never started reads as an empty chat with that failure,
  not "Could not load this conversation".
- **A refused launch:** a StartSession, worker or reviewer card stays pending with
  "Not enough disk: N GB free, need 20 GB" and can be approved again once there is space. If space
  runs out while a launch is starting, it stays unconfirmed (it may have reserved
  something) but names the disk; resume it instead of proposing a replacement. The
  first case is logged once, as the warning `Session launch request refused`; the
  second as `Session launch failed` with `runtimeFailureCode`. The check uses the
  volume of the task root the launch allocates in. On 23 December 2026
  such refusals only read "Launch acknowledgement is unavailable".
- **Needs you, early:** below `MITZO_DISK_WARN_GB` (default twice the floor, `0`
  disables) one `disk:low` item warns before anything is refused.
- **Needs you:** one `disk` item (`disk:below-floor`) leads the list in both
  seat scopes while below the floor. Without a seat, the Inbox fallback adds the
  same row from the live reading.
- **Disk page (`/disk`, also under Settings):** free space against the floor,
  what the latest retention sweep (or its dry run) would drop, retire or prune,
  keep counts, bucket sizes, and the manual `scripts/reclaim-nested-clones.mjs`
  step.

### Listing build output

The sweep drops build output after 12 idle hours. To see all of it now, run this
on the Mac. It only reports; there is no option to delete:

```sh
node scripts/report-build-output.mjs --events-db <repo>/.mitzo/events.db \
  --container <repo>/.claude/repository-tasks [--usage]
```

Each line has the size, whether it is removable and why not, live or offline,
clean or dirty, pushed or unpushed, the owning chats and the path. `--usage` adds
totals for the main disk consumers. Removable is tagged, Git-ignored output of a
checkout that is offline, clean and pushed to a network remote, holding nothing
its tool did not write (`holds_other_files` names the first such file). Whatever
it cannot prove is reported as kept. Deleting is left to the sweep, which can ask
the running server who uses a workspace.

Tools that allocate a workspace still return the floor refusal to the model as a
tool error; they do not end the turn.

## Retention policy

`server/disk-retention.ts` sweeps 10 minutes after startup and then every 6
hours. It reuses the workspace lifecycle claims inventory, so ownership comes
from the existing owners (repository workspace store, ordinary workspace store,
event store and session registry), not from a parallel inventory.

Roots swept: `<repo>/.claude/worktrees`, `<repo>/.cursor/worktrees`,
`<repo>/.claude/repository-tasks` for each configured repository, and the
ordinary task root.

| Owner state                                                                                  | Decision                 |
| -------------------------------------------------------------------------------------------- | ------------------------ |
| running, active, queued or active lease                                                      | keep (`owner-live`)      |
| uncertain operation or command, non-terminal execution, external import, truncated inventory | keep (`owner-uncertain`) |
| idle less than 12 hours                                                                      | keep (`recently-active`) |
| idle 12 hours to 3 days                                                                      | drop tagged build output |
| idle 3 days or more                                                                          | drop regenerable caches  |
| idle 14 days or more, and no chat used it in that time                                       | retire                   |

A running session counts as the owner of a workspace when its cwd or worktree
is that workspace or inside it. A session whose cwd only contains the workspace,
such as one running at the repository root, does not make every workspace below
it live. Each workspace's own chats are still checked through its claims.

"Idle" is the newest modification outside caches, tagged build output and
`.git`: a build is not editing activity. Where build output holds files its tool
did not write, only those files count. A chat can also be used without
changing a file, so retirement needs its last message to be 14 days old too
(`chat-used-recently` otherwise). Chats older than that record rely on files alone.

Retirement does not need the work to be merged or the chat closed (Dimitri,
18 December 2026: after 14 unused days a workspace is unlikely to be used again).
Anything that cannot be downloaded again is kept in a verified snapshot. The
reason records which case applied: `closed-and-idle` (every chat that references
the directory was closed or removed, or no chat owns it), `merged-and-idle`
(`HEAD` is in a published remote's default branch and nothing local would be
lost) or `unmerged-and-idle`.

An ordinary chat's directory is never removed, because the chat checks that
directory's identity when it resumes. Each Git checkout inside it is retired on
its own, linked worktrees before their repository. Other files stay, and
`RETIRED-CHECKOUTS.md` names each removed checkout and its snapshot; the
decision's `snapshots` hold the full paths. The chat controls that file, so a
link or pipe in its place is never written through: the decision is recorded as
failed (`retirement_note_unsafe`) after the checkout was retired. A refused
checkout stays without holding back the others and is listed in the decision's
`retained`. With no checkout left, the decision is `no-checkout-to-retire`.

Accepted risk: an ordinary chat has no durable lock against new work like a
repository task has. The owner is rechecked immediately before each removal, but
a message sent in the moments while a checkout is being deleted could start a
turn in it, and files written then are not in the snapshot. This needs a chat
unused for 14 days to resume in exactly that interval.

A repository with a worktree in use outside the retired directory is refused
(`linked_worktrees_elsewhere`), because deleting it would break that worktree.

Regenerable caches dropped from idle workspaces: `node_modules`, `test-results`,
`playwright-report`, `coverage`, `.vite`, `.turbo`, Python caches and
`.mitzo-devtools/{tmp,cache,node-gyp,browsers}`. Toolchains are kept so a resumed
chat only reinstalls dependencies (`npm run setup:dev -- --install`). The
workspace build caches `.mitzo-devtools/{cargo-home,npm-cache,rust-toolchains}`
are dropped too: they are copy-on-write clones of the dependency store that the
next turn provisions again (see `docs/operations/dependency-store.md`).
Retirement never puts them in a snapshot, as ignored data or in the uncommitted
patch, even in a repository that does not ignore `.mitzo-devtools`. They carry
no `CACHEDIR.TAG`, so they are not treated as build output and stay until the
idle-cache period.

Tagged build output is any directory with a valid `CACHEDIR.TAG` (the
[Cache Directory Tagging Specification](https://bford.info/cachedir/)) that the
containing Git repository ignores. Cargo writes this tag into every `target/`.
It is the largest cache: a mitzo-core checkout held 3.7 GB after one build and
over 6 GB after a few edit cycles (17 December 2026, before mitzo-core bounded
its dev profile), and it rebuilds in about a minute. So it is dropped on its own
after `MITZO_RETENTION_BUILD_OUTPUT_IDLE_HOURS` (12) with reason
`idle-build-output`, before the other caches. Retirement skips it like any other
cache, so build output never blocks retirement with `ignored_data_too_large`.
A tag without the specification's signature is ordinary ignored data. A tagged
directory that holds a Git checkout anywhere inside it (or more than 200,000
entries to prove otherwise) is not build output either: retirement inspects and
snapshots that checkout like any other nested clone.

Neither is a tagged directory that holds a file its tool did not write, such as a
scratch crate or a note in `target/`: Git ignores it, so it shows as neither
uncommitted nor unpushed and may be the only copy. Known are the names Cargo
writes into a target directory, its registry cache and a Python virtual
environment (`scripts/lib/tagged-output.mjs`); anything else counts as such a
file. An executable or library without a hash in its name (`debug/rescue`) counts
as Cargo's only when that crate was built there, and rustdoc's `doc/` always
counts as somebody's. Inside such a directory a cache name proves nothing either:
`target/coverage` is kept by the sweep and archived by retirement.

What this cannot see is a file the tool wrote and somebody edited or replaced
afterwards. Nor does it look into a dependency's source in the registry, a virtual
environment's `lib/` and `bin/`, or a build unit (`build/<crate>-<hash>/out`): files
edited or added there count as regenerable, like `node_modules`. Named caches elsewhere (`coverage`, `node_modules`) are
regenerable by name, notes in them included; all but `node_modules` are kept when
they hold a Git checkout.

The sweep measures a cache first, then checks its owner, looks inside it again and
checks the owner once more, directly before deleting it. A file written, or a turn
started, after those last checks and before the deletion reaches it is not
protected.

The sweep leaves a directory with such a file in place at every idle time, drops only
pure build output nested inside it, and logs `disk retention kept build output`
with `keptBuildOutput` naming the first file (`build-output-holds-other-files`
when nothing else was droppable in the 12-hour to 3-day window). Retirement
archives the whole directory as ignored data, or refuses with
`ignored_data_too_large`, naming the file. Move the file out to free the space. A
directory that cannot be read is kept and the decision recorded as failed.

In the 12-hour to 3-day
window, a workspace without tagged build output is kept (`no-build-output`), so
only workspaces that actually free space get a decision.

Caches are dropped even when they hold read-only directories (package stores,
dependency clones): only the cache's own directories are made writable, and links
are not followed. A repository Git cannot read is never retired
(`retire-refused:git_command_failed`); its other caches still go. Every sweep logs
it as `disk retention workspace unreadable`, even when nothing is left to drop.
A repository (or nested clone) whose `objects/info/alternates` lists a directory
that no longer exists is refused as `alternates_missing`: the objects it borrowed
are gone, so it can be neither inspected nor snapshotted. Alternates are followed
transitively (as Git does, up to five levels) and C-quoted entries are unquoted.
Like a Git failure, it is logged as `disk retention workspace unreadable` on every
sweep, with the missing directory in `error.message`. Nothing is repaired or
deleted; restore the alternate or re-clone the checkout. A refused retirement
names its cause in `refusalDetail` (and `detail` on each entry of `retained` for
a chat's checkouts), first line, at most 200 characters. Every failed decision
records `error.code`, `error.stage` and the first line of the error message
(`error.message`, at most 200 characters), so an uncoded `retention_failed` is
still diagnosable. A worktree of a repository with `extensions.worktreeConfig`
but no `config.worktree` file has no per-worktree config; when that file exists,
its keys are checked against the same allowlist as the local config.

A stopped chat without a recorded execution phase predates the execution ledger.
It can retire once its native owner proves there is no pending work. A refusal by
the task owner names the check, for example `session_active`,
`execution_not_terminal`, `workspace_referenced` or `native_work_unsettled`.

A Codex chat left in recovery can retire. Every restart marks a chat with queued
or running commands for recovery, and only an operator acknowledgement clears
it, so abandoned chats kept it indefinitely. While recovery is set, no queued
command dispatches until the operator acknowledges it (`claimNext` refuses). So
recovery and its held queue no longer block retirement. Recovery that could
resume without the operator (automatic transport recovery or a capacity recovery
episode) is refused as `native_recovery_unacknowledged`. A running command, a cwd
change, a repository transition hold, a pending provider dispatch or ownership,
a queue without recovery, or an unfinished tool call other than a reviewed
built-in read (`isIntrinsicRecoveryRead`) stays `native_work_unsettled`. The check
reads native state only: recovery flags, queued commands and tool receipts are
kept, so a restored task still asks for the recovery acknowledgement before any
queued command runs, after reconciling any uncertain effects behind that recovery. Explicit chat removal uses the same check.

Every effect rechecks the owner first. A failed decision keeps the workspace and
is logged with a stable code and stage, including a workspace that could not be
read at all (`inspection-failed`). A drop that found no cache has outcome
`unchanged`: it is counted in the sweep summary, not logged per workspace.

Settings: `MITZO_DISK_RETENTION=report|apply|off`. `scripts/deploy.sh` sets
`MITZO_DISK_RETENTION=apply` in the deployed `.env` when the operator has not
set it (Dimitri chose apply mode for Deploy 3, 29 November 2026). Any explicit
value, including `report`, `off` or an empty value, is kept. The server's own
fallback, for a runtime that was not deployed this way, is still `report`.
Other settings:
`MITZO_RETENTION_BUILD_OUTPUT_IDLE_HOURS` (12),
`MITZO_RETENTION_CACHE_IDLE_DAYS` (3),
`MITZO_RETENTION_RETIRE_IDLE_DAYS` (14), `MITZO_RETENTION_SNAPSHOT_DAYS` (180),
`MITZO_RETENTION_ARCHIVE_PRUNE_DAYS` (7). Retention is off when repository
maintenance is disabled for development isolation.

### Deploy defaults and the dry run before the first apply

1. Deploy. `deploy.sh` prints `runtime-env-defaults` with the effective mode and
   whether it came from the operator or the deploy default.
2. In apply mode, the first sweep after every start (about 10 minutes after
   startup) is a dry run. It deletes nothing. Its decisions are logged as
   `disk retention decision` lines with outcome `reported`, followed by
   `disk retention dry run before first apply` with the counts that would be
   dropped, retired and pruned.
3. Read `GET /api/disk`. `retentionPreview` holds that dry run (`dryRunFor:
"apply"`): every workspace with its action (`keep`, `drop-caches`, `retire`,
   `prune`) and reason. It stays available after deletions start, for audit.
   The Grafana "Disk retention decisions" panel shows the same lines.
4. The next sweep (6 hours later) applies. `retention` then shows the latest
   applied report.
5. To stop acting before then, set `MITZO_DISK_RETENTION=report` (decide and log
   only) or `off` (no sweep) in the runtime `.env` and restart. A later deploy
   keeps that value.

The protections do not change with the mode: live and uncertain owners are never
touched, unpushed or dirty work is kept as a bundle plus patch, and release
pruning selects only `main-<12 hex>` directories.

Release pruning is separate and on by default: releases hold no user state.
`MITZO_RELEASE_RETENTION=off` disables it.

## Retirement as a Git snapshot

Retirement (`server/git-workspace-retirement.ts`) never byte-copies a workspace.

- A clean workspace whose commits are all reachable from a published (network)
  remote is deleted. Linked worktrees are removed with `git worktree remove`;
  their branch stays in the source repository.
- Otherwise it keeps only a verified `unpushed.bundle` (commits not on a
  published remote), `uncommitted.patch` (tracked and untracked changes) and
  `ignored.tar` (ignored files that are not caches, for example `.env`), plus
  `manifest.json`. Nested clones are snapshotted the same way.
- Caches are never archived.
- Repositories whose local config could execute a program (filters, textconv,
  includes, credential helpers and so on), submodules, locked worktrees and
  over-large ignored data are refused and kept.
- The workspace is deleted only if a fresh inspection still matches the snapshot.
- A retirement that fails before anything is deleted removes its own snapshot,
  so a workspace that is refused on every sweep (for example `patch_too_large`,
  over 256 MiB of uncommitted changes) does not leave a partial snapshot each
  time. Once deletion has begun the snapshot is kept, as it may be the only copy.

Owned repository tasks (independent clones and linked worktrees) retire through
`RepositoryWorkspaces.retireTask`, which journals the snapshot receipt and keeps
the existing stopped-owner authority checks. `restoreTask` restores independent
tasks from the snapshot. A task's recorded root identity is its device and
inode numbers. macOS renumbers APFS volumes at each restart, so a device number
recorded before a restart is re-pinned when the inode, canonical path and parent
volume still match; a replaced directory (new inode) is still refused with
`workspace_identity_changed`. A refusal
before the first archive attempt puts the record back as it was, and an expired
lease that never started an attempt is resumable rather than uncertain, and the
sweep retires it again.
Session worktrees, unowned directories and checkouts in
ordinary chats are retired by the sweep into
`<private>/repository-sources/retention-snapshots`.

To restore a snapshot by hand, use `restoreGitWorkspaceSnapshot` (independent:
clone the origin, fetch the bundle, apply the patch, extract ignored files;
linked: `git worktree add` in the source repository after fetching the bundle).

## Archive and release pruning

- Settled archive leftovers are pruned after 7 days: interrupted attempts and
  restore scratch of finished operations, and archives superseded by a completed
  restoration. The current archive or snapshot of a retired task is kept.
- Retention snapshots of session worktrees and ordinary chats are pruned after
  180 days. Unmerged work kept only there is gone after that.
- Legacy byte-copy archives of tasks that are still retired are kept; they are
  the only copy of that work.
- `scripts/create-release.sh` keeps the new live release and the release it
  replaced (rollback) and prunes older ones with `scripts/prune-releases.mjs`.
  Only directories named exactly `main-<12 hex>` are ever selected; everything
  else in the release root (for example the pinned `knowledge-builder-*`
  repository used by knowledge publication, and `.build.*` directories) is never
  touched. Releases referenced by a launchd agent or used as a process working
  directory are kept. `MITZO_RELEASE_RETENTION=off` (shell or runtime `.env`)
  disables pruning. The retention sweep never touches the release root; it only
  measures its size.

## Visibility

Every deletion Mitzo performs is recorded with what was deleted, why, which
policy acted, and the bytes freed. This lets an unexplained disappearance be
ruled in or out.

| Deletion                                                   | Record                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Caches, retirements and prunes made by the retention sweep | `disk-retention` log `disk retention decision`, with `deletedPaths`, `reason`, `policy` (`disk-retention:apply`), `freedBytes` and `snapshot`. Also in `GET /api/disk` `retention.decisions`.                                                                                 |
| Any Git workspace retirement, including chat removal       | `workspace-retirement` log `workspace deleted`, with `directory`, `reason` (`chat-removal`, `disk-retention`, `disk-retention:<reason>`, `task-retirement`), `policy`, `snapshot`, `head`, `cleanAndPushed` and `freedBytes`.                                                 |
| Release pruning                                            | `<release root>/.release-retention.jsonl`, an append-only journal with `release`, `reason`, `policy` (`release-retention`), `live`, `rollback`, `freedBytes` and `at`. Also printed in the deploy output. The latest 50 entries appear in `GET /api/disk` `releaseRetention`. |

If a directory is gone and none of these records names it, Mitzo did not delete it.

- `GET /api/disk`: free space, floor, per-bucket sizes, the latest retention
  report (every decision with its reason and outcome, and `kept`: kept
  workspaces per reason, with owner keeps naming the owner reason such as
  `owner-live:session-running`; if that count covers every workspace, retention
  is reclaiming nothing), the dry run recorded
  before the first apply sweep (`retentionPreview`) and the release journal.
- Logs (Loki `{app="mitzo"}`): module `disk-guard` (`disk usage sample` every 5
  minutes, `disk bucket usage` every 6 hours, floor crossings, refusals), module
  `disk-retention` (one line per effect or failure and a sweep summary) and module
  `workspace-retirement` (one line per deleted workspace).
- Grafana, "Mitzo Observability": Free disk space, Disk usage by bucket and Disk
  retention decisions panels.
- Grafana alerts (`infra/grafana/provisioning/alerting/mitzo-disk.yaml`): below
  floor (critical), disk gauge silent for 30 minutes (the server or its logger
  stopped), retention decisions failing. Add a contact point in Grafana to route
  them.

## Dependency store check after deploy

After restarting the server, `deploy.sh` runs `scripts/check-dependency-store.mjs`
(read-only). It passes when the `com.mitzo.dependency-store` launchd job is
loaded and the host store has an entry for the deployed release's dependency
identity (`seeded`), or a live process holds the store's writer lock
(`seeding`). The job starts at load, so the check polls for up to 60 seconds
before reporting `not-seeded`. The result is one JSON line in the deploy output
and in `<release>/logs/deploy-checks.jsonl`. A failure prints a warning and the
deploy continues; it does not roll back. See
[dependency store](dependency-store.md).

## Logger recovery

The operational log destination (`server/logger-transport.ts`) falls back to a
bounded stderr buffer when the pino worker fails (for example `ENOSPC`). It now
reopens a fresh worker on a later write after an exponential backoff (30 seconds
up to 5 minutes) and logs `Operational log transport reopened` with the error
code and outage length, both to the new transport and to stderr.
