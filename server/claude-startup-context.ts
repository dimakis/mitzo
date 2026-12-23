import { createHash } from 'node:crypto';
import { compileProjectInstructions } from './agent-context-compiler.js';
import { KnowledgeRefreshPendingError } from './knowledge-last-known-good.js';
import { observeLocalCodexPhase } from './local-codex-observation.js';
import { createLogger } from './logger.js';
import { prepareHostKnowledge, hostKnowledgeReceipt } from './published-host-knowledge.js';
import type { StartupContextDegradation } from './startup-context-status.js';

const log = createLogger('claude-startup-context');

/** Start-up budgets agreed for p95 ≤ 5 s (6 Dec 2026). Knowledge and project
 * instructions run in parallel; the authority recheck after them is unbounded
 * because it is a security fence, not context. Knowledge gets a short grace for
 * re-verifying its retained bundle after the publication wait. */
export const STARTUP_CONTEXT_BUDGETS = {
  knowledgeFreshnessMs: 3_000,
  knowledgeGraceMs: 1_000,
  projectMs: 2_000,
} as const;
export type StartupContextBudgets = {
  -readonly [K in keyof typeof STARTUP_CONTEXT_BUDGETS]: number;
};

class StageTimeout extends Error {
  constructor(readonly stage: 'knowledge' | 'project') {
    super(`Startup context stage ${stage} exceeded its budget`);
    this.name = 'StageTimeout';
  }
}

const isAbortError = (cause: unknown) => cause instanceof Error && cause.name === 'AbortError';

/** The stage's result, or `timeout` once its own budget elapses. The stage's
 * signal is aborted on timeout so late completions cannot attach context; a
 * late failure is logged, never thrown. Parent cancellation still rejects. */
async function bounded<T>(
  stage: 'knowledge' | 'project',
  budgetMs: number,
  parent: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<{ value: T } | 'timeout'> {
  const controller = new AbortController();
  const forward = () => controller.abort(parent.reason);
  parent.addEventListener('abort', forward, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new StageTimeout(stage));
      resolve('timeout');
    }, budgetMs);
  });
  const running = work(controller.signal).then((value) => ({ value }));
  try {
    const result = await Promise.race([running, expired]);
    if (result === 'timeout') {
      // Once the budget aborted the stage, its rejection (StageTimeout or an
      // AbortError carrying it) is the expected outcome, already reported as
      // `startup_context_degraded`. Only an unrelated late failure is logged.
      running.catch((cause: unknown) => {
        if (parent.aborted || cause instanceof StageTimeout || isAbortError(cause)) return;
        log.warn('Startup context stage failed after its budget', {
          code: 'startup_context_late_failure',
          stage,
          errorName: cause instanceof Error ? cause.name : 'unknown',
        });
      });
      parent.throwIfAborted();
    }
    return result;
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', forward);
  }
}

/** The checkout's only instruction document is the exact AGENTS.md that the
 * selected publication already delivers. The published copy supersedes the task
 * checkout and is what receipts hash, so it is the one kept. Any other or
 * differing document (another repository, task edits) is still delivered. */
function publishedCopy(
  project: { sources: { path: string }[]; included: { source: string; content: string }[] },
  published: Record<string, { sha256: string }> | undefined,
) {
  const digest = published?.['AGENTS.md']?.sha256;
  return (
    !!digest &&
    project.sources.length === 1 &&
    project.included.length === 1 &&
    project.included[0].source === 'AGENTS.md' &&
    createHash('sha256').update(project.included[0].content).digest('hex') === digest
  );
}

/** SDK consumer of existing context/publication owners. No source enrollment,
 * account settings, private native-memory access or additional permission system.
 * A slow stage degrades this command's context with a visible notice; it never
 * fails the user's message. Security and integrity failures still refuse. */
