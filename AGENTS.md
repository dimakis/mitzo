# Mitzo agent instructions

Read `CLAUDE.md` for repository commands, architecture, test discipline, and workflow. Preserve other sessions' branches, task files, provider history, and sandbox ownership.

## Boy Scout rule — every session

Follow [the always-on Boy Scout rule](.cursor/rules/boy-scout.mdc). Leave touched
code easier to maintain: prefer focused shared modules, remove duplicated work
and needless calls, and consolidate repeated fixtures. Preserve authorization,
revocation and cancellation boundaries when reducing redundant checks.
Fix related silent error handling encountered in touched paths within the task's
scope. Record larger or out-of-scope defects with evidence and a next action.

## Error reporting is part of the feature

Unexpected failures must not disappear into empty catches, discarded promise
rejections, empty results, missing UI or apparent success. Preserve the cause
internally and use the existing structured logger and trace correlation to record
the failing stage, stable error code and relevant command/session/child identity.
Sanitize diagnostics; exclude credentials, private reasoning and sensitive
payloads. Cleanup failures must not replace the original failure.

Keep affected operations visible with an honest failed, unavailable or uncertain
state and a safe next action. Known subagents must remain discoverable when
inspection, subscription or recovery fails; unavailable authority disables controls
without erasing retained activity. Preserve all admission and permission checks;
an observed unverified child must not gain transcript access or control authority.
Expected cancellation, absence and optional fallback require an explicit bounded
policy and appropriate reporting; avoid duplicate or noisy error logs.

Cover failure delivery through the real adapter and user-facing consumer as well
as component fixtures. Do not claim a root cause without evidence. When existing
code discards the diagnostic, repair the relevant observability and report the
remaining uncertainty. Follow this rule during feature work and nearby Boy Scout
cleanup; it is not permission for unrelated refactors or production activation.

Policy direction: Dimitri, 6 November 2026, after a child completed without its
approved activity UI. This makes failure reporting explicit; the native failure
stage in that incident is still unverified.

## Telos work planning

For a multi-slice ask, first propose Telos using [the shared workflow](docs/features/telos-workflow.md).
Simple one-session tasks stay in chat unless Telos was explicitly requested or an existing item applies.
Use outcome → feature items → session-sized slices. The outcome orchestrator coordinates features,
integration, merge order and CI; a feature lead coordinates its slices. A standalone feature needs no outcome wrapper.
Runtime kinds do not redefine these levels or prove nested lead/session support.
Use existing reviewed role/session setup. Creating an item alone does not establish session readiness.

## Test cost — every agent

Follow the **Test cost and coverage** policy in `CLAUDE.md` before adding or
changing tests. It applies to Codex, Claude, other coding agents, delegated
subagents, automated fixers and reviewers; include it in delegated task briefs.
Choose the cheapest adequate layer, reuse existing tests and fixtures, and
justify each new expensive journey with distinct coverage and observed cost.
PRs with test changes must complete the template's test-cost section using
existing evidence, explicitly noting unavailable measurements. Preserve required
coverage, operation deadlines and authority/ownership/cancellation boundaries.

## Symposium source selection

Start Symposium work with [the current source guide](docs/features/symposium.md)
and existing Telos item `c0851ba23fcc5d04`. Earlier phase records, archived candidate
checklists and diagnostic handovers are evidence, not cumulative execution instructions.
Read narrow operating contracts for the selected operation; their custody, retention
and staging constraints still apply. Do not revive superseded task hints or create
another parent/phase tree merely because an old document describes unfinished work.

## UI design is a repository contract

For any user-facing UI change, read [the UI design contract](docs/design/ui-design-system.md) and `frontend/AGENTS.md` before implementation. It applies to new features, existing pages, mobile and web in every session. Reuse shared tokens and components; keep palette/font definitions in `frontend/src/styles/tokens.css`, and use the shared spacing/type/radius scales. UI work is incomplete without the contract's validation and PR evidence. Evolve a missing shared pattern in the same PR rather than inventing a competing page theme.

