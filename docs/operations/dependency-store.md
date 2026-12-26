# Verified development dependency store

`npm run setup:dev -- --install` checks the host's verified store before
bootstrapping Node/npm or installing dependencies. A hit gives the task private
copies of the toolchain, `node_modules`, nested workspace dependencies and the
`sqlite-file-owner` native build. Setup still checks the selected versions,
installed lockfile identity and native probes before reporting readiness.

On macOS, `/bin/cp -cR -P` uses APFS `clonefile` and preserves relative workspace
links. Initial file blocks are shared; changed files consume additional disk.
These are separate files, not hard links or a shared `node_modules` symlink.
`@mitzo/*` links resolve into each task's own packages. Other platforms use
Node's reflink-or-copy operation; the measured APFS results are not a claim
about those platforms.

## Where the store is used

Every workspace kind runs the same `setup:dev` against the same fixed store
path, so the store applies wherever the engine can read it:

| Engine / location                                                                     | Store                                                                                                                    |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Local Mac Claude SDK (`.claude/worktrees`, `.claude/repository-tasks`, nested clones) | Used. Verified on 28 Nov 2026 (below). Without a hit, `npm ci` fails in this sandbox: node-gyp cannot download headers.  |
| Local Mac Codex                                                                       | Same path; its native policy reads `/` and write-protects the store namespace. Not yet runtime-verified.                 |
| Ordinary tasks and Symposium specialist workspaces                                    | Used (same `setup:dev`, any local engine).                                                                               |
| OpenShell (Linux containers)                                                          | Refused by name: `Dependency store unavailable (host_store_not_visible)`; dependencies install privately in the sandbox. |

`setup:dev` prints one line on stderr whenever it did not use the store
(`store_not_seeded`, `identity_not_seeded`, `host_store_not_visible`, or an
invalid/rejected entry) and includes `dependencyStore`, `sharedCaches` and
`browsers` in its JSON result.

## Scheduled host seeding

`deploy.sh` installs the launchd job `com.mitzo.dependency-store` from
`infra/com.mitzo.dependency-store.plist`. It runs the release's reviewed
`scripts/prepare-development-host.mjs --scheduled` at load and every 30 minutes,
at background priority:

1. Archive the release's own commit (`HEAD` of the deployed checkout) into a
   fresh protected build under `<store>/.builds`.
2. If an entry for that identity, built with this release's toolchain
   specification on this platform, already exists, record a use and skip the
   build (`status: "current"`). A new Node major changes the specification, so
   it rebuilds instead of reusing an entry of the old ABI. Otherwise run the
   isolated setup with no store or shared caches, verify again, and publish the
   entry and the shared caches.
