# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

For Symposium work, begin with [the current source guide](docs/features/symposium.md)
and Telos item `c0851ba23fcc5d04`. Historical checklists and phase hints are evidence,
not additional execution plans. Selected operating contracts remain applicable.

## UI design

Every user-facing UI change follows [the UI design contract](docs/design/ui-design-system.md) and `frontend/AGENTS.md`. Read them before implementation. This includes new features and existing mobile/web pages; shared tokens, component reuse and the UI verification checklist are required.

## Commands

```bash
npm run dev          # Backend + frontend concurrently (tsx watch)
npm run dev:server   # Backend only (with file watching)
npm run build:server # Compile server TS → dist/ (+ workspace packages)
npm run build        # Production build (frontend into frontend/dist)
npm run build:all    # Build server + frontend
npm start            # Run built server (node dist/index.js)
npm run deploy       # Build all + restart launchd service
npm run install:ios  # Build iOS app + install on a paired device over the network (needs frontend/.env.ios)

npm run lint         # ESLint (server + frontend + shared packages)
npm run lint:fix     # ESLint with auto-fix
npm run format       # Prettier (write)
npm run format:check # Prettier (check only)
npm test             # Vitest — full suite
```

Vitest (`tests/support/isolated-test-environment.ts`) and `npm run dev`, `dev:server` and `start:dev` (`scripts/run-isolated.mjs`) never inherit the caller's service environment. They drop `MITZO_*`, `TELOS_*`, `LOKI_*`, provider, telemetry and credential variables, and point `REPO_PATH` and `HOME` at per-run temporary directories. A test that needs such a variable sets its own fake. The only inherited exceptions are the test switches in `TEST_CONTROL_VARIABLES` (`scripts/lib/test-environment.mjs`), which production code never reads.

**Deployment:** Mitzo runs as a launchd service (`com.mitzo.server`). The server is compiled to JS via `tsc` (not live-transpiled). Run `npm run deploy` to build and restart. Logs in `logs/server-{stdout,stderr}.log`.

Pre-commit hooks (husky + lint-staged) run lint and format on staged files. Conventional commit messages enforced via commitlint. **Pre-commit hooks are not a substitute for CI** — they only check staged files of specific types. Always verify CI passes after pushing (see `.cursor/rules/ci-discipline.mdc`).

## Dev Build Testing

