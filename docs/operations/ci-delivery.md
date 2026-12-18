# CI delivery and interruption recovery

Required coverage and acceptance gates stay intact. Optimize execution, retain
evidence from successful jobs, and batch corrections before another candidate.

## Measured baseline, 27 October 2026

Final-head CI elapsed time, including interrupted attempts and targeted retries:

| PR    | Run                                                                      | Elapsed    | Attempts |
| ----- | ------------------------------------------------------------------------ | ---------- | -------- |
| #1145 | [40508849354](https://github.com/dimakis/mitzo/actions/runs/40508849354) | 78 minutes | 4        |
| #1146 | [40522429663](https://github.com/dimakis/mitzo/actions/runs/40522429663) | 92 minutes | 3        |
| #1147 | [40552344034](https://github.com/dimakis/mitzo/actions/runs/40552344034) | 73 minutes | 3        |
| #1148 | [40590065197](https://github.com/dimakis/mitzo/actions/runs/40590065197) | 47 minutes | 2        |

#1148 took 4h48 from opening to merge, spanning eight candidate runs and twelve
attempts. An earlier green candidate received a valid blocking Centaur finding,
so this elapsed time includes source corrections as well as CI recovery.

On its final candidate, one 32-test consumer file took 24.3 minutes and its unit
shard took 26.9 minutes. The other unit shards took 5.2–7.8 minutes. The canonical
macOS job took 24.1 minutes, including 6.3 minutes of native repository workflows
and 13.5 minutes for twelve serial joined acceptance groups.

Several browser jobs received runner shutdown signals after approximately four
minutes, without failed assertions. Some stayed in progress for 30–55 minutes.
Both failed and successful jobs used the older Ubuntu 26 image; the image alone
does not establish the cause. Pinning browser lanes to Ubuntu 24.04 provides a
stable supported baseline, not a claim that an image defect has been proved.

