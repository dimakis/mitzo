# MGMT knowledge publication contract

Status: selected and implemented for K1 offline publication, 30 September 2026. This ADR selects the publication contract. K1's offline producer/consumer repair does not authorize deployment or establish sandbox adoption.

## Decision and ownership

MGMT owns accepted knowledge and publication intent. Initially only an exact commit accepted on canonical `dimakis/mgmt` main is publishable; unsaved drafts and feature branches are excluded. The trusted publication service owns source acquisition, generated-index validation, immutable storage and promotion. K2 will materialize the exact revision in its own snapshot, so publication cannot require a clean personal main checkout. Existing hooks and Centaur events are wakeups; they are not the authority or durable queue.

Mitzo owns the bundle builder and consumer verification. Every invocation extracts the complete builder tool set from one full pinned Mitzo commit: `docs/spikes/openshell-codex/prepare-mgmt-seed.sh`, delegated `prepare-mgmt-knowledge.sh` and sibling `runtime-resolution-contract.py`; policy-aware builders additionally require `scripts/select-mgmt-knowledge.mjs`, `scripts/lib/mgmt-knowledge-policy.mjs` and `scripts/lib/portable-spoke-policy.mjs`. Preserve repository-relative paths for the complete extracted bundle. The publisher reads one selected runtime stack lock from that same commit, validates its fields, and passes its runtime inputs explicitly. It does not inherit ambient compatibility settings. Runtime contract releases own image digest, dependency projection, base image, target platform and target Python marker environment. ContexGin remains the context selection/compiler owner; Mitzo owns paths, capabilities, session/task state and adapter delivery. Publication does not introduce another compiler or infer missing context ownership.

## Bundle identity and compatibility

Retain `baseline.json` as the existing envelope alongside `mgmt/`, extending its contract explicitly rather than creating a second incompatible manifest. Dynamic knowledge bundles carry an explicit `knowledgeSchemaVersion` (currently `1`), `knowledgeCompilerSha256` and `knowledgeRecipeSha256`; all are required, covered by the payload digest and compared with identically named selected stack `runtime` fields. `knowledgeCompilerSha256` identifies canonical inputs comprising exact ContexGin commit, compiler entrypoint bytes and interface/version; `knowledgeRecipeSha256` identifies the selected recipe contract. K1 validates supplied release pins; Stage 2 must attest their actual runtime inputs. Dynamic knowledge bundles also carry source `startingCommit`, `runtimeBaseCommit`, `runtimeDependencyProjectionSha256`, file records with SHA-256 and mode, and a per-publication `payloadSha256`. The canonical payload encoding uses recursively sorted UTF-8 object keys, UTF-8 JSON, compact separators and no ASCII escaping. Payload digest covers all behavior-affecting source/runtime compatibility/file fields. Informational host paths are not compatibility evidence.

Builder parsing uses isolated declared tool versions: PyYAML `6.0.2`, packaging `24.2` and tomli `2.2.1`. Provision these exact uv dependencies before offline publication; ambient Python modules do not satisfy the contract. Approved source files are archived from the selected commit in a fresh bare repository, preserving committed attributes while excluding personal/global archive attributes and replacement refs. Generated metadata uses the selected snapshot timestamp even in shallow checkouts. Portable Git is freshly generated with fixed format, branch, identity, snapshot-derived commit time and config; transient reflogs/editor state are removed and its index is rebuilt without filesystem stat caches. File modes are normalized under a fixed umask before the complete tree is hashed.

Separate version axes:

- The runtime release pins the image digest and immutable dependency/compiler/schema/recipe compatibility identities.
- Each knowledge publication pins its source SHA and payload digest. Those change together when knowledge changes.
- The implemented `publication.json` record binds source SHA, per-publication payload digest, baseline-byte digest, builder commit, selected runtime image/digest and compatibility fields, and validation evidence. K2 must add creation time and durable service ownership metadata. A consumer selects and records one exact validated publication.

When the source includes the Jira subproject, baseline `runtimeJiraInputsSha256` additionally matches stack `runtime.jiraRuntimeInputsSha256`: a conservative canonical digest of exact `jira_process/pyproject.toml` and `jira_process/uv.lock` file digests. These independent runtime inputs are covered by `payloadSha256`; their drift requires a runtime release.

A dynamic bundle is compatible only when its supported schema, runtime base/dependency projection and context compiler/recipe identities match the released contract. Knowledge-only A then B must pass with the same runtime image and dependency contract, without editing the application stack lock. A fixed `runtime.seedPayloadSha256` may verify a static legacy image seed; it must not pin the evolving digest of dynamic publication. Dynamic consumers still recompute each bundle's digest and every file hash/mode, validate provenance/indexes, reject extra/missing files and snapshot private upload inputs before use. Removing the fixed application payload comparison does not remove bundle integrity verification.

Missing compatibility fields, invalid marker environments, stale locks, projection mismatch, unsupported schema/compiler/recipe or malformed payloads block promotion with a specific reason and the action required to release a compatible runtime. No host dependency re-resolution, silent image rebuild, compiler substitution or fallback runtime is permitted.

## Dependency rollout incident and release qualification

On 30 October 2026, accepted MGMT source `0af5cff8` advanced its filelock
requirement from the frozen 4.0.9 lock to 4.2.4. ContexGin published the accepted
source, but the installed adapter correctly refused conversion for the older
runtime. A retained previous publication did not keep new enrolled chats
available: their admission requires reconciliation of the exact current source.
The startup conversion error was hidden behind generic uncertain delivery.

The replacement lock selects the image built from accepted Mitzo `5fad397b` and
MGMT `0af5cff8`. Its image digest, installed compiler/recipe fingerprints, actual
Linux target markers and frozen dependency projection were measured from the
candidate. CLI version and generated app-server contract were verified in an
offline disposable container; the generated contract matches the existing one.
No provider/model calls, existing sandbox mutation or production activation are
part of release preparation. The image is local; another host must build/import
and verify the exact image before selecting this release.

