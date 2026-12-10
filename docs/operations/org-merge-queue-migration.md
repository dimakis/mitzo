# Organisation transfer and native merge queue: spec and migration plan

Status: **proposed spec**. Nothing on GitHub has been changed by this document.
Approved direction: Dimitri, 7 December 2026, proposal `c642b622` ("move
dimakis/mitzo to a GitHub organisation and use GitHub's native merge queue").
Author: Mitzo CoS seat worker (Org + merge queue spec), 8 December 2026.

Evidence was gathered on 8 December 2026 with read-only `gh` calls against
`dimakis/mitzo`, `dimakis/mgmt` and the local Centaur checkout, plus the GitHub
docs pages cited inline. Items marked **verify** could not be read (GitHub REST
quota back-off) or depend on behaviour the docs do not state; each has a
concrete check in the migration steps.

## 1. Summary

- Merge queue is available **only** to organisation-owned repositories. For a
  public repository it is included in **GitHub Free for organizations**; no paid
  plan is needed. ([Managing a merge queue][mq])
- Standard GitHub-hosted runners stay **free for public repositories** under the
  organisation, so the queue costs runner concurrency and wall time, not money.
  ([Actions billing][billing])
- The queue replaces the fresh-base rule and one-at-a-time landing: GitHub
  merges only the exact merge-group commit that passed required checks on top of
  current `main` and every PR ahead of it.
- The Centaur verdict stays per-PR-head. A new credential-free `merge_group`
  signal wakes the existing default-branch status writer, which re-verifies every
  queued PR's Centaur approval and **carries** the `Centaur final LGTM` status
  onto the merge-group commit (section 4.2).
- Two findings change the plan materially:
  1. **The transfer is effectively one-way for the name.** GitHub permanently
     retires `OWNER/NAME` when the repository had more than 100 Actions uses in
     the prior week ([Transferring a repository][transfer]). Mitzo exceeds that
     by far, so "transfer back to `dimakis/mitzo`" is not a reliable rollback.
     Rollback is specified as "stay in the org, turn the queue off" (section 8).
  2. **The Centaur status App (ID `5169606`) cannot simply follow the repo.** It
     is a private App owned by `dimakis` and is also the bound status writer for
     `dimakis/mgmt` (`CENTAUR_STATUS_APP_ID=5169606` in both repos). A private
     App installs only on its owner account, and transferring it to the org would
     uninstall it from `dimakis/mgmt`. The plan creates a **new org-owned App**
     for Mitzo and rebinds the required status to its ID.
- Several components silently assume `reviewer == repository owner`. After the
  transfer the owner becomes the org, so every Centaur report would stop
  matching and every PR would sit at `pending` (fail-closed, but a total stall).
  `CENTAUR_REVIEWER_LOGIN=dimakis` must be set everywhere **before** the
  transfer (section 3.3).

## 2. Current state (8 December 2026)

| Item                      | Observed value                                                                                                                                                                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository                | `dimakis/mitzo`, public, user-owned, 0 forks, default branch `main`                                                                                                                                                                                                 |
| Merge methods             | squash, merge and rebase allowed; auto-merge allowed; delete-branch-on-merge off                                                                                                                                                                                    |
| Classic branch protection | required checks `ci`, `Connections browser regression`, `Native Swift tests and builds` (App 15368, GitHub Actions) and `Centaur final LGTM` (App 5169606); `strict: false`; enforce admins; linear history; no force push or deletion; conversation resolution off |
| Rulesets                  | none                                                                                                                                                                                                                                                                |
| Environments              | `centaur-status-writer` and `pr-landing-writer`, both restricted to the `main` branch policy                                                                                                                                                                        |
| Variables                 | `CENTAUR_STATUS_APP_ID=5169606`, `CENTAUR_STATUS_APP_LOGIN=dimakis-mitzo-centaur-status[bot]`; no `CENTAUR_REVIEWER_LOGIN`; no `PR_LANDING_APP_ID` (landing controller inert)                                                                                       |
| Secrets                   | none at repository level; `CENTAUR_STATUS_APP_PRIVATE_KEY` in the `centaur-status-writer` environment                                                                                                                                                               |
| Self-hosted runner        | `Dimitris-MacBook-Pro-mitzo-ci` (`self-hosted, macOS, ARM64, mitzo-ci`), repository-level, offline at read time                                                                                                                                                     |
| Actions cache             | 15 entries, about 4.2 GB                                                                                                                                                                                                                                            |
| Webhooks                  | **verify**: listing was blocked by the shared REST quota. Centaur receives `pull_request` and `push` via an ngrok URL as a repository webhook                                                                                                                       |
| Deploy keys / Pages       | none / none                                                                                                                                                                                                                                                         |
| CI shape                  | one full run is about 33 jobs, five of them macOS, roughly 250 runner-minutes, 47 to 92 minutes wall time (`docs/operations/ci-delivery.md`)                                                                                                                        |

The merge rule today: all required checks green, a clean Centaur
`LGTM — no issues found.` with `merge` and four zero counts on the exact head,
no unresolved review threads, and the head contains current `main`
(`mgmt_lib/pr_merge_gate.py`, fresh-base rule added after mitzo#1531 and #1535).
Strict up-to-date protection is off (25 November 2026), so freshness is enforced
only by the mgmt CLI, never by GitHub.

## 3. Organisation creation and transfer: what changes and what breaks

### 3.1 What GitHub carries over

Per [Transferring a repository][transfer]: issues, PRs, wiki, stars, watchers,
webhooks, secrets (including environment secrets) and deploy keys stay with the
repository. The repository ID does not change. Web, API and Git URLs redirect
until someone creates a repository or fork at the old location. Dimitri becomes
a collaborator automatically. Organisation default permissions apply after the
move.

### 3.2 Break matrix

| Area                                         | What happens on transfer                                                                                                                                                                                           | Action                                                                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name `dimakis/mitzo`                         | Retired permanently (more than 100 Actions uses last week)                                                                                                                                                         | Accept. Never create `dimakis/mitzo` again; it would also delete the redirects                                                                          |
| Git remotes                                  | Fetch and push redirect                                                                                                                                                                                            | Update after Mitzo accepts both URLs (follow-up M1); linked worktrees share the main checkout's config, so one `set-url` covers them                    |
| Mitzo canonical-source check                 | `server/symposium-canonical-source.ts` requires `origin` to equal one of two exact `dimakis/mitzo` URLs; updating the remote fails the check                                                                       | Follow-up M1 must land and deploy **before** any remote is changed                                                                                      |
| Centaur status App 5169606                   | Private user-owned App; no installation on the org; token minting fails, so `Centaur final LGTM` is never written (fail-closed)                                                                                    | New org-owned App; rebind required check (section 7, phase 3)                                                                                           |
| PR Watch trust of the gate status            | Mitzo's host `CENTAUR_STATUS_APP_LOGIN` (`.env`) still names `dimakis-mitzo-centaur-status[bot]`; PR Watch and PrStatus ignore statuses from the new App, so no PR is ever gate-ready and the CoS seat feed stalls | Set it to the new App's `slug[bot]` in `~/tools/mitzo/.env` and the paired repository variable, then redeploy (phase 3 steps 3 and 6)                   |
| Reviewer identity                            | `centaur-gate.yml`, `pr_merge_gate`, `pr_shepherd`, Centaur's `github_client.py` and Mitzo's signal processor all fall back to the **repo owner** when `CENTAUR_REVIEWER_LOGIN` is unset                           | Set `CENTAUR_REVIEWER_LOGIN=dimakis` as a repo variable and on every host service before transfer; follow-ups make it mandatory                         |
| Centaur webhook (ngrok)                      | Hook stays attached; payload `repository.full_name` becomes `ORG/mitzo`; Centaur answers "repo not configured" and silently ignores it                                                                             | C1 adds `ORG/mitzo` as an alias in a Centaur release before transfer                                                                                    |
| Centaur GitHub token                         | Classic PAT (`ghp_`) keeps working. A fine-grained PAT (`github_pat_`) is bound to resource owner `dimakis` and cannot write reviews on org repos                                                                  | Check the token type without printing it; if fine-grained, mint one with resource owner `ORG`                                                           |
| `gh` CLI / Mitzo's GitHub login              | New orgs enable OAuth app access restrictions by default. Unapproved OAuth apps (including GitHub CLI) lose privileged create, update and delete on public org resources ([OAuth restrictions][oauth])             | Approve GitHub CLI (and any other OAuth app Mitzo's connection uses) for the org, as owner, before transfer                                             |
| PR Watch / Mitzo read-only connection        | Reads redirect, but responses carry `ORG/mitzo`; stored watches, seat seed repositories and ledger keys use `dimakis/mitzo#N`                                                                                      | Reassign the connection's repository scope to `ORG/mitzo`; follow-up M2 migrates keys                                                                   |
| `MITZO_DEPLOY_REPO`                          | Defaults to `dimakis/mitzo` in `server/app.ts`                                                                                                                                                                     | Set the env var on the host, then change the default (M1)                                                                                               |
| Knowledge publication                        | `infra/knowledge-adapter-release.json` names `https://github.com/dimakis/mitzo.git` as builder source; fetch redirects                                                                                             | Update the URL in M1; **verify** a publication run succeeds after the change                                                                            |
| Branch protection                            | Expected to stay (repository setting). **verify** after transfer                                                                                                                                                   | Diff against the saved pre-transfer JSON                                                                                                                |
| Environments and branch policies             | Expected to stay with their secrets. **verify**                                                                                                                                                                    | Diff                                                                                                                                                    |
| Self-hosted runner                           | Repository-level registration should follow the repository ID. **verify**. Org runner groups do not allow public repos by default, which matters only if it is re-registered at org level                          | Keep it repository-level                                                                                                                                |
| Actions settings                             | Org policies (allowed actions, default `GITHUB_TOKEN` permissions, fork approval) now cap repository settings                                                                                                      | Set the org to allow all actions, read-only default token (workflows already declare permissions), and "require approval for all outside collaborators" |
| Actions cache and artifacts                  | Keyed to the repository ID; expected to survive. Losing them only slows the first runs                                                                                                                             | None                                                                                                                                                    |
| Dependabot                                   | `dependabot.yml` keeps working; Dependabot runs are free. Its PRs still never receive a Centaur LGTM (review allowlist is `dimakis`), as today                                                                     | Out of scope                                                                                                                                            |
| Mitzo host mirror (AttachRepositoryCheckout) | **verify** whether the mirror is keyed by `OWNER/REPO`. If so, attaching `ORG/mitzo` creates a fresh mirror; the old one keeps fetching via redirect                                                               | M2 retires the old mirror and maps the alias                                                                                                            |
| Repository-task worktrees                    | Existing worktrees keep working via redirect; their remotes are shared with the main checkout                                                                                                                      | Change the remote once, after M1                                                                                                                        |
| mgmt tests and shepherd                      | Tests hard-code `dimakis/mitzo`; the shepherd watches by name                                                                                                                                                      | G1 updates names and config                                                                                                                             |

### 3.3 Reviewer login is the critical pre-condition

The status workflow uses
`vars.CENTAUR_REVIEWER_LOGIN || github.repository_owner`. After transfer,
`github.repository_owner` is the org, so no `## Centaur Review` report matches and
every PR stays `pending`. The same fallback exists in `pr_merge_gate.py`
(`repo.split("/")[0]`), `pr_shepherd.py`, Centaur's `github_client.py` (Centaur
then cannot find its own prior reviews for convergence) and Mitzo's
`signal-processor.ts`. Set the variable and host environment first; the
follow-up PRs then remove the owner fallback so an unset value fails loudly
instead of degrading to a silent stall.