Canonical staging and its pipeline on the configured macOS host are stood down
as of 15 October 2026. Use offline tests, review and CI. Do not run staging checks,
enqueue post-merge work, deploy, recover, restart or recreate staging during
ordinary work. The retained staging procedures are historical; reactivation
requires a new explicit user request. Preserve ownership, operation and diagnostic
records. Any live testing needs a separately selected and authorized target.
Do not borrow production credentials/configuration or use production as an
automatic test fallback. Production deployment requires a separate explicit user
action. See [AGENTS.md](AGENTS.md#staging-stood-down-on-this-mac).

## Architecture

Web-based command center for Claude Code sessions via the Agent SDK. The repo uses an npm workspace with three internal packages and two main directories:

### Packages (`packages/`) — npm workspace

| Package           | Purpose                                                                                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@mitzo/protocol` | Core protocol types, Zod schemas (v2 WS messages, API schemas), tool summarization, event store definitions. Exports event-store module separately.              |
| `@mitzo/harness`  | Session registry, connection registry, permission handler, worktree guard, tool tiers, skill policy, auto-rename, notifications, logger                          |
| `@mitzo/client`   | Frontend state management: `MitzoConnection` (single multiplexed WS), Zustand store (`createMitzoStore`), v2 protocol parser, session switching, message reducer |

### Backend (`server/`) — Node.js + Express + TypeScript, run via `tsx`

**Core** — Event streaming, session lifecycle, SDK integration

- `index.ts` — Express app, mounts routes, HTTP server + WebSocket. Sends `client_id` on WS connect for session reattach. Runs stale worktree cleanup on startup.
- `app.ts` — Express app factory (extracted from index.ts for testability via supertest).
- `chat.ts` — Agent SDK integration: `startChat()` assembles prompts, creates streaming-input `AsyncQueue`, starts `query()`, wires message handler. `sendToChat()` and `interruptChat()` push follow-up messages. Session listing via `listSessions`/`getSessionMessages` SDK calls. `getMessages()` returns v2 `FinishedMessage[]` format for session restore.
- `query-loop.ts` — Core event translator: SDK events → v2 protocol. Maintains `openBlockCount` for deferred `message_end`. `forceFlushPendingMessage()` force-closes open blocks at turn boundaries and session end. Tracks snapshot state for iOS reattach recovery.
- `session-registry.ts` — `SessionRegistry` class: detach/reattach/rekey, TTL-based abort (10 min), `currentSnapshot` for reattach recovery, `findBySessionId` for reconnection.
- `permission-handler.ts` — Builds the `canUseTool` callback for SDK permission flow. Checks skill policy → worktree guard → `shouldAutoAllow()` before prompting. Falls back to WS-based prompting with ntfy/Pushover notifications.
- `async-queue.ts` — `AsyncQueue<T>` implementing `AsyncIterable<T>` for streaming-input. Supports `push()` for follow-up messages and `close()` for session teardown.

**Skills** — Slash-command system

- `skills.ts` — Skill registry: scoped discovery (bundled → user → repo), lazy metadata/body loading, deterministic precedence, collision tracking.
- `slash-commands.ts` — Slash-command parsing, prompt expansion, skill resolution from user input.
- `skill-policy.ts` — Shared executor tool ceiling. Prompt adapters currently refuse restricted skills until command lifetime and resume enforcement are qualified; see `docs/features/restricted-skills.md`.
- `native-commands.ts` — Built-in native commands (`/skills`) — TypeScript product behavior, not prompt-based.

**Task Board** — Multi-session orchestration

- `task-store.ts` — `TaskStore` class: SQLite persistence for tasks with tree queries, cascade status, DFS ordering, orphan detection. WAL mode + foreign keys.
- `task-tools.ts` — Pure handler functions for agent task tools (TaskSet, TaskComplete, TaskStatus, TaskBlock). Never throw — return error strings.
- `task-mcp-server.ts` — Stdio MCP server exposing task tools as `mcp__task-board__*`. Calls back to internal HTTP endpoints.
- `task-context.ts` — XML task context builder for system prompt injection. Includes current task, siblings, parent tree, and summaries (capped at 2000 chars).
- `task-orchestrator.ts` — `TaskOrchestrator`: event-driven state machine (idle/running/paused) with DFS sequential task assignment. Spec mode for human review of decompositions. Orphan detection reclaims tasks from dead sessions.

**Worktrees & Session Isolation**

- `worktree.ts` — Git worktree lifecycle: `createWorktree` (with optional dir/branch/prefix overrides), `createSessionWorktrees` (bulk creation for all repos), `removeWorktree`, `cleanupStaleWorktrees` (scans both `.claude/worktrees/` and `.cursor/worktrees/`), `listWorktrees`.
- `session-index.ts` — YAML session index at `<repo>/.claude/sessions/index.yaml`. Tracks active/closed sessions with repo worktree mappings.

**Observability**

- `logger.ts` — Pino structured logging: JSON output, `LOG_LEVEL` env filtering, pino-roll daily file rotation to `logs/`, OTel trace context mixin (trace_id/span_id), pino-pretty for dev. Lazy singleton init to avoid import-time side effects in tests. Loki integration when `LOKI_HOST` is set.
- `tracing.ts` — OpenTelemetry: BatchSpanProcessor with OTLP HTTP exporter to Jaeger. Opt-in when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
- `trace-context.ts` — Trace context utilities.
- `health-monitor.ts` — Service health monitoring (Yapper, ContexGin).

**Notifications**

- `notify.ts` — ntfy push notifications.
- `pushover.ts` — Pushover (Apple Watch) notifications.
- `apns.ts` — Apple Push Notification Service (iOS native).
- `notification-helpers.ts` — Shared notification formatting utilities.

**WebSocket & Transport**

- `ws-handler-v2.ts` — v2 WebSocket message dispatcher: hello handshake → session routing for send/stop/interrupt/permission_response/set_mode.
- `ws-transport.ts` — `SessionTransport` adapter wrapping WebSocket connections.
- `null-transport.ts` — Null transport for testing.
- `ws-schemas.ts` — Zod schemas for WebSocket message validation.

**Supporting**

- `tool-tiers.ts` — Tool risk classification (`safe`, `standard`, `elevated`, `unknown`). `shouldAutoAllow()` implements mode x tier matrix. `.mitzo.json` tier overrides via `applyTierOverrides()`.
- `tool-summary.ts` — Tool input summarization. **SDK field names**: `file_path` (not `path`), `content` (not `contents`), `pattern`/`path` for Glob (not `glob_pattern`/`target_directory`).
- `content-blocks.ts` — SDK content block parsing (text, tool_use, tool_result). Used by stream and session restore API.
- `permissions.ts` — Permission request/response registry with tier metadata.
- `event-store.ts` — Persistent event store for session message replay.
- `auto-rename.ts` — Automatic session renaming every N user prompts via LLM summarization.
- `hook-bridge.ts` — Bridges project-level hooks (`.claude/settings.json`) to Agent SDK sessions.
- `api-schemas.ts` — Zod schemas for HTTP request/response validation.
- `internal-token.ts` — Internal token generation for inter-process auth. Persisted to `~/.mitzo/internal-token` at startup so session hooks can authenticate with `POST /api/sessions`.
- `repo-config.ts` — `.mitzo.json` reader for quick actions, venv paths, tier overrides, and `repos` (secondary repo paths for multi-repo worktrees).
- `mcp-config.ts` — Loads MCP server configs from Cursor mcp.json.
- `inbox.ts` — Inbox integration endpoint.
- `auth.ts` — Passphrase login, JWT (HS256 via jose), cookie auth.
- `git-version.ts` — Local/remote commit comparison for update detection.
- `port-check.ts` — Prevents duplicate server instances.
- `constants.ts` — Server-wide constants (timeouts, buffer limits, defaults).
- `goal-client.ts` — ContexGin Goal Registry client.
- `progress-tracker.ts` — Progress tracking utilities.
- `prompt-compare.ts` — Prompt comparison utilities.
- `workflow-templates.ts` — Workflow templates.
- `workload-store.ts` — Workload persistence.
- `session-overview.ts` — Session overview API.
- `signal-processor.ts` — Signal processing utilities.

### Frontend (`frontend/`) — React 19 + Vite + TypeScript

**Types** — `types/` directory

- `types/chat.ts` — v2 types: `StreamingBlock`, `StreamingMessage`, `FinishedBlock`, `FinishedMessage`, `BlockType`, `RawToolInput`, `PermissionRequest`, `ToolTier`, `Session`, `ImageAttachment`.
- `types/ws-messages.ts` — Typed WebSocket message unions (client → server, server → client).
- `types/task.ts` — Task model types (`Task`, `TaskStatus`, `LoopStatus`, `SessionPolicy`).

**Hooks** — `hooks/` directory

- `useChatMessages` — useReducer for v2 protocol: MESSAGE_START/BLOCK_START/BLOCK_DELTA/BLOCK_END/TOOL_RESULT/MESSAGE_END/SESSION_END/MESSAGE_SNAPSHOT/RESTORE
- `useTaskBoard` — task CRUD + loop control + WS subscriptions
- `useVoice` — STT (push-to-talk) + manual TTS (voice selection, sequential chunk playback)
- `useFileNavigation` / `useFileEditor` — file browser and editing
- `useSessionOverview` — session metadata and statistics
- `useServiceHealth` — health status for Yapper, ContexGin
- `useCalendarData`, `useTodoData`, `useSessionList`, `useSessionSearch`, `useAttentionFeed`, `useProgress`, `useDocumentReader`, `useDraft`, `useTabBadges`, `useTheme`, `useLongPress`, `useMediaQuery`, `useQueuedMessages`, `useCopyFeedback`

**Lib** — `lib/` directory

- `groupMessages` — tool block grouping with configurable threshold
- `tts.ts` — Text chunking at sentence boundaries, WAV synthesis via Yapper API, singleton AudioContext playback
- `api-fetch`, `audio`, `biometric`, `capacitor`, `clipboard`, `constants`, `event-bus-singleton`, `extractText`, `file-paths`, `formatTime`, `formatTokens`, `haptics`, `inbox-utils`, `keyboard`, `model-preference`, `paste-images`, `push`, `rename-session`, `resizeImage`, `splash`, `swipe-reveal`, `todo-utils`, `tracing`, `truncate`, `watch-auth`, `yapper-ws`

**Pages** — 10 pages

- `Login`, `SessionList`, `ChatView` (renders `current` inline + `messages[]` grouped), `DesktopChatView`, `FileViewer`, `InboxView`, `CalendarView`, `TodoView`, `TodoDetailView`, `TaskBoard`

**Components**

- **Message rendering:** `MessageBubble` (UserBubble/TextBubble), `ThinkingBlock`, `ToolPill`, `ToolGroup`, `PermissionBanner`
- **Input:** `ChatInput`, `SlashPicker`, `MicButton`
- **Task board:** `TaskNode`, `TaskCreateForm`, `LoopControls`, `TaskSidebar`, `TaskBoardSection`
- **Navigation:** `DesktopNav`, `DesktopShell`, `MobileShell`, `TabBar`, `PageHeader`
- **Session management:** `ActiveSessionsList`, `SessionPanel`, `SessionOverview`, `SessionSearchBar`
- **File browser:** `FileBrowserPanel`
- **Context:** `ContextBlock`, `ContextPanel`, `ContextPicker`, `BootContextPill`
- **Voice:** `VoiceSettings`, `ReadAloudButton`
- **Utilities:** `ErrorBoundary`, `MitzoLogo`, `EmptyState`, `CopyButton`, `ScrollFab`, `StatusBar`, `TokenBar`, `ServiceStatus`, `ProgressWidget`, `CollapsibleSection`
- **Content cards:** `BriefingCard`, `EventCard`, `MarkdownPreviewCard`, `SubagentCard`, `TodoCard`
- **Sections:** `AttentionFeed`, `InboxSection`, `TelosSection`, `CommandCenter`, `SprintBar`
- **Forms:** `WorkflowCreateForm`

Auth via `ProtectedRoute` wrapper. Vite dev server proxies `/api` and `/ws` to backend.

**v2 protocol — key reducer behaviors:**

- `MESSAGE_START` finalizes any orphaned `current` into `messages[]` before creating new streaming message (prevents multi-turn loss).
- `SESSION_END` force-finalizes `current` if non-null (prevents message loss when server ordering is off).
- `RESTORE` validates message shape — filters out pre-v2 stale localStorage caches.
- `groupBlocks()` guards against undefined/non-array input.

**Session resilience (v2 protocol):**

- Single multiplexed WebSocket via `ConnectionRegistry` — replaces the old per-session ws-pool.
- WebSocket disconnect detaches (not aborts) the session via `SessionRegistry`.
- New WebSocket can reattach to a detached session using the `client_id` sent on connect.
- Detached sessions enter a two-phase closeout: graceful closeout (agent asked to commit and summarize), then hard abort after timeout.
- `@mitzo/client` store (`MitzoConnection`) handles reconnection, session switching, and v2 event parsing.
- All events tagged with `sessionId` for client-side demuxing.

**Repo configuration (`.mitzo.json`):**

- On startup, `repo-config.ts` reads `${REPO_PATH}/.mitzo.json` for quick actions, venv paths, repos, and tier overrides.
- `repos` — secondary repo paths for multi-repo worktrees. Key = display name, value = absolute path. Validated at load (must exist and be a git repo).
- Quick actions appear on the home screen grid. Without config, only Chat and Files are shown.
- Venv paths are relative to `REPO_PATH`, resolved and prepended to `PATH` for Agent SDK sessions.
- `GET /api/config` serves resolved quick actions (with absolute `cwd` paths) to the frontend.

**Session isolation (worktrees):**

- Every Mitzo session gets isolated git worktrees — one per configured repo, all sharing a session ID.
- Worktree path: `<repo>/.claude/worktrees/<session-id>/`, branch: `session/<session-id>`.
- `WORKTREE_ENABLED` env var is the ceiling — if `false`, worktrees are disabled entirely.
- **Multi-repo:** `.mitzo.json` `repos` field lists secondary repos. All get worktrees at session start via `createSessionWorktrees()`.
- **Enforcement:** `checkWorktreePolicy()` in `canUseTool` inspects Write/Edit/Bash tool inputs and denies out-of-worktree paths with a redirect message. The agent self-corrects. Read operations unrestricted.
- **System prompt:** `buildWorktreeSystemPrompt()` lists ALL repo paths (including primary) so the agent has a lookup table for multi-repo navigation.
- **Env vars:** `MITZO_SESSION_ID` + `MITZO_REPO_<NAME>` for every repo (including primary).
- **External hooks:** `POST /api/sessions` (internal-token auth) creates worktrees for all repos. Cursor/Claude Code sessionStart hooks call this endpoint. Token persisted to `~/.mitzo/internal-token`. This endpoint is registration-only: any supplied `initialPrompt` returns `409 missing_runtime_selection` before allocation. New model work must use an explicitly selected ordinary chat or Telos workflow.
- **Cleanup:** Stopping a session keeps its worktrees (provider history is bound to the cwd). The disk retention policy reclaims them: idle workspaces drop caches, and merged or closed idle workspaces are retired as Git bundle/patch snapshots. See `docs/operations/disk-retention.md`.
- Sessions with explicit `cwd` or `resume` skip worktree creation.

**Tool permission tiers:**

- `tool-tiers.ts` classifies tools into four risk tiers: `safe` (read-only, always allowed), `standard` (file writes, allowed in agent/auto), `elevated` (shell, prompted in agent, allowed in auto), `unknown` (MCP tools etc, always prompted).
- `chat.ts` builds `allowedTools` dynamically via `getAllowedToolsForMode(mode)` instead of a static list.
- `canUseTool` in `buildPermissionHandler` uses `shouldAutoAllow()` before prompting, and forwards SDK context (`title`, `description`, `displayName`, `decisionReason`, `tier`) to the frontend.
- `auto` mode maps to `acceptEdits` (not `bypassPermissions`) — auto-allows file edits but still prompts for unknown tools.
- `PermissionBanner` shows a tier badge (color-coded) and SDK title/description when available.

**File browser:**

- `GET /api/git/info` returns current branch + worktree list with branches.
- `GET /api/files` accepts optional `root` query param for worktree-scoped browsing.
- `PUT /api/files/write` writes file content (path-validated to `REPO_PATH` and sessions dir).
- `FileViewer` fetches git info on mount, shows branch pill, worktree selector bar when worktrees exist.
- Markdown files have an Edit button — toggles to a full-height textarea with Save/Cancel and unsaved-changes guards.

**Observability:**

- **Logging:** Pino structured JSON logger (`server/logger.ts`). Three transport targets: pino-roll (daily-rotated JSON files in `logs/`), stdout (JSON, or `pino-pretty` when `NODE_ENV=development`), and pino-loki (pushes to Grafana Loki when `LOKI_HOST` is set). Every log line includes `module`, `msg`, `level`, `time`. When an OTel span is active, `trace_id` and `span_id` are injected via the Pino mixin.
- **Tracing:** OpenTelemetry via `server/tracing.ts`, opt-in when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. BatchSpanProcessor with OTLP HTTP exporter to Jaeger. Currently instrumented: `ws.switch_session`, `ws.send`, `ws.reconnect`. Deep instrumentation roadmap in `docs/design/otel-deep-instrumentation.md`.
- **Infrastructure:** Four containers via `docker-compose.yml` (podman). Start with `npm run tracing:up`, stop with `npm run tracing:down`.
  - Jaeger: http://localhost:16686 (trace viewer, OTLP receiver on :4318)
  - Grafana: http://localhost:3002 (log viewer + dashboards, no login required)
  - Loki: http://localhost:3200 (log aggregation backend)
  - MLflow: http://localhost:5050 (experiment tracking for V-learning and prompt tuning)
- **Env vars:** `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`, `LOKI_HOST=http://localhost:3200`, `MLFLOW_TRACKING_URI=http://localhost:5050` (optional), `LOG_LEVEL=info` (default).
- **Log-to-trace correlation:** Grafana Loki datasource parses `trace_id` from log lines and links to Jaeger traces. In Grafana Explore, query `{app="mitzo"}` for all logs, `{app="mitzo", module="query-loop"}` to filter by module.

**MCP integration:**

- On startup, `loadMcpServers()` reads `~/.cursor/mcp.json` (or `MCP_CONFIG_PATH`).
- Stdio servers are passed as `mcpServers` in the Agent SDK `query()` options.
- Claude sessions get all configured MCP tools (Jira, GitLab, etc.) automatically.
- `GET /api/config` exposes server names (not credentials) to the frontend.

**Task board and orchestration:**

- `TaskStore` uses SQLite (`.mitzo/tasks.db`) with WAL mode and foreign keys. Tasks form a tree (parentId), with status cascade rules: failed > blocked > active > pending_review > all done/skipped = done > pending.
- `TaskOrchestrator` is a singleton event-driven state machine. `tick()` is stateless — always re-reads from SQLite. No polling; tool completions and REST mutations trigger tick.
- Agent tools (`TaskSet`, `TaskComplete`, `TaskStatus`, `TaskBlock`) are delivered as `mcp__task-board__*` via a child-process MCP server. Classified as `safe` tier.
- Spec mode: `start(goalId, { specMode: true })` lets the agent decompose a goal into subtasks, then pauses for human approval before execution begins.
- Orphan detection: during `tick()`, active tasks whose `session_id` doesn't match any alive session get reclaimed to `pending`.
- Task context is injected into the system prompt as XML blocks per design doc §8.1.
- Loop status is broadcast to all clients via WS (`loop_status` event type).
- REST API: `/api/tasks` CRUD, `/api/loop/{status,start,pause,resume,stop}`, `/api/tasks/:id/{approve,reject}`, `/api/loop/spec/{approve,reject}`.
- Phase 2 is `reuse` session policy only — `spawn`/`auto` are Phase 3.
- Design doc: `docs/design/global-task-board.md`.

**Skills system:**

- Skills are reusable prompt packages invoked via `/slash-command` in chat input.
- Three scopes: **Native** (TypeScript commands like `/skills`), **Skills** (markdown with YAML frontmatter), **Quick actions** (launchers from `.mitzo.json`).
- Discovery: repo-local (`.mitzo/skills/`), user (`~/.mitzo/skills/`), bundled (`./skills/`).
- Resolution order: Native → Repo → User → Bundled. Deterministic precedence with collision metadata.
- `SlashPicker` component shows available skills when user types `/` in chat input, with type badges and collision notes.
- Skills can declare `allowed-tools` in frontmatter. Resolution intersects dependency ceilings and rejects invalid declarations. Current prompt adapters refuse restricted execution with a reason; shared executor checks never expand permissions. See `docs/features/restricted-skills.md` for the supported runtime decision and remaining qualification.
- Bundled skills: `/simplify` (complexity, duplication, cleanup), `/risk-scan` (failure modes, missing tests, unsafe assumptions), `/pr-review` (diff/branch code review), `/person` (people profile lookup and update), `/review-response` (triage and fix PR review comments), `/land-pr` (shepherd a PR from open to merged), `/pr-shepherd` (persistent PR monitoring and lifecycle).
- `GET /api/skills` returns merged registry with collision info, scoped by `cwd` query param.

**Voice integration:**

- Client-direct architecture: frontend talks to [Yapper](~/projects/yapper/) for STT/TTS, server stays text-only.
- `lib/tts.ts` — Text chunking at sentence boundaries, WAV synthesis via Yapper API, singleton AudioContext playback.
- `hooks/useVoice.ts` — STT (push-to-talk) + manual TTS (voice selection, sequential chunk playback).
- `components/VoiceSettings.tsx` — Read-aloud voice picker grouped by language.
- Graceful degradation when Yapper is offline — voice features hide automatically.

**Key conventions:**

- All server imports use `.js` extensions (required for ESM + tsx)
- Frontend and backend have separate `package.json`, `tsconfig.json`, and `node_modules`
- `REPO_PATH` env var controls the default repo (required — set in `.env`)
- No hardcoded machine-specific paths in source code
- Types are in `frontend/src/types/`, not in page files
- Components import from `types/` and `lib/`, never from page files

## What is Mitzo?

Mitzo is a web-based command center for Claude Code sessions, built on the Anthropic Agent SDK. It provides a mobile-first interface for managing AI-assisted workflows — chat sessions with slash-command skills, file browsing/editing, deterministic session isolation (multi-repo worktrees with tool-level enforcement), MCP tool integration, voice input/output via Yapper, quick actions, Pino structured logging with OTel tracing, and a task board with autonomous orchestration.

Mitzo lives at `~/tools/mitzo/` and is pointed at the `mgmt` workspace via the `REPO_PATH` env var. It is open source and designed to be portable — no hardcoded paths or machine-specific configuration.

## Test-Driven Development (Required)

All feature work follows TDD. This is not optional. The test-cost policy below
applies to every coding agent, delegated subagent, automated fixer and reviewer.

### The Cycle

1. **Write the focused regression first** — define the observable behavior or API contract by extending an existing test when suitable. A new test file or complete integration journey is not required for each change.
2. **Run test — see it fail (Red)** — confirm the test fails for the right reason (`ModuleNotFoundError`, `AssertionError`, etc.). If it passes without implementation, the test is wrong.
3. **Implement the feature** — write the minimum code to make the test pass. Follow the contract the test defined.
4. **Run test — see it pass (Green)** — all assertions must pass. If the test fails, fix the implementation, not the test.
5. **Refactor (if needed)** — clean up. Tests must still pass after refactoring.
6. **Commit immediately** — stage both test and implementation files. One atomic commit with a conventional commit message. Never start the next task without committing.

### Anti-patterns

- Writing implementation first, then adding tests afterward.
- Modifying test assertions to match incorrect implementation (fix the code, not the test).
- Committing tests separately from their implementation.
- Skipping the red phase (the test must fail first to prove it tests something real).
- Structuring plans with "Implementation" and "Tests" as separate phases — each step is test-first.

### Test cost and coverage

- Identify the missing behavior or failure before adding a test. Use the cheapest
  adequate layer and extend existing tests and shared fixtures first. Avoid tests
  that merely mirror implementation or add no behavioral coverage.
- Retain representative real consumer-path coverage for each distinct integration
  or trust boundary. Exercise variants with focused unit/contract tests when they
  prove the behavior; do not mock away the boundary being claimed.
- Justify each added browser, native, subprocess, large persistent-database or
  complete-app journey by the distinct coverage cheaper tests cannot provide.
  Reuse setup within a valid fixture lifetime; preserve isolation, fresh authority,
  ownership, revocation, custody, cancellation and delivery checks.
- Keep fixtures small and deterministic. Consolidate repeated setup and batch
  fixture writes when commit visibility/durability is not the behavior under test.
  Additional stress/profiling samples need an explicit purpose and selection;
  preserve all existing required CI coverage and gates.
- PRs with test changes must state added behavior, existing coverage/fixtures
  reused, expensive-journey justification and setup/test/CI cost from existing
  focused results or CI reports. State unavailable measurements and why. Do not
  invent timings or add mandatory full-suite runs just to populate the report.
  Separate runner execution from queue time; test/file/line counts alone do not
  establish runtime cost.
- Reviewers must flag duplicated expensive journeys and unexplained material cost
  growth with concrete evidence. Diagnose setup, I/O and isolation failures before
  increasing timeouts; never hide regressions by weakening assertions, required
  coverage or operation deadlines. Pure prose/reversible low-impact changes need
  no new tests unless they change a behavioral contract requiring verification.
- Every unit test is held to the **Unit test duration budget** below; CI
  enforces it.

### Unit test duration budget

A passed test in the Linux unit shards may use at most **40% of its own
timeout**: 2000 ms at Vitest’s 5 s default, 12 s for a test that declares 30 s.
`unit-validation` enforces this from the shard JSON reports
(`scripts/ci-unit-duration-budget.mjs`). `tests/support/test-timeout-meta.ts`
records each test’s resolved timeout.

- **Scope:** a pull request is held to the budget for every test in the test
  files it adds or modifies (the diff of its merge commit against the base). Touch
  a file and you own its budget: fix or exempt its over-budget tests. Over-budget
  tests in untouched files are existing debt. They are listed in the job summary
  but do not fail unrelated PRs, so runner load on heavy journeys cannot block
  other work. Main pushes report only; each change was gated as its PR.
- A test over budget fails unless `scripts/ci-unit-duration-exemptions.json`
  names that exact test with a written reason. The gate also fails exemptions
  that no longer match a test. The job summary lists the slowest 30 tests, the
  existing debt and a watch list of tests above 20% of their timeout.

- **Never simulate elapsed time with real work.** Loops of reconciles, polls or
  retries standing in for minutes of wall-clock time belong in a fake clock
  (`vi.useFakeTimers()` / injected `now()`) or in direct assertions on each state
  step. Prove a bound per step; do not replay N iterations to watch it hold.
  Real `setTimeout` waits are the same defect.
- **Fix before exempting.** Shrink N, reuse fixtures, or move the variant to a
  cheaper layer. Exemptions are for tests whose cost is the behavior: real
  subprocesses, real Vitest/Playwright/git runs, durable restart or real
  deadline proofs. Each entry needs a reason key from the file’s `reasons` map.
  Reviewers treat a new exemption as a cost-growth claim requiring evidence.
- **A declared timeout is a cost claim.** Raising a timeout raises that test’s
  budget, so it needs the same justification as an exemption: the distinct
  coverage, and the observed CI duration. Never raise a timeout, or the budget,
  just to pass the gate; diagnose the cost.
- **Stale exemptions** (renamed, moved or deleted tests) also fail the gate:
  update or remove the entry in the same PR that changes the test.
- **Recovery from a load-only overrun** (a test in your change that is normally
  far below its budget): the failing check annotation and job summary name each
  test, its duration and its share of the timeout. Re-run the whole workflow ("Re-run all jobs").
  Re-running only `unit-validation` re-reads the same shard reports and fails
  again. A test that overruns twice is a cost regression: fix it or exempt it.
- **Why 40% of the timeout, wall-clock:** a test can only trip it when it is
  already within 2.5x of timing out, which loaded runners routinely reach. That
  is the latent flake the budget exists to catch: #1531 (~1.9 s locally, default
  timeout) timed out on loaded runners. Scaling by each test’s own timeout keeps
  declared integration journeys out of the way. CPU-normalised timing was
  rejected because it adds its own noise. A test at the 20% watch line has 2x
  headroom before the budget and 5x before its timeout; watch-list growth is the
  early signal to fix it.