The repair separates accepted knowledge and runtime dependency versions. Dynamic
bundles contain only allowlisted Markdown, rebuilt indexes and newly authored
portable Git. The pinned builder verifies dependency and Jira inputs from the
selected runtime base against the image contract, independently of the latest
source's application dependencies. Every source/hash/mode/policy and immutable
runtime compiler/recipe/image check remains. The static task-seed lane is separate.

The MGMT adapter no longer executes the changing snapshot's indexer. The pinned
builder already rebuilds and verifies the complete indexes from archived Markdown;
source working-tree indexes are not copied or required. This removes duplicate
work and prevents host-side source code from introducing another dependency lane.
The paired fixture changes application requirements and knowledge, makes the
source indexer refuse execution and removes working-tree indexes, then proves
fresh publication and consumer admission with the same runtime image/contract.
Tampered runtime pins and published content remain rejected.

A blocked conversion carries a reviewed diagnosis through the first-command
HTTP observation, outbox and store. The client renders only a recognized code
and UUID, retaining its command and uncertainty; it never copies raw adapter
output, clears a draft, resends, or selects an older knowledge bundle. Cancellation
retains its original owner outcome. The existing recovery browser journey covers
the diagnostic at narrow phone and desktop sizes without another app journey.

Activation remains a separate operation after the source and runtime lock are
accepted. Qualify the adapter/builder, stack, seed and target declaration together
before changing enrollment; do not merely restart the server with its old pins.
Verify fresh-command admission and between-turn adoption using the separately
authorized target and the user's live-test model/account policy. Preserve the
original blocked command and historical runtime records during any recovery.

## Portable source boundary

For K1 select a versioned portable path allowlist:

- Root files: `AGENTS.md`, `CLAUDE.md`, `CONSTITUTION.md`, `KNOWLEDGE.md`, `SERVICES.md`, `README.md`.
- Memory: `memory/**/*.md`, excluding `memory/scripts/`, `memory/manifest/` and hidden path segments.
- Eligible spokes: `jira_process`, `slack_observe`, `architecture`, `professional`, `patents`, `music`, `health`, `home_assistant`, `command_center`, `knowledge_space`, and `okrs/shared_eng_excellence`. Admit only each listed spoke's `CONSTITUTION.md`, `AGENTS.md`, `CLAUDE.md`, and `context/**/*.md`; nested professional blog/linkedin guidance follows the same patterns.
- Generated retrieval data: exactly `memory/manifest/index.json`, `wikilinks.json`, `by_type.json`, `by_tag.json`, rebuilt deterministically from archived Markdown and validated against the exact source SHA.

Explicitly exclude `career/`, `direct_reports/`, and `okrs/private_eng_excellence/` from portable publication to preserve declared private boundaries. Any future addition is an allowlist/schema contract change with reviewed fixtures, not a new broad traversal wildcard. Runtime tools are a separate declared lane: only files required by the existing sandbox runtime may accompany the knowledge bundle, and their semantics remain bound to the dependency/compiler runtime contract; arbitrary executable scripts are not knowledge.

K1 must test the selected allowlist and retain #520's archive/filter/hash/mode/provenance checks and #300's manifest checks. K2 implements service-owned exact revision acquisition and durable reconciliation under this contract; it does not decide a different implicit source boundary.

Exclude host configuration at every depth: `.claude`, `.codex`, `.cursor`, `.mitzo`, `.mitzo.json`, hooks/MCP configuration, credential/token/key files, `.env*`, personal Git metadata/configuration, virtual environments/dependency directories, logs, caches, databases and non-allowlisted data. Reject symlinks, unsafe paths and escaping parents. Tests must exercise excluded tracked paths as well as ignored/untracked inputs; a clean source checkout alone proves no confidentiality boundary.

K1 ports #520's exact-commit archive/filter/hash/mode/provenance checks and #300's manifest/publication checks. Its integration repair is not evidence that the complete final spoke allowlist or service snapshot exists; K2 must make the portable allowlist explicit before automatic production publication.

## Storage, promotion and delivery

Use existing publisher-owned local immutable version directories, with a manifest-qualified promotion reference. Build in a private staging directory on the same filesystem, validate completely, publish an immutable version and atomically replace the promoted pointer. An atomic symlink is acceptable for the private publisher's local pointer; consumers must resolve once, validate and snapshot the selected version, rather than follow a moving pointer during upload or a turn. No generic orchestrator or new artifact store is introduced in K1. Remote storage can be added only through the existing authorized persistence/publication service.

Choose verified immutable copy for sandbox delivery. Keep versioned knowledge outside writable task artifacts; do not assume OpenShell offers a supported read-only mount. The exact sandbox path/receipt wiring belongs to K3 and must cover both ordinary creates and artifact-backed Symposium seats. Knowledge publication must not mutate retained sandbox task roots or replayed checkpoints. A writable portable Git root used by the legacy seed path is a compatibility bridge, not the final knowledge storage contract.

Retain every active, manually pinned, rollback or checkpoint-referenced publication, plus at least the latest ten successful unreferenced versions for thirty days. K1 does not garbage-collect. K2's retention process may delete only fully unreferenced immutable versions after proving no active publisher/adoption uses them. Rollback atomically selects a previously verified compatible version; incompatible rollback requires the corresponding runtime release.

## Adoption policy

New supported chats select one exact latest compatible publication and record source SHA, bundle digest, runtime/compiler/recipe identities and selection reason. Enrollment in retained-chat adoption is explicit; enrolled chats adopt compatible knowledge before their next safe turn. An active turn remains on its recorded version. Preserve manual pins, rollback selection and provider/transcript history. Symposium adopts one coherent group version. K4 must refresh retrieval and the supported model context delivery, not merely files or tools. Incompatible releases and legacy-root conflicts remain blocked and observable. K1 implements publication interoperability only.

## Revalidation and dependencies