## 4. Merge queue design

### 4.1 Configuration

Use a **repository ruleset** (the REST API exposes merge queue parameters only
on rulesets) targeting `refs/heads/main`. Branch patterns with wildcards cannot
host a merge queue ([Managing a merge queue][mq]).

| Setting                                    | Value                                                                                                                             | Reason                                                                                                                                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Merge method                               | `SQUASH`                                                                                                                          | Matches today's squash landing and required linear history                                                                                                                   |
| Grouping strategy                          | `ALLGREEN`                                                                                                                        | Every PR in a merged group must have passed; `HEADGREEN` would let a red group ride on a later green one                                                                     |
| Build concurrency (`max_entries_to_build`) | `2`                                                                                                                               | One full run uses five macOS jobs and the plan allows five concurrent macOS jobs. More than two concurrent groups only queue behind macOS and waste rebuilds after a failure |
| Merge limits                               | min `1`, max `2`, wait `5` min                                                                                                    | Never hold a lone PR for long. The maximum equals build concurrency, because only built entries can merge                                                                    |
| Status check timeout                       | `180` minutes                                                                                                                     | Observed full runs take 47 to 92 minutes plus macOS queueing; a premature timeout ejects a good PR                                                                           |
| Required checks                            | `ci`, `Connections browser regression`, `Native Swift tests and builds` (integration 15368) and `Centaur final LGTM` (new App ID) | Unchanged contexts; the Centaur check is rebound to the new App                                                                                                              |
| `strict_required_status_checks_policy`     | `false`                                                                                                                           | The queue provides the combined-result guarantee                                                                                                                             |
| Pull request rule                          | 0 approvals, `required_review_thread_resolution: true`                                                                            | Moves the gate's unresolved-thread check into GitHub                                                                                                                         |
| Bypass actors                              | none                                                                                                                              | Equivalent to today's enforce-admins                                                                                                                                         |

