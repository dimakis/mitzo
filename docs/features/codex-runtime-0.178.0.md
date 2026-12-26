# Codex 0.178.0 upgrade (GPT-6.3 Astra)

Verified 23 December 2026 against the official public macOS ARM64 release and
`@openai/codex@0.178.0-darwin-arm64`. Both contain the executable with SHA-256
`0c74a23811249746933bfb63fa345d14486cd88f199701b600ea503466e27532`
(294,045,600 bytes, within the unchanged 384 MiB native-custody ceiling). The
release archive matches GitHub's published digest.

## Why 0.178.0

`gpt-6.3-astra` first appears in Codex's bundled catalog
(`codex-rs/models-manager/models.json`) at `rust-v0.178.0`. It is absent from
every stable tag from 0.171.0 through 0.177.0; its upstream
`minimal_client_version` is 0.177.0. 0.178.0 is therefore the first stable
release that ships the model. Later releases (0.179.0, 0.180.0) are not needed.

The offline `model/list` (empty isolated home, no login, no provider turns)
lists `gpt-6.3-astra` first and as the default, with reasoning levels low,
medium, high, xhigh, max, ultra and a new `persistent` level ("Keep working on
long-running tasks"). Mitzo already passes subscription catalogs and reasoning
levels through from `model/list` without an effort enum, so `persistent` is
selectable on accounts whose catalog advertises it. The reviewed API-key
enrollment catalog adds `gpt-6.3-astra` (Astra 6.3) with the same frontier
bound as 6.2 (up to `ultra`): `persistent` is a Codex-only level that has not
been reviewed for API-key accounts. Bundled support does not prove a
particular account's entitlement.

### EnMaaS and other custom API connections

`EnMaaS_Codex_v2` is a custom API connection. Its picker shows the model list
saved from the gateway's own catalog, not Codex's bundled catalog, and that
list is only updated by the account's **Refresh models** action (custom
connections are not refreshed automatically). Its saved list currently stops
at `gpt-6-astra`/`gpt-6.1-sol`. After deployment, refresh that account's models;
`gpt-6.3-astra` appears if the gateway lists it. The 0.178.0 runtime is what
gives that model its correct bundled metadata when a chat runs it; with the
0.171.0 runtime the slug was unknown to Codex.

## Protocol review (0.171.0 → 0.178.0)

Both executables generated their experimental TypeScript and JSON schemas from
empty homes and the outputs were diffed. Changes that touch Mitzo's calls:

| Surface                          | Change                                                                                                                                                     | Effect on Mitzo                                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `ApprovalsReviewer`              | Type unchanged. Documentation: eligible OpenAI sessions now default to `auto_review` (formerly `user`).                                                    | Native threads already send `approvalsReviewer: 'user'`; other threads use `approvalPolicy: never`. |
| `thread/turns/list`              | `data` is `ThreadListTurn` (a `Turn` plus nullable `metadata`); items are `ThreadListItem`, which equals `ThreadItem` unless the new `deferImages` is set. | Mitzo never sets `deferImages` and its parsers are not strict. No change.                           |
| `thread/items/list`              | `data` is `ThreadListEntry` (same fields as `ThreadItemEntry`, items as above).                                                                            | No change.                                                                                          |
| `thread/start`, `resume`, `fork` | Optional `useSearchMcp` and `daybreakProgramPropagationEnrolled`.                                                                                          | Omitted, so existing routing applies.                                                               |
| `Turn`                           | Adds nullable `clientTurnId`.                                                                                                                              | Not read.                                                                                           |

The reduced native permission fixture was regenerated
(`codex-native-permission-protocol-0.178.0.json`). Every retained declaration is
byte-identical except the `ApprovalsReviewer` documentation above. The
web-search contract was regenerated from the JSON schema: only its version
changed, and there is still no pre-execution search approval. The lifecycle
probe passed (`start=disabled resume=live:accepted fork=disabled:accepted`).
The metadata-only resume probe passed (6,295,105 bytes full history versus
2,605 metadata-only, zero provider turns). Subagent schema qualification
passed with identical fields. Upstream `arg0/src/lib.rs` still places helpers
in `CODEX_HOME/tmp/arg0-<os>`, so the kernel qualifier's location is unchanged.

Local kernel qualification failed at the first `command/exec` control with exit
71 (`sandbox-exec: sandbox_apply: Operation not permitted`), the same nested
Seatbelt restriction seen for 0.171.0. There is no successful local kernel
receipt; required macOS CI runs the actual permission qualifier against the
checksum-verified official artifact, and a failed check blocks landing.

## Continuity across the upgrade

The CLI version is part of every v2 Local Codex target identity.
`REVIEWED_V2_CLI_UPGRADES` in `server/host-codex-continuity.ts` now admits the
0.171.0 and 0.160.0 v2 identities on 0.178.0, extending the rule Dimitri
accepted for 0.171.0 (2026-11-26, PR #1420). Existing conversations, saved
preparations and retained effects stay continuable under their original
identity; account, host, executable custody, workspace, receipts and thread are
still verified independently. The v1 legacy bridge stays closed.

`REVIEWED_OPENSHELL_CODEX_CLI_UPGRADES` in `server/openshell-codex-version.ts`
admits 0.171.0 and 0.160.0 on 0.178.0. The OpenShell runtime image was never
rebuilt on 0.171.0: `infra/openshell/production-stack.lock.json` still pins the
0.160.0 image. Without the 0.160.0 entry, every OpenShell Codex chat would be
refused at `initialize` after deployment. Deployment renewal accepts a prior
release pinned at either version. As with 0.171.0, new OpenShell declarations
and labels say 0.178.0 while the sandbox app-server is 0.160.0 until the image
is rebuilt through the existing staging flow in
[the 0.171.0 notes](codex-runtime-0.171.0.md#rebuilding-the-openshell-image-on-01710).
That rebuild remains the outstanding follow-up.

## Host installation (operator)

The server refuses a host `codex` whose `--version` is not exactly
`codex-cli 0.178.0`. Package managers may install a newer release (npm's latest
is 0.180.0 on the verification date), so install 0.178.0 explicitly, for
example `npm install -g @openai/codex@0.178.0`, or extract
`codex-aarch64-apple-darwin.tar.gz` from the release. The Local Codex native
declaration (`MITZO_ORDINARY_LOCAL_CODEX_NATIVE_FILE`) must name the 0.178.0
executable and its SHA-256 above, and the companion
`codex-code-mode-host` from `codex-code-mode-host-aarch64-apple-darwin.tar.gz`
(archive digest `93b19063910f2e76f6171ff351e030eb80dfc34d7b46c54196e514c15ac23673`).
Native Mac execution is only enabled for the exact qualified artifact digest.

This source change installs no executable, rebuilds no image and activates no
release. Those steps keep their separate review and deployment authority.

Evidence: [retained no-inference metadata and diagnostics](../../implementation-evidence/codex-runtime-0.178.0.json),
[official release](https://github.com/openai/codex/releases/tag/rust-v0.178.0),
[permission contract](codex-native-permission-protocol.md).