3. Install the locked Playwright browsers if they are missing or outdated.
4. Seed the shared Rust caches for any configured Rust repositories
   ([below](#shared-rust-caches)). Failures are reported in `rust` and never
   block the Node seed.
5. Apply retention using usage receipts from every workspace kind.

**Trust boundary.** The job only seeds code that an explicit deploy already
installed on this host; it fetches no code and never runs an undeployed commit.
The only downloads are the configured Rust crates and toolchains below, which
run no repository code.
Tasks on a newer `main` keep their hit while the lockfile, install hooks and
toolchain are unchanged since the deployed release; otherwise they install
privately (with the shared caches) until the next deploy. An operator can seed
other reviewed, committed sources with `npm run setup:dev:host` (it seeds that
checkout's `HEAD`). The store never promotes a task's mutable dependencies or
accepts its readiness receipt as authority. Each run logs one JSON line to
`logs/dependency-store-{stdout,stderr}.log` in the release; failures carry a
phase, reason and stable error code.

The fixed store is `<OS user home>/.local/share/mitzo-dependency-store/v1`.
It has no command-line or environment override. The whole namespace is a
read-only runtime authority path for task shell, SDK and file-write policies,
including before the directory exists. Read-only file modes are additional
protection; the task sandbox is the trusted-writer boundary.

## Identity

The identity hashes the lockfile, Node ABI, platform and architecture, workspace
manifests, `sqlite-file-owner` native source, vendored source, and the files that
install lifecycle hooks execute (`preinstall` through `postprepare` in the root
and workspace manifests, plus their relative imports). Unrelated scripts are
excluded, so ordinary repository work keeps the store hit. Only hooks made of
`node <script.js|mjs|cjs>`, `husky`, `true` and the native package's `node-gyp`
are followed. Any other command (`npm run`, `npx`, shells, quoting or
substitution) or an unresolvable input fails closed: the identity keys the whole
`scripts/` tree instead.

Generated native output and dependency directories are excluded from source
hashing. A full content inventory verifies the cloned payload before installing
it into a task. External/absolute symlinks, hard-linked files and special files
are rejected. Each entry records the host build's original modes; a hit restores
them, because the copied toolchain receipt hashes them. A hit skips `npm ci`, so
setup then runs only the checkout-local root `prepare` lifecycle (Git hooks).

## Shared host caches

Each published seed also publishes, under `<store>/shared/`, read-only copies of
its verified toolchain (two retained), node-gyp headers (two retained) and npm
cache (one retained). Toolchains are keyed by their resolved Node/npm versions
and selected by specification, so tasks get the newest build's toolchain and
the headers matching it stay retained. When a task misses the dependency entry (for example a
branch that changes the lockfile), setup clones these into its own
`.mitzo-devtools` instead of downloading Node/npm, fetching headers or starting
from an empty npm cache. Clones are inventory-verified and never replace a
populated task directory; the toolchain clone must still pass the existing
toolchain receipt check, and npm verifies every tarball against the lockfile.
A missing, removed or damaged copy, or any clone failure (for example another
volume or a read denial), is reported in `sharedCaches` and the task continues
with its private install; only a redirected task destination fails setup. A git
dependency still needs network access.

### Shared Rust caches

Agent tasks on Rust repositories otherwise build a private `CARGO_HOME`
registry (0.2–0.9 GiB) and often a private Rust toolchain each, because task
sandboxes cannot write `~/.cargo` and each executor call has a temporary `HOME`.
Two more shared kinds cover them:

| Kind             | Payload                                                                                                                                                  | Key                                                                       | Selector                                                   | Retained |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------- | -------- |
| `cargo-registry` | A `CARGO_HOME` subset: only `registry/index/`, `registry/cache/` and `git/db/`. No `registry/src`, `git/checkouts`, `bin`, configuration or credentials. | sha256 of the sorted `(repository path, Cargo.lock sha256)` pairs fetched | none                                                       | 1        |
| `rust-toolchain` | One complete toolchain directory (`bin/cargo`, `bin/rustc`, `lib/…`), usable directly                                                                    | `<version>-<host triple>`, e.g. `1.96.1-aarch64-apple-darwin`             | the channel as the repository pins it (`1.96.1`, `stable`) | 2        |

Seeding is opt-in. List local clones in the optional
`dependencyStore.cargoRepositories` array of the `.mitzo.json` in the release's
`REPO_PATH` (absolute paths). It is separate from `repos`, which creates
worktrees for every session. Without the setting nothing Rust-related runs.

For each repository the job, under the same `.setup` lock and inside that run's
protected build:

1. Archives the commit of `refs/remotes/origin/HEAD`: the remote default branch
   as the operator last fetched it, whichever branch the clone has checked out.
   The job fetches no Git refs. It deletes the snapshot's `.cargo/` so repository
   cargo configuration (credential providers, source replacement) never applies.
2. Reads the pinned channel from `rust-toolchain` or `rust-toolchain.toml`.
   Each channel's resolution is recorded host-side in
   `shared/rust-toolchain/.resolved.json`. An exact version (`1.96.1`) or dated
   nightly/beta never changes; any other channel (`stable`, `nightly`, `1.96`)
   is re-resolved at most once a day. When a channel is not current, the job
   runs `rustup toolchain install <channel> --profile minimal --component clippy --component rustfmt --no-self-update`
   with a private `RUSTUP_HOME` and `CARGO_HOME`, reads `rustc -vV` and
   publishes the toolchain under `<version>-<host triple>` (prerelease versions
   add the commit date, since every nightly reports the same `release`). An
   existing key is never republished, unless its `entry.json` does not record
   both components; such a copy is not served to tasks either. A channel that resolves to a key stored
   under another channel is reported as `shared:<that channel>` on every run;
   tasks selecting
   it by channel miss until it moves to a version of its own. If a due
   re-resolution fails (for example `rustup` is missing), the last resolved copy
   is used and reported as `stale:<reason>`.
3. If the registry key of the configured lockfiles already exists, stops: a
   steady-state run uses no network. Otherwise runs
   `cargo fetch --locked --manifest-path <snapshot>/Cargo.toml` into one fresh
   `CARGO_HOME` for all repositories, from the filesystem root so that no
   ancestor `.cargo/config.toml` (including the operator's `~/.cargo`) applies.
   It uses the pinned toolchain's own `cargo`; a repository without a seeded
   toolchain uses the host `cargo`. Then it publishes the subset above.

**Retention.** Every toolchain a configured repository still uses (including
the last copy of a channel whose re-resolution failed) is recorded as used
before anything is published: due channels are all installed first, so a new key only prunes toolchains no
configured repository pins. At most two channels (the retention bound) are
seeded; further channels are reported as `skipped:retention_limit` and their
repositories fetch with the host `cargo`. The registry keeps one copy.

`cargo` and `rustup` are looked up on the job's `PATH` and then in
`<OS user home>/.cargo/bin` (rustup's default; launchd's `PATH` is minimal). A
missing binary, an unreadable repository, a missing `origin/HEAD` or
`Cargo.lock`, an unsupported pin or a failed command is reported per repository
or channel in the job's `rust` result, and the other repositories, the Node seed
and retention continue. A repository that keeps failing makes each run fetch
the others again until it is fixed or removed from the setting.

**Trust.** Only this host job writes these kinds; tasks receive private
copy-on-write clones, as for the other shared caches. `cargo fetch` runs no
build scripts or repository code, and cargo verifies each downloaded `.crate`
against the checksum in `Cargo.lock` (git dependencies are pinned by commit).
The toolchain comes from rustup's own verified download. The consuming task
setup decides how it uses these copies.

### Workspace build caches (every agent runtime)

Every agent task workspace gets private copy-on-write clones of
`cargo-registry`, `npm-cache` and `rust-toolchain`, whatever it builds and
without `setup:dev`: `.mitzo-devtools/cargo-home`, `.mitzo-devtools/npm-cache`
and `.mitzo-devtools/rust-toolchains/<key>`.

The registry and npm cache use the newest entry. A Rust toolchain is provided
only for one exact pin: the channel in `rust-toolchain.toml` or `rust-toolchain`
at the workspace root, its immediate subdirectories or `.repository-tasks/*`,
matched exactly against an entry's selector. `RUSTUP_TOOLCHAIN` overrides the
host default and every directory override, and the seeded toolchains use
rustup's minimal profile plus `clippy` and `rustfmt`. So there is no toolchain
without a pin (`unpinned`), for a pin with no seeded entry (`miss`), for
conflicting pins (`ambiguous_pin`), or for a pin file it cannot use exactly
(`unsupported_pin`): a `path` toolchain, `targets`, a profile other than
`minimal`, `components` beyond `clippy` and `rustfmt`, an unusual
channel, or an unreadable file. Removing the pin withdraws the toolchain.

Only Mitzo task workspaces are provisioned: direct children of a repository's
`.claude/worktrees`, `.cursor/worktrees` or `.claude/repository-tasks`, or of
the ordinary task root. Those are the roots disk retention reclaims. A
repository checkout itself (`BASE_REPO`, a chosen `cwd`, a home directory) is
left alone (`ineligible`), so unisolated chats never share one cache.

`server/workspace-build-caches.ts` provisions the workspace root, the writable
root the runtime grants (the checkout that holds the command's directory). It
runs before the SDK query of a turn, before a native Codex thread starts or
resumes, and before each bounded TaskExecution/host Bash command. The host only
reads: if the copies are current it does nothing. Otherwise it runs
`scripts/lib/workspace-build-caches.mjs` as a bounded sandboxed command that
can write only that workspace, with no network and the private provider roots
denied. The host process never creates, renames or deletes paths inside a
directory the task can change. It reads task-writable files (pins, `.git`,
`selection.json`) only through a descriptor opened with `O_NOFOLLOW` and
`O_NONBLOCK`, so a planted link or FIFO is refused rather than followed or
waited on. `.mitzo-devtools/` is added to Git's
`info/exclude`, never to tracked files. For a self-contained checkout the
sandboxed side writes `.git/info/exclude`. For a linked worktree the host
appends it to the common Git directory's exclude file, the only host write, and
only after checking that the `.git` file names an admin directory under
`<common>/worktrees/`, outside the workspace, whose `gitdir` points back.

A turn waits at most 15 seconds, and stops waiting when the turn or command is
cancelled. Provisioning then continues and later launches join it. An
incomplete result (store miss or failure) is retried after 10 minutes. A miss
leaves the host's own `~/.cargo` in effect (no empty `CARGO_HOME`, which would
hide its configuration), while an empty, persistent `npm-cache` still replaces
a per-launch npm cache. The server logs:

- `workspace build caches` (info) with each kind's `hit`, `present`, `miss` or
  toolchain reason. It is a warning with code `workspace_build_cache_failed`
  when a clone is `invalid:` or `failed:`.
- `Workspace build caches unavailable` (warn, `workspace_build_cache_failed`,
  with the cause and `failedStage`: `devtools`, `cargo`, `npm`,
  `rust-toolchain`, `sandbox` or `host`) when provisioning itself fails. A
  sandbox failure keeps the child's message or a bounded tail of its output.
- `Workspace build caches not ready; continuing without them`
  (`workspace_build_cache_pending`) when a turn stops waiting.

The task always runs, with or without the caches.
`MITZO_WORKSPACE_BUILD_CACHES=off` switches provisioning off. Vitest sets it so
tests never clone the real store.

Commands then receive, in every runtime, including checkouts nested under
`.repository-tasks`:

- `CARGO_HOME` and `npm_config_cache`: the workspace copies. The SDK launch uses
  them instead of its per-launch scratch npm cache. The bounded executor's
  per-call `HOME` stays private, but these persist.
- `RUSTUP_TOOLCHAIN`: the selected toolchain directory, with its `bin` appended
  to `PATH`. It is appended, never prepended, because the directory is
  task-writable and must not shadow programs a sandbox launcher resolves, such
  as `env` or the shell. Host rustup proxies accept a path in `RUSTUP_TOOLCHAIN`
  without writing to `RUSTUP_HOME`.

The SDK launch receives them in its protected launch environment, native Codex
in `shell_environment_policy.set`, and the bounded executor through its
variable allowlist. None of them is a credential. Tasks never gain write access
to the store, and build output such as `target/` stays per checkout. `setup:dev`
keeps its own store-seeded npm cache under `.mitzo-devtools/cache` (keyed by
installation identity) as described above. Agent instructions tell agents to
use these variables, and not to set `CARGO_HOME`, `RUSTUP_HOME` or an npm cache
elsewhere or install private toolchains. They also say that the provided
toolchain carries only `clippy` and `rustfmt` beyond the minimal profile: for
any other component, run that
command with `RUSTUP_TOOLCHAIN` unset so the host's rustup resolves it.

To check a live task:

- Its workspace holds `.mitzo-devtools/cargo-home`, `npm-cache` and, for a
  seeded pin, `rust-toolchains/<key>` with `selection.json`.
- `echo $CARGO_HOME $npm_config_cache $RUSTUP_TOOLCHAIN` in an agent command
  prints those paths.
- The server log has a `workspace build caches` line for the workspace's first
  provisioning.

### Playwright browsers

Playwright fixes its browser directory before a config file loads, so the
selection happens at launch: `npm run test:browser` and `npm run test:ui` start
through `scripts/run-playwright.mjs`, which uses
`<store>/shared/playwright-browsers` only when its recorded version equals the
task's installed `playwright-core`. An explicit `PLAYWRIGHT_BROWSERS_PATH` (CI
containers) always wins. The host job installs Chromium and WebKit into a staged
directory and swaps it in, so tasks never see a partial install; a failed
download is reported and the previous browsers stay. Running `npx playwright`
directly does not select the shared copy; set `PLAYWRIGHT_BROWSERS_PATH` from
the `browsers.path` that `setup:dev` reports.

## Retention and failures

Retention keeps at most **eight entries**, removing entries unused for
**30 days**. An entry with a task usage receipt inside the age bound may exceed
the entry bound, up to a hard ceiling of sixteen; pruning never breaks a task's
existing private clone. This is an entry/age bound, not a byte quota. Tasks write an advisory receipt in their own `.mitzo-devtools` on a hit
and refresh it on each `--install` run that keeps the entry's dependencies; a
private reinstall removes it. Receipts are opened without blocking and without
following links; they affect retention only and cannot authorize publication or
select deletion paths. APFS access times are not used.

The job finds receipts under the ordinary-task root (ordinary and Symposium
specialist tasks) and the `.claude/worktrees`, `.claude/repository-tasks` and
`.cursor/worktrees` of the release's `REPO_PATH` and of the secondary
repositories in its `.mitzo.json` `repos`. It walks each workspace and,
up to four levels deep, only hidden or lockfile-bearing children and the
children of hidden directories (nested clones such as `.repository-tasks/<repo>`
or `.scratch/<repo>`). It never follows symlinks, `node_modules` or `.git`, and
stops at 200,000 directories. Only `REPO_PATH` and `MITZO_ORDINARY_TASK_ROOT` are
read from the release `.env`, and only `repos` from `.mitzo.json`. A checkout
outside these shapes keeps working but
does not protect its entry.

A damaged or concurrently removed entry is reported as an invalid cache result
and falls back to isolated setup. A failed native probe is reported as a rejected
hit and also falls back. Redirected destinations and unexpected filesystem errors
fail explicitly with a sanitized phase/reason and honest effect status. Internal
causes are retained; cleanup failures cannot replace the primary cause.

Host `.setup` and `.writer` locks record their owner process. A lock whose
recorded owner has exited (for example a job killed mid-run) is recovered on the
next run, together with that owner's recorded build or pending publications. A
live owner, or a lock without an identifiable owner, stays busy and needs
inspection. Host seeding can publish an entry before later cleanup fails:
inspect the existing entry/receipt before a retry. Task readiness does not imply
host publication.

## Qualification

On 28 November 2026 (source `1eeb020`, temporary store root), a host seed took
108 s and published the entry and all three shared caches. An earlier seed killed
mid-install left its lock, which the next seed recovered. Re-running for the same
source reported `current` in 33 s without a rebuild. In the native Claude SDK
sandbox, three fresh checkouts became ready from the store in 30.6–36.5 s with
no network. For each, physical-extent comparison (`F_LOG2PHYS_EXT`) found all
53,082 restored files (1.51 GB) sharing their blocks with the store, with 208
bytes newly written; `du` reports 1,063 MiB for `node_modules` alone. Twenty more
clones bound APFS metadata at no more than 78 MiB per clone, including host
noise. Writes stayed private, `@mitzo/*` links resolved to each task's own
packages, and the sandbox denied writes to the store root. See the
[retained record](../evidence/dependency-store-2026-11-28.json), which also lists
what this run did not qualify (real browser download, Codex and OpenShell
runtimes, the canonical host store). Review changes made after that run
(seeding the deployed release instead of `origin/main`, the toolchain check for
"current", resolved-version toolchain keys, fail-closed hook parsing, the live
ceiling and clone-failure reporting) have offline contract coverage and were not
re-measured; the restore path measured above is unchanged.

The earlier [21 November record](../evidence/dependency-store-2026-11-21.json)
measured the first implementation.

On 30 November 2026, restoring the main entry (`405c07ca…`) inside a Local Mac
Claude SDK chat on a nested Mitzo checkout failed as a whole: `setup:dev`
reported `{"phase":"dependency_store","reason":"command_failed"}`. That sandbox
refuses writes to `.idea`, `.vscode`, `.gitmodules`, `.mcp.json`,
`.claude/{commands,agents}` and `.git/hooks` anywhere in a task, including inside
packages (`d3-dsv/node_modules/iconv-lite/.idea`, `extsprintf/.gitmodules`,
`xmlbuilder/.vscode`). Restore now accepts a clone whose only missing rows are
those protected editor/VCS metadata paths; every other row must still match the
verified inventory, and any other clone failure stays explicit. The same chat
then reported `dependencyStore: {"status":"hit","clone":"apfs"}` in about 34 s.
This explains why Claude chats' nested clones still held private installs after
the store was deployed.

The dependency-free Node contract tests cover hits, misses, shared caches,
identity, retention, consumer discovery, scheduling, lock recovery, browser
staging and Rust seeding (with fake `rustup`/`cargo`; no real download has been
measured). Run the actual sandbox refusal separately through the task executor:

```sh
MITZO_TEST_TASK_SANDBOX=1 node --test scripts/__tests__/dependency-store-sandbox.node-test.mjs
```

Source landing requires current-head CI and Centaur's final LGTM/merge
recommendation. The store is seeded on the host only after a deploy installs
the launchd job.