Every queued PR gets its own `merge_group` build (base, plus every PR ahead of
it, plus itself). Merge limits do not combine builds; they only decide how many
already-green entries land in one fast-forward ([Managing a merge
queue][mq]). With at most two entries built at a time, at most two can be green
together, so a merge maximum above the build concurrency would have no effect.
The sandbox rehearsal (phase 1) confirms this; raise both values together if
macOS capacity grows.

### 4.2 Centaur final LGTM on `merge_group`

Required checks must be reported on the merge-group commit
(`gh-readonly-queue/main/pr-N-<base>`), not only on the PR head. Centaur reviews
PR heads, so the status is **carried with re-verification**, not recomputed by a
new review.

Why a signal workflow is mandatory: a `merge_group` run executes the workflow
file **from the merge-group commit**, which contains PR code, on a non-default
ref. The `centaur-status-writer` environment admits only `main`, so the App key
is (correctly) unavailable there. The existing pattern for review events already
solves this.

1. **New `centaur-merge-group-signal.yml`** (follow-up M3a): triggers on
   `merge_group` (`checks_requested`), has `permissions: {}` and a single
   `run: 'true'` step. No checkout, secrets or artifacts.
2. **`centaur-gate.yml`** (follow-up M3b) adds `Centaur merge group signal` to
   its `workflow_run.workflows` list and admits runs whose triggering event is
   `merge_group`. The workflow runs from `main`, so the environment admits it.
   It requests `permission-contents: read` on the App token in addition to
   today's permissions, for the merge queue GraphQL read. The signal payload is
   never trusted. Because `actions/create-github-app-token` fails when it asks
   for a permission the installation lacks, M3b lands only **after** phase 3
   binds the new App, which is created with Contents: read. Landing it earlier
   would stop every `Centaur final LGTM` write on App 5169606, which has no
   Contents permission and is shared with `dimakis/mgmt`.