export function createClaudeStartupContext(owners: {
  session: object;
  cwd: string;
  preserveProfile: boolean;
  assertCurrent(signal: AbortSignal): Promise<void>;
  budgets?: StartupContextBudgets;
  /** Diagnostic identity only. */
  sessionId?: () => string | undefined;
}) {
  const budgets = owners.budgets ?? STARTUP_CONTEXT_BUDGETS;
  let prepared:
    { text: string; knowledge?: string; degradation: StartupContextDegradation } | undefined;
  return {
    async prepare(signal: AbortSignal) {
      prepared = undefined;
      signal.throwIfAborted();
      const started = performance.now();
      const degradation: StartupContextDegradation = {};
      // Preparation only reads. Authority is checked after the reads, before
      // the context can be used; each check reruns workspace reservation and
      // checkout validation, so a second check before the reads is not repeated.
      // Each phase observes its bounded wait: a budget timeout is a completed
      // stage (named when slow), not a failed one, so it is reported once.
      const [knowledgeResult, projectResult] = await Promise.allSettled([
        observeLocalCodexPhase('sdk_startup_knowledge', () =>
          bounded(
            'knowledge',
            budgets.knowledgeFreshnessMs + budgets.knowledgeGraceMs,
            signal,
            (stageSignal) =>
              prepareHostKnowledge(owners.session, owners.preserveProfile, stageSignal, undefined, {
                freshnessBudgetMs: budgets.knowledgeFreshnessMs,
              }),
          ),
        ),
        owners.preserveProfile
          ? Promise.resolve(undefined)
          : observeLocalCodexPhase('sdk_startup_project', () =>
              bounded('project', budgets.projectMs, signal, (stageSignal) =>
                compileProjectInstructions(owners.cwd, stageSignal),
              ),
            ),
      ]);
      signal.throwIfAborted();
      let knowledge: Awaited<ReturnType<typeof prepareHostKnowledge>> = undefined;
      if (knowledgeResult.status === 'rejected') {
        if (!(knowledgeResult.reason instanceof KnowledgeRefreshPendingError))
          throw knowledgeResult.reason;
        degradation.knowledge = { state: 'omitted', reason: knowledgeResult.reason.reason };
      } else if (knowledgeResult.value === 'timeout') {
        degradation.knowledge = { state: 'omitted', reason: 'timeout' };
      } else {
        knowledge = knowledgeResult.value.value;
        if (knowledge?.freshness?.status === 'stale')
          degradation.knowledge = {
            state: 'stale',
            reason: knowledge.freshness.reason,
            sourceCommit: knowledge.sourceCommit,
            verifiedAt: knowledge.freshness.verifiedAt,
          };
      }
      if (projectResult.status === 'rejected') throw projectResult.reason;
      let project: Awaited<ReturnType<typeof compileProjectInstructions>> | undefined;
      if (projectResult.value === 'timeout')
        degradation.project = { state: 'omitted', reason: 'timeout' };
      else project = projectResult.value?.value;
      await observeLocalCodexPhase('sdk_startup_authority', () => owners.assertCurrent(signal));
      signal.throwIfAborted();
      if (knowledge) hostKnowledgeReceipt(owners.session, knowledge.context);
      if (degradation.knowledge || degradation.project)
        log.warn('Claude command started with reduced startup context', {
          code: 'startup_context_degraded',
          stage: 'sdk_startup_context',
          sessionId: owners.sessionId?.(),
          elapsedMs: Math.round(performance.now() - started),
          ...(degradation.knowledge
            ? {
                knowledge: degradation.knowledge.state,
                knowledgeReason: degradation.knowledge.reason,
                ...(degradation.knowledge.state === 'stale'
                  ? {
                      servedRevision: degradation.knowledge.sourceCommit.slice(0, 12),
                      staleAgeMs: Math.max(0, Date.now() - degradation.knowledge.verifiedAt),
                    }
                  : {}),
              }
            : {}),
          ...(degradation.project ? { project: 'omitted', projectReason: 'timeout' } : {}),
          budgets,
        });
      prepared = {
        text:
          (project?.context.fullMarkdown && !publishedCopy(project.context, knowledge?.files)
            ? `\n\n# Project instructions\n${project.context.fullMarkdown}`
            : degradation.project
              ? `\n\n# Project instructions\nNot loaded for this turn: compiling them exceeded the ${budgets.projectMs} ms start-up budget. Read AGENTS.md or CLAUDE.md in the workspace before substantive work.`
              : '') +
          (knowledge
            ? `\n\n${knowledge.context}`
            : degradation.knowledge
              ? `\n\n# Published MGMT knowledge\nUnavailable for this turn: the accepted knowledge publication was not ready within the ${budgets.knowledgeFreshnessMs} ms start-up budget (reason: ${degradation.knowledge.reason}). ReadKnowledge is unavailable until a later turn selects a verified publication; say so if accepted knowledge matters to the answer.`
              : ''),
        knowledge: knowledge?.context,
        degradation,
      };
    },
    text: () => prepared?.text ?? '',
    /** This command's reduced context, if any; empty when fully prepared. */
    degradation: (): StartupContextDegradation => prepared?.degradation ?? {},
    assertCurrent() {
      if (!prepared) throw Error('Claude startup context has not been prepared');
      if (prepared.knowledge) hostKnowledgeReceipt(owners.session, prepared.knowledge);
    },
    receipt() {
      if (!prepared) throw Error('Claude startup context has not been prepared');
      return prepared.knowledge
        ? hostKnowledgeReceipt(owners.session, prepared.knowledge)
        : undefined;
    },
  };
}