- Check locally:
  `npx vitest run <files> --reporter=json --outputFile=r.json` and compare each
  `assertionResults[].duration` with `meta.timeoutMs`. Linux CI is typically
  slower than a laptop.

### Running Tests

```bash
npm test              # Vitest — full suite
npm test -- --watch   # Watch mode during development
npm test -- <path>    # Run specific test file
```

### Planning Integration

When creating build plans, each step must be structured as:

```
Step N: Build <component> (test-first)
  - Focused regression in an existing or new test is the first artifact
  - Implementation follows
  - Both committed together
```

## Git Workflow

**Never push to main.** All work — features, fixes, docs, CI config, rule changes, typo corrections — goes through a branch and PR. No exceptions. This is enforced by a pre-commit hook (`.husky/pre-commit`) that rejects commits on `main`.

1. In a Mitzo-assigned task checkout, keep its existing task branch. Otherwise, `git checkout -b <type>/<name>` from main. Switching or renaming an assigned branch invalidates the session's retained workspace claim.
2. Develop and commit on the branch
3. `git push -u origin HEAD && gh pr create`
4. Wait for CI to pass (`gh run watch`)
5. Merge via the PR
6. Delete the branch

See `.cursor/rules/ci-discipline.mdc` for the full CI discipline rules.

## Code Style

- Write minimal, clean code. This project is open source — others will read and contribute to it.
- No machine-specific paths or configuration. Everything must be generic and portable.
- Keep files short and focused. Prefer clarity over cleverness.
- Use `err: unknown` + `instanceof Error` checks, not `err: any`.
- Conventional commits: `feat`, `fix`, `refactor`, `docs`, `build`, `chore`.