3. On **every** run (targeted, scheduled, any wake), after reconciling open PRs,
   the writer reconciles the queue:

   ```graphql
   query ($owner: String!, $name: String!) {
     repository(owner: $owner, name: $name) {
       mergeQueue(branch: "main") {
         entries(first: 100) {
           nodes {
             position
             state
             headCommit {
               oid
             }
             baseCommit {
               oid
             }
             pullRequest {
               number
               state
               headRefOid
             }
           }
         }
       }
     }
   }
   ```

   For each entry `E` with a `headCommit`:
   - the covered PRs are `E` and every entry with a lower `position` (the group
     commit contains all of them);
   - for each covered PR: it is open and `centaur_approves(head)` passes for its
     live head, using the **same** parser and reviewer login as the PR-head
     path;
   - all approved: write `success` on `E.headCommit.oid`; any covered PR with a
     current but non-approving report: `failure`; anything unreadable, racing or
     missing: write nothing (pending), so the queue times out rather than merges.
   - Skip the write when the newest status from this App already has that state,
     and re-read the queue entry before writing, mirroring the head-advance fence.

   What binds the approval to the commit inside the group: `MergeQueueEntry`
   exposes no field for the PR head SHA the group was built from, and squash
   groups do not contain PR commits as ancestors, so it cannot be derived from
   the group's parents. The binding rests on two properties. First, GitHub
   removes an entry from the queue when its PR head changes, so a live entry's
   group was built from the PR's current head. Second, immediately before
   writing, the writer re-reads the entry (same `headCommit`, still queued) and
   each covered PR's head, and writes nothing if either changed. The sandbox
   rehearsal must show that pushing to a queued PR ejects it.

4. The five-minute schedule stays as the fallback; GitHub can delay it, which is
   why the explicit signal exists.

Security properties preserved: the App key never runs PR code; the required
check is bound to the App's numeric ID, so a status from any other identity
(including a workflow in the merge-group commit) cannot satisfy it.

Policy change Dimitri should accept explicitly: Centaur's approval covers the PR
diff on its own head, which may be behind `main`. Combined correctness becomes
CI's job on the merge group, rather than Centaur re-reviewing an `update-branch`
head. Today's fresh-base flow forces an `update-branch`, a new head and therefore
a new Centaur cycle for every stale PR; the queue removes that churn.

Residual risk: a Centaur re-review that turns `fix` while a PR is queued is
caught when the writer next reconciles. If the group has already merged, the
existing post-merge main run and fix-forward rule apply. The window is the
writer's reaction time (typically about a minute after the review event).

### 4.3 CI changes

- `ci.yml`: add `merge_group: types: [checks_requested]`. The concurrency key
  already falls back to `github.sha`, unique per group; `cancel-in-progress`
  stays `false` for `merge_group`. `scripts/ci-selection.mjs` already selects
  every job for any non-`pull_request` event, so merge groups run the full suite.
- macOS runner selection already sends non-`pull_request` events to hosted
  `macos-26`. Keep that: a merge-group workflow comes from PR content, and the
  operator machine must not run it until fork handling is decided.
- Invalidated groups: when an entry ahead fails, GitHub rebuilds the entries
  behind it, but the superseded runs keep consuming macOS slots. Extend
  `ci-recovery.mjs` cleanup to cancel `merge_group` runs whose
  `gh-readonly-queue/...` ref no longer exists, and make retry recovery ignore
  `merge_group` runs (a failed group has already been ejected).
- Caches: merge-group refs can restore `main` caches, but caches saved from them
  die with the branch and churn the 10 GB limit. Use restore-only steps on
  `merge_group`.
- Post-merge `main` push run: with squash merge queue, **verify** on the first
  merge that the `main` tip SHA equals the tested `merge_group.head_sha`. If it
  does, the main push run re-tests an already-tested tree; keep it for a
  two-week soak, then drop the full suite on `push` to `main` (keep cheap
  publication jobs).

### 4.4 What replaces the fresh-base rule

| Today (`pr_merge_gate`)                               | With the queue                                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Fresh-base rule: head must contain base tip           | Removed in queue mode. GitHub tests base + PRs ahead + this PR and merges only that tested commit |
| One at a time; only the next PR runs `update-branch`  | FIFO queue order; no `update-branch`                                                              |
| Head fence `gh pr merge --squash --match-head-commit` | GraphQL `enqueuePullRequest(expectedHeadOid)`; it errors rather than silently enabling auto-merge |
| Centaur parser, base-branch rule, thread check        | Kept as pre-enqueue checks; the thread check is also enforced by the ruleset                      |

