# Codex native web-search policy contract

Status: accepted contract spike for Telos outcome `11241b89c0aac3df`.

## Supported protocol

The ordinary OpenShell runtime is pinned by `docs/spikes/openshell-codex/runtime-codex-version` (currently `codex-cli 0.178.0`). On 23 December 2026 the current fixture was regenerated offline from the checksum-qualified official macOS ARM64 binary. The search approval and lifecycle fields below are unchanged from 0.171.0 and 0.160.0; the obsolete `currentTime/read` request remains absent. This qualifies the schema without claiming a deployed image upgrade. Host validation and the lifecycle probe read the same pin. The runtime builder automatically regenerates the stable `app-server-contract.json` fixture from the built image without networking.
The host launcher runs `codex --version` and refuses to start if the executable
does not match that exact reviewed version. The lifecycle probe performs the
same check before opening app-server stdio.
The checked-in contract fixture was reduced from the schema emitted by:

```sh
codex app-server generate-json-schema --experimental --out <temporary-directory>
```

The production OpenShell image installs from the shared version file. Both sandbox app-server
launchers read that same image-owned file and verify the exact version on every launch, so a retained sandbox
from an older image cannot cross this contract boundary silently.

## Finding

The app-server schema has approval requests for command execution, file
changes, permission escalation, tool input, and MCP elicitation. It has no
server request that asks the host to approve a native web search before it is
sent, and `item/permissions/requestApproval` carries no search query or URL.
The `webSearch` item is observable through `item/started` and `item/completed`,
which is too late to promise exact-query approval.

`thread/start`, `thread/resume`, and `thread/fork` each accept a `config`
override. Mitzo can therefore recompute and apply `web_search` at a quiescent
thread-generation boundary. It must not attempt to change that capability
inside an active turn.

## Data flow and trust boundary

With native search enabled, a model-generated query travels from the Codex
runtime to the configured model provider's hosted search service. It does not
pass through Mitzo's tool permission handler, native-tool audit path, or the
OpenShell network gateway. Repository text, instructions, and earlier
conversation content may influence that query.

Mitzo may record the consent request, decision, effective capability
transition, actor, mode, backend, policy revision, timestamps, outcome, and
error. It must not store raw search queries, URLs, or opaque provider result
payloads in the security audit.

## Product decision

Native search uses explicit conversation-scoped consent with exactly two
choices:

- Deny.
- Allow provider-hosted web access for this conversation.

There is no “allow once” option because the pinned protocol cannot enforce it.
Ask, Agent, and Auto conversations all begin unresolved and therefore run with
native search disabled; selecting Auto is not treated as web-access consent.
Authenticated chat clients read the current grant and revision through
`GET /api/chat/web-search-consent/:sessionId` and submit an explicit Allow or
Deny through `POST /api/chat/web-search-consent`. Updates are owner-bound,
revision-checked, accepted only between turns, and applied by reopening the
provider thread with freshly resolved lifecycle configuration.
The chat header's expanded settings contain **Web search permission**. The
control retries transient connection and server failures within its bounded
attachment window, and retries a failed load when the active turn finishes.
Persistent failures distinguish connection errors, rejected HTTP requests, and
invalid consent responses; **Refresh setting** remains available. These read
retries do not grant access or start a model turn.
If exact-query approval is required later, Mitzo must disable native search and
provide a brokered `WebSearch` tool/backend that it controls before dispatch.

## Approved access in owned Local Mac chats

Owned Local Mac Codex chats keep parent native search disabled and cannot reopen
that transport to change its conversation grant. They expose `RequestWebAccess`
both as a selected host tool and through integration discovery. Website reads use
the existing origin-scoped approval path. Search uses the existing exact-query
approval card, including its account/model-bound session grant when selected.

An approved search starts an ephemeral, search-only child thread on the original
verified account connection. It never reattaches the one-use bootstrap lease,
launches another account client, or changes the parent thread's consent. The
child has no dynamic tools, shell, inherited MCP servers or project documents.
The original runtime owner is rechecked around each request. Only the child's
completed search receipt and cited answer can satisfy the operation; its events
cannot complete the parent's active turn. Cancellation interrupts only the child
and cleanup unsubscribes it. Uncertain turn identity or failed cleanup closes the
connection rather than reusing an uncertain search owner.

The offline adapter and conversation regressions cover discovery, denial and
approval, cited search completion, parent isolation, cancellation and revocation.
These checks make no model calls. Live acceptance and production adoption remain
separate actions; this contract does not authorize staging or deployment.

## Reproducing the boundary check

`node docs/spikes/codex-web-search-policy/lifecycle-config-probe.mjs` performs a
no-model app-server probe against the shared pinned CLI version. It uses an
isolated temporary `CODEX_HOME` and starts a thread with search disabled. An
empty thread has no persisted rollout, so resume and fork are expected to reach
the provider-thread lookup and return `no rollout found`; that proves the
requests and their config objects were deserialized, not that a searched turn
ran. Mitzo's fixture tests separately prove that the resolved configuration is
attached to all three lifecycle calls.

The fixture test fails if the recorded schema adds a search approval callback,
loses lifecycle configuration, or starts exposing query/URL data through the
generic permission callback. When upgrading Codex, regenerate and review the
schema, refresh the reduced fixture intentionally, and rerun the probe.

## Live provider acceptance

`live-acceptance.mjs` verifies the provider boundary with an explicitly selected
Luna model on an explicitly selected Codex account. It checks that a fresh
disabled thread emits no `webSearch` item, then reopens the provider process and
resumes with search allowed, and finally forks into a disabled thread. The
allowed case must emit a `webSearch` item; the disabled cases must not. It
verifies the configured account identity and provider model catalog before any
turn, refuses other models or CLI versions, and deletes its isolated login copy
and rollouts when finished. Provider queries and responses are not logged.

Run it with `MITZO_WEB_SEARCH_ACCOUNT_ID`, `MITZO_WEB_SEARCH_MODEL`,
`MITZO_WEB_SEARCH_CODEX_BIN`, `MITZO_WEB_SEARCH_ACCOUNTS_FILE`, and
`MITZO_WEB_SEARCH_ACKNOWLEDGE_CHARGE` set explicitly. The acknowledgement value
must be `<account-id>:<luna-model-id>`. State that exact account and model before
running it. On 2026-09-25, the matrix passed with `chatgpt-personal` and
`gpt-5.6-luna` on `codex-cli 0.153.4`.