Initial fetched implementation main revisions: Mitzo `78336a0ec0c14add91814a520de08bf2bab2d772`; MGMT `bc6eb2959ecef5e0578467d3cc0cbae882771914`. Historical input heads: Mitzo #520 `1db400d0525bf390a13d8583bcf028870f0af75b`; MGMT #300 `424ca96cb8da2f0417f11383b099a26762f1ae14`. Final Mitzo implementation rebased onto current main `bc8cc3bd7a9e5a4fdeabfa5357b3f3ea4f9c6551` after the independent chat-header change #682 landed. Fresh fetches confirmed both historical PR heads unchanged; #520 remains open with conflicts and #300 remains open and mergeable.

Delivered: exact seed/runtime ownership exists; compiler invocation lives in `compile-mgmt-context.mjs`; existing source filters deliberately exclude host configuration; Centaur #43 and ContexGin #33 deliver push-triggered host knowledge rebuilding; current Mitzo create receipts/lifecycle fences/immutable runtime staging must be reused. Host rebuilds are not sandbox distribution.

Missing prerequisite: instruction/context workstream `1dbe4a6983f68cc7` Stage 2. Current Mitzo still pins ContexGin `52fe1c7c390b1d028d2bfd43f7b2b35cfff3580e`; sandbox compiler calls `compile({workspaceRoot, tokenBudget})` with no selected recipe/scope or resolved ownership/deduplication contract. Telos records Stage 1 implemented in ContexGin #43 at historical tested commit `fd24dd29513cd8c743945444ec7b1589a4532025`, while Stages 2–5 remain unimplemented. Fresh remote refs are ContexGin main `683f9007db686e710ed9a5410468fe33df1c5382`, #43 head `8b7f991d59471ad013a4a1579cd4b9900d1d213e`, and Centaur main `f388357c42d1f6f2815503911764f9313a6e598e`; these newer refs do not change the compiler revision actually pinned by Mitzo. Fresh GitHub metadata confirms ContexGin #43 is merged; Mitzo still needs Stage 2 to pin and validate that reviewed compiler. Do not change compiler pins under K1 without those delivery gates.

Current production stack lock identifies runtime `release-36731bd-bf59b381-20260924`, image digest `sha256:02bc7dcac0e1d76b5e019fbc7bbc0ab6684b86eaf71ccc33e087e750340749b4`, MGMT base `bf59b38188eb9cbfbceb3ddbf5d669fe212445d9`. It lacks the new dependency projection/target marker/seed compiler-recipe-schema attestation. A new isolated runtime baseline and Stage 2 context delivery evidence are required before production dynamic publication. Offline fixtures may supply explicit validated synthetic compatibility contracts; label them accordingly.

Artifact-backed creates currently skip legacy MGMT seed upload. K3 must integrate separate versioned knowledge delivery and receipts there; textual resolution of #520 conflicts is not sufficient. Stage 4 inspector evidence remains a separate prerequisite for truthful adopted-context provenance. K1 can complete its offline actual-component contract proof while those broader rollout prerequisites remain active.

## Prior PR disposition and K1 acceptance

#520 is a design input: port archive/filtering, manifest checks, exact runtime resolution, private snapshots, preparation and integrity tests into current lifecycle APIs; replace its evolving-payload stack-lock equality. #300 is a design input: port atomic manifest/provenance/publication checks; repair incomplete builder extraction/settings. Its personal-main acquisition and retry/directory locks move to K2 service-owned durable reconciliation. #213's hook fallback overlaps host rebuild integration; examine and reconcile at closeout. This ADR does not merge or close any PR.

K1 requires a failing-first integration test that runs both real publisher and builder, publishes A and knowledge-only B, and makes the real consumer accept both under an unchanged compatible runtime/image lock. Regression tests must cover missing settings/helper, integrity tampering and mode/path/schema/dependency mismatch, preserving the prior promoted version. Record exact tested commits, commands, green repository checks and remaining rollout dependencies in Telos. Tests with real model calls require exact supported Luna model/account announcement; K1 offline tests require none.