Queue-mode detection: the gate reads `GET /repos/{o}/{r}/rules/branches/{base}`
and uses queue mode only when a `merge_queue` rule is present. Any read failure
falls back to the existing fresh-base rule (fail closed).

### 4.5 Batch size and CI cost

| Per landed PR                          | Today        | With the queue                                               |
| -------------------------------------- | ------------ | ------------------------------------------------------------ |
| PR runs (one per ready push)           | n × full run | n × full run (unchanged)                                     |
| `update-branch` reruns for stale heads | 0 to several | 0                                                            |
| Merge-group run                        | none         | 1 × full run                                                 |
| Post-merge main run                    | 1 × full run | 1 during soak, then 0                                        |
| Failure rebuilds                       | none         | up to `max_entries_to_build − 1` extra runs per failed group |

Steady state is cost-neutral or better: the merge-group run replaces the main
push run and the `update-branch` reruns. Money is $0 while the repository is
public. If it ever went private: merge queue on a private repository requires
GitHub Enterprise Cloud, and a full run would cost roughly $7 at the
[published rates][billing] (estimate: about 100 macOS minutes at $0.062 plus
about 150 Linux minutes at $0.006).

The binding constraint is **five concurrent macOS jobs** on every plan except
Enterprise ([Actions limits][limits]). Throughput is roughly two PRs per
full-run duration with build concurrency 2.
The levers, in order: diff-based selection for merge groups (follow-up M4 below),
the self-hosted macOS runner for merge groups once fork handling is settled, and
only then a paid plan.

## 5. Cost and plan

| Plan                          | Merge queue for public repo | Concurrent jobs / macOS | Cost               | Verdict                                                                         |
| ----------------------------- | --------------------------- | ----------------------- | ------------------ | ------------------------------------------------------------------------------- |
| GitHub Free for organizations | Yes                         | 20 / 5                  | $0                 | **Recommended**                                                                 |
| Team                          | Yes                         | 60 / 5                  | $4 per user/month  | Does not lift the macOS cap; not worth it today                                 |
| Enterprise Cloud              | Yes, also private           | 500 / 50                | Enterprise pricing | Only if Mitzo goes private or macOS concurrency becomes the business constraint |

Larger runners are billed even for public repositories; avoid them. Self-hosted
runners are free. The org starts with $12/month of included compute that applies
only to private repositories; public Mitzo does not draw on it.

## 6. Follow-up PRs

Each item states when it lands. "Before transfer" items are inert on
`dimakis/mitzo`: `merge_group` never fires until a queue exists, and alias
handling does nothing until the name changes. M3b is the exception noted in
section 4.2 and must wait for the new App.

| PR              | Lands                                                       |
| --------------- | ----------------------------------------------------------- |
| M1, M3a, G1, C1 | Before transfer (phase 0)                                   |
| M3b, M6         | After phase 3 binds the new App, before the queue (phase 5) |
| M2, M4, M5, G2  | During the soak (phase 6)                                   |

**Mitzo**

- **M1 Owner-neutral identity**: accept both `dimakis/mitzo` and `ORG/mitzo`
  remote URLs in `symposium-canonical-source.ts`; take the canonical slug from
  configuration; `MITZO_DEPLOY_REPO` default; `infra/knowledge-adapter-release.json`
  builder URL (switch after transfer); seat seed repositories; make
  `CENTAUR_REVIEWER_LOGIN` mandatory in `signal-processor.ts` and PR Watch
  (remove the owner fallback, log the effective reviewer login at startup and
  refuse to start without it).
- **M2 Repository rename handling**: PR Watch, seat ledger `merge_queue` keys,
  stored watches and the host mirror treat a transferred repository (same
  repository ID) as one identity; migrate `dimakis/mitzo#N` rows to `ORG/mitzo#N`.
- **M3a Merge queue CI wiring** (before transfer):
  `centaur-merge-group-signal.yml`, the `merge_group` trigger in `ci.yml`,
  `ci-recovery` cancel and skip rules, and restore-only caches. Does not touch
  `centaur-gate.yml`.
- **M3b Centaur queue reconciliation** (after phase 3): queue reconciliation in
  `centaur-gate.yml` (section 4.2) with `permission-contents: read`, plus tests
  for the writer's group logic. Retire `pr-landing-request.yml` and
  `pr-landing-reconcile.yml`, which depend on strict protection and are already
  inert. Land this together with M6, so the policy that references the landing
  controller changes in the same step.
- **M4 Merge-group job selection** (after the queue is live): compute the group
  diff with the compare API and reuse `selectCiJobs`; any doubt selects all.
- **M5 PR Watch queue state**: show queued, position, ejected-with-reason and
  merged-by-queue; make the seat ledger order advisory, since GitHub now owns it.
- **M6 Policy and docs** (with M3b, before the first enqueue): Mitzo's
  `AGENTS.md` "Required merge gate" section, which today says strict protection
  is off because the repository has no merge queue and depends on the landing
  App controller; `skills/land-pr/SKILL.md`, the canonical landing policy,
  which should describe queue mode (enqueue with `expectedHeadOid` rather than
  `gh pr merge --squash --match-head-commit`); `ci-delivery.md`;
  `.cursor/rules/ci-discipline.mdc` (strict-protection paragraph); and the
  Centaur gate docs. Dropping the post-merge full suite (phase 6) is part of
  this policy and must not happen before M6 is accepted.