The first improvement candidate reproduced a shutdown on Ubuntu 24.04: job
[122530263539](https://github.com/dimakis/mitzo/actions/runs/40601414751/job/122530263539)
exhausted a 16 GiB VM across passing WebKit cases. MemAvailable fell to 48,884 KiB
and SwapFree to 212 KiB immediately before runner termination; almost 15 GiB
became free when its test processes stopped. This proves severe memory pressure,
though the responsible process still needs the added RSS diagnostics.

## macOS composed consumer profile, 28 October 2026

On [run 40751528302](https://github.com/dimakis/mitzo/actions/runs/40751528302/job/123039324810),
the composed consumer job spent 14.4 minutes in two serial Vitest processes.
The four delivery cases took 158.459, 66.957, 73.864 and 113.980 seconds;
the publication case took 442.930 seconds. Including import/transform, the
processes took 417.92 and 448.49 seconds respectively. The publication case's
three native host tool executions took 22.637, 21.024 and 204.802 seconds.
Repeated native workspace checks dominated the trace: 204 observations totalled
835.235 seconds, but these overlap other phases and are not additive wall time.
The 7 GiB hosted runner reported normal macOS pressure and no swap throughout;
low free memory alone does not prove resource exhaustion.

At that point, delivery and publication occupied two independent macOS jobs, retaining the
same one-worker fresh-process isolation and all case deadlines/assertions. The
completion-route follow-on expands the inventory to five delivery and two
publication cases, requiring both subscription and API account journeys.
The unsharded command still runs both groups. Each group retains its own summary,
start/end timestamps, process duration, actual reporter, exit and resource trace.
The aggregate gate validates both actual reports and successful exits, including
exact file/case identities; a passing matrix status alone is insufficient.
Run-scoped group artifacts replace only the retried group's evidence. Explicitly
unselected work may skip the owner only with a successful selection result.

The measured publication duration bounds the useful parallel test time at about
7.5 minutes before setup, queueing and aggregation. This is an estimate, not a
measured end-to-end improvement: the extra macOS job may wait for hosted capacity.
Compare subsequent clean runs including queue delays before claiming a speedup.

## macOS queue and setup audit, 3 November 2026

Five completed runs at the audited execution layout
([41519410267](https://github.com/dimakis/mitzo/actions/runs/41519410267),
[41526834020](https://github.com/dimakis/mitzo/actions/runs/41526834020),
[41543336990](https://github.com/dimakis/mitzo/actions/runs/41543336990),
[41547179087](https://github.com/dimakis/mitzo/actions/runs/41547179087) and
[41622453461](https://github.com/dimakis/mitzo/actions/runs/41622453461))
each submitted nine macOS jobs and peaked at five running simultaneously. The
longest per-run macOS admission delays were 11m47s–28m41s; Linux jobs typically
started in two seconds. Job creation-to-start time excludes prerequisite waits.
The slowest queues therefore reflect available concurrency, while execution also
remains substantial. These observations do not prove a provider capacity incident.

Across those runs, median aggregate repeated setup was 15m02s: npm installation
7m37s, checkout/Node/npm-version setup 2m51s, eight workspace compilations 1m59s,
six Python/browser preparations 2m04s, and six native fixture downloads 25s.
The category medians are not additive. These are runner-minutes across parallel
jobs, not elapsed candidate time or measured savings. Delivery and publication
together used a median 29m22s including setup, excluding queue time.

The execution layout now keeps five macOS jobs: the Apple SDK/Keychain/simulator
job, native repository and authorization workflows, and three joined acceptance
shards. Two dedicated prepared-consumer groups and two supplemental application
shards execute on Linux, retaining their original complete selections. The
prepared fixtures already substitute physical native readers and artifact
qualification; they prove application custody/admission/delivery/publication,
not kernel isolation. Supplemental portable execution uses an explicit test-only
CLI adapter with the real private Python CLI, HTTP, databases, browser and restart
owners. Its reports explicitly distinguish portable application coverage from
native isolation qualification. Canonical/joined macOS consumers continue through
the real protected launcher and actual native repository boundaries.

The canonical artifact journey executes once in joined shard three's unchanged
`s6-app-owners` group. The separate native repository job no longer repeats that
file or its unused browser/Python setup. The final gate still requires both
native repository workflows and joined completeness; all twelve joined groups
and fourteen App file cases remain mandatory. The Linux platform-refusal test
remains in full unit discovery. Pure notification cold-boot process fixtures run
in Linux preflight; the actual notification simulator check remains on macOS.

Shared setup actions consolidate workflow definitions without claiming faster
execution by themselves. Portable workspace JavaScript and distinct iOS-mode web
assets are built by existing Linux producers and transferred under explicit
portable scopes. Platform-bound server/frontend transfers retain their original
host identity requirements; dependencies and native binaries are never transferred.
Every scope retains exact candidate/tree/run, Node and content checks. Portable
scopes bind the committed lockfile, source-locked dependency resolutions and
actual compiler version, allowing only platform-optional install differences;
the producer's host and installed-lock digest remain retained provenance.
Existing platform-bound scopes still require exact installed-lock equality.
Native Capacitor synchronization, Apple builds, Keychain and simulator
execution remain on macOS. Compare artifact preparation/download overhead and
complete required checks before claiming an end-to-end improvement.

## Executable qualification and hosted fixture budgets, 28 October 2026

The bounded executable stream now reads up to 1 MiB per call instead of 64 KiB.
It still independently hashes every byte at every qualification and capture,
retains pre/post identity checks, and refuses incomplete headers and mutations.
A 64 MiB local fixture (two warmups, seven samples, warning memory pressure)
measured median fresh inspection 24.66 → 23.31 ms and capture 87.06 → 76.46 ms.
These modest local measurements do not establish a whole-CI speedup. No executable
attestation or mutable authority is cached across qualifications.

A focused offline run with the same hash-qualified native Codex fixture passed
its non-Git browser journey in 26.573 seconds. A second run with a CPU profile
passed in 27.109 seconds. Of the worker profile's 27.948 seconds, SHA-256 self
time accounted for 9.948 seconds (35.6%), garbage collection for 0.311 seconds
(1.1%) and Vite/Vitest self time for 0.911 seconds (3.3%). All executable inspection
stacks accounted for 11.535 seconds inclusive (41.3%); these overlap the hash and
I/O costs and must not be added to them. The largest stack was preparation
qualification through `credentialDigest`, a fresh host runtime and executable
measurement. This profile covers the test worker, not browser or native child CPU.

The current qualification contract independently measures native code for each
qualification and new adoption. These observations do not authorize caching
attestation across qualifications or removing a fence. The 1 GiB local worker
profile does not support increasing its heap to address this workload.

On [run 40772836271](https://github.com/dimakis/mitzo/actions/runs/40772836271/job/123115590491),
the non-Git journey passed in 100.317 seconds. The repository journey reached
saved native output, completed another bootstrap and started its worker, then
exhausted its 120-second outer test allowance at 120.726 seconds. The same full
repository case passed locally in 38.576 seconds. Its finite whole-fixture
allowance is now 240 seconds in CI and remains 120 seconds locally. Every
operation, helper, bootstrap, UI wait and assertion retains its existing bound.
This changes the hosted resource allowance, not a product latency requirement.

The two cold-resume lifetime cases similarly retain their original five-second
local allowance and use fifteen seconds for the complete fixture in CI. An
unchanged hosted case expired at 5.241 seconds after successful bootstraps;
local cold-resume cases passed in 1.489 and 1.172 seconds. The complete seven-case
local suite passed with custody, execution, revocation, logout and expiry
assertions intact. All native operation and authorization deadlines remain.

## Execution and completeness

The native repository, joined and portable supplemental jobs use one conservative
`ordinary` selection over the complete PR diff, including both sides of renames.
Ordinary prose-only documentation and iOS-only changes skip these unrelated
server/browser journeys; the latter still selects native Swift/build coverage.
Runtime spikes, proof records, admission instructions, shared/runtime/CI code,
unknown paths and incomplete diffs run the complete relevant selection.
Core, compiler/source validation and the complete Linux unit selection remain.
The joined and final gates require a successful selector and accept skips only
when explicitly unselected; missing, cancelled, failed or contradictory evidence
still fails. No acceptance case, assertion or deadline is removed.

- The complete discovered native consumer family retains its required cases and
  assertions. Each public-entry case gets its own isolated
  Vitest module graph and retained authentication-store lifetime. A sequencer
  distributes eight expensive files across the existing four unit jobs; other
  files retain a path-hash partition. Complete discovery and exact once-only file
  coverage remain mandatory in `ci-unit-gate.mjs`.
- The seven composed prepared-repository delivery/publication cases have a
  separate one-worker Linux owner with delivery/publication matrix groups. The
  delivery file's five cases run in one fresh Vitest process, and a separate job
  runs a fresh process for the publication file's two cases. These exercise
  LocalMac application behavior with synthetic native/provider/model transport; no live model or
  account credentials are used. Only these two files transfer from the four
  Linux shards. Full discovery still lists them, the unit gate requires both
  declared paths and rejects execution of either in the four unit shards; every other discovered
  file remains covered exactly once by Linux. Local unsharded tests retain both.
  The owner validates exact file and full case identities, counts, statuses and
  successful process exits, rejecting skips, duplicates, stale or partial reports.
  It retains JSON reports, exits, resource traces and a summary, including failures.
  Cancellation stops admission of the next file. Its finite 40-minute job budget
  allows setup and hosted timing variance over the measured 8–27 minute journeys.
  It is a lane resource bound, not a sum-of-case-budgets guarantee; the seven
  individual 15-minute envelopes remain unchanged, and the job cutoff fails closed.
  No production, operation, assertion or authentication deadline is expanded.
  Runtime and unknown changes conservatively select this owner, as do incomplete
  diffs. Bundled skills, AGENTS.md, CLAUDE.md and authority rules also
  select it. Only ordinary prose and iOS-only changes may skip it; the final
  `ci` gate rejects absent selections or outcomes contradicting selection.
- The twelve joined groups (fourteen actual App file cases) run in three separate
  macOS jobs. The original unsharded command still runs the complete selection.
  `joined-validation` checks each shard summary and actual reporter, rejecting
  missing, duplicated, failed or skipped cases. Artifacts are scoped to the
  workflow run and replaced per shard, retaining successful evidence on retries.
- Each of the two native repository account workflows runs in its own fresh
  Vitest command, with one worker. The finite whole-case envelope is 480 seconds
  in CI and remains 240 seconds locally. Identical native worker input/output
  hashes on retained #1153 attempts showed preparation taking 81.45–136.28 seconds;
  a complete API journey passed at 238.12 seconds while subscription hit the old
  240-second whole-case cutoff during a subsequent observation. All earlier
  helpers succeeded; the final helper was killed after 0.887 seconds of its
  30-second allowance. This is an outer resource allowance for loaded hosted
  runners, not a newly asserted per-stage arithmetic contract. Every existing
  30-second helper, reader deadline, 120-second handoff wait, revocation, custody
  and account assertion remains unchanged. The chosen outer budget is retained
  in each account's evidence and checked by its runner. Timeouts still fail; no
  automatic timeout retry is introduced.
  Actual per-account reporters, exits, resource observations and native evidence
  remain separate; neither case may reuse stale proof. Both exact cases and every
  existing native-evidence check must pass. Cancellation stops later admission;
  ordinary failures still permit the other required case to run. This isolates
  test JavaScript lifetimes; native workers retain their own existing cleanup.
- When selected, signed native authorization, both native account workflows,
  the canonical macOS artifact journey, both supplemental shards and all layout
  projects remain required in full. Core, source/compiler checks, full unit
  discovery and the final Centaur approval gate remain mandatory.
- WebKit retains four layout shards; both Chromium projects use three shards.
  Each layout job keeps one worker; all browser jobs have a 20-minute deadline.
  The CI layout command discovers the original shard and runs at most five primary
  cases per fresh Playwright process, with startup dependencies repeated. Collected
  and completed IDs must exactly match each batch. Imported tests retain both their
  declaration location and owning spec, so wrapper hooks still apply. Intentional skips and expected
  failures retain their original meaning; unexpected outcomes fail the job. Each
  batch retains its configured HTML report and output artifacts in a separate
  directory. Individual assertions and test deadlines are unchanged.

## Reading CI failures without logs

Agents usually cannot read job logs: log grants expire, approval cards time
out and the log host is blocked from sandboxes. Every failing test job
therefore publishes its failing tests in three log-free places, generated by
`scripts/ci-failure-report.mjs` from vitest's JSON report or the Playwright
failure records:

1. **Check-run output.** The `Publish failing tests to check runs` job (Linux
   jobs) and `Publish failing macOS tests to check runs` copy each failed job's
   report into that job's own check run once the jobs they wait for finish, so
   `output` is empty for a few minutes after a failure; annotations and the job
   summary are immediate. Read it through the gh broker:

   ```bash
   # The failed job's check run ID is the number in its details URL.
   gh pr view N -R dimakis/mitzo --json statusCheckRollup \
     --jq '.statusCheckRollup[] | select(.conclusion=="FAILURE") | "\(.name) \(.detailsUrl)"'
   gh api repos/dimakis/mitzo/check-runs/ID --jq '.output.title, .output.summary'
   gh api repos/dimakis/mitzo/check-runs/ID --jq .output.text   # full messages and stacks
   ```

2. **Annotations**, real failures first: each failing test with its assertion
   and the source line (the frame in the test file), at most eight, then one
   error naming every remaining failing test. `gh api
repos/dimakis/mitzo/check-runs/ID/annotations`.
3. **Job summary** (`$GITHUB_STEP_SUMMARY`) on the run page: failing tests as
   `file › name`, the source location and the first assertion lines, plus any
   unhandled-error section vitest printed.

Test output is not an annotation channel. `scripts/ci-test-step.sh` runs the
unit and parity commands with workflow-command processing stopped, so a
passing test that prints `::error` (for example the negative cases of
`ci-native-repository-workflows.mjs`) can no longer fill GitHub's ten-error
step cap. The report collapses those lines into one notice, listed after the
real failures. Before December 2026 that noise hid the real failure on #1528,
#1542 and #1549; do not attribute a red shard to a known flake from
annotations alone.

Reporting never changes a result. The test command's exit status is preserved
exactly; the report steps run only after the suite failed; the two publisher
jobs need no test code, hold the only `checks: write` tokens, continue on
every error and are not required owners. Messages come from what vitest
printed when the captured log has it: the JSON report alone loses assertion
diffs and, for a timeout, the message (`STACK_TRACE_ERROR`). A failure before the suite (setup,
compile restore) has no test report: read the failed step name with `gh api
repos/dimakis/mitzo/actions/jobs/ID --jq '.steps[] | select(.conclusion=="failure") | .name'`.
Covered jobs: unit shards, parity, browser, offline layouts and Native repository and authorization workflows (`ordinary-journey`). Telos
joined, supplemental and prepared-consumer jobs keep their own gate summaries.

## Diagnose an interrupted browser job

`ci-browser-run.mjs` streams command output plus memory, load, kernel and Linux
cgroup/pressure observations and top process RSS (without command arguments) every thirty seconds. It preserves the actual test
exit status and forwards termination to its own process group. Diagnostics are
retained alongside Playwright evidence even after cancellation, when the runner
is still able to upload. macOS also records available CPU count, the owned command's
PID/process group and the top sixteen processes by CPU then RSS, including cumulative
CPU time and state. Process fields are numeric only apart from validated CPU time and state; process names, titles, arguments and environment are never collected.
The process query has a two-second/128 KiB bound; missing diagnostics do not replace
the command outcome. Attribution is cleared before each launch to prevent stale PID
evidence. Console observations remain useful if the host exits
before artifact upload.

The additional reporter emits `CI_BROWSER_TEST_FAILURE` immediately for an
unexpected result (including an unexpected pass) or global error, before final reporting. Recovery
also rejects legacy list-reporter failure rows if shutdown hides the summary.
Ambiguous negative rows are left for diagnosis rather than automatically retried.
`CI_BROWSER_MEMORY_PRESSURE` marks snapshots with less than 256 MiB available and
128 MiB free swap; the recovery controller refuses to retry this known resource
exhaustion as an unexplained host interruption.

Inspect the failed job's runner image header, `CI_BROWSER_RESOURCES` and
`CI_BROWSER_EXIT` lines, and its attempt-specific failure artifact. Compare
`memory.events`, memory pressure and the last output timestamp. A shutdown signal
does not by itself prove an OOM or a test failure. Job timeout bounds and the
shorter shards contain the ordinary tail; a lost hosted VM may still require
GitHub-side cleanup after the process stops.

## PR, draft and post-merge validation, 25 November 2026

Mitzo is a user-owned public repository, so GitHub's merge queue is unavailable
and Actions admits about 20 concurrent jobs, five of them macOS. One full PR run
is 33 jobs (five macOS), roughly 250 runner-minutes. With about 25 PRs in a train,
runs queued for hours, so the operator turned strict up-to-date protection off on
main. Required checks are unchanged.

- **Ready PRs** (opened, synchronize, reopened, `ready_for_review`) run the
  conservative affected-job selection exactly as before. Unknown paths and
  incomplete diffs still select every owner. `ci`, `Connections browser
regression` and `Native Swift tests and builds` keep their aggregation rules.
- **Draft PRs** run only preflight, the frontend build, core, unit and the
  aggregators. The `changes` job deselects browser, offline, native, prepared and
  every ordinary owner only when both the event payload and a live PR read say
  draft; any doubt runs the full selection. The individual cheap checks report
  normally, but `ci` validates them and then **fails by design** with "Draft PR:
  cheap checks passed". A red `ci` on a draft is expected; do not try to fix it.
  Marking a PR ready starts the full run, which supersedes an in-flight draft run
  of the same merge candidate.
- **Main pushes** run the full suite after every merge, because strict
  protection no longer forces each PR to be validated against the latest main.
  Main runs are never cancelled, and the recovery and cleanup controllers act
  only on PR runs. A red main run is a post-merge regression to fix forward.
- **Landing turns** still integrate main once. Waiting PRs are not refreshed when
  main advances, but the PR whose turn it is runs `gh pr update-branch`. It
  merges only when its final head contains the live main tip and that head's
  full CI passed. Since 9 December this is also when its macOS owners run (see
  below).

A ready PR's full run creates its aggregate checks only after its owners finish.
A draft verdict must never satisfy the required `ci` in that window, so the draft
`ci` is never green. GitHub refuses to merge drafts, so the red draft result
costs nothing at merge time. If main advanced, the ready run gets a new test
merge SHA and the draft run is not cancelled. Its late red `ci` can then
replace the ready run's green one, and a rerun of `ci` fixes that.

Build output and production-frontend evidence remain scoped to their workflow
run and candidate identity. Do not relabel PR artifacts as accepted-commit
artifacts. Recovery and landing reconciliation remain separate trusted
default-branch workflows, and Centaur's App-bound final LGTM is still required.
The narrow native-helper workflows retain their existing independent triggers.

### macOS jobs run at landing, 9 December 2026

macOS capacity, not Linux, is the merge-train bottleneck. On 9 December twelve PR
runs were queued, a landing turn's macOS jobs waited over 75 minutes, and main's
own run waited over an hour. Most of that macOS work validated heads that could
not land: a waiting PR is behind main, so it gets a new head and a full rerun at
its landing turn anyway.

The `changes` job now asks whether a PR run is a **landing candidate**:

- its head contains the current default branch (the compare API reports
  `behind_by: 0`), which is the state after the landing turn's `update-branch`;
- or the PR carries the `landing` label, read live from the API;
- if the live PR read fails (labels unknown) or the comparison fails or is
  malformed, the run counts as landing.

Confirmed drafts skip both reads: every expensive owner is already deselected.

Pushes to main always count as landing. For any other PR run,
`scripts/ci-selection.mjs` deselects the macOS owners:

- `Native Swift tests and builds (macOS)` (`native`; the required context of the
  same name without the suffix is its always-running verdict);
- `Native repository and authorization workflows` (`ordinary-journey`);
- the three `Telos joined acceptance (macOS n/3)` shards (`ordinary-joined`).

The Linux owners keep their diff-based selection, including the supplemental
journeys, which follow `ordinary`. The Linux iOS-mode web build in
`frontend-build` follows `native_build`, the diff-based native selection, so
iOS-mode build errors still show up before landing. The macOS owners follow
`native` and `ordinary_macos`. The diff still decides at landing: a prose-only
PR skips them there too.

**Why the required checks stay honest:**

- The required `Native Swift tests and builds` context comes from
  `native-validation`, a Linux job that always runs
  (`scripts/ci-native-gate.mjs`). It succeeds when the successful selector says
  native is not needed, or when the selected macOS job
  (`Native Swift tests and builds (macOS)`) succeeded, and fails otherwise. A
  required check therefore never reports `skipped`: since mgmt#392 the merge
  gate refuses a skipped required check, so docs-only PRs could not land while
  the macOS job itself carried the required name.
- `ci` and `Complete joined acceptance coverage` accept a skip only when the
  successful selector explicitly deselected that owner. They still reject any
  other skip, any failure and any unknown selection.
- The landing contract (`skills/land-pr/SKILL.md` and the landing-turn rule
  above) requires the final head to contain the live main tip.
- MGMT's `python -m mgmt_lib.pr_merge_gate` enforces this:
  - [`read_base_freshness`](https://github.com/dimakis/mgmt/blob/4332f811f2aaa53592253661635ea5a4c03a8066/mgmt_lib/pr_merge_gate.py#L212-L226)
    compares `{base}...{head}` against the live base branch by name, not a
    recorded `base.sha`;
  - [`freshness_blocker`](https://github.com/dimakis/mgmt/blob/4332f811f2aaa53592253661635ea5a4c03a8066/mgmt_lib/pr_merge_gate.py#L92-L125)
    refuses any `behind_by` other than 0, and fails closed when the comparison
    is unavailable;
  - a non-default base is refused unless explicitly allowed
    ([MGMT #388](https://github.com/dimakis/mgmt/pull/388),
    [MGMT #385](https://github.com/dimakis/mgmt/pull/385)).

  So every head it merges is a landing candidate, and its CI ran the selected
  macOS owners.

- Main is not protected by strict up-to-date checks. A manual merge outside the
  gate could therefore land a pre-landing head on its green `ci`. The post-merge
  main run, which always includes macOS, then catches any regression. Merges go
  through the gate.

To get macOS results early (for example, to debug a native change before its
landing turn), add the `landing` label and use **Re-run all jobs**, which
re-evaluates `changes`. Labelling alone starts no run. `labeled` is
deliberately not a trigger: it would cancel an in-flight run for the same head,
and Centaur's rereview label would also restart CI.

### Optional self-hosted macOS runner

The `native`, `ordinary-journey` and `ordinary-joined` jobs stay on `macos-26`
by default. They use the operator's runner (`[self-hosted, macOS, ARM64,
mitzo-ci]`) only when the repository variable `MITZO_MACOS_SELF_HOSTED` is
`true` **and** the run is a PR whose head repository is this repository. Fork
PRs always use hosted macOS. Post-merge main runs also always use hosted
`macos-26`, so the check after each merge stays clean and reproducible,
independent of the operator machine's state.

That workflow guard is defense in depth, not the security boundary: a
`pull_request` run executes the PR's own workflow file, so a fork could edit
`runs-on`. Before setting the variable, require approval for workflow runs from
all outside collaborators in the repository's Actions settings, and never
approve a fork run that touches `.github/`. Unset the variable to return to
hosted runners immediately.

Workflows and composite actions never hardcode the hosted runner home or tool
cache; `scripts/__tests__/ci-macos-runner.test.ts` enforces this. Use
`$RUNNER_TEMP`, `$HOME` or `runner.temp`. Steps that depend on the hosted image
branch on `runner.environment`. The self-hosted runner host needs:

- **Xcode with Swift 6.3 or newer.** The `native` job uses
  `MITZO_CI_DEVELOPER_DIR` from the runner's `.env` file, or else the
  `xcode-select -p` default, and fails clearly below Swift 6.3. Hosted runs keep
  `/Applications/Xcode_26.6.app`. The iOS simulator runtime must also be
  installed.
- **`python3.13` on the runner service PATH**, for example from Homebrew. Set it
  in the runner's `.path` or `.env`. `actions/setup-python` only runs on hosted
  runners, because its macOS builds install under the hosted runner home.
- **`gh`, `git`, `shasum` and Node download access** on the runner PATH.
  `setup-node` installs into the runner's own tool cache.
- No persistent credentials beyond the runner registration.

The native repository job's real OS-sandbox and Keychain checks run as the
runner's user. Diagnose a failure there from its job log before enabling the
variable again.

## One bounded infrastructure retry

PR concurrency is scoped to both the PR and its combined candidate SHA. A new
candidate can start while an older runner shuts down; identical-candidate runs
still supersede each other. Historical main runs retain their SHA-scoped identity
and are never cancelled by this cleanup.

The trusted recovery workflow also handles requested CI runs after acceptance on
the default branch. It fetches canonical current PR/run identities and requests
force-cancellation only for older, active runs with a different head on that same
open, same-repository PR. It rechecks the PR and old run immediately before each
request. Current/newer heads, other PRs, forks, default-branch runs and incomplete
identity evidence are excluded. A cancellation request is not proof that GitHub
has finished retiring the runner; independent candidate concurrency prevents that
shutdown tail from blocking new validation. This controller cannot execute PR
code, write success statuses or merge. Before default-branch activation, retire
the selected superseded runs manually after verifying their exact identities.

`CI infrastructure recovery` activates only once its workflow and controller have
been accepted on the default branch. A PR cannot validate that event activation
before merge; policy behavior is checked offline with controlled API responses.

The controller considers only the first completed, failed `CI` attempt for a
single open same-repository PR whose head still matches. Every unsuccessful
non-gate job must be an interrupted browser job with a cancelled step and a
retained runner shutdown log. Missing evidence, actual test failures, other failed
owners, timeouts, forks, closed/stale heads, cancelled runs and later attempts
require diagnosis instead of automatic recovery. It rechecks the run and PR just
before requesting GitHub's failed-jobs rerun with debug logging.

Only failed jobs and their dependent gates rerun; prior attempts remain visible.
The controller never writes a success status, executes logs, downloads PR
artifacts or checks out PR code. Its Actions-write token is used only by accepted
default-branch code, with checkout credential persistence disabled. See GitHub's
[workflow-run security boundary](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
and [failed-jobs rerun API](https://docs.github.com/en/rest/actions/workflow-runs#re-run-failed-jobs-from-a-workflow-run).

## Batch a candidate

The required `Compile and source preflight` job builds and verifies server sources,
checks all server TypeScript including test mocks, checks frontend TypeScript and
independently verifies source pins. It attempts every independent check after a
failure; cancellation stops the remaining checks. A failed preflight prevents
admission of the expensive unit, browser and macOS jobs, while the aggregate CI
gate remains red. Conservative affected-job selection still applies after a
successful preflight.

Preflight produces server/workspace JavaScript once for the combined candidate,
retaining every compiler and source-pin check. An independent frontend producer
builds production web assets in parallel, so macOS admission and early review do
not wait for Vite. Core, all four unit shards and all ten layout shards require
both producers to succeed and restore their two immutable artifact IDs. Each
archive has a fixed explicit server or frontend scope; it cannot replace outputs
owned by the other scope. Consumers verify the exact commit/tree, workflow run,
Node version, platform/architecture, installed lockfile and every output digest
before replacing that archive's outputs. Missing, mismatched, partial, corrupted,
linked, wrong-scope or oversized output fails closed; no cross-run cache is used.
Unit execution also requires successful restoration. Failed-only retries retain
each successful producer's output ID; a full rerun publishes new immutable IDs.
macOS owners restore only the explicit portable workspace and iOS-web scopes,
then build their native prerequisites locally. Dependencies are never transferred.
Production frontend input/output evidence remains retained
by its producer. The final CI gate explicitly requires both producers to succeed.
Local build commands keep compiling as before; only the verified CI layout path
uses the prebuilt assets. Measure upload/download, producer completion and queue time before claiming an
end-to-end speedup.

Collect all known compiler, format, test and review findings before pushing.
Complete focused offline checks and independent local review on a stable
candidate, then push one validated correction batch. For a genuine infrastructure
failure, retry the affected failed jobs on the unchanged SHA; do not push an empty
commit or rerun successful suites to wake CI. Diagnose assertion failures before
retrying and keep every required gate.

Run `npm run check:source-artifacts` before pushing. It checks the registration
(sorted, unique, inside the repository, present) and hashes the actual registered
sources with Node 24 without requiring compiled output, so it remains suitable
for focused validation under local memory pressure. Extracted files must retain
source registration. Fingerprints are derived rather than committed, so editing a
registered file no longer conflicts with concurrent PRs. CI still runs the
compiled check (`build:server` verifies the snapshot `compile:server` wrote);
this preflight does not replace it.

Core lint, format, quotation and resume-contract checks run after other core
failures so one candidate exposes all independent blockers. Cancellation still
stops them; no check result is ignored.

Record initial queue delay, useful runtime, interruption/cleanup time, retries,
source-fix rounds and final review delay separately. Compare fresh clean runs
with the measured baseline before claiming a speedup. Preserve exact-head review.
While the operator keeps strict base protection off, rely on the post-merge main
run instead of refreshing every waiting branch. Where strict protection is on,
integrate an advancing base at the actual landing turn.

This workflow requires no staging, deployment or live model calls.

## Hosted fixture observations, 13 November

On 13 November, specialist consultation run `43462544563` exhausted the finite
60-second outer allowances for CT09 and CT12 in macOS joined shard three. CT09's
retained phase trace reached artifact save at 56.251 seconds and task-artifact
completion at 58.413 seconds before the 60.088-second timeout. Both reports were
timeouts, without failed behavior assertions. These two complete hosted journeys
now have a 120-second outer allowance; local runs retain 60 seconds and every
inner operation, authority check and assertion remains unchanged. This is fixture
resource headroom, not a product latency guarantee or proof of the root cause of
hosted slowness. The next combined CI must verify both full journeys.

The cross-provider specialist review retains its completion assertions and delivery
diagnostics. Run `43484622490`, unit shard three, exhausted the planner's five-second
observation window with delivery still queued and native startup through
`thread/start`; the full case failed after 8.184 seconds. A later synthetic callback
also reached a retired owner during teardown. The hosted planner and reviewer
observations now each have a finite 20-second allowance, with five seconds locally
and a 60-second whole-case bound. No runtime operation deadline changes. This
records the observed incomplete startup, without claiming a cause for its delay.
The recording transport now cancels its own scheduled notifications when closed
or restored and rejects requests after close. A regression reproduced the late
notifications before the repair and verifies they no longer escape teardown.

## Review events and durable landing

Review submissions, edits and dismissals, and PR opens, pushes and reopens
targeting `main`, run the credential-free `Centaur review event` signal
(`pull_request_review` and `pull_request`). Its completion wakes the
default-branch Centaur status writer. A signal, comment or dispatch reconciles
only its own PR (a fork signal is matched by head repository and branch),
re-reading that PR and its reports through the API rather than trusting the
signal's head, result or artifacts. Only the scheduled fallback, every 30
minutes, reconciles every open PR. Re-reading every open PR on every event
exhausted the rate limit of the single App installation shared by every gated
repository on 9 December 2026 (about 434 reads per run here). Status reads take
one page. The scheduled run reads every open PR's head, latest 100 reviews and
comments, and current Centaur status through GraphQL in pages of 25 (its own
quota, not the REST core quota), re-reading through REST only PRs with more
reports than that. Report IDs use `fullDatabaseId` (IDs have passed 2^31) and
compare as strings; GraphQL bot logins regain their `[bot]` suffix so identities
compare exactly. The snapshot's status is used only when it belongs to the PR's
head commit, and before any write the status is re-read through REST so a status
another run wrote after the snapshot still fences the write. Writes always use
REST. Conditional requests (ETag) are not used: runs are ephemeral, so a cache
would have to be persisted, and little remains to save. A GitHub rate limit (a
403/429 with an exhausted quota or `Retry-After`, or a GraphQL `RATE_LIMITED`
error, which GitHub sends with HTTP 200) produces a structured `core.error`
diagnostic (`github_rate_limited` with stage, PR, resource, remaining, limit and
reset). If the limit resets within a minute the PR is retried once after
waiting; otherwise the run stops instead of hammering the remaining PRs and
fails naming how many PRs, including the one that hit the limit, were not
reconciled. Concurrency groups are namespaced: `centaur-status-writer-pr-<number>`,
`-fork-<head repository>-<branch>`, `-schedule` and `-unresolved`. A newer wake
replaces only an older wake for the same PR, and no branch name can reach
another namespace, so no PR event can cancel another PR's wake or the scheduled
run. Because the schedule and an event run can overlap on one PR, each status
records in its target URL when its reading started (GitHub's `Date` header on the
PR read, one clock for every runner). A later reading's status is never
overwritten by an earlier one, so a deleted or edited report is still picked up;
within the same second the stricter verdict wins. An unchanged verdict is never
rewritten (rewrites would spend the shared quota and approach GitHub's
1000-statuses-per-commit cap), so before publishing `success` the writer re-reads
the reports and publishes only if the approving report is still the latest and
unchanged. The scheduled run is best-effort; GitHub can delay it.

The writer does not use `pull_request_target`: GitHub's default Actions policy,
enforced on 2 December 2026, blocks that event in public repositories, and every
such run ended in `startup_failure` with no jobs. GitHub does not guarantee the
scheduled interval. Both workflows must be accepted on the default branch before
the bridge operates.

The optional `PR landing request` / `PR landing reconciliation` workflows retain
an explicitly authorized merge independently of the chat agent. Implementation,
inspection and prepare-only tasks do not authorize a landing request. After the
user authorizes merging a reviewed candidate, integrate the current accepted
base, push the candidate, then register the full head and base SHAs before waiting:

```bash
gh workflow run pr-landing-request.yml --repo OWNER/REPO --ref main \
  -f mode=authorize -f pr_number=NUMBER -f expected_head=FULL_HEAD_SHA \
  -f expected_base=FULL_BASE_SHA -f confirmation=MERGE
```

Use the repository's actual default branch instead of `main` where different.
The dispatch actor must retain repository write permission. The workflow creates
a seven-day receipt in GitHub's immutable artifact metadata. Reconciliation
never downloads artifact contents or checks out PR code. The most recent request
for a PR supersedes earlier requests immediately, including unfinished or failed
requests. Revoke a pending request with:

```bash
gh workflow run pr-landing-request.yml --repo OWNER/REPO --ref main \
  -f mode=revoke -f pr_number=NUMBER
```

CI completion, a new landing request and Centaur status reconciliation wake the
controller. Manual dispatch and a scheduled fallback can also reconcile pending
requests. It rechecks the head, base, actor permission, receipt, trusted final
report, App status, required checks, review threads and strict branch protection
before the merge API call. A head or base change stops the request; integrate,
review the relevant delta, and explicitly renew authorization. The controller
never refreshes a branch or invents approval. GitHub applies branch protection
and the expected-head guard to the actual merge. An uncertain API outcome is
reported without an immediate blind retry; later reconciliation reads canonical
PR state. There is no delivery-time guarantee.

Provision a **separate** landing App before enabling this optional controller.
The ordinary Actions token cannot read the complete branch-protection settings;
GitHub requires [Administration read permission](https://docs.github.com/en/rest/branches/branch-protection#get-branch-protection)
for that API. Do not expand or reuse Centaur's status-writing credential.

- Install the new App only on the selected repository with Actions, Administration,
  Checks, Commit statuses, Issues and Pull requests **read**, and Contents **write**.
  Do not grant bypass permissions or add it to a branch-protection bypass list.
- Create environment `pr-landing-writer` and restrict its deployment branches to
  the actual default branch. Store `PR_LANDING_APP_PRIVATE_KEY` only there.
- Keep the existing dedicated `CENTAUR_STATUS_APP_ID` and configure
  `CENTAUR_STATUS_APP_LOGIN` to that status App's exact `slug[bot]` identity.
  Keep `CENTAUR_REVIEWER_LOGIN` consistent with the trusted reviewer configuration.
- Retain strict required CI and the Centaur App-bound status. Confirm environment
  restrictions and the App's actual permissions before issuing a real request.
  The controller fails closed with "Missing strict App-bound required protection"
  whenever strict protection is off. Since 25 November 2026 it is unavailable
  for Mitzo. Land through `python -m mgmt_lib.pr_merge_gate OWNER/REPO NUMBER
--merge` until strict protection returns or the controller adopts the
  strict-off contract in a reviewed change.

Set repository variable `PR_LANDING_APP_ID` to the numeric landing App ID **last**,
after the App, environment branch policy, private key and other required variables
are ready. Until that ID is set, the reconcile job is intentionally disabled;
scheduled runs do not create an empty environment or fail while minting a token.

Missing provisioning fails closed. This change does not install an App, grant
merge authorization, or dispatch a request. The other CI improvements operate
without this optional setup. Workflow/API behavior is validated with offline
fixtures; first hosted activation must be checked against the configured App and
environment before claiming the interruption handoff works end to end.

## Gate-file code owners, 10 December 2026

`.github/CODEOWNERS` gives the gate files to the owner: `.github/` (workflows,
composite actions, rulesets) and the scripts that decide a required check or a
merge. Those scripts are `scripts/pr-landing.mjs`; `scripts/ci-selection.mjs`,
whose outputs the gates trust (a deselected owner that skipped counts as a
pass); every gate entry point that feeds the required `ci` job
(`ci-required-gate`, `ci-unit-gate`, `ci-prepared-consumer-gate`,
`ci-joined-gate`, `ci-browser-gate` and, once mitzo#1633 lands, `ci-native-gate`); and the full closure of local modules
those import (`ci-unit-duration-budget`, `ci-prepared-consumers`,
`ci-browser-run` and
`tests/integration/telos-s9/integrated-candidate/joined-shards.mjs`). A gate
can be weakened through an imported module, so the closure is owned, not only
the entry files.

When a gate script or its imports change, recompute the closure and update
CODEOWNERS in the same PR. From the repository root:

```sh
node -e 'const fs=require("fs"),p=require("path");const s=["pr-landing","ci-required-gate","ci-unit-gate","ci-prepared-consumer-gate","ci-selection","ci-joined-gate","ci-browser-gate","ci-native-gate"].map(n=>`scripts/${n}.mjs`);const seen=new Set();while(s.length){const f=s.shift();if(seen.has(f)||!fs.existsSync(f))continue;seen.add(f);for(const m of fs.readFileSync(f,"utf8").matchAll(/(?:from|import)\s*\(?\s*["\x27](\.{1,2}\/[^"\x27]+)["\x27]/g))s.push(p.normalize(p.join(p.dirname(f),m[1])));}console.log([...seen].sort().join("\n"))'
```

Add any new gate entry point to that list. Only the `protected-paths` ruleset in
`.github/rulesets/protected-paths.json` enforces them. It requires code-owner
review, approval after the last push, resolved threads and squash merges. Its
only bypass actor is the admin role (the owner, on this personal repository),
in `pull_request` mode. Classic branch protection and its `enforce_admins` stay
unchanged.

Only the owner applies the ruleset; agents never do. Run
`gh api -X POST repos/dimakis/mitzo/rulesets --input .github/rulesets/protected-paths.json`
from a checkout at `main`, then run the test plan in the operator package
(Telos artifact `c6ce56c2dfbadecc8ee5fe2a87ed5cf7`). Until the ruleset is
active, CODEOWNERS is advisory. It becomes a real control only once agents act
as their own GitHub App rather than as the owner. This is decision D6 of the
agent GitHub identity design (Telos artifact `37a358e84a5a7bd103e4e4fbac7d827e`),
accepted by Dimitri on 2026-12-10.

## Browser journey readiness

On 14 November, native repository run `43535298136` retained a publication
helper deadline failure during final owner validation on a loaded macOS runner.
The registration fixture now makes deep synchronous profiling opt-in with
`MITZO_NATIVE_READ_PROFILE=1`, matching the standalone reader fixture. Basic
timing, identity, ownership, receipt and helper diagnostics remain enabled;
every assertion and deadline remains unchanged. Profiling overhead is a
hypothesis, not a proved cause. A separate discovery result was
`inspection-unavailable` without a retained underlying cause. Helper diagnostics
now retain sanitized failure classifications and timestamps for its next run;
the evidence does not justify changing production discovery or its bounds.

Observe each navigation or chooser action before it starts. Fresh draft runtime inventory must be consumed before configuring ordinary settings; role review depends on those settings, so its ten-second response phase follows configuration. Retain existing UI assertions and interaction deadlines. Require exact item/role or conversation identity, successful status and completed schema-valid bodies; task-page waits match a valid task tree by exact task ID. Deliberately delayed collection reads remain outside chooser readiness when canonical record/work reads are the tested dependency.

The worker-replacement journey now observes its fresh item-work GET from the
intended chooser route before asserting chat counts. Two unchanged hosted runs
expired at the default five-second DOM wait; the retained failure screenshot
showed the correct linked worker after expiry. Navigation first loads the canonical
record, then mounts the work read. Readiness requires the exact origin/item,
completed 200 response, valid work schema and expected linked conversation;
departing-route and pre-action reads cannot qualify. A ten-second data-readiness
phase starts before the click, followed by the unchanged five-second DOM checks.
This extends the permitted navigation-to-assertion sequence within the unchanged
180-second case bound; it does not change product operation deadlines, assignment
or history assertions, or wait for unrelated collection hydration.

The complete native non-git journey keeps its 120-second local envelope and uses a finite 180-second CI envelope. Retained hosted-runner evidence completed it in 106–112 seconds and cut off a valid final replay at 120 seconds. This is a composed fixture allowance; production, individual request, helper, approval and handoff deadlines remain unchanged. Timeouts still require diagnosis rather than automatic retry.

On 14 November, run `43535298136` reached the native role-composition lead chat
but exhausted its five-second textbox assertion after direct navigation. Retained
metadata's observation time fell within the final second of that window. The journey now reuses
the exact-conversation metadata observer before navigation, requiring a fresh,
completed 200 response for the intended lead within the existing ten-second
readiness allowance. The five-second textbox assertion and whole-case bound
remain unchanged; the next hosted run must verify the complete journey.

## Exact Node version for compiled transfers, 30 October 2026

Run [41127643011](https://github.com/dimakis/mitzo/actions/runs/41127643011)
produced server artifacts with Node 24.22.1, but a unit consumer selected
24.22.0 from its runner cache. The exact-host transfer check correctly rejected
the artifact before running tests. CI now selects 24.22.1 through one shared
workflow value for every Node setup; the candidate, dependency and host identity
checks remain unchanged. An ordinary major-version selector can resolve to
different cached patch versions during runner-image transitions.
