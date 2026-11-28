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

The floor is `MITZO_DISK_FLOOR_GB`, or by default the smaller of 20 GiB and 5%
of the volume. `MITZO_DISK_FLOOR_GB=0` disables it. If free space cannot be read,
the allocation proceeds and a warning is logged; the floor must not become an
outage itself.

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
| idle less than 3 days                                                                        | keep (`recently-active`) |
| idle 3 days or more                                                                          | drop regenerable caches  |
| idle 14 days or more and merged or closed                                                    | retire                   |

"Idle" is the newest modification outside caches and `.git`. "Merged" means
`HEAD` is contained in a published remote's default branch. "Closed" means every
chat that references the directory was closed or removed, or no chat owns it.

Regenerable caches dropped from idle workspaces: `node_modules`, `test-results`,
`playwright-report`, `coverage`, `.vite`, `.turbo`, Python caches and
`.mitzo-devtools/{tmp,cache,node-gyp,browsers}`. Toolchains are kept so a resumed
chat only reinstalls dependencies (`npm run setup:dev -- --install`).

Every effect rechecks the owner first. A failed decision keeps the workspace and
is logged with a stable code and stage.

Settings: `MITZO_DISK_RETENTION=report|apply|off`. The shipped default is
`report`: the sweep decides and logs, and nothing is deleted. Deletion is an
explicit opt-in (see "Turning retention on" below). Other settings:
`MITZO_RETENTION_CACHE_IDLE_DAYS` (3),
`MITZO_RETENTION_RETIRE_IDLE_DAYS` (14), `MITZO_RETENTION_SNAPSHOT_DAYS` (180),
`MITZO_RETENTION_ARCHIVE_PRUNE_DAYS` (7). Retention is off when repository
maintenance is disabled for development isolation.

### Turning retention on

1. Deploy with the default (`report`). About 10 minutes after startup, the first
   sweep runs.
2. Read `GET /api/disk`. Its `retention.decisions` lists every workspace with its
   action (`keep`, `drop-caches`, `retire`, `prune`), reason and outcome
   `reported`. The Grafana "Disk retention decisions" panel shows the same lines.
3. If the decisions are right, set `MITZO_DISK_RETENTION=apply` in the runtime
   `.env` and restart the server (or deploy). The next sweep acts.
4. To stop acting, set it back to `report`, or to `off` to stop sweeping.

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

Owned repository tasks (independent clones and linked worktrees) retire through
`RepositoryWorkspaces.retireTask`, which journals the snapshot receipt and keeps
the existing stopped-owner authority checks. `restoreTask` restores independent
tasks from the snapshot. Session worktrees and unowned directories are retired by
the sweep into `<private>/repository-sources/retention-snapshots`.

To restore a snapshot by hand, use `restoreGitWorkspaceSnapshot` (independent:
clone the origin, fetch the bundle, apply the patch, extract ignored files;
linked: `git worktree add` in the source repository after fetching the bundle).

## Archive and release pruning

- Settled archive leftovers are pruned after 7 days: interrupted attempts and
  restore scratch of finished operations, and archives superseded by a completed
  restoration. The current archive or snapshot of a retired task is kept.
- Retention snapshots of session worktrees are pruned after 180 days.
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
  report (every decision with its reason and outcome) and the release journal.
- Logs (Loki `{app="mitzo"}`): module `disk-guard` (`disk usage sample` every 5
  minutes, `disk bucket usage` every 6 hours, floor crossings, refusals), module
  `disk-retention` (one line per non-keep decision and a sweep summary) and module
  `workspace-retirement` (one line per deleted workspace).
- Grafana, "Mitzo Observability": Free disk space, Disk usage by bucket and Disk
  retention decisions panels.
- Grafana alerts (`infra/grafana/provisioning/alerting/mitzo-disk.yaml`): below
  floor (critical), disk gauge silent for 30 minutes (the server or its logger
  stopped), retention decisions failing. Add a contact point in Grafana to route
  them.

## Logger recovery

The operational log destination (`server/logger-transport.ts`) falls back to a
bounded stderr buffer when the pino worker fails (for example `ENOSPC`). It now
reopens a fresh worker on a later write after an exponential backoff (30 seconds
up to 5 minutes) and logs `Operational log transport reopened` with the error
code and outage length, both to the new transport and to stderr.