**mgmt**

- **G1** `pr_merge_gate` queue mode (section 4.4), `enqueuePullRequest` with
  `expectedHeadOid`, mandatory `CENTAUR_REVIEWER_LOGIN`, the shepherd reading
  queue state, and test fixtures parameterised on repository name.
- **G2** `AGENTS.md` required-merge-gate text: replace the fresh-base and
  one-at-a-time paragraphs for queue-enabled repositories, with Dimitri's
  approval recorded as policy provenance. Keep mgmt's own gate unchanged (mgmt
  stays user-owned and private, so it cannot use the queue).

**Centaur**

- **C1** Repository aliases in `config.yaml`: `dimakis/mitzo` and `ORG/mitzo`
  are accepted as one repository during the transition, so the org name must be
  chosen before C1 lands. Also mandatory `CENTAUR_REVIEWER_LOGIN` (logged at startup,
  refuse to start without it), and migration of
  stored review state keyed by `dimakis/mitzo` so convergence history survives.

## 7. Migration steps (Dimitri runs these)

Set once per shell. `ORG` is the organisation name Dimitri chooses.

```bash
export ORG=<org-name>
mkdir -p ~/mitzo-transfer && cd ~/mitzo-transfer
```

### Phase 0: preconditions

- M1, M3a, G1 and C1 merged under the current gate; Mitzo and Centaur deployed.
  M3b and M6 are **not** landed yet (section 6).
- Decide on the one-way name trade-off (section 8).

### Phase 1: create and prepare the org (no change to Mitzo)

1. Create the org in the web UI (GitHub has no public API for this):
   `https://github.com/account/organizations/new?plan=free`. Require 2FA.
2. Org settings:
   - Third-party access: approve **GitHub CLI** and any OAuth app used by
     Mitzo's GitHub connection (or disable OAuth app restrictions).
   - Personal access tokens: keep classic PATs allowed.
   - Actions: allow all actions; default workflow token read-only; require
     approval for all outside collaborators' workflows.
   - Base member permission: read.
3. Create the org-owned GitHub App (Org settings → Developer settings → GitHub
   Apps → New): name `ORG-mitzo-centaur-status`, webhook inactive, "Only on this
   account", permissions **Commit statuses: write, Pull requests: read, Issues:
   read, Contents: read**. Generate a private key and record the numeric App ID.
   Install it on the org with "Only select repositories" (none yet).
4. Sandbox rehearsal (strongly recommended, about one hour): create public
   `ORG/mq-sandbox`, copy the M3a and M3b workflows (M3b from its open branch)
   with a trivial `ci` job, install the new App on the sandbox, add the sandbox
   to Centaur `config.yaml` (a reviewed Centaur PR, then `create-release.sh`)
   and a webhook, apply the
   phase 5 ruleset with the sandbox checks, then queue three PRs. Confirm:
   - the group status is written by the new App;
   - at most two entries build and merge together with the chosen limits;
   - pushing to a queued PR ejects it;
   - a failed group ejects its PR;
   - the `main` tip equals the tested group SHA.

   Delete the sandbox afterwards.

### Phase 2: freeze, set the reviewer login, snapshot, transfer

```bash
# Freeze: tell the CoS seat that no merges happen until phase 4 completes.

# Reviewer identity must not depend on the owner (section 3.3).
gh variable set CENTAUR_REVIEWER_LOGIN --repo dimakis/mitzo --body dimakis
# Host services read this from their persisted .env files, not from the
# launchd plists. Mitzo's deploy regenerates its plist from the repository
# template, and `launchctl kickstart` does not re-read an edited plist, so do
# not hand-edit plists. Set or replace the key in each persisted .env file:
#   ~/tools/mitzo/.env       (documented in .env.example)
#   ~/projects/centaur/.env  (the Centaur source root; releases pin its hash)
# with exactly one line: CENTAUR_REVIEWER_LOGIN=dimakis
# Then apply them through each service's own deploy path, which reloads the
# launchd job with bootout and bootstrap:
(cd ~/tools/mitzo && scripts/deploy.sh)
(cd ~/projects/centaur && scripts/create-release.sh)
# Verify before transferring:
grep -cx 'CENTAUR_REVIEWER_LOGIN=dimakis' ~/tools/mitzo/.env   # expect 1
centaur_root=$(dirname "$(dirname "$(plutil -extract ProgramArguments.0 raw \
  ~/Library/LaunchAgents/com.centaur.server.plist)")")
grep -cx 'CENTAUR_REVIEWER_LOGIN=dimakis' "$centaur_root/.env"  # expect 1
# The startup log line added by M1 and C1 must name `dimakis` as the effective
# reviewer login for both running services.
# mgmt: export CENTAUR_REVIEWER_LOGIN=dimakis in the shell profile used for
# the gate, and in the environment of wherever pr_shepherd runs.

# Check Centaur's token type without printing it (classic tokens start ghp_).

# Snapshot everything the transfer might drop.
R=repos/dimakis/mitzo
gh api $R > repo.json
gh api $R/branches/main/protection > protection.json
gh api $R/hooks > hooks.json
gh api $R/environments > environments.json
for e in centaur-status-writer pr-landing-writer; do
  gh api $R/environments/$e/deployment-branch-policies > env-$e-branches.json
done
gh api $R/actions/variables > variables.json
gh api $R/actions/runners > runners.json
gh api $R/actions/permissions > actions-permissions.json

# Transfer.
gh api -X POST $R/transfer -f new_owner=$ORG
gh api repos/$ORG/mitzo --jq '{full_name, id, visibility}'   # id must equal repo.json .id
```

