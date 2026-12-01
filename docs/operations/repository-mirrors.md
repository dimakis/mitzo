# Shared repository mirrors and workspace checkouts

Every Mitzo-created checkout of a GitHub repository is seeded from one host-owned
bare mirror per repository instead of a private network clone. Combined with the
[verified dependency store](dependency-store.md), a new checkout costs its working
tree plus the objects it creates.

## Layout

| Item            | Location                                                                                                 |
| --------------- | -------------------------------------------------------------------------------------------------------- |
| Mirror          | `~/.local/share/mitzo-git-mirrors/v1/github.com/<owner>/<repo>.git` (bare)                               |
| Mirror lock     | `<mirror>.lock/owner.json` (pid, unique token); owners that exited or are over an hour old are reclaimed |
| Staging         | `<root>/.staging/checkout-*` (host-only; holds an agent checkout until it is placed)                     |
| Agent checkout  | `<chat workspace>/.repository-tasks/<name>`                                                              |
| Server checkout | Ordinary, Symposium specialist and repository-chat workspaces (unchanged paths)                          |

`MITZO_GIT_MIRROR_ROOT` overrides the versioned root. Tests pass a per-test root;
under Vitest a per-process temporary root is only the safety net.

## How a checkout is made

1. Under the mirror lock, the server creates the mirror if needed (recording
   `mitzo.repository`; no remote is configured). It then fetches every branch
   from `https://github.com/<owner>/<repo>.git` into `refs/remotes/origin/*`
   with `--prune --no-tags`; the URL and refspec are explicit arguments. A
   commit that is not on a branch is fetched by ID from the same URL. Once
   fetches leave more than 16 packs the mirror is repacked; existing checkouts
   keep their own copies. Concurrent callers queue for the lock for as long as
   their own cancellation allows (capped at the one-hour stale bound) rather
   than failing behind a long first fetch. Server preparations, which are
   already authorized for the repository, reuse a fetch that finished in the
   last two minutes unless it is behind their previewed commit; the
   credential-free agent tool always fetches for itself.
2. Agent checkouts (`AttachRepositoryCheckout`): a new `.git` receives
   copy-on-write clones of every complete mirror pack (APFS `clonefile`; a plain
   copy elsewhere), then a ref-only local fetch. Server-prepared workspaces use a
   single-branch seed instead: only the selected branch's ref and the objects it
   reaches are transferred locally, so their `.git` stays within the existing
   512 MiB source bound and archives never grow with other branches.
3. The checkout is configured with `origin = https://github.com/<owner>/<repo>.git`
   and checked out at the selected branch (tracking `origin/<branch>`), a new
   branch, or a detached commit.

The checkout is self-contained: no `objects/info/alternates`, no `commondir`, no
shared refs or index. Branch, commit, fetch, rebase and push work natively in it.
Workspaces cannot modify each other, and repacking or deleting a mirror never
breaks an existing checkout. Mirrors set `gc.auto=0` and keep every fetch as a
pack so later checkouts keep sharing blocks.

### Agent checkout boundaries

The tool runs on the host, outside any OS sandbox, so it keeps two boundaries:

- **Credentials.** Its fetches carry no GitHub login, credential helper or
  prompt, so only public repositories can be attached. A private repository
  fails with `mirror_fetch_failed` before any seeding, even if the mirror holds
  it from an authorized server preparation. Private repositories keep their
  existing approved routes: repository chats, or, on routes whose shell carries
  the operator's GitHub login (Claude SDK chats and Local Mac Codex), a native
  clone into `.repository-tasks/<name>` after that named refusal. Routes without
  a login report the refusal instead.
- **Profiles without the tool.** The tool is optional in published agent
  profiles. Every guidance text (SDK repository instructions, the sandboxed
  out-of-root hint, native Codex setup and the shared session instructions)
  tells a chat whose tools do not include it to clone natively into
  `.repository-tasks/<name>`, as before this change; repositories the tool can
  attach are never cloned.
- **Placement.** The checkout is built in host-only staging, then moved into the
  workspace with directory-relative, no-follow operations
  (`open(O_NOFOLLOW|O_DIRECTORY)` and `renameat`): `.repository-tasks` must be
  a real directory inside the realpath'd workspace when the move happens. A link
  swapped in during the call yields `destination_invalid`; nothing is written
  outside the workspace and the staged copy is removed.

A Git linked worktree (`git worktree add`) was not used for agent workspaces. It
shares refs and the object store through `commondir`, which would require each
OS-sandboxed session to have write access to the shared mirror and would break
native commits there.

The mirror namespace is readable but write-protected for task sandboxes, like the
dependency store (`workspace-runtime-private-paths.ts`). Only the host server
fetches into it.

## Routes

| Route                                              | Behaviour                                                                                                                    |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Local Mac Claude SDK                               | `AttachRepositoryCheckout` creates `.repository-tasks/<name>` in the chat workspace.                                         |
| Local Mac Codex                                    | Same tool through its local service tools.                                                                                   |
| Responses/API and other Codex chats                | Same tool through the shared session tools.                                                                                  |
| OpenShell Codex                                    | Not listed; instructions state `route_unsupported` (the container cannot see the host mirror) and use the sandbox's own git. |
| Ordinary, Symposium and repository-chat workspaces | `prepareGithubRepositorySource` single-branch seeds from the mirror (authorized server login) instead of `git clone --bare`. |

Refusals carry `code` and `effectStatus: "not_started"`: `invalid_input`,
`ask_mode`, `route_unsupported`, `workspace_unavailable`, `repository_invalid`,
`ref_invalid`, `ref_not_found`, `destination_exists`, `destination_invalid`,
`mirror_busy`, `mirror_invalid`, `mirror_fetch_failed`.

Agent guidance on every route names the tool and `npm run setup:dev -- --install`
instead of `gh repo clone` / `git clone` and plain `npm install` / `npm ci`.

## Existing standalone clones

Clones created before this change keep working. To report the private
`node_modules` they hold (read-only, the default):

```sh
node scripts/reclaim-nested-clones.mjs \
  --container ~/redhat/mgmt/.claude/worktrees \
  --container ~/redhat/mgmt/.claude/repository-tasks \
  --container ~/.local/share/mitzo/ordinary-tasks
```

`--apply [--idle-days N]` (default 7) acts only on clones idle for at least N
days. A lockfile that matches a verified store entry gets the store's
copy-on-write `node_modules`; otherwise the private `node_modules` is removed
and `setup:dev` recreates it on next use. Source files, `.git`, uncommitted
changes and unpushed commits are never touched. Clones are skipped when Git is
busy (`index.lock`), when `node_modules` is tracked in Git, a link, or already
a store clone. The report lists dirty files and unpushed commits per clone so
the operator can see what a later retirement must preserve.

The 30 November 2026 dry run (Local Mac Claude sandbox, read-only) found 49
nested clones: 35 under `.claude/repository-tasks` holding 31.3 GiB of private
`node_modules` and 3.4 GiB of `.git`, and 14 under `.claude/worktrees` holding
7.9 GiB and 1.1 GiB. Most were active that day; 10.0 GiB was idle for at least
three days and 1.0 GiB for at least seven. `ordinary-tasks` was not measured.
Retiring whole clones (and their `.git`) belongs to workspace retention, not to
this script.
