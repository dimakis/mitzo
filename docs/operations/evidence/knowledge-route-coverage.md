# Published knowledge coverage matrix

Evidence for feature 1e165ebf8d3b4b95, criterion 1: every supported route reads
the same published MGMT revision and captures memory through one path. Slice 3b
(53664dbf274abf3c) owns this matrix. Telos artifact `ce9dc10b` holds the earlier
revisions.

As of 30 Nov 2026. Accepted MGMT main at that point is `ebfd381c`.

## How to read a cell

| Mark            | Meaning                                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **proven**      | Observed in production: the route received the published root and revision for a real turn, and its capture tools were exposed.                          |
| **unproven**    | The code path exists and offline tests cover it, but no production turn on this route has been observed. The reason is given. Not a claim that it works. |
| **unsupported** | The route refuses or excludes knowledge by design, before execution.                                                                                     |

"Same revision" means the per-turn `sourceCommit` equals the publisher's current
accepted commit. Every route reads one host store: Local Mac reads the host view,
and OpenShell uploads the same verified bundle. So whenever a cell is proven, it
shares the revision with every other proven cell.

## Matrix

Symposium seats run as ordinary chats on their selected engine and location
(`specialist-consultations.ts` → `ordinary-local-codex-entry` and the ordinary
Claude path). They use the same startup context and knowledge selection, so a
seat cell can't be better than its engine cell. A seat still needs its own live
observation before it counts as proven.

| Engine / account                       | Location  | Ordinary chat                                                                                                                                                                                                               | Symposium seat                      | Capture path                                                                                                                            |
| -------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Claude SDK, this chat's account        | Local Mac | **proven** on 30 Nov. Chat `734c519e` received `Accepted source: ebfd381c` in its startup context. `ReadKnowledge(published)` returned the same `sourceCommit` with `freshness.status: current`. Default-on with no opt-in. | **unproven**: no seat turn observed | **proven (exposure)**: `CaptureMemoryCandidate` and `SaveKnowledgeDraft` exposed, native auto-memory off (#1473). No capture exercised. |
| Claude SDK, other accounts             | Local Mac | **unproven**: same code path (`claude-startup-context.ts`); no turn observed per account. The account of `734c519e` is not identifiable from inside the chat.                                                               | **unproven**                        | Same tools; not observed                                                                                                                |
| Codex, ChatGPT subscription            | Local Mac | **unproven**, blocked: Local Mac Codex is down on the host (CLI 0.162.1, release pins 0.171.0). Offline tests cover selection and the new trace.                                                                            | **unproven**, blocked the same way  | Tools wired; not observed                                                                                                               |
| Codex, OpenAI API (enMaaS)             | Local Mac | **unproven**, blocked the same way. The route only changes the trace label (`codex.route: openai-api`); knowledge selection is shared.                                                                                      | **unproven**, blocked               | Tools wired; not observed                                                                                                               |
| Codex, any account                     | OpenShell | **unproven**: the sandbox runs an older image pending the 0.171 upgrade. Publication itself was observed current after the 28 Nov builder restore.                                                                          | **unproven**                        | Tools wired; not observed                                                                                                               |
| Gemini (Responses)                     | Host      | **unsupported**: no published root; `ReadKnowledge` reports unavailable. Tracked in K3 (4d8eec87ef54b54b).                                                                                                                  | **unsupported**                     | `CaptureMemoryCandidate`, `SaveKnowledgeDraft`                                                                                          |
| Claude SDK                             | OpenShell | **unsupported**: route refused before execution                                                                                                                                                                             | **unsupported**                     | —                                                                                                                                       |
| Terminal adviser features (any engine) | Any       | **unsupported**: reviewed adviser context only; each Local Codex turn now logs `knowledge_selection skipped reason=adviser_scope`                                                                                           | n/a                                 | —                                                                                                                                       |

## Turning an unproven cell into proven

1. **Local Mac Codex** (both accounts): after the host CLI is at the pinned
   version, send one turn per account. In Jaeger, find the
   `local_codex.knowledge_selection` span for that `session.id`. It should show
   `knowledge.outcome=success`, `knowledge.source_commit` equal to the
   publisher's current commit, and `codex.route` matching the account. Any
   other outcome carries a bounded `knowledge.reason` and
   `knowledge.failure_reason`.
2. **OpenShell Codex:** after the image update, check the
   `published_knowledge_adopted` event (`runtime: openshell`) for a real turn.
3. **Symposium seats:** run one consultation per engine. Read the seat chat's
   `published_knowledge_adopted` event or its trace span.
4. **Other Claude accounts:** one turn each. Check its startup context or
   `ReadKnowledge(published)`.

## Convergence (K2) covered by tests here

- **Restart:** a new store instance re-verifies and serves the recorded bundle
  (`knowledge-last-known-good.test.ts`, "survives a restart").
- **Missed event:** every turn's selection passes a fresh publisher
  reconciliation (`POST …/reconcile`) that started at or after its admission,
  instead of waiting for a notification. Prewarm polls every 30 s.
- **Rapid change:** a turn never joins a refresh already running when it
  arrived. It joins the one follow-up refresh queued behind it, which everything
  arriving meanwhile shares, so a burst costs at most two publisher passes
  instead of one per turn. Prewarm and a fresh refresh can still complete out of
  order; the attempt that started last decides freshness and the retained record,
  so a superseded selection never regresses the host to an older bundle or hides
  a newer failure.

## Bounded start-up (6 Dec 2026)

Before this change, a new accepted MGMT revision was converted inside the user's
turn. `sdk_startup_context` measured p50 1.8 s, p95 25.5 s and max 143 s on
5–6 Dec. Past the 120 s start-up deadline the message failed.

- Refreshes are detached from callers. A Claude command waits at most 3 s
  (`STARTUP_CONTEXT_BUDGETS`), or not at all once the refresh ahead of it has
  already run longer than that. It then keeps the last verified bundle for its
  whole turn, marked `STALE`, and a later turn selects the new revision. The
  reason is `refresh_in_progress` only when no failure is recorded; while
  refreshes fail, the recorded failure reason and age are served instead. A
  refresh running 5 minutes or failing logs a warning (`knowledge_refresh_slow`
  or `knowledge_refresh_pending`). With no verified bundle yet, the command
  starts without published knowledge. Integrity, provenance, authority and
  cancellation failures still refuse.
- Project instructions compile in parallel with their own 2 s budget. The
  authority recheck runs after both and is not bounded.
- A reduced start shows a notice beside the composer (`startup_context_status`)
  and logs `startup_context_degraded` with the served revision and staleness age.
  Per-stage `sdk_startup_knowledge`, `sdk_startup_project`, `sdk_startup_authority`
  and `knowledge.*` spans name the slow stage.
- Benchmark: `server/__tests__/startup-context-latency.test.ts` (set
  `MITZO_STARTUP_CONTEXT_BENCHMARK=1` for real time, `=compare` to add the
  unbounded comparison). It covers 36 starts in concurrent bursts through a
  20–30 s conversion, with production-sampled publisher and authority latency.
  Bounded: p50 0.8 s, p95 3.8 s, max 3.9 s. Unbounded comparison: p95 23.5 s.
  Agreed bound: p95 ≤ 5 s. Most starts in this scenario fall inside the
  conversion and are served the previous revision.