The checked-in cross-repository acceptance test lives in [MGMT #318](https://github.com/dimakis/mgmt/pull/318), `tests/test_openshell_publication_contract.py`. MGMT's required `knowledge-publication` CI job checks out one exact Mitzo builder/consumer commit and invokes Mitzo's checked-in `server/__tests__/mgmt-knowledge-publisher-integration.test.ts` entrypoint with `MITZO_KNOWLEDGE_PUBLISHER_REPO` set to the MGMT checkout. That entrypoint runs the actual publisher, actual manifest generator, all pinned builder scripts, production verifier and runtime admission through MGMT's owned pytest fixture. It requires a successful subprocess exit, at least one JUnit test case, and zero skipped tests, errors or failures. Ordinary public Mitzo CI skips this entrypoint only when the private publisher checkout selector is unset; an empty, missing or invalid explicitly selected checkout fails. Set `PYTHON` to the actual provisioned Python executable (the default is `python`); the paired fixture's dependencies must be installed in that environment. No private MGMT implementation or fixtures are copied into Mitzo. The fixtures publish A then knowledge-only B, keep the runtime stack lock unchanged, and verify failed publications preserve the promoted version. Repin this CI checkout whenever the paired Mitzo implementation changes. Mitzo's `openshell-knowledge-upload.test.ts` separately exercises ordinary and phased dynamic creation/upload with a fake CLI, verifying a source change during creation cannot alter the selected snapshot and failed creation cleans it up. No live sandbox or model call is needed for these contract tests.

### Actual paired acceptance evidence

The 30 September regression run at MGMT `65bf11312b5919082f17c3c2347849e9a7a3ad36` checked out exact Mitzo `5b392ee43a6378ce165e5e56218d740c217cea07`. The [required paired CI job](https://github.com/dimakis/mgmt/actions/runs/36751779038/job/110011957779) records the full checkout SHA, owned pytest **28 passed in 40.56s**, then the Mitzo entrypoint reporting **28 executed cases with zero skips, failures or errors**. This is historical regression evidence; every later implementation head needs a fresh successful paired run before merge.

The immutable [MGMT workflow](https://github.com/dimakis/mgmt/blob/65bf11312b5919082f17c3c2347849e9a7a3ad36/.github/workflows/ci.yml) provisions the actual publisher and exact consumer checkouts, primes the pinned isolated parser environments, and runs both entrypoints with offline execution selected. Its aggregate `CI` job requires `knowledge-publication` to succeed; skipped or cancelled publication cannot satisfy it. The [owned pytest fixture](https://github.com/dimakis/mgmt/blob/65bf11312b5919082f17c3c2347849e9a7a3ad36/tests/test_openshell_publication_contract.py) exercises actual generation, publication, builder extraction, production verification and runtime admission. It also tests parser contamination, Git metadata/dates/attributes/default XDG ignores, full versus shallow history, replacement refs, ignored manifest injection, missing inputs, draft source, compatibility drift and tampering while preserving the prior promotion.

Independent reviewers need read access to both exact checkouts and the authenticated CI result to verify this cross-repository proof. A public-only checkout with network disabled cannot inspect private publisher sources or hosted CI links; absence of those inputs is a review-evidence limitation, not successful execution of the paired test. Local manual review may provide both private checkouts and fetched CI evidence without copying private sources into this public repository.

## Ordinary Codex adoption implementation

The implementation adds `OpenShellRuntimeManager.adoptKnowledge` at the ordinary
Codex turn admission boundary. It selects through the existing publication
verifier, copies a private verified selection to a separate versioned sandbox
knowledge root, removes portable task Git from that view, verifies exact uploaded
file bytes and modes, and compiles through the reviewed ContexGin entrypoint.
Physical sandbox identity and ownership are checked before and after delivery.
The Codex adapter delivers the selected compiled context through the public
`turn/start.additionalContext` application-context field on the same provider
thread. Selection happens between completed turns; queued user messages remain
unchanged. This also works before the first turn, when the native thread has no
persisted rollout and cannot be resumed.

Native app-server launchers apply an inherited Landlock write boundary: task
files, private provider state and temporary files remain writable, while the
knowledge lane cannot be modified by an agent or its background descendants.
Actual runtime recipe attestation includes this boundary and both launchers.
Knowledge caches use content-addressed paths and reuse verified copies across
manager restarts. Reuse first verifies the complete view, including file modes.
A damaged selected cache is replaced from the verified publication at a safe
turn boundary under the physical sandbox ownership fence; cached compiled context
is discarded and the replacement is verified before compilation. Repair is limited
to that exact content-addressed directory, preserving task data and unrelated
versions. Metadata-only changes such as chmod cannot permanently strand admission.
Sandbox-local cleanup retains active and manually pinned views,
at least ten recent copies, and copies younger than thirty days; publisher
versions and checkpoint artifacts are outside that cleanup's authority.

The compiler pin is ContexGin `683f9007db686e710ed9a5410468fe33df1c5382`, which
reads tracked `AGENTS.md` once and uses it ahead of legacy `CLAUDE.md`. Runtime
staging builds this exact source with frozen dependencies and fingerprints the
installed dependency closure and context recipe. Target markers are observed
inside the built image and the canonical resolution-contract helper computes the
runtime projection. These are runtime release inputs, not invented seed hashes.

This is implemented consumer support, not production enrollment evidence. The
legacy deployed lock has no dynamic contract. A reviewed compatible image/lock,
a supervised MGMT publisher, and consumer selection at its current publication
are required before enabling it. Host, Responses, Claude and Symposium adoption
remain separate enrollment work. No task checkout, draft, checkpoint or old
worktree is rebased by knowledge publication.

## Configurable publication and admission

ContexGin owns generic source acquisition, signed GitHub webhook ingestion,
durable retry state and immutable portable snapshots. A webhook wakes source
reconciliation; it never authorizes an arbitrary event SHA. Reconciliation observes
the configured accepted remote ref. Startup recovery and a thirty-minute canonical
recovery interval cover missed events, while local queue retries avoid unnecessary
remote polling. GitHub retains accepted source history; the publisher retains
snapshot manifests and durable reconciliation state.

Mitzo owns format adapters, sandbox delivery and provider context adoption. Its
host-only `MITZO_KNOWLEDGE_STORE_CONFIG` selects one default store. The configured
publisher source may point to another Git URL and accepted ref. The first format
adapter is `mgmt-v1`: it requires the MGMT layout and a compatible released runtime.
Other formats and non-Git stores need additional adapters implementing the verified
immutable-selection contract. Configuring multiple entries does not merge stores
or provide per-chat selection; only the default store is enrolled currently.

Example host enrollment (paths and commits are placeholders):

```json
{
  "defaultStore": "shared",
  "stores": [
    {
      "id": "shared",
      "publisherUrl": "http://127.0.0.1:8643",
      "publisherConfig": "/absolute/contexgin-publication.json",
      "adapter": {
        "kind": "mgmt-v1",
        "release": "/absolute/clean-detached-mgmt-release",
        "releaseCommit": "0000000000000000000000000000000000000000",
        "python": "/absolute/adapter-venv/bin/python",
        "config": "/absolute/mgmt-adapter.json"
      }
    }
  ]
}
```

The publisher configuration is shared with the ContexGin service; its source `id`
must match the selected store. Its `root` names private publisher storage and its
`readTokenEnv` references the host bearer-token environment variable. Mitzo accepts
only the local HTTP publisher endpoint, checks the selected source configuration
identity and exact revision, and verifies the complete physical snapshot and hashes.
Credentials remain host-side and are excluded from publications and sandbox context.

### Deploy-time adapter migration

On 28 November 2026 the enrolled builder under `~/tools/mitzo-releases` was found
deleted. Who deleted it is unproven, and publication had been blocked since 20
November, about eight days. `scripts/deploy.sh` now runs
`scripts/migrate-knowledge-adapter.mjs` immediately before restarting the server.
The script reads the enrollment from the release `.env` and works as follows:

1. It copies the pinned `builderCommit` into a private bare repository,
   `~/.mitzo/private/knowledge/knowledge-builder-<sha12>.git`. It takes the commit
   from the current builder, or fetches it from `builderSourceUrl` if that builder
   is gone.
2. It prepares a clean detached MGMT adapter release at the accepted commit in
   `infra/knowledge-adapter-release.json`, with `uv sync --frozen --no-dev`.
3. It runs that release's adapter `--once` against a temporary private state
   root. It never writes the live adapter state or the published store.
4. Only when the candidate is current does it write `mitzoRepo`,
   `builderSourceUrl` and the release pin. It replaces `adapter.json` and
   `knowledge-store.json` atomically after timestamped `.bak-*` copies.

The script is idempotent, and the old builder directory is left in place. Any
failure leaves the configuration unchanged and the deploy continues with a
warning, because the current adapter keeps serving and Mitzo serves the last
verified bundle. Only a started swap that cannot be restored stops the deploy;
in that case, restore both files from their newest `.bak-*` copies. Each run
appends one line, with a stage and a bounded reason, to
`logs/deploy-checks.jsonl`. To repin later, change the pinned MGMT commit
through a reviewed PR.

The migration only moves enrollment forward, so it never undoes an operator's
deliberate change:

- It migrates the builder only while `builderSourceUrl` is absent, which is the
  pre-migration layout. A builder it manages is still re-checked on every deploy.
- It repins the release only when the enrolled `releaseCommit` is an ancestor
  of the repository pin.
- A newer or unrelated operator pin, or an operator's own builder, is left
  unchanged and logged as `preserved`.

Because the pin is reviewed in this repository, the migration does not use the
`--allow-knowledge-enrollment-change` opt-out. That flag guards the choice of
store, not the adapter release pinned here.

The MGMT adapter configuration names private `root`, identical `sourceUrl`, pinned
`mitzoRepo` and `builderCommit`. Its state directory must already exist, belong to
the service user, have private permissions and stay outside all source/release
checkouts. Provision the adapter's Python dependencies ahead of time. The release
must be a clean detached checkout at `releaseCommit`; no moving application branch
or agent-supplied program is executed. Mitzo calls the adapter with
`--once --published-revision <verified-source-sha>` and requires an exact matching
receipt before selecting its immutable bundle. The adapter must preserve the
publisher's Markdown path policy; the existing runtime verifier independently
checks bundle bytes, modes, generated indexes and compatibility. The bridge returns
the exact verified baseline digest, and admission requires the frozen upload's
baseline to match it. Replacing a bundle with another self-consistent bundle after
path-policy verification therefore blocks delivery.

New ordinary OpenShell Codex sandboxes reconcile before seed selection. For an
explicit initial command whose sandbox is created by that same admission, the
manager pins this verified immutable publication to the exact command,
conversation, physical sandbox, account/store and runtime configuration. Its first
turn consumes that selection once rather than running a second publisher/adapter
pass. A publication accepted after this command's selection is available to the
next command; it does not silently replace the initial command's pinned revision.
Host baseline/source verification, physical ownership, runtime attestation and
remote knowledge integrity remain mandatory before delivery. The receipt is
private in-memory metadata and is not an adoption ACK or a cross-session cache.

Existing enrolled chats and subsequent commands reconcile before each safe turn,
wait for conversion of the selected accepted revision, and deliver it through a
separate protected knowledge root. A mismatch, another ensure call, reattach,
recovery, creation conflict, external seed, or missing initial command identity
cannot reuse creation's selection. Consumption precedes awaits, so failed and
cancelled first attempts also reconcile afresh on retry. A warmup without a user
command cannot preselect knowledge for a future claim; that claim needs its own
fresh selection. `knowledge.reuse_initial_selection` identifies the short reuse
step without carrying private paths, prompts or credentials.
Mitzo verifies actual runtime/compiler/recipe identities and sends compiled context
on the existing native provider thread. An in-progress turn remains on its earlier
selection. If reconciliation fails, the host serves the last verified bundle and
marks it stale (see [Availability when publication fails](#availability-when-publication-fails)).
A compatibility failure, or having no retained verified bundle, still blocks
admission. Stale knowledge is never accepted silently. The configuration is
optional: unenrolled hosts retain their existing seed behavior.

Retained-sandbox turns verify the selected host publication and the sandbox's
protected runtime and complete knowledge view on every admission. A valid remote
view requires no new host upload snapshot. When upload or repair is required,
Mitzo freezes and verifies the selected source, then requires the frozen baseline
bytes to match those captured before remote checks. A changed publication blocks
that admission instead of substituting another revision across the checks.

SQLite adoption receipts are account-scoped and bind the conversation, command
attempt, provider thread and acknowledged turn to the exact source, payload,
manifest, delivered-context hash, sandbox identity, knowledge path and runtime
compiler/recipe identities. A selection or uploaded folder is insufficient to
record adoption. `runtimeContractImageDigest` identifies the configured compatibility
contract's image, not the actual image of a retained sandbox. The physical `sandboxId`
and independently attested protected compiler, recipe and runtime inputs establish
the runtime evidence; the observed control-plane schema does not expose the actual
image digest. The provider's successful `turn/start` acknowledgement records the
receipt, which survives a Mitzo restart. Acknowledgement proves delivery through the
provider interface; it does not prove every fact influenced the model's answer.

Ordinary OpenShell Codex, opt-in Local Mac Codex and opt-in Local Mac Claude SDK
are implemented enrollment scopes; see [Coverage by route](#coverage-by-route).
Gemini (Responses) and OpenShell Claude still require their own delivery paths, and compatible
production runtime release plus supervised publisher/adapter configuration remain
activation prerequisites. Task Git roots, dirty worktrees, old branches and
checkpoint artifacts are preserved; their age cannot prevent enrolled chats from
reading the separately delivered accepted knowledge.

The commit flow is: edit and commit in the owning store, push and obtain required
review/acceptance on its configured remote ref, wake ContexGin via a signed webhook,
publish the observed accepted revision, then select and deliver that publication at
the next supported admission boundary. Local drafts and feature-branch commits do
not become shared accepted knowledge automatically. A missed webhook is recovered
by admission reconciliation or periodic publisher recovery.

## Preserve enrollment during deployment

`scripts/deploy.sh` checks persisted knowledge enrollment before builds, preflight or
service changes. It reads the installed `com.mitzo.server` LaunchAgent's
`WorkingDirectory/.env` and compares it with the candidate `.env` and candidate
plist. The installed launcher must invoke one absolute `scripts/start.sh` directly,
with its script root matching the plist's physical `WorkingDirectory`; an explicit
`Program` must name that same launcher. Shell/node wrappers, extra launcher
arguments and disagreeing directories fail safely. Candidate template paths are
checked against the candidate release directory. A missing active `.env` is an
empty environment, matching dotenv startup; other read errors still block.
For the supported default dotenv loader, plist environment variables override
dotenv values, matching daemon startup. Persisted dotenv path, encoding, precedence and vault-loading overrides
(`DOTENV_CONFIG_PATH`, `DOTENV_CONFIG_ENCODING`, `DOTENV_CONFIG_OVERRIDE`,
`DOTENV_CONFIG_DOTENV_KEY`, `DOTENV_KEY`) are rejected with a fixed diagnostic rather than
guessing their effective enrollment; this check does not change those settings. Harmless `DOTENV_CONFIG_QUIET` and
`DOTENV_CONFIG_DEBUG` logging preferences remain valid. A deployment-shell credential does not count as a credential available
to the future daemon.

An enrolled deployment must preserve the physical knowledge-config path and its
parsed configuration. The selected publisher's `readTokenEnv` must be populated
in candidate dotenv or plist settings; token rotation is allowed and values are
never compared or printed. An absent installed plist is treated as a first
deployment. Hosts already without enrollment remain valid. Malformed or unreadable
active metadata blocks deployment with a fixed diagnostic, including when an
operator requests an enrollment change. The guard uses Node, dotenv and Python 3's
standard-library plist parser; it makes no network or provider calls.

For an intentional disable or store/config change, review the candidate settings
and run `npm run deploy -- --allow-knowledge-enrollment-change`. This explicit
opt-out permits that configuration transition; it does not bypass credential
presence checks for a still-enrolled candidate or runtime preflight. The deployment script accepts only that option; arguments that redirect active
or candidate metadata are rejected before checks, builds or host actions. The
option is per invocation and is not saved as a default.

Local Mac knowledge is on by default for an enrolled store, and
`MITZO_LOCAL_KNOWLEDGE_ENABLED=0` opts out. Each release declares this in
`infra/knowledge-enrollment-defaults.json`. A running release without that file
predates default-on and served Local Mac knowledge only for `=1`. The guard
therefore reads an unset key on that side as off. The first default-on deploy
over such a release is then reported as an enrollment change and needs
`--allow-knowledge-enrollment-change` once. Before acknowledging it, check that
publication is current: a host that has never recorded a verified bundle refuses
Local Mac turns until publication succeeds.

Keep enrollment configuration and credentials in private host configuration and
copy the canonical active settings when staging subsequent releases. This guard
compares installed settings currently on disk, not a historical snapshot of the
running process. It cannot recover earlier bytes if a shared config or `.env` was
already edited in place, or infer enrollment from a running service whose plist
has been removed. Preserve those files and use the supported deployment path;
manual plist replacement/restart does not run this guard. Deployment diagnostics
report only a fixed state/code, with no paths, configuration values or credentials.

## Approval status identity provisioning

The status writer requires a dedicated GitHub App installed on this repository, with commit-status write, pull-request read and issue read permissions. Set `CENTAUR_STATUS_APP_ID` as a repository variable. Put `CENTAUR_STATUS_APP_PRIVATE_KEY` **only** in the `centaur-status-writer` environment. Restrict that environment's deployment branches to the default branch (`main`); do not allow pull-request refs or feature branches. Do not duplicate the key in repository or organization secrets. Bind the required `Centaur final LGTM` status to this dedicated App's actual numeric application ID, never the GitHub Actions App or any source. Verify these settings and a real status before claiming enforcement. Until provisioned, the workflow fails closed and the guarded CLI remains the manual gate.

The default-branch writer rechecks review comments and manual dispatches. A credential-free `Centaur review event` workflow handles review submissions, edits and dismissals, and PR opens, pushes and reopens targeting `main` (stacked PRs do not wake it); its completion wakes the trusted writer through `workflow_run`. The writer does not use `pull_request_target`: GitHub's default Actions policy, enforced on 2 December 2026, blocks it in public repositories. The signal executes no PR code and provides no approval evidence; the writer reads canonical current PRs and reviews through the API. Both workflows must be accepted on the default branch before this bridge operates. Scheduled reconciliation remains a fallback with no timing guarantee. All triggers share one non-cancelling repository queue to prevent overlapping verdict writes. This has eventual review freshness; it does not claim an atomic lock between a new review and GitHub's merge operation.

## Home Assistant knowledge spoke

`home_assistant/CONSTITUTION.md` and `home_assistant/context/**/*.md` are explicit
portable sources. mgmt owns hardware knowledge, including a host-prepared compact
Markdown inventory with registry observation times and full-device coverage.
OpenShell searches those files in its selected published knowledge root. No host
checkout access or new inventory tool is required.

The producer and consumer continue to exclude `home_assistant/private/`, raw JSON
registries, Python clients/scripts, host credentials, hidden configuration and
non-allowlisted assets even if tracked. Generated Markdown enters delivery only
after normal mgmt acceptance; a host refresh alone cannot mutate a publication.
Reviewed builder and adapter pins must be selected through existing host enrollment
before claiming availability or adoption. This change does not update production
configuration or enroll additional runtimes.

## Local Mac Codex memory refresh

Local Mac routes (Claude SDK, Codex and Symposium seats on those engines) use the
host-selected knowledge store **by default** whenever one is enrolled
(`MITZO_KNOWLEDGE_STORE_CONFIG`). `MITZO_LOCAL_KNOWLEDGE_ENABLED=0` opts out.
`=1` additionally makes a missing store a startup error. The deploy-time
enrollment check treats unset and `1` as equivalent. It is independent of OpenShell enablement
and reuses the same store owner when both are enabled. No credential source,
publisher or compiler is introduced. Each turn reconciles once, verifies the
selected baseline, and supplies the current shared MGMT entrypoint through
native application context. The selected agent profile keeps its own recorded
context revision; this does not recompile or silently replace its recipe.

`ReadKnowledge` with `action: published` lists that turn's accepted memory files;
optional `query` filters document names and `path` reads an exact published
document. Reads reuse the selected view without another Git fetch, publisher
reconciliation or credential lookup. Bytes and modes are verified at delivery.
This path includes accepted learning-layer notes independently of the Library's
curated editing scopes; it does not expand those scopes or allow published writes.

The `published_knowledge_adopted` conversation event records the source, baseline,
context hash, command, provider thread and turn only after the native provider
acknowledges the delivered context. Task branches, dirty files and provider
history remain intact. Failed selection cannot fall back to a previous turn's
view. Other host provider adapters retain their existing context-delivery
contracts; this enrollment adds Local Mac Codex delivery specifically.

Activation requires reviewed accepted releases and explicit host enrollment.
It does not restart or deploy any service.

Integration source note, 12 November 2026: memory PR #1169 now builds on the
session-learning foundation in #1327. `CaptureMemoryCandidate` is the single
controller capture interface; the older `RecordMemoryCandidate` path and its
duplicate guidance are removed. Local Mac published context retains the current
per-turn learning guidance and acknowledges the exact combined context. Off
suppresses that guidance and controller capture while accepted-memory reads remain
available. MGMT raw-collector policy integration and end-to-end Off enforcement
remain unfinished; see [the foundation contract](../features/session-learning.md).
This source integration is not enrollment, activation or a recall/adoption test.

## Availability when publication fails

Dimitri approved this policy on 28 November 2026 (option C). It applies to every route that uses the host store:

| Situation                                                                                   | Served                                                      | Visible to                                                                                            |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Fresh reconciliation verifies                                                               | Newest bundle (`freshness.status: current`)                 | —                                                                                                     |
| Reconciliation fails; a bundle was verified before                                          | That bundle, re-verified completely first (`status: stale`) | Agent context notice (age, failing-for, bounded reason), `ReadKnowledge` `freshness`, prewarm warning |
| Reconciliation fails; no bundle ever verified, or the retained bundle fails re-verification | Nothing: admission fails with the original cause            | Existing failure path, plus a `knowledge_retained_bundle_rejected` warning                            |
| Caller cancelled                                                                            | Nothing                                                     | —                                                                                                     |

How it works:

- After each successful fresh reconciliation, Mitzo records `{sourceCommit, seed, baselineSha256, verifiedAt}` and the adapter enrollment (builder commit, source URL, policy mode) in `$MITZO_CODEX_PRIVATE_DIR/knowledge/<store>-last-verified.json`. The file is private (0600), outside every workspace, and survives restarts.
- Prewarm skips the freshness barrier. Its failures mark freshness stale, but its successes never clear a failure or advance `verifiedAt`.
- A record built under a different enrollment is never reused. The bundle's `publication.json` receipt must also match.
- A retained seed must stay inside the adapter's private `publications/` directory.
- Before reuse, the bundle's baseline digest, starting commit and every file's hash and mode are re-checked, and no extra files are allowed. OpenShell then applies its usual host and runtime verification.
- Staleness notices and `ReadKnowledge` `freshness` use bounded categories: `builder_unavailable`, `conversion_failed`, `publisher_unavailable`, `publication_unverified` or `unexpected_failure`. The prewarm warning logs the finer stage `reason` listed below. Paths and messages are never included.
- The failure start is held in memory, so after a restart the age reflects failures since that restart.
- Rapid changes converge. Fresh reconciliations run one at a time (one shared refresh plus at most one queued follow-up), so each completes in start order and changes freshness, the failure age and the retained record; no turn can be served an older commit as current. Prewarm runs beside them without the freshness barrier. A prewarm failure marks freshness stale only if no reconciliation that started after it has already applied, and it never outranks a reconciliation's success, even one that started before it.

## Coverage by route

Knowledge reaches a chat through the host publication, never through its
workspace being an MGMT checkout. Ordinary-tasks chats and Symposium specialists
use the route of their selected engine. The table below gives each route's
contract. The [coverage matrix](evidence/knowledge-route-coverage.md) records
which routes are proven in production, which are unproven, and which are
unsupported.

Each Local Codex turn emits one `local_codex.knowledge_selection` span and log
line: `outcome` (`success`, `unavailable`, `skipped` or `cancelled`), a bounded
`reason`, the route, session and command IDs, a short source commit and
`freshness`. A turn without knowledge records why (`store_not_enrolled` or
`adviser_scope`), so a missing-knowledge report can be confirmed from traces.

| Route                                        | Published root per turn                                                       | `ReadKnowledge` published | Capture path                                                                                             |
| -------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------- |
| Local Mac Claude SDK (Personal, Vertex, API) | Default when a store is enrolled (`MITZO_LOCAL_KNOWLEDGE_ENABLED=0` opts out) | Same setting              | `CaptureMemoryCandidate`, `SaveKnowledgeDraft`; native auto-memory disabled for every Mitzo Claude query |
| Local Mac Codex (including enMaaS)           | Default when a store is enrolled (`MITZO_LOCAL_KNOWLEDGE_ENABLED=0` opts out) | Same setting              | `CaptureMemoryCandidate`, `SaveKnowledgeDraft`                                                           |
| OpenShell Codex                              | Enrolled store, sandbox knowledge root                                        | Reads files in that root  | `CaptureMemoryCandidate`, `SaveKnowledgeDraft`                                                           |
| Gemini (Responses)                           | None                                                                          | Reports unavailable       | `CaptureMemoryCandidate`, `SaveKnowledgeDraft`                                                           |
| OpenShell Claude                             | Unsupported route                                                             | —                         | —                                                                                                        |
| Terminal adviser features                    | Excluded by design (reviewed context only)                                    | —                         | —                                                                                                        |

Every Claude SDK query Mitzo starts (owned chats, legacy chats, Symposium seats
and adviser runs) disables the CLI's native auto-memory and auto-dream. That
store is keyed by account and checkout, so learning written there could not reach
other accounts, engines or Symposium seats.

When a fresh publication cannot be verified, enrolled routes serve the last
verified bundle with a staleness notice, and refuse only when none was ever
verified (see above). Unverified content is never served.
`knowledgePublicationFailure` classifies a failure by the stage it escaped, and
the prewarm warning logs that bounded `reason`, so a permanently failing
publisher is distinguishable from a transient one:

| Reason                         | Stage                                                         |
| ------------------------------ | ------------------------------------------------------------- |
| `publisher_unreachable`        | The publisher request did not complete                        |
| `publisher_status`             | The publisher answered with a non-success HTTP `status`       |
| `publisher_stream_failed`      | The response body failed while streaming                      |
| `publisher_response_invalid`   | Missing, oversized or malformed selection response            |
| `publication_rejected`         | The published files failed verification                       |
| `publication_file_unavailable` | A published file could not be read during verification        |
| `adapter_failed`               | Conversion failed, or its bundle differs from the publication |
| `aborted`                      | The caller cancelled                                          |
| `unexpected_failure`           | Any error not raised at a known stage                         |

When the original cause carries a system code, the warning also logs it as
`errorCode` (for example `ECONNREFUSED`, `ENOENT`, an undici `UND_ERR_*` code or
`TIMEOUT`). Only that allowlisted code shape is kept; messages, paths and
addresses never are.

Diagnose a persistent reason promptly: while it lasts, every enrolled route
serves an ageing bundle.

## Preparing conversions before chat sends

When a host enrolls an OpenShell knowledge store, Mitzo observes its publisher's
existing snapshot at startup and every thirty seconds. It verifies that snapshot
and prepares the pinned format conversion without creating a sandbox or a model
turn. Warmup does not select knowledge for any future command. Each explicit
command still runs the publisher freshness reconciliation and all source policy,
runtime compatibility, ownership and delivery checks. Failed warmups are retried;
a send falls back only to the last verified bundle, visibly marked stale, as
described above.

The MGMT adapter can reuse a matching conversion from private adapter state after
checking its pinned clean release, configuration, exact source/builder identities,
physical publication directory, receipt, baseline and complete file hashes/modes.
A cache hit avoids Python startup and another Git fetch. An invalid matching cache
blocks admission; a different accepted revision requires its own conversion.

Before a conversion, Mitzo runs the builder's own probe:
`git -C <mitzoRepo> cat-file -e <builderCommit>^{commit}`. A bare repository
containing that commit is a complete builder. Keep `mitzoRepo` outside release
directories that cleanup may delete. A missing builder or commit fails with
`builder_unavailable` and does not start Python. Any other adapter failure
reports `conversion_failed`. When the adapter's fixed
`publication failed: stage=<stage> exit_status=<n>` result is present, that
stage and exit status are reported as well. The prewarm warning logs these as
`adapterReason`, `adapterStage` and `adapterExitStatus`. Adapter output, paths
and other error text are never logged. A cached conversion does not need the
builder, so losing it stays latent until a new accepted revision arrives.

Legacy HTTP sends acknowledge retention as soon as their exact user-message event
is durable, independently of runtime readiness. The stable `retained: true` receipt
means the prompt was saved, not that execution was admitted. Retries keep the same
command and session identities and do not start another dispatch. Preparation
continues through the existing admission gates; failures are durable chat events.
A retained preparation interrupted by server restart becomes an explicit failure
instead of silently disappearing or automatically replaying external effects.
Native commands and guarded runtime command routes retain their own receipt rules.

The existing chat status banner shows “Preparing response…” after retained
acceptance and clears for response output or terminal/error events. No layout,
controls, tokens or approved settings designs change. `knowledge.initial_reconcile`,
`knowledge.verify_host` and `knowledge.freeze_upload` spans now include initial
seed preparation; existing turn acknowledgement and first-output spans continue
to distinguish preparation overhead from model response latency.

## Source-owned portable directory policy

The host can enroll the fixed accepted MGMT file
`knowledge-publication-policy.json` with required private roots `career`,
`direct_reports` and `okrs/private_eng_excellence`. Keep fixed hub guidance and
memory selections in host configuration, and remove legacy per-spoke optional
paths when migrating them to source declarations. Source policy cannot change
publisher/source identity, accepted ref, adapter code, credentials or execution.

The ContexGin publisher reads bounded JSON directly from the selected Git blob.
The pinned host builder selects only permitted Markdown from the same immutable
tree and includes that policy receipt in the baseline payload digest. Mitzo
requires exact agreement between publisher and converter policy receipts and
exported file sets. The runtime seed verifier applies the same policy and its
mandatory private fences. Historical sources without a policy retain legacy
selection; an enrolled policy error fails closed before a new command dispatch.

Adding a declared spoke or Markdown directory changes source data, not the
runtime dependency/image/compiler/recipe contract. Removing declarations revokes
exports without deleting source files. MGMT CI checks classification using its
existing Git inventory and validates policy data with the pinned consumer parser.
Host configuration and adapter/builder release pins require one reviewed rollout;
subsequent accepted directory/content changes need no per-directory Mitzo update.

`scripts/lib/portable-spoke-policy.mjs` and its declaration are vendored unchanged
from ContexGin commit `a996c2d` (PR #54). The module SHA-256 is
`e2ceda6be3db42d9bd1fd6068239756c9bba00fc45b757db4acde9cba09371c3`.
Keep publisher, builder and verifier parsing aligned when changing this contract.

The initial enrollment is a coordinated publisher/consumer cutover. Prepare and
verify the new immutable publication and converter configuration before changing
active selections. Activate publisher policy and adapter/builder pins together:
a policy-aware manifest and a legacy converter (or the reverse) must not be
mixed. Retain previous configuration, selected publications and task data for
rollback. Subsequent accepted directory/content changes need no service restart.

The private MGMT adapter must set `portablePolicy: true` when the publisher enrolls
`spokePolicy`. Mitzo rejects disagreement at enrollment. The adapter controls
`MGMT_PORTABLE_POLICY=1`; its default `0` retains legacy selection even when a
policy file exists. Both immutable bundle identity and conversion caches bind
this mode, so changing enrollment cannot reuse an incompatible cached bundle.