## Choose the UI pattern before the container

Default to the simplest existing pattern: rows for collections/navigation, transcript
entries for conversation events, and the shared sheet/dialog for focused review.
Do not wrap every new feature in a rounded bordered or tinted card. A card must
represent a distinct actionable unit whose grouping helps the user; matching theme
tokens alone does not make a new container consistent with the app.

Before implementing, name the existing pattern being reused. Show new relationships
with readable chat names and, for replies, an exact-source quote with author/time and
navigation back to that source. Keep technical identifiers in details. Successful
historical actions belong in the transcript or a related list, not a permanent stack
above the composer. Keep actionable failures and uncertainty visible.

Read the relevant UI design contract and approved-design entry. If the requested
redesign changes a prescribed pattern, update that rule in the same reviewed change;
do not leave contradictory card-first instructions. Mock proposals are not approval
of an implementation. Preserve existing actions, drafts, status ownership, appearance
preferences and accessibility; extend shared components instead of creating a parallel
visual system. Theme, accent and font come from the user’s current settings;
reference screenshots do not lock those choices. Report actual visual verification
and any unverified rendering.

## Staging stood down on this Mac

As of 15 October 2026, canonical Mitzo staging and its pipeline are stood down.
Do not run staging checks, enqueue post-merge work, deploy, recover, restart or
recreate staging as part of ordinary Mitzo work. The former
`http://mitzo-staging.localhost:3190`, `com.mitzo.staging` and
`~/.local/share/mitzo-staging` are historical references. Repository staging
procedures are historical; reactivation requires a new explicit user request.
Preserve retained ownership, operation and diagnostic records.

Use offline tests, review and CI. Any live testing requires a separately selected
and authorized target. Do not borrow production credentials/configuration or use
production as an automatic test fallback. Production deployment requires a
separate explicit user action. This stand-down also applies to Symposium staging.

Use one local test worker and a 1 GiB Node heap for focused regressions; leave
broad builds/tests in CI while macOS reports memory pressure. Do not delete
releases, workspaces or uncertainty records by hand to satisfy disk admission.
Retention is owned by the product: `create-release.sh` keeps the live release
and one rollback, and the disk retention policy reclaims caches and idle
workspaces (see [disk retention](docs/operations/disk-retention.md)).

## GitHub reads share one budget