### Phase 3: rewire in the org

```bash
R=repos/$ORG/mitzo
# 1. Diff protection, hooks, environments, variables and runners against the snapshot.
keep='del(.. | objects | .url?, .contexts_url?)'
gh api $R/branches/main/protection > protection-after.json
diff <(jq -S "$keep" protection.json) <(jq -S "$keep" protection-after.json)
gh api $R/hooks --jq '.[] | {id, active, events}'
gh api $R/environments --jq '.environments[] | {name, dbp: .deployment_branch_policy}'
gh api $R/actions/runners --jq '.runners[] | {name, status}'

# 2. Centaur: config.yaml is tracked in the Centaur repository and releases are
#    built from accepted main, so the $ORG/mitzo alias must already be in the
#    deployed release (C1, phase 0). No edit happens here. Confirm delivery:
gh api -X POST $R/hooks/<centaur-hook-id>/pings
gh api $R/hooks/<centaur-hook-id>/deliveries --jq '.[0] | {event, status_code}'

# 3. New status App: add $ORG/mitzo to its installation (UI), then
gh variable set CENTAUR_STATUS_APP_ID --repo $ORG/mitzo --body <NEW_APP_ID>
# CENTAUR_STATUS_APP_LOGIN is not read by centaur-gate.yml (it derives the
# writer from the token's app-slug; protection binds the numeric ID), but it is
# the documented pair of Mitzo's host variable of the same name, which PR Watch
# and PrStatus use to trust the status. Keep both on the new App's login:
gh variable set CENTAUR_STATUS_APP_LOGIN --repo $ORG/mitzo --body '<new-app-slug>[bot]'
gh secret set CENTAUR_STATUS_APP_PRIVATE_KEY --repo $ORG/mitzo \
  --env centaur-status-writer < <path-to-new-app-key>.pem
gh workflow run "Centaur merge gate" --repo $ORG/mitzo -f pr_number=<an open PR>
# Confirm a status from the new App:
gh api $R/commits/<that PR head>/statuses --jq '.[] | select(.context=="Centaur final LGTM") | {state, creator: .creator.login}'

# 4. Rebind the required Centaur check to the new App ID (only after step 3 shows a status).
cat > checks.json <<EOF
{"strict": false, "checks": [
  {"context": "ci", "app_id": 15368},
  {"context": "Connections browser regression", "app_id": 15368},
  {"context": "Native Swift tests and builds", "app_id": 15368},
  {"context": "Centaur final LGTM", "app_id": <NEW_APP_ID>}]}
EOF
gh api -X PATCH $R/branches/main/protection/required_status_checks --input checks.json

# 5. Local remotes (only after M1 is deployed).
git -C ~/tools/mitzo remote set-url origin https://github.com/$ORG/mitzo.git
# List other clones still pointing at the old name:
for d in ~/tools/* ~/projects/* ~/redhat/*; do
  u=$(git -C "$d" remote get-url origin 2>/dev/null) && case "$u" in *dimakis/mitzo*) echo "$d $u";; esac
done

# 6. Host config, in ~/tools/mitzo/.env (do this in the same window as step 4,
#    or PR Watch shows no PR as gate-ready):
#      MITZO_DEPLOY_REPO=$ORG/mitzo
#      CENTAUR_STATUS_APP_LOGIN=<new-app-slug>[bot]
(cd ~/tools/mitzo && scripts/deploy.sh)
grep -cx 'CENTAUR_STATUS_APP_LOGIN=<new-app-slug>\[bot\]' ~/tools/mitzo/.env  # expect 1
```

Then check PrStatus for a PR whose new-App status is `success`: its gate must
read as verified rather than unverified.

Then, in Mitzo: assign `ORG/mitzo` to the read-only GitHub connection's
repository scope and confirm PR Watch shows the open PRs under the new name.

### Phase 4: prove the existing gate in the org (queue still off)

Land one small PR with the current gate:

```bash
python -m mgmt_lib.pr_merge_gate $ORG/mitzo <N> --centaur-author dimakis --merge
```

Then lift the freeze. Phases 2 to 4 should fit in about two hours.

### Phase 5: enable the merge queue

