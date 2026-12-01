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
- **Missed event:** every turn runs a fresh publisher reconciliation
  (`POST …/reconcile`) instead of waiting for a notification. Prewarm polls every
  30 s.
- **Rapid change:** concurrent turns and prewarm can complete out of order. The
  attempt that started last decides freshness and the retained record, so a slow,
  superseded selection never regresses the host to an older bundle, clears a newer
  failure, or marks a newer success stale. Three tests failed before this fix.