One account's 5,000 REST calls/hour serve the Mitzo server, Centaur and every
agent chat. Do not poll PRs or CI. PR Watch is automatic: once a chat pushes a
branch and a PR exists for it (opened with native `gh pr create`, `git push`,
TaskExecution or `RequestGithubPublish`), Mitzo registers a read-only Watch in
that chat and wakes it on CI failure or success for the head, a Centaur verdict
(`merge`, `fix`, `human_decision`), a new review thread, a merge conflict, and
merge or close. After pushing or opening a PR, end the turn and rely on those
wakes. Do not run the Monitor tool, `sleep` loops, `gh run watch`, `gh pr checks
--watch` or repeated `gh` reads to wait for PR status: they duplicate GitHub
calls per chat, stop on restart and are invisible to the operator. The Watch
shows in the chat's Links & access and in All pull requests; the operator can
Stop it there. Registration needs exactly one read-only GitHub connection for
the repository. When that connection omits a repository a chat pushed to (for
example one created today), Mitzo raises one approval card to add it, and
`PrStatus` with `repository` reports `notWatched` with the reason and remedy.
If no PR Watch wake arrives within about
30 minutes of pushing, make one bounded read, then schedule a later check-in
instead of looping. Only a push from the chat's own checkout registers a
Watch; fetching or checking out another chat's PR does not. `gh pr view --json
state,headRefOid,statusCheckRollup` and `gh pr checks` are single GraphQL
queries (a separate budget); avoid the REST combination of `pulls/N`,
`commits/SHA/check-runs` and `commits/SHA/status`, and avoid `gh run watch` /
`gh pr checks --watch` loops. In Local Mac chats, `gh api` GET reads of
`/user` and `/repos/...` go through Mitzo's shared quota owner (shared short
cache, ETag revalidation that GitHub does not charge). A `mitzo-gh: ... quota
wait` message names the wait and its expected end; do not retry before then.
See [the quota evidence](docs/features/github-read-quota-evidence.md).

To learn why a CI job failed, do not request job logs. Read the failed job's
check run: `gh api repos/dimakis/mitzo/check-runs/ID --jq .output.summary`
lists each failing test (`file › name`), its source line and first assertion
lines, real failures first; `/annotations` carries the same. See [reading CI
failures without logs](docs/operations/ci-delivery.md#reading-ci-failures-without-logs).

## Required merge gate

Green CI is insufficient to merge. Follow [the canonical landing policy](skills/land-pr/SKILL.md): one thorough approved review plus verification of later changes; a second independent full pass for concrete high-impact risks or stronger repository rules. Main advancing does not erase the baseline. Use targeted integration review for relevant upstream changes and trusted continuity reconciliation only when unchanged reviewed work can be proved. Conflict resolutions and extra edits require review.

Require Centaur's final LGTM and `merge` recommendation for the exact current PR head, with zero new or unresolved blocking findings. Its current-head report may reuse the baseline through verified follow-ups or explicit continuity evidence; every new SHA does not require a new whole-PR pass. Missing, stale, dismissed, `fix`, and `human_decision` reports block merge. If the automatic cycle limit is reached, request the documented forced follow-up with a concrete reason; the cap alone does not justify a full rescan. Never fabricate a current-head approval. Recheck before merge, use `--match-head-commit`, and never use an admin bypass. MGMT provides `python -m mgmt_lib.pr_merge_gate OWNER/REPO NUMBER [--merge]` for this check.

CI remains mandatory. Strict up-to-date protection is off on main because the repository has no merge queue, so every merge to main runs the full suite afterwards; fix a red main run forward first. Open PRs ready for review when they need full CI: draft PRs run only the cheap owners and their `ci` is red by design, and marking a PR ready starts the full run (see [CI delivery](docs/operations/ci-delivery.md)). Do not refresh all waiting PRs on every main update. Batch fixes, cancel superseded runs and retain the conservative affected-job selection contract. Only actual merges need coordination; coding, checks, review and preparation remain concurrent within resource limits.

For an explicitly authorized merge, register the durable head/base request in [CI delivery](docs/operations/ci-delivery.md) before waiting for gates, when the dedicated landing App is provisioned and strict protection is on (the controller fails closed while it is off). Renew it after any head or base change. Inspection, implementation and prepare-only work do not authorize a request. The GitHub controller preserves every final gate and survives interruption of the chat agent.

Production activation requires reviewed, accepted sources. A publication is distinct from consumer adoption: verify the selected knowledge and actual runtime before delivering it between turns. Keep published knowledge separate from writable task roots. Repair only the selected invalid content-addressed knowledge cache under its owning sandbox's lifecycle fence; preserve task data and unrelated views.

Tests that make real model calls must explicitly use a supported Luna model. State the exact model and charged account before live tests; obtain approval if Luna is unavailable or another model is required.

## Reviewed source fingerprints

`server/connections/reviewed-handler-artifacts.ts` registers the sources whose SHA-256 fingerprints bind runtime contracts. Registration (`reviewedHandlerSourceFiles`) is committed and reviewed; the fingerprints are derived from the actual sources and never committed. Source runs hash the files on first use, `compile:server` writes `dist/connections/reviewed-handler-fingerprints.json` from the sources it compiled, `build:server` re-verifies it, and release tooling hashes the accepted commit's blobs. Changing a registered file needs no manifest edit.

To register or unregister a source, edit the list by hand, then run `npm run fix:reviewed-handler-artifacts` (sorts it) and `npm run check:source-artifacts` (sorted, unique, inside the repository, present). Keep the list sorted so concurrent registrations rarely conflict. Do not bump `reviewedConnectionsRuntimeImplementationRevision` per PR. Its consumers already hash the full fingerprint map, so bump it only to invalidate runtime contracts when no registered source changed.

## Playwright on macOS

Run browser tests and ad hoc Playwright scripts outside the Codex Seatbelt sandbox
using the approved execution tool or a normal terminal. Sandboxed browser launches
abort during macOS process registration and trigger crash popups. Do not retry
failed launches, switch browser binaries, or unset `CODEX_SANDBOX` to bypass the
host check. `--list` is safe inside the sandbox. The offline `npm run test:ui`
suite intercepts all app traffic and needs no backend or model calls; live tests
still require a separately selected and authorized target and the Luna requirements above.

The `Centaur merge gate` workflow requires a dedicated GitHub App credential isolated in the default-branch-only `centaur-status-writer` environment. Branch protection must bind `Centaur final LGTM` to this App's numeric ID alongside CI. See `docs/operations/mgmt-knowledge-publication.md` for mandatory provisioning. Review comments, manual dispatches and the credential-free `Centaur review event` bridge (reviews, and PR opens, pushes and reopens targeting `main`) wake the trusted writer; it does not use `pull_request_target`, which GitHub's default policy blocks in public repositories. Scheduled reconciliation is a fallback with no timing guarantee. Missing or stale reports stay pending, blocking or dismissed reports fail. Verify App identity, environment restrictions, a real status and branch protection before claiming enforcement.

For a separate Centaur publishing account, configure the GitHub repository variable `CENTAUR_REVIEWER_LOGIN`; keep it consistent with Mitzo’s `trusted_reviewer`/host `CENTAUR_REVIEWER_LOGIN`. The MGMT CLI and shepherd also honor that host variable (the CLI permits an explicit `--centaur-author`). Otherwise the repository owner is the trusted publishing account.

## Published knowledge in Mitzo

Host configuration selects the knowledge store and pinned format adapter. ContexGin acquires the configured accepted Git ref and publishes verified immutable portable snapshots; Mitzo converts and verifies the selected revision against its runtime contract. Centaur reviews changes and is not the publishing service. Repository documents cannot select a store, change credentials or replace the adapter.

Enrolled ordinary OpenShell Codex chats select fresh knowledge at command admission. For an eligible new explicit command, sandbox creation and its first turn share the exact verified publication selected for that command through a one-use, identity-bound receipt. Reattach, recovery, failed or cancelled attempts, later commands, externally prepared seeds and unclaimed warmups cannot inherit that receipt and reconcile afresh. An active turn keeps its selected version. Use the published knowledge root supplied in application context for shared instructions and retrieval; it supersedes older accepted knowledge copied into the writable task checkout. Keep edits and observations in the task workspace and submit them through the store's normal acceptance process. A local commit must reach the configured accepted remote ref before other chats can select it.

Publication preserves task branches, dirty worktrees, checkpoints and provider history. Do not pull, reset or rebase task roots to refresh shared knowledge. Selection is not delivery: an adoption receipt is recorded only after the provider acknowledges the exact turn and context, including source, bundle, sandbox and runtime identities. Missing configuration retains legacy behavior; incompatible runtime/publication or failed reconciliation blocks enrolled admission. Local Mac Codex can also opt into the existing store through host configuration; see the operation guide. Responses, Claude and Symposium refresh enrollment require separate implementation. See `docs/operations/mgmt-knowledge-publication.md` for configuration and rollout.

## Approved designs survive feature work and rebases

Before changing an existing UI or resolving a UI conflict, read
[the approved-design ledger](docs/design/approved/README.md) and the relevant entry
in `docs/design/approved/ledger.json`. Preserve the active approved design while
integrating feature behavior. Incoming branch history does not grant design approval.
Run its checks again on the final combined branch. Do not rewrite references,
weaken checks or update the active revision to make a regression pass. An intentional
redesign or a change to these protections requires new explicit user approval;
append the new approval and retain earlier revisions and references.