Land M3b and M6 now (the new App, with Contents: read, is bound since phase 3),
then dispatch the gate once and confirm it still writes PR statuses. Save the
ruleset as
`docs/operations/main-ruleset.json` in a PR, then apply it:

```json
{
  "name": "main",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": { "ref_name": { "include": ["refs/heads/main"], "exclude": [] } },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "required_linear_history" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": true
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [
          { "context": "ci", "integration_id": 15368 },
          { "context": "Connections browser regression", "integration_id": 15368 },
          { "context": "Native Swift tests and builds", "integration_id": 15368 },
          { "context": "Centaur final LGTM", "integration_id": 0 }
        ]
      }
    },
    {
      "type": "merge_queue",
      "parameters": {
        "merge_method": "SQUASH",
        "grouping_strategy": "ALLGREEN",
        "max_entries_to_build": 2,
        "min_entries_to_merge": 1,
        "max_entries_to_merge": 2,
        "min_entries_to_merge_wait_minutes": 5,
        "check_response_timeout_minutes": 180
      }
    }
  ]
}
```

Replace the `0` integration ID with the new App ID before applying. The
sandbox rehearsal validates this payload's schema.

```bash
gh api -X POST repos/$ORG/mitzo/rulesets --input main-ruleset.json --jq .id
```

First queued PR (after G1, the gate enqueues):

```bash
python -m mgmt_lib.pr_merge_gate $ORG/mitzo <N> --merge
# Manual equivalent:
id=$(gh pr view <N> -R $ORG/mitzo --json id -q .id)
sha=$(gh pr view <N> -R $ORG/mitzo --json headRefOid -q .headRefOid)
gh api graphql -f query='mutation($id:ID!,$sha:GitObjectID!){
  enqueuePullRequest(input:{pullRequestId:$id, expectedHeadOid:$sha}){
    mergeQueueEntry{position state}}}' -f id="$id" -f sha="$sha"
```

Acceptance for the first queued merge:

- the merge-group commit carries all four required checks, with the
  `Centaur final LGTM` status created by the new App;
- the `main` tip after merge equals that merge-group SHA;
- PR Watch reports the PR as merged.

### Phase 6: soak and clean up (two weeks)

- Drop the full suite on `push` to `main` only if the SHA identity held for
  every merge **and** M6's policy change is accepted, since Mitzo's `AGENTS.md`
  currently justifies strict-off by that post-merge suite.
- Delete classic branch protection only after the ruleset has enforced
  everything for the soak:
  `gh api -X DELETE repos/$ORG/mitzo/branches/main/protection`.
  From then on, use the post-classic rollback in section 8.
- Land M2, M4, M5 and G2.
- Optional: allow the self-hosted macOS runner for `merge_group` after deciding
  fork handling.

## 8. Rollback

| Failure                                                    | Rollback                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queue misbehaves, **before** classic protection is deleted | Remove queued PRs in the UI, then `gh api -X PUT repos/$ORG/mitzo/rulesets/<id> -f enforcement=disabled`. The classic protection kept until phase 6 still enforces checks, and the gate falls back to the fresh-base rule automatically                                                  |
| Queue misbehaves, **after** classic protection is deleted  | Never disable the ruleset: it is then main's only protection. Remove queued PRs in the UI, then drop only the `merge_queue` rule (command below). Required checks, linear history, thread resolution and no-bypass stay enforced, and the gate falls back to the fresh-base rule         |
| New status App broken                                      | Fix the App or key. Merges stay blocked (fail-closed) meanwhile. Do not rebind to App 5169606: it cannot be installed on the org without becoming public                                                                                                                                 |
| Centaur not reviewing in the org                           | Restore the C1 alias config; `centaur:rereview` the affected PRs                                                                                                                                                                                                                         |
| Organisation itself unacceptable                           | Transferring back as `dimakis/mitzo` will likely be refused because the name is retired. The only route back is `gh api -X POST repos/$ORG/mitzo/transfer -f new_owner=dimakis -f new_name=<new-name>`, which renames everything again. Treat the transfer as the **point of no return** |

Post-classic rollback (remove only the queue rule):

```bash
id=<ruleset-id>
gh api repos/$ORG/mitzo/rulesets/$id > ruleset-before-rollback.json
jq '{name, target, enforcement, conditions, bypass_actors,
     rules: [.rules[] | select(.type != "merge_queue")]}' ruleset-before-rollback.json |
  gh api -X PUT repos/$ORG/mitzo/rulesets/$id --input -
gh api repos/$ORG/mitzo/rules/branches/main --jq '[.[].type]'   # no merge_queue
```

## 9. Open questions for Dimitri

1. Organisation name.
2. Accept the one-way name change (section 8)?
3. Accept the Centaur approval semantics change (section 4.2: approval covers the
   PR diff, CI covers the combination)?
4. Allow the self-hosted macOS runner to build merge groups later?

[mq]: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue
[transfer]: https://docs.github.com/en/repositories/creating-and-managing-repositories/transferring-a-repository
[billing]: https://docs.github.com/en/billing/concepts/product-billing/github-actions
[limits]: https://docs.github.com/en/actions/reference/limits
[oauth]: https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions
