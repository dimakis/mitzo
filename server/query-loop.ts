import type { ContextCompaction, SourceSnapshot } from '@mitzo/protocol';
import type { SubagentDiagnostic } from '@mitzo/protocol';
import { modelAcceptsImagesForBinding } from './account-profiles.js';
import { bindClaudeChildDiagnostic } from './claude-child-diagnostics.js';
import { isSdkQueryRetiredEvent } from './sdk-query-retirement.js';
import { replayUnstreamedAssistantMessages } from './unstreamed-assistant-replay.js';
import {
  retainSdkPersistenceFailure,
  sdkPersistenceDiagnostic,
  sdkPersistenceFailure,
} from './sdk-persistence-diagnostics.js';
import { ToolFailureSchema, toolFailureAction } from '@mitzo/protocol';
import { observeSessionActivity } from './session-activity-events.js';
import { randomUUID } from 'node:crypto';
import type { SessionTransport, ConnectionRegistry } from '@mitzo/harness';
import { summarizeToolInput, getRawInput } from './tool-summary.js';
import { hasPermissionNotificationOwner } from '@mitzo/harness';
import { extractToolResultText, extractToolResultImages } from './content-blocks.js';
import { storeImage } from './image-store.js';
import {
  TOOL_RESULT_MAX_CHARS,
  QUERY_FIRST_EVENT_TIMEOUT_MS,
  TRACE_CONTENT_MAX_CHARS,
} from './constants.js';
import { createLogger } from './logger.js';
import type { SessionRegistry, MessageSnapshot } from './session-registry.js';
import { MessageStreamState } from './message-stream-state.js';
import { recordMessageTurn } from './message-turn-binding.js';
import type { EventStore } from './event-store.js';
import { updateSessionSdkId } from './session-index.js';
import { sendTurnCompleteNotification as ntfyTurnComplete } from './notify.js';
import { sendTurnCompleteNotification as pushoverTurnComplete } from './pushover.js';
import { recordTurnNotification, recordTurnFailureNotification } from './notification-center.js';
import { extractSnippet } from './notification-helpers.js';
import { NOTIFY_SNIPPET_MAX_CHARS } from './constants.js';
import { createGoal, reportUsage, deriveGoalTitle } from './goal-client.js';
import { tracer } from './tracing.js';
import {
  TurnUsageTracker,
  classifyTurnTrigger,
  recordTurnUsage,
  type TurnTriggerKind,
  type TurnTriggerLookups,
  type TurnUsageMeta,
} from './turn-usage-telemetry.js';
import { recordRuntimeFailure, retainRuntimeFailure } from './runtime-failure-diagnostics.js';
import { ClaudeProviderSignals, claudeRuntimeNotice } from './claude-runtime-notices.js';
import { context, trace, SpanStatusCode, type Span } from '@opentelemetry/api';
import { ProgressTracker } from './progress-tracker.js';
import type { ProviderFailure, AccountBinding } from '@mitzo/protocol';
import { ModelTokenLimitsSchema, type ModelTokenLimits } from '@mitzo/protocol';
import {
  resolveModelTokenLimits,
  runtimeTokenLimits,
  tokenLimitCeiling,
} from './model-token-limits.js';
import { readRuntimeCompactionPoint } from './runtime-compaction-point.js';
import type { AccountUseBinding } from './account-use-store.js';
import { providerFailureTelemetry } from './provider-failure.js';
import { findSessionRuntimeError } from './session-runtime-error.js';
import { uncertainOperationsNotice } from './uncertain-operations-notice.js';
import { reportRetainedRuntimeFailure } from './retained-runtime-failure.js';
import { ClaudeMessageRetractions } from './claude-message-retractions.js';
import {
  cleanupMissingAgentConversationRuntime,
  isMissingAgentConversation,
  missingAgentConversationNotice,
  recordMissingAgentConversation,
} from './agent-conversation-missing.js';
const log = createLogger('query-loop');

/** Truncate text for trace/log payloads, returning a truncated flag when clipped. */
function truncateForTrace(text: string): { text: string; truncated?: true } {
  if (text.length <= TRACE_CONTENT_MAX_CHARS) return { text };
  return { text: text.slice(0, TRACE_CONTENT_MAX_CHARS), truncated: true };
}

/** End all open OTel spans for a subagent entry. */
function endSubagentSpans(
  sub: {
    span: Span | null;
    turnSpan: Span | null;
    toolSpans: Map<string, Span>;
    startedAt: number;
    usage: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
    } | null;
    usageTracker: TurnUsageTracker;
    turnIndex: number;
    /** The subagent's own model, never the parent's. */
    model?: string;
    /** Parent command attribution captured when the subagent turn started. */
    attribution?: Readonly<Record<string, string>>;
  },
  statusCode: typeof SpanStatusCode.OK | typeof SpanStatusCode.ERROR,
  toolCompletion = 'subagent_ended',
  telemetry?: {
    /** Scopes the once-per-session absent-usage warning. */
    sessionKey: object;
    meta: Omit<TurnUsageMeta, 'subagent' | 'turnIndex'>;
  },
): void {
  // End any open tool spans
  for (const [, ts] of sub.toolSpans) {
    ts.setAttribute('tool.completion', toolCompletion);
    ts.setStatus({ code: SpanStatusCode.ERROR });
    ts.end();
  }
  sub.toolSpans.clear();

  // End turn span, recording its provider-reported usage
  if (sub.turnSpan) {
    const usage = sub.usageTracker?.finish();
    if (usage && telemetry) {
      recordTurnUsage(
        sub.turnSpan,
        usage,
        { ...telemetry.meta, turnIndex: sub.turnIndex, subagent: true },
        telemetry.sessionKey,
      );
    }
    sub.turnSpan.setStatus({ code: statusCode });
    sub.turnSpan.end();
    sub.turnSpan = null;
  }

  // End subagent span with attributes
  if (sub.span) {
    const durationMs = Date.now() - sub.startedAt;
    sub.span.setAttribute('subagent.duration_ms', durationMs);
    if (sub.usage) {
      const totalTokens =
        sub.usage.inputTokens +
        sub.usage.outputTokens +
        sub.usage.cacheReadTokens +
        sub.usage.cacheCreationTokens;
      sub.span.setAttribute('subagent.total_tokens', totalTokens);
    }
    sub.span.setStatus({ code: statusCode });
    sub.span.end();
    sub.span = null;
  }
}

/** Send data via transport, guarding on isOpen(). */
function send(transport: SessionTransport, data: Record<string, unknown>) {
  try {
    if (transport.isOpen()) transport.send(data);
  } catch {
    // A closed driver must not prevent delivery to healthy observers.
  }
}

/**
 * Shown when a turn ends in an error result the provider did not classify. The
 * turn may already have replied or run tools, so it claims neither and asks
 * for a check before a resend that could repeat their effects.
 */
export const UNCLASSIFIED_TURN_FAILURE =
  'The turn ended with a model error before it finished. Your message was kept. Check any reply or tool results above before sending it again.';

/** Shape of the SDK result event — fields we extract for usage tracking. */
interface SdkResultEvent {
  modelUsage?: Record<string, { contextWindow?: unknown; maxOutputTokens?: unknown }>;
  is_error?: boolean;
  provider_failure?: ProviderFailure;
  /** Error results carry the CLI's own failure messages. */
  errors?: unknown;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  total_cost_usd?: number;
  num_turns?: number;
  duration_ms?: number;
  duration_api_ms?: number;
}

/**
 * Broadcast a message to all observers of a session.
 * Each send is wrapped in try/catch to prevent a single failing socket
 * (e.g. transitioning to CLOSING between readyState check and send)
 * from aborting the broadcast loop.
 */
export function broadcastToObservers(
  observers: Set<SessionTransport>,
  data: Record<string, unknown>,
): void {
  if (observers.size === 0) return;
  for (const obs of observers) {
    if (!obs.isOpen()) continue;
    try {
      obs.send(data);
    } catch {
      // Transport may have closed between check and send — safe to ignore
    }
  }
}

/**
 * Persist a v2 event to the durable store (if available), then send or buffer.
 * The store.append() is synchronous and happens before WS delivery,
 * so events survive even if the connection drops mid-send.
 */
function sendOrBuffer(
  data: Record<string, unknown>,
  clientId: string,
  registry: SessionRegistry,
  store?: EventStore,
  sessionId?: string,
  connRegistry?: ConnectionRegistry,
): number | undefined {
  let persistedSeq: number | undefined;
  let enriched: Record<string, unknown> = data;
  // Tag v2 events with sessionId for v2 client demuxing. v1 clients
  // ignore the extra field. Persist to the durable store before delivery.
  if (data.v === 2 && sessionId) {
    enriched = { ...data, sessionId };
    if (store) {
      const seq = store.append(sessionId, data.type as string, enriched);
      enriched = { ...enriched, seq };
      persistedSeq = seq;
    }
  }

  if (
    sessionId &&
    ['block_start', 'tool_result', 'message_end'].includes(String(data.type)) &&
    registry.get(clientId)?.sessionId === sessionId
  )
    observeSessionActivity(clientId, enriched);

  // Suspend buffer: if the session is proactively suspended (iOS backgrounding),
  // buffer events instead of delivering via the driver transport (which is
  // dying). Still broadcast to other watchers — suspend is per-clientId, not
  // per-session. The driver's dead WS will be skipped by broadcast's isOpen()
  // check, and events are durable in EventStore regardless.
  if (registry.isSuspended(clientId)) {
    registry.bufferEvent(clientId, enriched);
    if (sessionId && connRegistry?.hasOpenWatchers(sessionId)) {
      connRegistry.broadcast(sessionId, enriched);
    }
    return persistedSeq;
  }

  // v2 path: deliver via ConnectionRegistry when there are open connections
  // watching this session. Uses sessionId-based fan-out instead of checking
  // whether the originating clientId is still registered — after a WS
  // reconnect the original connection is gone but new ones may be watching.
  if (sessionId && connRegistry?.hasOpenWatchers(sessionId)) {
    connRegistry.broadcast(sessionId, enriched);
    return persistedSeq;
  }

  // v1 path (or pre-sessionId fallback for v2): driver transport + observers
  const session = registry.get(clientId);
  if (session) {
    if (registry.isAttached(clientId)) {
      send(session.transport, enriched);
    }
    broadcastToObservers(session.observers, enriched);
  }
  return persistedSeq;
}

/** Deliver an already durable diagnostic through the normal live session path. */
export function deliverRetainedSessionEvent(
  event: Record<string, unknown>,
  clientId: string,
  registry: SessionRegistry,
  connRegistry?: ConnectionRegistry,
): void {
  const sessionId = event.sessionId as string;
  const ownerClientId = registry.findBySessionId(sessionId)?.clientId ?? clientId;
  sendOrBuffer(event, ownerClientId, registry, undefined, sessionId, connRegistry);
}

function v2(type: string, rest: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 2, type, ts: Date.now(), ...rest };
}

export interface QueryLoopOptions {
  /** Optional metadata lookup; never delays model event processing. */
  resolveTokenLimits?: (provider: string, model: string) => Promise<ModelTokenLimits>;
  initialClientMsgId?: string;
  initialImages?: string[];
  /** Caller-owned delivery evidence for images this conversation has sent
   * (initial prompt or tool results). A successful history repair clears it
   * mid-loop so later failures are not misclassified as image-modality
   * refusals; when absent, the loop keeps its own evidence for its lifetime. */
  imagesInConversationHistory?: { current: boolean };
  initialContextBlocks?: string[];
  initialSourceSnapshots?: SourceSnapshot[];
  connRegistry?: ConnectionRegistry;
  onSessionResolved?: (sessionId: string) => void;
  /** Report whether the provider produced its first event. */
  onFirstEventOutcome?: (error?: Error) => void;
  /** Report the final outcome after the provider stream ends. */
  onTerminalOutcome?: (error?: Error) => void;
  /** Trusted observer for this exact query's live normalized events, independent
   * of UI fan-out. History restoration/backfill never calls this observer. */
  onEvent?: (event: Readonly<Record<string, unknown>>) => void;
  /** Called after the initial prompt is registered, enabling auto-rename on prompt 1. */
  onInitialPrompt?: (sessionId: string) => void;
  /** Called when a parent provider turn starts, including later queued turns. */
  onTurnStart?: (clientId: string) => void;
  /** Allowlisted trace-only identity from the resolved runtime/command owner. */
  turnTraceAttributes?: () => Readonly<Record<string, string>>;
  /** Lookups that classify what woke each turn, for its usage log line. */
  turnTriggerLookups?: TurnTriggerLookups;
  /** Runtime label for usage lines; omitted when the caller leaves it unset. */
  usageRuntime?: 'claude-sdk' | 'openai-responses' | 'google-vertex';
  /** Called at the provider's terminal result, after all renderer messages. */
  onTurnEnd?: (clientId: string) => void;
  /** Owned SDK queries qualify replays against their exact submitted input. */
  isCommandInputEcho?: (event: Readonly<Record<string, unknown>>) => boolean;
  /** Called when the SDK echoes a parent user input with its transport UUID. */
  onUserInput?: (clientId: string, inputUuid: string) => void;
  /** Settle the echoed parent input before publishing terminal success. */
  onResult?: (
    clientId: string,
    result: { is_error?: boolean; provider_failure?: ProviderFailure },
    inputUuid?: string,
    /** Host-observed: whether a top-level tool call began during this turn. */
    evidence?: { toolsStarted: boolean },
  ) => void | Promise<void>;
  /** Prepare queued work after the settled result's usage and completion are published.
   * Failure belongs to that successor and cannot erase the confirmed result. */
  onResultDelivered?: () => Promise<void>;
  /** Historical completed use; a model is included only when observed from the provider. */
  onSuccessfulAccountUse?: (binding: AccountUseBinding) => void;
  /** The provider's first event arrived; `failed` when it was an error result. */
  onFirstSdkEvent?: (failed: boolean) => void;
}

type FinalizationFailure = { cause: unknown };
const queryFinalizations = new WeakMap<object, Array<Promise<FinalizationFailure | undefined>>>();

/** Retain the complete prepared owner, including cleanup outside the translator. */
export function retainQueryFinalization(session: object, finalization: Promise<void>): void {
  const retained = queryFinalizations.get(session) ?? [];
  retained.push(
    finalization.then(
      () => undefined,
      (cause: unknown) => ({ cause }),
    ),
  );
  queryFinalizations.set(session, retained);
}
/** Includes cleanup after registry removal. Missing ownership is never proof. */
export async function drainQueryLoopFinalization(session: object): Promise<void> {
  const retained = queryFinalizations.get(session);
  if (!retained) throw Error('Original query finalization is unavailable');
  const selected = [...retained];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const failures = await Promise.race([
      Promise.all(selected),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Error('Query finalization remains unconfirmed')), 6000);
      }),
    ]);
    const failure = failures.find((value) => value !== undefined);
    if (failure) throw new Error('Query finalization failed', { cause: failure.cause });
    if (retained.length !== selected.length) throw Error('Query owner changed during retirement');
  } finally {
    clearTimeout(timer);
  }
}

export async function runQueryLoop(
  q: AsyncIterable<Record<string, unknown>>,
  clientId: string,
  registry: SessionRegistry,
  abortController: AbortController,
  store?: EventStore,
  initialPrompt?: string,
  options?: QueryLoopOptions,
) {
  const span = tracer.startSpan('session');
  span.setAttribute('session.clientId', clientId);
  const sessionContext = trace.setSpan(context.active(), span);

  // Run the entire loop body inside the session span's context so that:
  // - All log.info() calls inject trace_id/span_id via the pino OTel mixin
  // - Child spans (turn, tool) inherit the session span as parent
  const owner = registry.get(clientId);
  let failure: FinalizationFailure | undefined;
  const run = context.with(sessionContext, () =>
    _runQueryLoopInner(q, clientId, registry, abortController, span, store, initialPrompt, {
      ...options,
      onTerminalOutcome(error) {
        if (error) failure = { cause: error };
        options?.onTerminalOutcome?.(error);
      },
    }),
  );
  if (owner) {
    const retained = queryFinalizations.get(owner) ?? [];
    retained.push(
      run.then(
        () => failure,
        (cause: unknown) => ({ cause }),
      ),
    );
    queryFinalizations.set(owner, retained);
  }
  return run;
}

async function _runQueryLoopInner(
  q: AsyncIterable<Record<string, unknown>>,
  initialClientId: string,
  registry: SessionRegistry,
  abortController: AbortController,
  span: Span,
  store?: EventStore,
  initialPrompt?: string,
  options?: QueryLoopOptions,
) {
  // Ownership can move to a refreshed connection while the query remains alive.
  // Keep that mutable registry key explicit instead of mutating a function parameter.
  let clientId = initialClientId;
  // Registry keys change when a refreshed connection takes ownership. Follow the
  // same session object, never a replacement session that happens to reuse an ID.
  const ownedSession = registry.get(clientId);
  function currentOwnerSession() {
    if (!ownedSession) return undefined;
    if (registry.get(clientId) === ownedSession) return ownedSession;
    const owner = ownedSession.sessionId
      ? registry.findBySessionId?.(ownedSession.sessionId)
      : null;
    if (owner?.session !== ownedSession) return undefined;
    clientId = owner.clientId;
    return ownedSession;
  }
  const connRegistry = options?.connRegistry;
  const onSessionResolved = options?.onSessionResolved;
  const onInitialPrompt = options?.onInitialPrompt;
  const messageState = new MessageStreamState();

  // Progress tracker — intercepts TodoWrite calls, emits structured events.
  const progressTracker = new ProgressTracker();

  // Subagent tracking — maps parent_tool_use_id → subagent state
  const activeSubagents = new Map<
    string,
    {
      parentBlockId: string;
      parentToolName: string;
      taskId: string | null;
      subagentMessageId: string | null;
      subagentBlockIdByIndex: Map<number, { blockId: string; blockType: string }>;
      subagentToolInputBuffers: Map<number, { name: string; id: string; inputBuf: string }>;
      usage: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
      } | null;
      /** Provider-reported usage of the subagent's current turn span. */
      usageTracker: TurnUsageTracker;
      /** The subagent's own model, never the parent's. */
      model?: string;
      /** Parent command attribution captured when the subagent turn started. */
      attribution?: Readonly<Record<string, string>>;
      // OTel span hierarchy for subagent
      span: Span | null;
      turnSpan: Span | null;
      turnIndex: number;
      toolSpans: Map<string, Span>; // tool use ID → tool span
      startedAt: number;
    }
  >();

  // Persistent map: toolId → blockId (for subagent parent lookup)
  const toolIdToBlockId = new Map<string, string>();
  // Results may arrive after a newer assistant message has started thinking.
  const toolIdToMessageId = new Map<string, string>();
  const nativeRetractions = new ClaudeMessageRetractions();
  // SDK 0.3.322 emits one normalized assistant envelope per content block.
  // Rendering may finish a row between those envelopes; retain only the raw
  // parent stream identity to qualify each envelope's actually observed row.
  let nativeStreamMessageId: string | null = null;
  let retractionWarningSent = false;
  const parentMessageByChild = new Map<string, string>();
  // Child messages carry no parentToolId; resolve their parent tool for task identity.
  const parentToolByChild = new Map<string, string>();
  const uncorrelatedChildren = new Set<string>();
  const agentToolIds = new Set<string>();
  const startedSubagents = new Set<string>();
  // SDK task_id survives resume; run_id identifies one execution. Keep native
  // run order separate from the verified parent tool and its terminal state.
  type TaskRun = { runId?: string; toolId: string; completed: boolean; description?: string };
  const taskRuns = new Map<string, TaskRun>();
  const observedTaskRuns = new Map<string, Map<string | undefined, TaskRun>>();
  const taskChildIds = new Map<string, string>();
  const taskObservations = new Map<string, import('@mitzo/protocol').BackgroundTaskObservation>();
  const terminalSubagents = new Set<string>();
  const childDiagnostics = new Map<string, SubagentDiagnostic>();
  const unavailableSubagents = new Set<string>();

  function rememberTaskRun(taskId: string, run: TaskRun) {
    let observed = observedTaskRuns.get(taskId);
    if (!observed) observedTaskRuns.set(taskId, (observed = new Map()));
    observed.set(run.runId, run);
    return run;
  }

  function startTaskChild(toolId: string, taskId: string) {
    const parentBlockId = toolIdToBlockId.get(toolId);
    if (!parentBlockId || !agentToolIds.has(toolId)) return;
    const run = taskRuns.get(taskId);
    // Keyed by tool ID: block IDs restart at every parent message, so a later
    // turn's Agent can reuse an earlier task's block ID.
    if (startedSubagents.has(toolId) && (!run || taskObservations.has(toolId))) return;
    startedSubagents.add(toolId);
    if (run?.toolId === toolId)
      taskObservations.set(toolId, {
        taskId,
        ...(run.runId ? { runId: run.runId } : {}),
        ...(run.description ? { description: run.description } : {}),
      });
    const childId =
      activeSubagents.get(toolId)?.subagentMessageId ??
      (run?.toolId === toolId && run.runId ? `task-${taskId}-run-${run.runId}` : `task-${taskId}`);
    taskChildIds.set(toolId, childId);
    parentToolByChild.set(childId, toolId);
    const parentMessageId = toolIdToMessageId.get(toolId);
    if (parentMessageId) parentMessageByChild.set(childId, parentMessageId);
    emit(
      v2('subagent_start', {
        parentBlockId,
        parentToolId: toolId,
        subagentMessageId: childId,
      }),
    );
  }

  function finishTaskChild(
    toolId: string,
    status: 'completed' | 'failed' | 'cancelled' | 'unavailable',
    taskId?: string,
    diagnostic?: SubagentDiagnostic,
    summary?: string,
  ) {
    const parentBlockId = toolIdToBlockId.get(toolId);
    if (!parentBlockId || !agentToolIds.has(toolId) || terminalSubagents.has(toolId)) return;
    if (!startedSubagents.has(toolId)) startTaskChild(toolId, taskId ?? toolId);
    const sub = activeSubagents.get(toolId);
    if (diagnostic && !childDiagnostics.has(toolId)) childDiagnostics.set(toolId, diagnostic);
    const retainedDiagnostic = status === 'unavailable' ? childDiagnostics.get(toolId) : undefined;
    emit(
      v2('subagent_end', {
        parentBlockId,
        parentToolId: toolId,
        status,
        taskId,
        ...(summary ? { summary } : {}),
        ...(retainedDiagnostic ? { diagnostic: retainedDiagnostic } : {}),
        subagentMessageId:
          sub?.subagentMessageId ?? taskChildIds.get(toolId) ?? `task-${taskId ?? toolId}`,
        usage: sub?.usage ?? undefined,
      }),
    );
    if (status !== 'unavailable') terminalSubagents.add(toolId);
    if (sub && status !== 'unavailable') {
      endSubagentSpans(
        sub,
        status === 'completed' ? SpanStatusCode.OK : SpanStatusCode.ERROR,
        status,
        {
          sessionKey: turnUsageSessionKey,
          meta: usageMeta(sub.model, sub.attribution),
        },
      );
      activeSubagents.delete(toolId);
    }
  }

  function retireUnresolvedChildren(
    session: NonNullable<ReturnType<typeof currentOwnerSession>>,
    stage: 'native_query_retirement' | 'query_close',
    publish: (action: () => void) => void = (action) => action(),
  ) {
    // A resumed task replaces its cancellation mapping, but an older observed
    // run still needs an uncertainty outcome if its receipt never arrives.
    const unfinishedRuns = new Map<string, string>();
    for (const [taskId, runs] of observedTaskRuns)
      for (const run of runs.values()) if (!run.completed) unfinishedRuns.set(run.toolId, taskId);
    const pendingChildren = new Set([
      ...activeSubagents.keys(),
      ...(session.activeTaskIds?.values() ?? []),
      ...unfinishedRuns.keys(),
    ]);
    for (const toolId of pendingChildren) {
      if (
        !agentToolIds.has(toolId) ||
        terminalSubagents.has(toolId) ||
        unavailableSubagents.has(toolId)
      )
        continue;
      const diagnostic = {
        code: 'claude_child_outcome_unavailable' as const,
        correlationId: randomUUID(),
      };
      log.warn('subagent outcome unavailable at query boundary', {
        stage,
        clientId,
        sessionId: session.sessionId,
        toolId,
        ...diagnostic,
      });
      publish(() => {
        finishTaskChild(toolId, 'unavailable', unfinishedRuns.get(toolId), diagnostic);
        unavailableSubagents.add(toolId);
      });
    }
  }

  let blockCounter = 0;
  let childBlockCounter = 0;
  let caughtError = false;
  let terminalError: Error | undefined;
  let doneSent = false;
  let pendingMessageEnd: Record<string, unknown> | null = null;
  let resolvedSessionId: string | undefined;
  let initialPromptPending = !!initialPrompt;
  let pendingParentInputUuid: string | undefined;
  // A user input echo arriving while a parent turn is active can belong to a
  // later queued turn. The SDK result does not identify its input, so never
  // use that echo to complete durable work for the active turn.
  let parentInputCorrelationAmbiguous = false;
  let parentTurnActive = false;
  const primaryModels = new Map<string, AccountBinding>();
  let turnAccountBinding: AccountUseBinding | undefined;
  let resolvedGoalId: string | undefined;
  let goalCreationPromise: Promise<string | null> | undefined;
  let goalTitle: string | undefined;

  // Turn and tool span tracking
  let currentTurnSpan: Span | null = null;
  let turnBlockCount = 0;
  // Provider-reported usage of the current parent turn (renderer-only
  // synthetic messages carry no provider usage and stay unset).
  let currentTurnUsage: TurnUsageTracker | null = null;
  let currentTurnAttribution: Record<string, string> | undefined;
  let currentTurnStartIndex = 0;
  const turnUsageSessionKey = {};
  const toolSpans = new Map<string, Span>(); // tool use ID → tool span

  // Token tracking state for live token_update events
  let agentContextTokens = 0; // full context window size (input + cached) from parent message_start
  let contextCeiling = 0;
  let tokenLimits: ModelTokenLimits | null = null;
  let tokenModel: string | undefined;
  let tokenScope: string | undefined;
  let limitGeneration = 0;
  let loopFinished = false;
  let nativeUsage = false;
  let observedSessionTokens: number | undefined;
  let compactionPhase: ContextCompaction['phase'] | undefined;
  // Where this runtime compacts by itself: read once per turn and again after
  // each compaction, because it can move. The meters and seat rotation measure
  // context against it (effectiveContextLimit).
  let compactionPoint: { tokens: number; checkedAt: number } | null = null;
  let compactionPointDue = true;
  let compactionPointFailure: string | undefined;
  const emittedLimits = (): ModelTokenLimits | null => {
    if (!compactionPoint || !tokenModel) return tokenLimits;
    // Catalog evidence expires and can be stale; the runtime's own point is neither.
    return {
      ...(tokenLimits?.source === 'runtime'
        ? tokenLimits
        : {
            model: tokenModel,
            source: 'runtime' as const,
            checkedAt: compactionPoint.checkedAt,
            stale: false,
          }),
      autoCompactThreshold: compactionPoint.tokens,
    };
  };
  const emitTokenUpdate = (data: Record<string, unknown>, sessionId?: string) =>
    emit(
      v2('token_update', {
        ...(compactionPhase ? { compactionPhase, numCompactions } : {}),
        ...data,
        tokenLimits: emittedLimits(),
      }),
      sessionId,
    );
  const nativeUsageFields = () =>
    nativeUsage
      ? {
          sessionTotal: observedSessionTokens ?? 0,
          sessionTotalStatus: observedSessionTokens === undefined ? 'unknown' : 'observed',
        }
      : {};
  let turnIndex = 0; // increments on each parent message_start (excludes sub-agents)
  let numCompactions = 0; // counts successful compaction events from SDK
  let activeCompactionId: string | null = null;
  let boundaryAwaitingStatus = false;
  // The pinned runtime reports success first; the boundary after it is the same
  // compaction, and carries its token counts.
  let successAwaitingBoundary: string | null = null;
  let lastContextMessageId: string | null = null;
  const completedCompactions = new Set<string>();
  let liveSessionTokens = 0; // cumulative total across all API calls in this query
  let cumulativeOutputTokens = 0; // accumulated output tokens (fresh per API call)
  let activeTurnOutputTokens = 0; // latest output total reported for the active parent turn
  let latestInputTokens = 0;
  let latestCacheReadTokens = 0;
  let latestCacheCreationTokens = 0;
  const sessionStartedAt = Date.now(); // wall-clock start for fallback duration
  const compactionFields = () => (numCompactions > 0 ? { numCompactions } : {});
  function closeUnconfirmedCompaction(sessionId = resolvedSessionId) {
    if (!activeCompactionId) return;
    const phase = abortController.signal.aborted ? 'interrupted' : 'unknown';
    compactionPhase = phase;
    emit(v2('context_compaction', { id: activeCompactionId, phase }), sessionId);
    activeCompactionId = null;
    emitTokenUpdate(
      {
        agentContext: agentContextTokens,
        contextCeiling,
        turnIndex,
        numCompactions,
        compactionPhase: phase,
        ...nativeUsageFields(),
      },
      sessionId,
    );
  }

  /** Asked at a parent turn's message_start, when the native query is alive.
   * Never awaited by the stream; an answer for a replaced model is dropped. */
  function observeCompactionPoint() {
    if (!compactionPointDue || nativeUsage || !tokenModel) return;
    compactionPointDue = false;
    const generation = limitGeneration;
    void readRuntimeCompactionPoint(q, tokenModel).then((point) => {
      if (
        loopFinished ||
        abortController.signal.aborted ||
        !currentOwnerSession() ||
        generation !== limitGeneration
      )
        return;
      const failure = point.state === 'unavailable' ? point.code : undefined;
      // One line per change: a chat whose control keeps failing logs it once.
      if (failure && failure !== compactionPointFailure)
        log.warn('Runtime compaction point unavailable; context is read against the model window', {
          stage: 'compaction_point',
          code: failure,
          sessionId: resolvedSessionId,
        });
      compactionPointFailure = failure;
      // A failed read keeps the last reported point of this model.
      if (point.state === 'unavailable') return;
      const previous = compactionPoint?.tokens;
      compactionPoint =
        point.state === 'reported' ? { tokens: point.tokens, checkedAt: Date.now() } : null;
      if (compactionPoint?.tokens === previous) return;
      emitTokenUpdate({
        agentContext: agentContextTokens,
        contextCeiling,
        turnIndex,
        ...compactionFields(),
      });
    });
  }

  function modelLimitScope(model: string) {
    const binding = currentOwnerSession()?.accountBinding;
    return JSON.stringify([
      binding?.provider ?? 'anthropic',
      binding?.accountId,
      binding?.profileRevision,
      model,
    ]);
  }
  function observeTokenModel(model: unknown) {
    if (typeof model !== 'string' || !model || model.length > 256) return;
    const scope = modelLimitScope(model);
    if (scope !== tokenScope) {
      tokenScope = scope;
      tokenModel = model;
      limitGeneration++;
      tokenLimits = null;
      compactionPoint = null;
      compactionPointDue = true;
      contextCeiling = 0;
      agentContextTokens = 0;
      emitTokenUpdate({
        agentContext: 0,
        contextCeiling: 0,
        turnIndex,
        ...nativeUsageFields(),
        ...compactionFields(),
      });
    }
    if (nativeUsage || tokenLimits?.source === 'runtime') return;
    const generation = limitGeneration;
    const provider = currentOwnerSession()?.accountBinding?.provider ?? 'anthropic';
    const resolve = options?.resolveTokenLimits ?? resolveModelTokenLimits;
    // Catalog fetches cannot delay text, tools, or provider turn completion.
    void resolve(provider, model)
      .then((evidence) => {
        if (
          loopFinished ||
          abortController.signal.aborted ||
          !currentOwnerSession() ||
          generation !== limitGeneration ||
          modelLimitScope(model) !== scope ||
          tokenLimits?.source === 'runtime'
        )
          return;
        const parsed = ModelTokenLimitsSchema.safeParse(evidence);
        if (!parsed.success || parsed.data.model !== tokenModel) return;
        tokenLimits = parsed.data;
        contextCeiling = tokenLimitCeiling(tokenLimits);
        emitTokenUpdate({
          agentContext: agentContextTokens,
          contextCeiling,
          turnIndex,
          ...nativeUsageFields(),
          ...compactionFields(),
        });
      })
      .catch(() => {
        /* Metadata failure leaves capacity explicitly unknown. */
      });
  }

  // Track last-reported cumulative usage to compute deltas (SDK reports cumulative totals).
  let lastReportedUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalCostUsd: 0,
    numTurns: 0,
    durationMs: 0,
    durationApiMs: 0,
  };

  // Buffer v2 events emitted before sessionId is known (first turn of new
  // sessions). Once the sessionId resolves, these are flushed to the durable
  // store so reconnecting clients can reconstruct the full message.
  const preSessionBuffer: Record<string, unknown>[] = [];

  const runtimeOwner = ownedSession?.queryInstance;
  const unbindChildDiagnostic = runtimeOwner
    ? bindClaudeChildDiagnostic(runtimeOwner, (taskId, toolId, diagnostic) => {
        if (currentOwnerSession() !== ownedSession || ownedSession?.queryInstance !== runtimeOwner)
          return;
        if (ownedSession.activeTaskIds.get(taskId) !== toolId) return;
        finishTaskChild(toolId, 'unavailable', taskId, diagnostic);
      })
    : undefined;

  function reportUncorrelatedChild(toolId: string, activity = 'Subagent') {
    if (uncorrelatedChildren.has(toolId)) return;
    uncorrelatedChildren.add(toolId);
    const diagnostic = { code: 'claude_child_parent_unavailable', correlationId: randomUUID() };
    log.warn('subagent parent correlation unavailable', {
      stage: 'child_correlation',
      clientId,
      sessionId: resolvedSessionId,
      toolId,
      ...diagnostic,
    });
    emit(
      v2('error', {
        nonfatal: true,
        ...diagnostic,
        error: `${activity} activity could not be linked to a verified parent. Retained activity remains available; check the parent conversation before retrying. Reference: ${diagnostic.correlationId}`,
      }),
    );
  }

  /** Wrapper that auto-injects store + sessionId + connRegistry into sendOrBuffer */
  function emit(data: Record<string, unknown>, eventSessionId = resolvedSessionId) {
    if (String(data.type).startsWith('subagent_') && typeof data.parentBlockId === 'string') {
      const parentToolId =
        typeof data.parentToolId === 'string'
          ? data.parentToolId
          : typeof data.subagentMessageId === 'string'
            ? parentToolByChild.get(data.subagentMessageId)
            : undefined;
      const backgroundTask = parentToolId ? taskObservations.get(parentToolId) : undefined;
      if (backgroundTask) data = { ...data, backgroundTask };
      const messageId =
        typeof data.parentToolId === 'string'
          ? toolIdToMessageId.get(data.parentToolId)
          : typeof data.subagentMessageId === 'string'
            ? parentMessageByChild.get(data.subagentMessageId)
            : undefined;
      if (messageId) data = { ...data, messageId };
    }
    if (options?.onEvent && ownedSession && currentOwnerSession() === ownedSession) {
      const sessionId = eventSessionId ?? ownedSession?.sessionId;
      options.onEvent({ ...data, ...(sessionId ? { sessionId } : {}) });
    }
    if (!eventSessionId && data.v === 2) {
      preSessionBuffer.push(data);
    }
    return sendOrBuffer(data, clientId, registry, store, eventSessionId, connRegistry);
  }

  /** Flush buffered pre-sessionId events to the durable store. */
  function flushPreSessionBuffer() {
    if (!store || !resolvedSessionId || preSessionBuffer.length === 0) return;
    for (const event of preSessionBuffer) {
      store.append(resolvedSessionId, event.type as string, {
        ...event,
        sessionId: resolvedSessionId,
      });
    }
    preSessionBuffer.length = 0;
  }

  function nextBlockId(): string {
    return `b${blockCounter++}`;
  }

  // Message snapshots are cleared before the provider's result. Keep only the
  // bounded visible reply preview until that result, never tool/reasoning data.
  let completedReplySnippet = '';

  function tryFlushMessageEnd(session: { currentSnapshot: MessageSnapshot | null }) {
    if (pendingMessageEnd && messageState.openBlockCount === 0) {
      emit(pendingMessageEnd);
      pendingMessageEnd = null;
      completedReplySnippet = extractSnippet(
        session.currentSnapshot?.blocks ?? [],
        NOTIFY_SNIPPET_MAX_CHARS,
      );
      messageState.clear();
      session.currentSnapshot = null;
      // Rendering-only flush. The turn span stays open: the SDK emits its
      // normalized assistant envelope per content block, before the final
      // message_delta usage, so the span ends at the parent message_delta.
    }
  }

  /** Shared usage-log metadata for a parent or subagent model turn. */
  function usageMeta(
    model: string | undefined,
    attributionSource?: Readonly<Record<string, string>>,
  ): Omit<TurnUsageMeta, 'subagent' | 'turnIndex'> {
    const attribution = attributionSource ?? currentTurnAttribution ?? {};
    const commandId = attribution['mitzo.command.id'];
    return {
      // The runtime label comes from the call site: this loop also serves
      // OpenAI Responses and Gemini harness streams, not just the Claude SDK.
      ...(options?.usageRuntime ? { runtime: options.usageRuntime } : {}),
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(commandId && commandId !== 'unknown' ? { commandId } : {}),
      ...(attribution['mitzo.account.id'] && attribution['mitzo.account.id'] !== 'unknown'
        ? { accountId: attribution['mitzo.account.id'] }
        : {}),
      ...(attribution['mitzo.route'] && attribution['mitzo.route'] !== 'unknown'
        ? { route: attribution['mitzo.route'] }
        : {}),
      ...(model ? { model } : {}),
    };
  }

  /** End the open parent turn span, recording its provider-reported usage. */
  function endCurrentTurnSpan(): void {
    if (!currentTurnSpan) return;
    const span = currentTurnSpan;
    currentTurnSpan = null;
    const tracker = currentTurnUsage;
    currentTurnUsage = null;
    span.setAttribute('turn.block_count', turnBlockCount);
    span.setStatus({ code: SpanStatusCode.OK });
    if (tracker) {
      const attribution = currentTurnAttribution ?? {};
      // Missing or unselected attribution is not proof of an operator turn;
      // classifyTurnTrigger records unknown instead of guessing.
      const triggerKind: TurnTriggerKind = classifyTurnTrigger(
        attribution['mitzo.command.id'],
        options?.turnTriggerLookups ?? {},
      );
      const meta: TurnUsageMeta = {
        ...usageMeta(tokenModel),
        triggerKind,
        turnIndex: currentTurnStartIndex,
      };
      const usage = tracker.finish();
      // Renderer-only turns carry no provider usage and stay unrecorded.
      if (usage) recordTurnUsage(span, usage, meta, turnUsageSessionKey);
    }
    span.end();
  }

  function forceFlushPendingMessage(session: { currentSnapshot: MessageSnapshot | null }) {
    if (!pendingMessageEnd) return;
    for (const { blockId: bid, snapshot: snap, tool: toolEntry } of messageState.closeOpen()) {
      if (snap) {
        if (toolEntry) {
          let toolInput: Record<string, unknown> = {};
          try {
            toolInput = JSON.parse(toolEntry.inputBuf || '{}');
          } catch {
            /* empty */
          }
          emit(
            v2('block_end', {
              messageId: messageState.messageId,
              blockId: bid,
              blockType: 'tool_use',
              toolName: toolEntry.name,
              toolId: toolEntry.id,
              input: summarizeToolInput(toolEntry.name, toolInput),
            }),
          );
        } else {
          emit(
            v2('block_end', {
              messageId: messageState.messageId,
              blockId: bid,
              blockType: snap.blockType,
            }),
          );
        }
      }
    }
    emit(pendingMessageEnd);
    pendingMessageEnd = null;
    completedReplySnippet = extractSnippet(
      session.currentSnapshot?.blocks ?? [],
      NOTIFY_SNIPPET_MAX_CHARS,
    );
    messageState.clear();
    session.currentSnapshot = null;
  }

  log.info('query loop started', { clientId });

  // If the SDK yields no events within QUERY_FIRST_EVENT_TIMEOUT_MS, abort
  // the query and surface an error to the client. This unblocks turns where
  // the configured model is unreachable (e.g. requested via Vertex AI before
  // that model has landed there) and would otherwise hang indefinitely.
  let firstEventReceived = false;
  let firstEventOutcomeReported = false;
  const reportFirstEventOutcome = (error?: Error) => {
    if (firstEventOutcomeReported) return;
    firstEventOutcomeReported = true;
    options?.onFirstEventOutcome?.(error);
  };
  let terminalOutcomeReported = false;
  const claudeSignals = new ClaudeProviderSignals();
  // Delivery evidence for modality classification: images that entered this
  // conversation's history (initial prompt or tool results) are re-sent by
  // every later turn. The flag persists until a successful history repair
  // proves the transcript no longer carries image blocks.
  const imagesInConversationHistory = options?.imagesInConversationHistory ?? {
    current: !!options?.initialImages?.length,
  };
  const runtimeNoticeIds = new Set<string>();
  const persistenceNotices = new Set<string>();
  const reportTerminalOutcome = (error?: Error) => {
    if (terminalOutcomeReported) return;
    terminalOutcomeReported = true;
    options?.onTerminalOutcome?.(error);
  };
  let timedOut = false;
  const firstEventTimer = setTimeout(() => {
    if (!firstEventReceived) {
      timedOut = true;
      abortController.abort();
    }
  }, QUERY_FIRST_EVENT_TIMEOUT_MS);

  try {
    // outer try ensures span.end() always fires
    try {
      for await (const msg of replayUnstreamedAssistantMessages(q, {
        replayed: ({ messageId, blockCount, duplicateBlockCount, skippedBlockTypes }) => {
          const detail = {
            clientId,
            code: 'sdk_unstreamed_assistant_replayed',
            nativeMessageId: messageId,
            blockCount,
            ...(duplicateBlockCount ? { duplicateBlockCount } : {}),
            ...(skippedBlockTypes.length ? { skippedBlockTypes } : {}),
          };
          if (skippedBlockTypes.length)
            log.warn('Unstreamed assistant message has unsupported blocks', detail);
          else log.info('Replayed unstreamed assistant message', detail);
        },
        suppressedLateStream: ({ messageId }) =>
          log.warn('Dropped late stream for replayed assistant message', {
            clientId,
            code: 'sdk_late_stream_suppressed',
            nativeMessageId: messageId,
          }),
      })) {
        if (isSdkQueryRetiredEvent(msg)) {
          const session = currentOwnerSession();
          if (!session) break;
          retireUnresolvedChildren(session, 'native_query_retirement');
          continue;
        }
        if (!firstEventReceived) {
          firstEventReceived = true;
          clearTimeout(firstEventTimer);
          try {
            options?.onFirstSdkEvent?.(msg.type === 'result' && msg.is_error === true);
          } catch (cause) {
            log.warn('First SDK event observer failed', {
              code: 'first_sdk_event_observer_failed',
              clientId,
              errorName: cause instanceof Error ? cause.name : typeof cause,
            });
          }
          reportFirstEventOutcome(
            msg.type === 'result' && msg.is_error === true
              ? new Error('Provider returned an error result as its first event')
              : undefined,
          );
          // Session state machine: mark ACTIVE on first SDK event (resume path)
          const sid = resolvedSessionId || currentOwnerSession()?.sessionId;
          if (store && sid) {
            store.setSessionState(sid, 'ACTIVE', { clientId, reason: 'first_sdk_event' });
          }
        }
        const currentSession = currentOwnerSession();
        if (!currentSession) break;
        if (!resolvedSessionId && currentSession.sessionId) {
          resolvedSessionId = currentSession.sessionId;
          flushPreSessionBuffer();
          // Resumed sessions: load goalId from store so usage reporting works
          if (store && !resolvedGoalId) {
            const existingSession = store.getSession(resolvedSessionId);
            if (existingSession?.goalId) {
              resolvedGoalId = existingSession.goalId;
              log.info('resumed session goal', {
                sessionId: resolvedSessionId,
                goalId: resolvedGoalId,
              });
            }
          }
        }

        log.debug('sdk event', { clientId, type: msg.type });

        // Native account evidence for this SDK process. Before the first
        // assistant event resolves the session, the event's own id is the only
        // one this process has.
        const signalSessionId =
          currentSession.sessionId ||
          resolvedSessionId ||
          (typeof msg.session_id === 'string' ? msg.session_id : '');
        const signalProvider = currentSession.accountBinding?.provider;
        claudeSignals.observe(msg, signalSessionId, signalProvider);
        const runtimeNotice = claudeRuntimeNotice(msg, signalSessionId, signalProvider);
        if (runtimeNotice) {
          if (abortController.signal.aborted || runtimeNoticeIds.has(runtimeNotice.correlationId))
            continue;
          if (runtimeNoticeIds.size >= 256)
            runtimeNoticeIds.delete(runtimeNoticeIds.values().next().value!);
          runtimeNoticeIds.add(runtimeNotice.correlationId);
          retainRuntimeFailure(runtimeNotice.correlationId, msg, () =>
            log.warn('Claude reported a request failure', {
              stage: runtimeNotice.stage,
              code: runtimeNotice.code,
              correlationId: runtimeNotice.correlationId,
              sessionId: resolvedSessionId,
              ...claudeSignals.diagnostic(),
            }),
          );
          emit(v2('error', runtimeNotice));
          continue;
        }

        const observedMessageId = messageState.messageId;

        if (!msg.parent_tool_use_id && currentSession.accountBinding) {
          const message =
            msg.type === 'stream_event'
              ? (msg.event as { type?: string; message?: { model?: unknown } })
              : msg.type === 'assistant'
                ? { type: 'message_start', message: msg.message as { model?: unknown } }
                : undefined;
          if (message?.type === 'message_start' || msg.type === 'provider_turn_start') {
            turnAccountBinding ??= { ...currentSession.accountBinding, model: null };
          }
          // Native adapters may synthesize model names from their selection.
          // Only the raw Claude SDK stream establishes model provenance here;
          // other runtimes still establish completed account use with no model.
          if (
            msg.renderer_only !== true &&
            ['anthropic-vertex', 'anthropic-claude', 'anthropic-api'].includes(
              currentSession.accountBinding.provider,
            ) &&
            message?.type === 'message_start' &&
            typeof message.message?.model === 'string' &&
            message.message.model
          ) {
            const model = message.message.model;
            primaryModels.set(model, { ...currentSession.accountBinding, model });
          }
        }

        if (msg.type === 'assistant') {
          const parentToolUseId = msg.parent_tool_use_id as string | undefined;

          // An assistant envelope ends one model message, not the task. The
          // foreground Agent result or SDK task notification establishes outcome.
          if (parentToolUseId) continue;

          // Turn complete — defer message_end until all blocks are closed.
          if (messageState.messageId) {
            pendingMessageEnd = v2('message_end', {
              messageId: messageState.messageId,
              ...(msg.session_id ? { sessionId: msg.session_id } : {}),
            });
            tryFlushMessageEnd(currentSession);
          }
          // Capture session ID on first assistant event.
          if ((!currentSession.sessionId || initialPromptPending) && msg.session_id) {
            initialPromptPending = false;
            resolvedSessionId = msg.session_id as string;
            flushPreSessionBuffer();
            span.setAttribute('session.id', resolvedSessionId);
            registry.setSessionId(clientId, resolvedSessionId);
            onSessionResolved?.(resolvedSessionId);
            emit({
              type: 'session_id',
              sessionId: msg.session_id,
              ...(options?.initialClientMsgId ? { clientMsgId: options.initialClientMsgId } : {}),
            });
            // Update session index with SDK session ID
            if (currentSession.wtId) {
              try {
                const repoPath = process.env.REPO_PATH || '';
                updateSessionSdkId(repoPath, currentSession.wtId, resolvedSessionId);
              } catch {
                // best-effort — session index write failure is non-fatal
              }
            }
            // Controller-owned routes may have accepted this exact command before
            // native startup. Its public text must not become the SDK envelope.
            const initialAlreadyAccepted = !!(
              options?.initialClientMsgId &&
              store?.hasUserMessage(resolvedSessionId, options.initialClientMsgId)
            );
            // Persist session metadata (including initial prompt) to durable store
            if (store) {
              const now = Date.now();
              const initialMessageId = options?.initialClientMsgId ?? `umsg-${now}-init`;
              store.upsertSession({
                sessionId: resolvedSessionId,
                cwd: currentSession.cwd,
                mode: currentSession.mode,
                branch: currentSession.branch,
                ...(currentSession.worktreePath ? { wtId: currentSession.wtId } : {}),
                ...(initialPrompt && !initialAlreadyAccepted
                  ? { initialPrompt, initialMessageId }
                  : {}),
                ...(currentSession.telosTaskId ? { telosTaskId: currentSession.telosTaskId } : {}),
                ...(currentSession.agentName ? { agentName: currentSession.agentName } : {}),
                ...(currentSession.bootContext
                  ? { bootContext: JSON.stringify(currentSession.bootContext) }
                  : {}),
              });
              if (initialPrompt && !initialAlreadyAccepted) {
                // Store the initial prompt as a user_message event so
                // extractRecentPrompts() can find it for auto-rename.
                emit({
                  v: 2,
                  type: 'user_message',
                  ts: now,
                  messageId: initialMessageId,
                  text: initialPrompt,
                  ...(options?.initialImages?.length ? { images: options.initialImages } : {}),
                  ...(options?.initialSourceSnapshots?.length
                    ? { sourceSnapshots: options.initialSourceSnapshots }
                    : {}),
                  ...(options?.initialContextBlocks?.length
                    ? { contextBlocks: options.initialContextBlocks }
                    : {}),
                });
                store.updateLastSpeaker(resolvedSessionId, 'user');
                // Trigger auto-rename — tryAutoRename handles the increment
                onInitialPrompt?.(resolvedSessionId);
              }
            }

            // Auto-create goal in ContexGin Goal Registry (awaited at session end)
            if (initialPrompt && resolvedSessionId) {
              goalTitle = deriveGoalTitle(initialPrompt);
              goalCreationPromise = createGoal(goalTitle, {
                description: initialPrompt.length > 80 ? initialPrompt.slice(0, 500) : undefined,
              }).catch((err: unknown) => {
                log.warn('goal creation promise rejected', {
                  error: err instanceof Error ? err.message : String(err),
                });
                return null;
              });
            }
          }
        } else if (msg.type === 'provider_turn_start') {
          options?.onTurnStart?.(clientId);
          // Codex renderer messages are blocks within a provider turn. Count the
          // explicit turn start once, including when no renderable block arrives.
          doneSent = false;
          turnIndex++;
          nativeUsage = true;
          observeTokenModel(msg.model);
          if (observedSessionTokens === undefined) contextCeiling = 0;
          emitTokenUpdate({
            agentContext: agentContextTokens,
            contextCeiling,
            turnIndex,
            ...nativeUsageFields(),
            ...compactionFields(),
          });
        } else if (msg.type === 'provider_usage') {
          nativeUsage = true;
          observeTokenModel(msg.model);
          tokenLimits = tokenModel
            ? (runtimeTokenLimits(tokenModel, msg.contextCeiling) ?? {
                model: tokenModel,
                source: 'unknown',
                stale: false,
              })
            : null;
          agentContextTokens = msg.agentContext as number;
          contextCeiling = msg.contextCeiling as number;
          observedSessionTokens = msg.sessionTotal as number;
          emitTokenUpdate({
            agentContext: agentContextTokens,
            contextCeiling,
            turnIndex,
            ...nativeUsageFields(),
            ...compactionFields(),
          });
        } else if (msg.type === 'result') {
          nativeStreamMessageId = null;
          log.info('result received', { clientId, sessionId: msg.session_id });
          const snippet = currentSession.currentSnapshot
            ? extractSnippet(currentSession.currentSnapshot.blocks, NOTIFY_SNIPPET_MAX_CHARS)
            : completedReplySnippet;
          forceFlushPendingMessage(currentSession);
          completedReplySnippet = '';
          closeUnconfirmedCompaction();
          // Extract usage data from SDK result event
          const result = msg as SdkResultEvent;
          // Classify a top-level Claude error result from native account
          // evidence before any consumer settles it. A Stop, steer or abort also
          // ends in an error result and is never relabelled as a provider limit.
          const resultTopLevel = !msg.parent_tool_use_id;
          // Backstop for streams whose runtime emits neither message_delta nor
          // message_stop for a parent turn (e.g. unstreamed assistant replay):
          // a top-level result proves the turn completed.
          if (resultTopLevel) endCurrentTurnSpan();
          const resultToolsStarted = claudeSignals.toolsStarted;
          let resultDiagnosticId: string | undefined;
          if (result.is_error === true && resultTopLevel) {
            resultDiagnosticId = randomUUID();
            // The serving model's id when the turn produced one, else the bound
            // selection: a first-turn rejection carries no assistant message
            // that would report the API's full model id.
            const servingModel = tokenModel ?? currentSession.accountBinding?.model;
            const classified =
              !result.provider_failure &&
              currentSession.userInterruptRequested !== true &&
              msg.account_use_cancelled !== true &&
              !abortController.signal.aborted
                ? claudeSignals.classify({
                    correlationId: resultDiagnosticId,
                    accountLabel: currentSession.accountBinding?.accountLabel,
                    imageInTurn: imagesInConversationHistory.current,
                    modelTextOnly:
                      !!servingModel &&
                      !modelAcceptsImagesForBinding(currentSession.accountBinding, servingModel),
                  })
                : undefined;
            if (classified) result.provider_failure = classified;
            // The sanitized cause of every failed result, classified or not.
            // The raw native result stays host-internal under the same id. A
            // classified failure already warns below ('provider turn failed').
            const diagnosticId = resultDiagnosticId;
            const classifiedFailure = !!result.provider_failure;
            const write = (message: string, context: Record<string, unknown>) =>
              classifiedFailure ? log.info(message, context) : log.warn(message, context);
            retainRuntimeFailure(diagnosticId, msg, () =>
              write('provider result failed', {
                code: 'provider_result_failed',
                stage: 'provider_result',
                clientId,
                sessionId: msg.session_id,
                correlationId: diagnosticId,
                provider: currentSession.accountBinding?.provider,
                classifiedCategory: result.provider_failure?.category,
                ...claudeSignals.diagnostic(msg),
              }),
            );
          }
          if (resultTopLevel) claudeSignals.endTurn();
          await options?.onResult?.(
            clientId,
            result,
            parentInputCorrelationAmbiguous ? undefined : pendingParentInputUuid,
            { toolsStarted: resultToolsStarted },
          );
          pendingParentInputUuid = undefined;
          parentInputCorrelationAmbiguous = false;
          parentTurnActive = false;
          compactionPointDue = true;
          if (tokenModel && result.modelUsage && Object.hasOwn(result.modelUsage, tokenModel)) {
            const usage = result.modelUsage[tokenModel];
            const reported = runtimeTokenLimits(
              tokenModel,
              usage?.contextWindow,
              usage?.maxOutputTokens,
            );
            if (reported) {
              tokenLimits = reported;
              contextCeiling = tokenLimitCeiling(reported);
            }
          }
          const isError = result.is_error === true;
          // A user Stop or steer ends the running turn with an error result.
          // Consume the marker here so it never applies to a later turn.
          const userInterrupted =
            !msg.parent_tool_use_id && currentSession.userInterruptRequested === true;
          if (!msg.parent_tool_use_id) currentSession.userInterruptRequested = false;
          if (
            !isError &&
            !result.provider_failure &&
            msg.account_use_cancelled !== true &&
            !msg.parent_tool_use_id &&
            !abortController.signal.aborted
          ) {
            try {
              for (const binding of primaryModels.values())
                options?.onSuccessfulAccountUse?.(binding);
              if (!primaryModels.size && turnAccountBinding)
                options?.onSuccessfulAccountUse?.(turnAccountBinding);
            } catch {
              log.warn('could not record successful account use', { clientId });
            }
          }
          primaryModels.clear();
          turnAccountBinding = undefined;
          const providerFailure = isError ? result.provider_failure : undefined;
          const toolFailureNotice = msg.tool_failure_notice === true && !providerFailure;
          if (toolFailureNotice) {
            const failure = ToolFailureSchema.safeParse(msg.tool_failure);
            // Name the uncertain operation and its original request ID when known.
            const operations = uncertainOperationsNotice(
              msg.uncertain_operations,
              msg.uncertain_operation_count,
            );
            emit(
              v2('error', {
                error:
                  operations ??
                  (failure.success
                    ? toolFailureAction(failure.data)
                    : 'The last tool did not finish successfully and the agent ended the turn without a follow-up. You can send a message to continue. Check the tool result before retrying.'),
              }),
            );
          }
          // Claude Code could not resume this chat's saved conversation: the CLI
          // exited before running anything. Without a named notice the turn
          // ended silently, and every later resume failed the same way.
          const missingSessionId =
            (typeof msg.session_id === 'string' && msg.session_id) || resolvedSessionId;
          const missingConversation =
            isError &&
            !providerFailure &&
            Boolean(missingSessionId) &&
            isMissingAgentConversation(result.errors);
          if (missingConversation && missingSessionId) {
            const noticeSeq = emit(
              missingAgentConversationNotice(missingSessionId),
              missingSessionId,
            );
            recordMissingAgentConversation(store, missingSessionId, noticeSeq, 'provider_result');
            // The CLI has already exited. End the session before announcing the
            // turn's end, so a message sent at once takes the fresh-start path
            // instead of joining an input queue that nothing will read again.
            cleanupMissingAgentConversationRuntime(() => {
              currentSession.inputQueue?.close();
              store?.setSessionState(missingSessionId, 'ENDED', {
                clientId,
                reason: 'agent_conversation_missing',
              });
            }, missingSessionId);
          }
          caughtError ||= isError;
          if (isError) {
            reportTerminalOutcome(
              new Error(providerFailure?.message ?? 'Provider returned an error result'),
            );
          }
          if (providerFailure) {
            const telemetry = providerFailureTelemetry(providerFailure);
            log.warn('provider turn failed', {
              clientId,
              sessionId: msg.session_id,
              ...telemetry,
            });
            span.setAttribute('provider.failure.category', providerFailure.category);
            span.setAttribute('provider.failure.retryable', providerFailure.retryable);
            span.setAttribute('provider.failure.ambiguous', providerFailure.ambiguous);
            span.setAttribute('provider.failure.attempt', providerFailure.attempt);
            span.setAttribute('provider.failure.correlation_id', providerFailure.correlationId);
            if (providerFailure.code)
              span.setAttribute('provider.failure.code', providerFailure.code);
            if (providerFailure.retryAfterMs)
              span.setAttribute('provider.failure.retry_after_ms', providerFailure.retryAfterMs);
            emit(
              v2('error', {
                error: providerFailure.message,
                providerFailure,
              }),
            );
          } else if (
            isError &&
            !toolFailureNotice &&
            !missingConversation &&
            !msg.parent_tool_use_id &&
            !userInterrupted &&
            msg.account_use_cancelled !== true &&
            !abortController.signal.aborted
          ) {
            // An error result the provider did not classify still ends the
            // turn. Without this typed, durable error the session_end's
            // terminalReason "failed" is the only trace and every client
            // shows just the user's prompt. Its sanitized cause was logged
            // under the same correlation id (provider_result_failed); the raw
            // native result is retained host-internally, never published.
            const correlationId = resultDiagnosticId ?? randomUUID();
            log.warn('provider turn ended in an unclassified error result', {
              code: 'provider_turn_failed',
              stage: 'provider_result',
              clientId,
              sessionId: msg.session_id,
              correlationId,
            });
            emit(
              v2('error', {
                code: 'provider_turn_failed',
                stage: 'provider_result',
                correlationId,
                error: UNCLASSIFIED_TURN_FAILURE,
              }),
            );
          }
          const usageData = {
            inputTokens: result.usage?.input_tokens ?? 0,
            outputTokens: result.usage?.output_tokens ?? 0,
            cacheReadTokens: result.usage?.cache_read_input_tokens ?? 0,
            cacheCreationTokens: result.usage?.cache_creation_input_tokens ?? 0,
            totalCostUsd: result.total_cost_usd ?? 0,
            numTurns: result.num_turns ?? turnIndex,
            durationMs: result.duration_ms ?? 0,
            durationApiMs: result.duration_api_ms ?? 0,
          };

          // Persist usage to durable store
          if (store && resolvedSessionId) {
            store.recordUsage(resolvedSessionId, usageData);
          }

          const sdkTokens =
            usageData.inputTokens +
            usageData.outputTokens +
            usageData.cacheReadTokens +
            usageData.cacheCreationTokens;
          // Use the higher of SDK's reported total and our live tally
          // (SDK may undercount if sub-agent tokens aren't included in result.usage)
          currentSession.cumulativeSessionTokens = Math.max(sdkTokens, liveSessionTokens);
          currentSession.cumulativeCostUsd = usageData.totalCostUsd;

          emitTokenUpdate({
            agentContext: agentContextTokens,
            contextCeiling,
            sessionTotal: currentSession.cumulativeSessionTokens,
            ...nativeUsageFields(),
            numTurns: usageData.numTurns,
            turnIndex,
            ...compactionFields(),
          });

          // Resolve goal creation (if pending) and report usage
          if (goalCreationPromise && resolvedSessionId) {
            const goalId = await goalCreationPromise;
            if (goalId) {
              resolvedGoalId = goalId;
              store?.upsertSession({ sessionId: resolvedSessionId, goalId });
              log.info('session linked to goal', { sessionId: resolvedSessionId, goalId });
            }
            goalCreationPromise = undefined;
          }

          if (resolvedGoalId && resolvedSessionId) {
            // Compute deltas to avoid double-counting in multi-turn sessions
            const deltaUsage = {
              inputTokens: usageData.inputTokens - lastReportedUsage.inputTokens,
              outputTokens: usageData.outputTokens - lastReportedUsage.outputTokens,
              cacheReadTokens: usageData.cacheReadTokens - lastReportedUsage.cacheReadTokens,
              cacheCreationTokens:
                usageData.cacheCreationTokens - lastReportedUsage.cacheCreationTokens,
              costUsd: usageData.totalCostUsd - lastReportedUsage.totalCostUsd,
              turns: usageData.numTurns - lastReportedUsage.numTurns,
              durationMs: usageData.durationMs - lastReportedUsage.durationMs,
              durationApiMs: usageData.durationApiMs - lastReportedUsage.durationApiMs,
            };
            lastReportedUsage = { ...usageData };

            reportUsage(resolvedGoalId, {
              source: 'mitzo_session',
              sourceId: resolvedSessionId,
              sourceLabel: initialPrompt
                ? `Mitzo: ${goalTitle ?? deriveGoalTitle(initialPrompt)}`
                : `Mitzo session ${resolvedSessionId}`,
              ...deltaUsage,
              metadata: {
                cwd: currentSession.cwd,
                mode: currentSession.mode,
              },
            });
          }

          span.setAttribute('session.num_turns', usageData.numTurns);
          span.setAttribute('session.total_tokens', currentSession.cumulativeSessionTokens);
          span.setAttribute('session.duration_ms', usageData.durationMs);
          span.setAttribute('session.cost_usd', usageData.totalCostUsd);
          doneSent = true;
          const completionSeq = emit(
            v2('session_end', {
              sessionId: msg.session_id,
              usage: usageData,
              ...(isError ? { terminalReason: 'failed' } : {}),
              ...(providerFailure ? { providerFailure } : {}),
            }),
          );
          const resultSid = (msg.session_id as string) || currentSession.sessionId;
          if (resultSid) {
            const record = isError ? recordTurnFailureNotification : recordTurnNotification;
            record(
              resultSid,
              completionSeq ?? Date.now(),
              isError
                ? (providerFailure?.message ??
                    'The request failed. Open the chat to review its status.')
                : snippet,
              store?.getSession(resultSid)?.summary ?? undefined,
              !registry.isAttached(clientId) && !connRegistry?.hasOpenWatchers(resultSid),
            );
          }
          if (resultSid && connRegistry?.hasOpenWatchers(resultSid)) {
            for (const { connectionId: cid } of connRegistry.getConnectionsWatching(
              resultSid,
              true,
            )) {
              const conn = connRegistry.get(cid);
              if (conn?.activeSession === resultSid) {
                connRegistry.setActive(cid, null);
              }
            }
          }
          if (
            !isError &&
            snippet &&
            !registry.isAttached(clientId) &&
            !hasPermissionNotificationOwner()
          ) {
            const sid = (msg.session_id as string) || currentSession.sessionId;
            const sessionTitle = sid ? (store?.getSession(sid)?.summary ?? undefined) : undefined;
            for (const [channel, send] of [
              ['ntfy', ntfyTurnComplete],
              ['pushover', pushoverTurnComplete],
            ] as const) {
              void send(sid, snippet, sessionTitle).catch((err: unknown) => {
                log.warn('Legacy SDK completion notification failed', {
                  stage: 'notification_delivery',
                  code: 'legacy_completion_transport_failed',
                  sessionId: sid,
                  channel,
                  err,
                });
              });
            }
          }
          options?.onTurnEnd?.(clientId);
          await options?.onResultDelivered?.();
        } else if (msg.type === 'stream_event') {
          const evt = msg.event as Record<string, unknown> | undefined;
          log.debug('stream event', { clientId, evtType: evt?.type });

          if (evt?.type === 'message_start') {
            // A resumed SDK stream can contain multiple turns. A result marks only
            // the preceding turn complete, so a later turn must be eligible for
            // the finally-path session_end when it is stopped or interrupted.
            doneSent = false;
            const parentToolUseId = msg.parent_tool_use_id as string | undefined;

            // Subagent message_start — emit subagent_start instead of normal message_start
            if (parentToolUseId) {
              if (terminalSubagents.has(parentToolUseId)) continue;
              const parentBlockId = toolIdToBlockId.get(parentToolUseId);
              const apiMsg = evt.message as Record<string, unknown> | undefined;
              const subagentMessageId = (apiMsg?.id as string | undefined) ?? `msg-${randomUUID()}`;
              // Subagent turns report their own model; usage lines must never
              // inherit the parent's.
              const subagentModel =
                typeof apiMsg?.model === 'string' && apiMsg.model ? apiMsg.model : undefined;

              if (parentBlockId && agentToolIds.has(parentToolUseId)) {
                const parentMessageId = toolIdToMessageId.get(parentToolUseId);
                if (parentMessageId) parentMessageByChild.set(subagentMessageId, parentMessageId);
                parentToolByChild.set(subagentMessageId, parentToolUseId);
                const existing = activeSubagents.get(parentToolUseId);

                if (existing) {
                  // Multi-turn subagent: end previous turn span, start a new one
                  if (existing.turnSpan) {
                    const usage = existing.usageTracker.finish();
                    if (usage) {
                      recordTurnUsage(
                        existing.turnSpan,
                        usage,
                        {
                          ...usageMeta(existing.model, existing.attribution),
                          turnIndex: existing.turnIndex,
                          subagent: true,
                        },
                        turnUsageSessionKey,
                      );
                    }
                    existing.turnSpan.setStatus({ code: SpanStatusCode.OK });
                    existing.turnSpan.end();
                  }
                  existing.usageTracker = new TurnUsageTracker();
                  existing.model = subagentModel ?? existing.model;
                  existing.attribution = currentTurnAttribution ?? undefined;
                  existing.turnIndex += 1;
                  existing.subagentMessageId = subagentMessageId;
                  existing.subagentBlockIdByIndex.clear();
                  existing.subagentToolInputBuffers.clear();

                  const subTurnCtx = existing.span
                    ? trace.setSpan(context.active(), existing.span)
                    : context.active();
                  existing.turnSpan = tracer.startSpan('subagent.turn', {}, subTurnCtx);
                  existing.turnSpan.setAttribute('subagent.turn.index', existing.turnIndex);
                } else {
                  // First turn: create subagent span under the parent tool span
                  const parentToolSpan = toolSpans.get(parentToolUseId);
                  if (!parentToolSpan) {
                    log.warn('subagent parent tool span not found', {
                      parentBlockId,
                      parentToolUseId,
                    });
                  }
                  const subagentParentCtx = parentToolSpan
                    ? trace.setSpan(context.active(), parentToolSpan)
                    : context.active();
                  const subagentSpan = tracer.startSpan('subagent', {}, subagentParentCtx);
                  subagentSpan.setAttribute('subagent.parent_tool_id', parentToolUseId);
                  subagentSpan.setAttribute('subagent.message_id', subagentMessageId);

                  // Start first turn span under the subagent span
                  const subTurnCtx = trace.setSpan(context.active(), subagentSpan);
                  const subTurnSpan = tracer.startSpan('subagent.turn', {}, subTurnCtx);
                  subTurnSpan.setAttribute('subagent.turn.index', 0);

                  activeSubagents.set(parentToolUseId, {
                    parentBlockId,
                    parentToolName: 'Agent',
                    taskId: null,
                    subagentMessageId,
                    subagentBlockIdByIndex: new Map(),
                    subagentToolInputBuffers: new Map(),
                    usage: null,
                    usageTracker: new TurnUsageTracker(),
                    model: subagentModel,
                    attribution: currentTurnAttribution ?? undefined,
                    span: subagentSpan,
                    turnSpan: subTurnSpan,
                    turnIndex: 0,
                    toolSpans: new Map(),
                    startedAt: Date.now(),
                  });
                }

                // Extract usage from message_start
                const msgUsage = (apiMsg as Record<string, unknown> | undefined)?.usage as
                  Record<string, number> | undefined;
                if (msgUsage) {
                  activeSubagents.get(parentToolUseId)!.usage = {
                    inputTokens: msgUsage.input_tokens ?? 0,
                    outputTokens: msgUsage.output_tokens ?? 0,
                    cacheReadTokens: msgUsage.cache_read_input_tokens ?? 0,
                    cacheCreationTokens: msgUsage.cache_creation_input_tokens ?? 0,
                  };
                }
                // Provider-reported usage of the subagent's current turn span.
                activeSubagents
                  .get(parentToolUseId)!
                  .usageTracker.seed(msgUsage, { rendererOnly: msg.renderer_only === true });

                if (!existing && !startedSubagents.has(parentToolUseId)) {
                  startedSubagents.add(parentToolUseId);
                  emit(
                    v2('subagent_start', {
                      parentBlockId,
                      parentToolId: parentToolUseId,
                      subagentMessageId,
                    }),
                  );
                }
                log.info(existing ? 'subagent new turn' : 'subagent started', {
                  clientId,
                  parentToolId: parentToolUseId,
                  subagentMessageId,
                  ...(existing ? { turnIndex: existing.turnIndex } : {}),
                });
              } else reportUncorrelatedChild(parentToolUseId);
              // Don't process parent turn logic for subagent message_start
              continue;
            }

            parentTurnActive = true;
            options?.onTurnStart?.(clientId);

            // End previous turn span if still open (e.g. deferred message_end)
            endCurrentTurnSpan();
            forceFlushPendingMessage(currentSession);
            progressTracker.reset();
            blockCounter = 0;
            turnBlockCount = 0;
            const apiMsg = evt.message as Record<string, unknown> | undefined;
            nativeStreamMessageId =
              typeof apiMsg?.id === 'string' && apiMsg.id.length > 0 && apiMsg.id.length <= 2000
                ? apiMsg.id
                : null;
            currentSession.currentSnapshot = messageState.begin(
              (apiMsg?.id as string | undefined) ?? `msg-${randomUUID()}`,
            );
            lastContextMessageId = messageState.messageId;

            // Start turn child span under the session span
            currentTurnSpan = tracer.startSpan('turn', {}, context.active());
            currentTurnAttribution = options?.turnTraceAttributes?.();
            if (currentTurnAttribution) currentTurnSpan.setAttributes(currentTurnAttribution);
            currentTurnStartIndex = turnIndex;
            currentTurnSpan.setAttribute('turn.index', turnIndex);
            currentTurnSpan.setAttribute(
              'turn.message_id',
              currentSession.currentSnapshot.messageId,
            );
            // Write-only trace binding so operator reactions can cite this turn.
            recordMessageTurn({
              conversationId: resolvedSessionId ?? currentSession.sessionId ?? undefined,
              messageId: currentSession.currentSnapshot.messageId,
              traceId: currentTurnSpan.spanContext().traceId,
              attributes: currentTurnAttribution,
            });

            emit(v2('message_start', { messageId: messageState.messageId }));

            // Extract agent context from message_start usage.
            // Only track parent agent (parent_tool_use_id === null) — sub-agent
            // context windows are independent and shouldn't overwrite the parent gauge.
            // Sum input + cache_read + cache_creation for the true context window size
            // (with prompt caching, input_tokens alone can be as low as 1).
            const isParent =
              msg.parent_tool_use_id === null || msg.parent_tool_use_id === undefined;
            const msgUsage = (apiMsg as Record<string, unknown> | undefined)?.usage as
              Record<string, number> | undefined;
            // Provider-reported usage of this turn. Renderer-only synthetic
            // messages (Codex projection) carry no provider usage.
            currentTurnUsage = new TurnUsageTracker();
            currentTurnUsage.seed(msgUsage, { rendererOnly: msg.renderer_only === true });
            const msgInput = msgUsage ? (msgUsage.input_tokens ?? 0) : 0;
            const msgCacheRead = msgUsage ? (msgUsage.cache_read_input_tokens ?? 0) : 0;
            const msgCacheCreation = msgUsage ? (msgUsage.cache_creation_input_tokens ?? 0) : 0;
            const msgOutput = msgUsage ? (msgUsage.output_tokens ?? 0) : 0;
            // Input/cache tokens are cumulative (each API call re-sends the full
            // conversation), so take the latest value instead of summing.
            // Output tokens are fresh per call, so accumulate them.
            const msgContext = msgInput + msgCacheRead + msgCacheCreation;
            activeTurnOutputTokens = msgOutput;
            if (msgOutput > 0) cumulativeOutputTokens += msgOutput;
            if (msgContext > 0 || msgOutput > 0) {
              liveSessionTokens = msgContext + cumulativeOutputTokens;
            }

            if (isParent) {
              if (msg.renderer_only !== true) observeTokenModel(apiMsg?.model);
              if (msgContext > 0) {
                latestInputTokens = msgInput;
                latestCacheReadTokens = msgCacheRead;
                latestCacheCreationTokens = msgCacheCreation;
              }
              // A provider turn exists even when usage is reported only at completion.
              // OpenAI Responses starts the stream with zero usage and supplies the
              // authoritative counters in message_delta.
              if (msg.renderer_only !== true) turnIndex++;
              // A boundary after this belongs to a later compaction.
              successAwaitingBoundary = null;
              observeCompactionPoint();
              const totalContext = msgInput + msgCacheRead + msgCacheCreation;
              if (totalContext > 0) {
                agentContextTokens = totalContext;
                emitTokenUpdate({
                  agentContext: agentContextTokens,
                  contextCeiling,
                  turnIndex,
                  ...compactionFields(),
                });
              }
            }
          } else if (evt?.type === 'message_delta') {
            const isParent =
              msg.parent_tool_use_id === null || msg.parent_tool_use_id === undefined;
            if (isParent) {
              const usage = evt.usage as Record<string, number> | undefined;
              currentTurnUsage?.overlay(usage);
              const input = usage?.input_tokens ?? 0;
              const cacheRead = usage?.cache_read_input_tokens ?? 0;
              const cacheCreation = usage?.cache_creation_input_tokens ?? 0;
              const output = usage?.output_tokens ?? 0;
              const contextTokens = input + cacheRead + cacheCreation;

              if (contextTokens > 0) {
                latestInputTokens = input;
                latestCacheReadTokens = cacheRead;
                latestCacheCreationTokens = cacheCreation;
              }

              // Completion usage may repeat the output count seen at start, so only
              // add the increase for this turn. This also preserves partial-session
              // accounting if the terminal result never arrives.
              if (output > activeTurnOutputTokens) {
                cumulativeOutputTokens += output - activeTurnOutputTokens;
                activeTurnOutputTokens = output;
              }
              if (contextTokens > 0) agentContextTokens = contextTokens;
              if (contextTokens > 0 || output > 0) {
                liveSessionTokens = agentContextTokens + cumulativeOutputTokens;
                emitTokenUpdate({
                  agentContext: agentContextTokens,
                  contextCeiling,
                  turnIndex,
                  ...compactionFields(),
                });
              }
              // Harness streams (Responses, Gemini, adviser replay) have no
              // message_stop: the parent message_delta is their terminal
              // per-turn event. The Claude SDK emits its final message_delta
              // after the last assistant envelope, before message_stop, so
              // ending here captures completion usage on every runtime;
              // message_stop and the result handler are idempotent backstops.
              endCurrentTurnSpan();
            } else {
              // Subagent completion usage: the per-subagent turn span records
              // its own usage; the parent tracker must not absorb it.
              const parentToolUseId = msg.parent_tool_use_id as string | undefined;
              activeSubagents.get(parentToolUseId ?? '')?.usageTracker?.overlay(evt.usage);
            }
          } else if (evt?.type === 'content_block_start') {
            const parentToolUseId = msg.parent_tool_use_id as string | undefined;
            const subagent = parentToolUseId ? activeSubagents.get(parentToolUseId) : undefined;
            if (parentToolUseId && !subagent) continue;

            // Subagent content_block_start
            if (subagent) {
              const contentBlock = evt.content_block as Record<string, unknown> | undefined;
              const index = evt.index as number;
              const blockId = `child-b${childBlockCounter++}`;
              const blockType = contentBlock?.type as string | undefined;
              subagent.subagentBlockIdByIndex.set(index, {
                blockId,
                blockType: blockType ?? 'text',
              });

              if (blockType === 'thinking' || blockType === 'redacted_thinking') {
                emit(
                  v2('subagent_block_start', {
                    parentBlockId: subagent.parentBlockId,
                    subagentMessageId: subagent.subagentMessageId,
                    blockId,
                    blockType,
                  }),
                );
              } else if (blockType === 'tool_use') {
                const toolName = contentBlock!.name as string;
                const toolId = contentBlock!.id as string;
                subagent.subagentToolInputBuffers.set(index, {
                  name: toolName,
                  id: toolId,
                  inputBuf: '',
                });

                // Create OTel span for subagent tool under its turn span
                const subToolParent = subagent.turnSpan
                  ? trace.setSpan(context.active(), subagent.turnSpan)
                  : context.active();
                const subToolSpan =
                  subagent.toolSpans.get(toolId) ??
                  tracer.startSpan(`subagent.tool.${toolName}`, {}, subToolParent);
                subToolSpan.setAttribute('tool.name', toolName);
                subToolSpan.setAttribute('tool.id', toolId);
                subToolSpan.setAttribute('tool.latency_scope', 'input_to_result');
                subagent.toolSpans.set(toolId, subToolSpan);

                emit(
                  v2('subagent_block_start', {
                    parentBlockId: subagent.parentBlockId,
                    subagentMessageId: subagent.subagentMessageId,
                    blockId,
                    blockType: 'tool_use',
                    toolName,
                  }),
                );
              } else if (blockType === 'text') {
                emit(
                  v2('subagent_block_start', {
                    parentBlockId: subagent.parentBlockId,
                    subagentMessageId: subagent.subagentMessageId,
                    blockId,
                    blockType: 'text',
                  }),
                );
              }
              continue;
            }

            // Auto-init message context if SDK delivers blocks before message_start.
            // On the first turn, AssistantMessage can win the async iterator race
            // and the first content_block_start arrives before message_start.
            if (!messageState.messageId) {
              options?.onTurnStart?.(clientId);
              // Adjacent normalized blocks can finish distinct rendered rows in
              // one millisecond. Their public identities must remain distinct.
              currentSession.currentSnapshot = messageState.begin(`msg-${randomUUID()}`);
              lastContextMessageId = messageState.messageId;
              emit(v2('message_start', { messageId: messageState.messageId }));
            }
            const contentBlock = evt.content_block as Record<string, unknown> | undefined;
            const index = evt.index as number;
            const blockId = nextBlockId();
            const blockType = contentBlock?.type as string | undefined;
            messageState.start(
              index,
              blockId,
              blockType,
              blockType === 'tool_use'
                ? { name: contentBlock!.name as string, id: contentBlock!.id as string }
                : undefined,
            );
            log.debug('content block start', { clientId, blockType });

            if (blockType === 'thinking' || blockType === 'redacted_thinking') {
              log.info('thinking block detected', { clientId, blockType });
              emit(
                v2('block_start', {
                  messageId: messageState.messageId,
                  blockId,
                  blockType,
                }),
              );
            } else if (blockType === 'tool_use') {
              const toolName = contentBlock!.name as string;
              const toolId = contentBlock!.id as string;
              toolIdToBlockId.set(toolId, blockId); // Track toolId → blockId for subagent lookup
              if (toolName === 'Agent' || toolName === 'Task') agentToolIds.add(toolId);
              if (messageState.messageId) {
                toolIdToMessageId.set(toolId, messageState.messageId);
              }

              // Start tool child span under the current turn span
              const toolParent = currentTurnSpan
                ? trace.setSpan(context.active(), currentTurnSpan)
                : context.active();
              const toolSpan =
                toolSpans.get(toolId) ?? tracer.startSpan(`tool.${toolName}`, {}, toolParent);
              toolSpan.setAttribute('tool.name', toolName);
              toolSpan.setAttribute('tool.id', toolId);
              toolSpan.setAttribute('tool.latency_scope', 'input_to_result');
              toolSpans.set(toolId, toolSpan);

              emit(
                v2('block_start', {
                  messageId: messageState.messageId,
                  blockId,
                  blockType: 'tool_use',
                  toolName,
                }),
              );
            } else if (blockType === 'text') {
              emit(
                v2('block_start', {
                  messageId: messageState.messageId,
                  blockId,
                  blockType: 'text',
                }),
              );
            }
          } else if (evt?.type === 'content_block_delta') {
            const parentToolUseId = msg.parent_tool_use_id as string | undefined;
            const subagent = parentToolUseId ? activeSubagents.get(parentToolUseId) : undefined;
            if (parentToolUseId && !subagent) continue;

            // Subagent content_block_delta
            if (subagent) {
              const delta = evt.delta as Record<string, unknown> | undefined;
              const index = evt.index as number;
              const blockEntry = subagent.subagentBlockIdByIndex.get(index);
              const blockId = blockEntry?.blockId;

              if (delta?.type === 'text_delta' && blockId) {
                emit(
                  v2('subagent_block_delta', {
                    parentBlockId: subagent.parentBlockId,
                    subagentMessageId: subagent.subagentMessageId,
                    blockId,
                    blockType: 'text',
                    delta: delta.text as string,
                  }),
                );
              } else if (delta?.type === 'thinking_delta' && blockId) {
                emit(
                  v2('subagent_block_delta', {
                    parentBlockId: subagent.parentBlockId,
                    subagentMessageId: subagent.subagentMessageId,
                    blockId,
                    blockType: 'thinking',
                    delta: delta.thinking as string,
                  }),
                );
              } else if (delta?.type === 'input_json_delta') {
                const entry = subagent.subagentToolInputBuffers.get(index);
                if (entry) entry.inputBuf += delta.partial_json as string;
              }
              continue;
            }

            const delta = evt.delta as Record<string, unknown> | undefined;
            const index = evt.index as number;
            const entry = messageState.get(index);
            const blockId = entry?.blockId;

            if (delta?.type === 'text_delta' && blockId) {
              const text = delta.text as string;
              // Update snapshot
              const block = entry?.snapshot;
              if (block) block.content += text;
              emit(
                v2('block_delta', {
                  messageId: messageState.messageId,
                  blockId,
                  blockType: 'text',
                  delta: text,
                }),
              );
            } else if (delta?.type === 'thinking_delta' && blockId) {
              log.debug('thinking delta', { clientId });
              const text = delta.thinking as string;
              const block = entry?.snapshot;
              if (block) block.content += text;
              emit(
                v2('block_delta', {
                  messageId: messageState.messageId,
                  blockId,
                  blockType: 'thinking',
                  delta: text,
                }),
              );
            } else if (delta?.type === 'input_json_delta') {
              if (entry?.tool) entry.tool.inputBuf += delta.partial_json as string;
            }
          } else if (evt?.type === 'content_block_stop') {
            const parentToolUseId = msg.parent_tool_use_id as string | undefined;
            const subagent = parentToolUseId ? activeSubagents.get(parentToolUseId) : undefined;
            if (parentToolUseId && !subagent) continue;

            // Subagent content_block_stop
            if (subagent) {
              const index = evt.index as number;
              const blockEntry = subagent.subagentBlockIdByIndex.get(index);
              const blockId = blockEntry?.blockId;
              const toolEntry = subagent.subagentToolInputBuffers.get(index);

              if (toolEntry && blockId) {
                subagent.subagentToolInputBuffers.delete(index);
                let toolInput: Record<string, unknown> = {};
                try {
                  toolInput = JSON.parse(toolEntry.inputBuf || '{}');
                } catch {
                  /* malformed JSON */
                }
                const summarized = summarizeToolInput(toolEntry.name, toolInput);
                const rawInput = getRawInput(toolEntry.name, toolInput);

                emit(
                  v2('subagent_block_end', {
                    parentBlockId: subagent.parentBlockId,
                    subagentMessageId: subagent.subagentMessageId,
                    blockId,
                    blockType: 'tool_use',
                    toolName: toolEntry.name,
                    toolId: toolEntry.id,
                    input: summarized,
                    ...(rawInput ? { rawInput } : {}),
                  }),
                );
                const subToolSpan = subagent.toolSpans.get(toolEntry.id);
                subToolSpan?.addEvent('tool.input', {
                  'tool.name': toolEntry.name,
                  'tool.input': truncateForTrace(toolEntry.inputBuf).text,
                });

                log.info('subagent tool call', {
                  clientId,
                  parentToolId: parentToolUseId,
                  tool: toolEntry.name,
                  toolId: toolEntry.id,
                });
              } else if (blockId) {
                // Text or thinking block — use the stored blockType
                emit(
                  v2('subagent_block_end', {
                    parentBlockId: subagent.parentBlockId,
                    subagentMessageId: subagent.subagentMessageId,
                    blockId,
                    blockType: blockEntry!.blockType as 'text' | 'thinking',
                  }),
                );
              }
              continue;
            }

            const index = evt.index as number;
            const closed = messageState.close(index);
            if (!closed) continue;
            const blockId = closed.blockId;
            const toolEntry = closed.tool;

            if (toolEntry && blockId) {
              let toolInput: Record<string, unknown> = {};
              try {
                toolInput = JSON.parse(toolEntry.inputBuf || '{}');
              } catch {
                // malformed JSON — use empty input
              }
              const summarized = summarizeToolInput(toolEntry.name, toolInput);
              const rawInput = getRawInput(toolEntry.name, toolInput);

              const trInput = truncateForTrace(toolEntry.inputBuf);
              log.info('tool call', { clientId, tool: toolEntry.name, toolId: toolEntry.id });
              log.debug('tool call input', { clientId, toolId: toolEntry.id, input: trInput.text });

              // Input completion is not execution completion; wait for the matching result.
              const toolSpan = toolSpans.get(toolEntry.id);
              if (toolSpan) {
                toolSpan.addEvent('tool.input', {
                  'tool.name': toolEntry.name,
                  'tool.input': trInput.text,
                  ...(trInput.truncated ? { 'tool.input.truncated': true } : {}),
                });
              }

              // Mark snapshot block done with tool metadata.
              const block = closed.snapshot;
              if (block) {
                block.toolInput = summarized;
                block.rawInput = rawInput;
              }

              emit(
                v2('block_end', {
                  messageId: messageState.messageId,
                  blockId,
                  blockType: 'tool_use',
                  toolName: toolEntry.name,
                  toolId: toolEntry.id,
                  input: summarized,
                  ...(rawInput ? { rawInput } : {}),
                }),
              );

              // Intercept TodoWrite — emit structured progress events
              if (toolEntry.name === 'TodoWrite' && messageState.messageId) {
                const progressEvents = progressTracker.handleTodoWrite(
                  messageState.messageId,
                  toolEntry.id,
                  toolEntry.inputBuf,
                );
                for (const pe of progressEvents) {
                  emit(pe);
                }
              }
            } else if (blockId) {
              // Text or thinking block — mark done in snapshot, record in traces + logs.
              const block = closed.snapshot;
              if (block) {
                const bt = block.blockType;

                // Record content in turn span and logs
                if (block.content && (bt === 'thinking' || bt === 'text')) {
                  const tr = truncateForTrace(block.content);
                  if (currentTurnSpan) {
                    currentTurnSpan.addEvent(`block.${bt}`, {
                      'block.id': blockId,
                      'block.content': tr.text,
                      ...(tr.truncated ? { 'block.truncated': true } : {}),
                    });
                  }
                  log.info(`${bt} block complete`, {
                    clientId,
                    blockId,
                    blockType: bt,
                    contentLength: block.content.length,
                  });
                  log.debug(`${bt} block content`, { clientId, blockId, content: tr.text });
                }

                emit(
                  v2('block_end', {
                    messageId: messageState.messageId,
                    blockId,
                    blockType: bt,
                  }),
                );
              }
            }
            turnBlockCount++;
            tryFlushMessageEnd(currentSession);
          } else if (evt?.type === 'message_stop') {
            // Backstop: the span normally ends at the parent message_delta,
            // which already carries the complete usage. Claude-SDK-only event;
            // subagent streams end their own turn spans.
            if (!msg.parent_tool_use_id) endCurrentTurnSpan();
          }
        } else if (msg.type === 'system') {
          const subtype = (msg as Record<string, unknown>).subtype;
          const persistence = sdkPersistenceDiagnostic(msg, currentSession.sessionId ?? '');
          if (persistence) {
            if (persistenceNotices.has(persistence.correlationId)) continue;
            if (persistenceNotices.size >= 256)
              persistenceNotices.delete(persistenceNotices.values().next().value!);
            persistenceNotices.add(persistence.correlationId);
            retainSdkPersistenceFailure(persistence.correlationId, currentSession.sessionId!, msg);
            try {
              log.warn('Claude native persistence was not confirmed', {
                stage: persistence.stage,
                code: persistence.code,
                correlationId: persistence.correlationId,
                sessionId: resolvedSessionId,
              });
            } catch (cause) {
              sdkPersistenceFailure(
                persistence.correlationId,
                currentSession.sessionId!,
              )!.reportingCause = cause;
            }
            emit(v2('error', persistence));
            continue;
          }

          // Preserve lifecycle position durably; never infer a condensed message range.
          const compactResult = (msg as Record<string, unknown>).compact_result;
          const starting = subtype === 'status' && msg.status === 'compacting';
          const boundary = subtype === 'compact_boundary';
          const finishing =
            boundary ||
            (subtype === 'status' && (compactResult === 'success' || compactResult === 'failed'));
          if (starting || finishing) {
            if (starting) {
              boundaryAwaitingStatus = false;
              successAwaitingBoundary = null;
            }
            const duplicateStatus =
              !boundary && compactResult === 'success' && boundaryAwaitingStatus;
            if (duplicateStatus) boundaryAwaitingStatus = false;
            else {
              const id: string =
                typeof msg.compaction_id === 'string'
                  ? msg.compaction_id
                  : (activeCompactionId ??
                    (boundary ? successAwaitingBoundary : null) ??
                    randomUUID());
              const phase = starting
                ? 'compacting'
                : compactResult === 'failed'
                  ? 'failed'
                  : 'completed';
              const counted = phase === 'completed' && completedCompactions.has(id);
              // The boundary of a counted compaction only adds its token counts.
              if (!counted || (boundary && id === successAwaitingBoundary)) {
                compactionPhase = phase;
                const metadata = (msg.compact_metadata ?? {}) as Record<string, unknown>;
                const retained = metadata.preserved_messages as { uuids?: unknown } | undefined;
                emit(
                  v2('context_compaction', {
                    id,
                    phase,
                    afterMessageId: messageState.messageId ?? lastContextMessageId,
                    turnIndex,
                    ...(Number.isSafeInteger(metadata.pre_tokens)
                      ? { beforeTokens: metadata.pre_tokens }
                      : {}),
                    ...(Number.isSafeInteger(metadata.post_tokens)
                      ? { afterTokens: metadata.post_tokens }
                      : {}),
                    ...(Array.isArray(retained?.uuids)
                      ? {
                          retainedProviderMessageIds: retained.uuids.filter(
                            (value): value is string => typeof value === 'string',
                          ),
                        }
                      : {}),
                  }),
                );
                if (phase === 'completed' && !counted) {
                  completedCompactions.add(id);
                  numCompactions++;
                  compactionPointDue = true;
                }
                successAwaitingBoundary = phase === 'completed' && !boundary ? id : null;
                activeCompactionId = starting ? id : null;
                if (boundary) boundaryAwaitingStatus = !counted;
                emitTokenUpdate({
                  agentContext: agentContextTokens,
                  contextCeiling,
                  turnIndex,
                  numCompactions,
                  compactionPhase: phase,
                  ...nativeUsageFields(),
                });
              }
            }
          }

          // Track subagent task lifecycle for interrupt cancellation
          if (subtype === 'task_started') {
            const taskId = (msg as Record<string, unknown>).task_id as string | undefined;
            const toolUseId = (msg as Record<string, unknown>).tool_use_id as string | undefined;
            const runId = typeof msg.run_id === 'string' && msg.run_id ? msg.run_id : undefined;
            const previous = taskId ? taskRuns.get(taskId) : undefined;
            const sameRun = previous?.runId === runId;
            const newerRun =
              !!runId &&
              !!previous &&
              (previous.runId ? runId > previous.runId : previous.completed) &&
              previous.toolId !== toolUseId;
            // Duplicate and older starts cannot reopen a completed tool. A
            // resumed execution requires a newer native run and verified parent.
            const admittedRun =
              !previous ||
              (sameRun && !previous.completed && previous.toolId === toolUseId) ||
              newerRun;
            if (
              taskId &&
              toolUseId &&
              toolIdToBlockId.has(toolUseId) &&
              admittedRun &&
              !terminalSubagents.has(toolUseId)
            ) {
              taskRuns.set(
                taskId,
                rememberTaskRun(taskId, {
                  runId,
                  toolId: toolUseId,
                  completed: false,
                  ...(typeof msg.description === 'string'
                    ? { description: msg.description.slice(0, 2000) }
                    : {}),
                }),
              );
              currentSession?.activeTaskIds.set(taskId, toolUseId);
              startTaskChild(toolUseId, taskId);
              const subagent = activeSubagents.get(toolUseId);
              if (subagent) subagent.taskId = taskId;
              log.info('subagent task started', { clientId, taskId, toolUseId });
            } else if (taskId && !previous?.completed && admittedRun) {
              // Duplicate starts for a verified terminal tool carry no new uncertainty.
              if (!toolUseId || !toolIdToBlockId.has(toolUseId))
                reportUncorrelatedChild(toolUseId ?? `task:${taskId}`, 'Background task');
            }
          } else if (subtype === 'task_notification') {
            const taskId = (msg as Record<string, unknown>).task_id as string | undefined;
            const status = (msg as Record<string, unknown>).status as string | undefined;
            const runId = typeof msg.run_id === 'string' && msg.run_id ? msg.run_id : undefined;
            const latest = taskId ? taskRuns.get(taskId) : undefined;
            const run = taskId ? observedTaskRuns.get(taskId)?.get(runId) : undefined;
            const toolUseId = taskId
              ? (run?.toolId ??
                (!latest
                  ? (currentSession?.activeTaskIds.get(taskId) ??
                    (typeof msg.tool_use_id === 'string' && toolIdToBlockId.has(msg.tool_use_id)
                      ? msg.tool_use_id
                      : undefined))
                  : undefined))
              : undefined;
            // Exact native run and parent identity are required once observed.
            // Missing, older, future and conflicting receipts cannot finish the
            // currently displayed execution or erase its cancellation mapping.
            if (
              (latest && !run) ||
              run?.completed ||
              (toolUseId && typeof msg.tool_use_id === 'string' && msg.tool_use_id !== toolUseId)
            )
              continue;
            if (taskId && toolUseId && ['completed', 'failed', 'stopped'].includes(status ?? '')) {
              const completed = rememberTaskRun(
                taskId,
                run ?? { runId, toolId: toolUseId, completed: false },
              );
              completed.completed = true;
              if (!latest) taskRuns.set(taskId, completed);
              // A verified late receipt settles only its own parent. The newest
              // execution retains its native cancellation mapping until it ends.
              if (currentSession?.activeTaskIds.get(taskId) === toolUseId)
                currentSession.activeTaskIds.delete(taskId);
              finishTaskChild(
                toolUseId,
                status === 'stopped' ? 'cancelled' : (status as 'completed' | 'failed'),
                taskId,
                undefined,
                // Only a completed task's summary is its result. Failed and stopped
                // notification summaries are provider diagnostics and stay private.
                status === 'completed' && typeof msg.summary === 'string'
                  ? msg.summary.slice(0, 16_000)
                  : undefined,
              );
              log.info('subagent task finished', { clientId, taskId, toolUseId, status });
            } else if (taskId && !toolUseId) {
              reportUncorrelatedChild(
                typeof msg.tool_use_id === 'string' ? msg.tool_use_id : `task:${taskId}`,
                'Background task',
              );
            }
          }
        } else if (msg.type === 'user') {
          // Only extract tool_result events from SDK user turns.
          // Do NOT emit user_message here — human input is persisted at the
          // entry points (startChat, sendToChat, interruptChat) via PR #100.
          // Emitting user_message from the SDK stream would capture internal
          // API conversation turns (agent sub-prompts, tool-result text) and
          // replay them as user bubbles on session rejoin.
          const content = (msg.message as unknown as Record<string, unknown>)?.content;
          const parentToolUseId = msg.parent_tool_use_id as string | undefined;
          if (parentToolUseId && !activeSubagents.has(parentToolUseId)) continue;
          if (
            (parentToolUseId === null || parentToolUseId === undefined) &&
            msg.isSynthetic !== true &&
            typeof msg.uuid === 'string' &&
            (options?.isCommandInputEcho?.(msg) ?? true) &&
            (typeof content === 'string' ||
              (Array.isArray(content) &&
                content.length > 0 &&
                content.every(
                  (block: unknown) =>
                    !!block &&
                    typeof block === 'object' &&
                    ['text', 'image'].includes((block as { type?: string }).type ?? ''),
                )))
          ) {
            // Replayed acknowledgements of the same input are idempotent.
            // SDK-generated background messages are not new operator input.
            if (pendingParentInputUuid !== msg.uuid) {
              if (parentTurnActive || pendingParentInputUuid !== undefined) {
                parentInputCorrelationAmbiguous = true;
              } else {
                pendingParentInputUuid = msg.uuid;
                options?.onUserInput?.(clientId, msg.uuid);
              }
            }
          }
          const subagent = parentToolUseId ? activeSubagents.get(parentToolUseId) : undefined;

          if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type === 'tool_result') {
                const resultText = extractToolResultText(block.content);
                const resultImages = extractToolResultImages(block.content);
                const trResult = truncateForTrace(resultText);
                const pendingSpans = subagent ? subagent.toolSpans : toolSpans;
                const toolSpan = pendingSpans.get(block.tool_use_id);
                if (toolSpan) {
                  toolSpan.addEvent('tool.result', {
                    'tool.id': block.tool_use_id,
                    'tool.result': trResult.text,
                    'tool.is_error': block.is_error === true,
                    ...(trResult.truncated ? { 'tool.result.truncated': true } : {}),
                  });
                  toolSpan.setAttribute(
                    'tool.completion',
                    block.is_error === true ? 'error' : 'result',
                  );
                  toolSpan.setStatus({
                    code: block.is_error === true ? SpanStatusCode.ERROR : SpanStatusCode.OK,
                  });
                  toolSpan.end();
                  pendingSpans.delete(block.tool_use_id);
                }

                // Store images server-side and build reference array
                const sid = resolvedSessionId || currentOwnerSession()?.sessionId;
                let imageRefs: { id: string; mediaType: string }[] | undefined;
                if (resultImages.length > 0 && !sid) {
                  log.warn('dropping tool result images — no sessionId', { clientId });
                }
                if (resultImages.length > 0 && sid) {
                  imageRefs = [];
                  for (const img of resultImages) {
                    const imgId = storeImage(sid, img.data, img.mediaType);
                    if (imgId) imageRefs.push({ id: imgId, mediaType: img.mediaType });
                  }
                  if (imageRefs.length === 0) imageRefs = undefined;
                  if (imageRefs) imagesInConversationHistory.current = true;
                }

                // Check if this is a subagent tool result
                if (subagent) {
                  emit(
                    v2('subagent_tool_result', {
                      parentBlockId: subagent.parentBlockId,
                      subagentMessageId: subagent.subagentMessageId,
                      toolId: block.tool_use_id || '',
                      result: resultText.slice(0, TOOL_RESULT_MAX_CHARS),
                      isError: block.is_error === true,
                      ...(imageRefs ? { images: imageRefs } : {}),
                    }),
                  );
                  log.info('subagent tool result', {
                    clientId,
                    parentToolId: parentToolUseId,
                    toolId: block.tool_use_id || '',
                    isError: block.is_error === true,
                  });
                  continue;
                }

                // Record tool result in session span and logs
                span.addEvent('tool.result', {
                  'tool.id': block.tool_use_id || '',
                  'tool.result': trResult.text,
                  'tool.is_error': block.is_error === true,
                  ...(trResult.truncated ? { 'tool.result.truncated': true } : {}),
                });
                log.info('tool result', {
                  clientId,
                  toolId: block.tool_use_id || '',
                  isError: block.is_error === true,
                  resultLength: resultText.length,
                  imageCount: imageRefs?.length ?? 0,
                });
                log.debug('tool result content', {
                  clientId,
                  toolId: block.tool_use_id || '',
                  result: trResult.text,
                });

                emit(
                  v2('tool_result', {
                    messageId: toolIdToMessageId.get(block.tool_use_id) ?? messageState.messageId,
                    toolId: block.tool_use_id || '',
                    result: resultText.slice(0, TOOL_RESULT_MAX_CHARS),
                    isError: block.is_error === true,
                    ...(imageRefs ? { images: imageRefs } : {}),
                  }),
                );
                if (
                  agentToolIds.has(block.tool_use_id) &&
                  ![...(currentSession.activeTaskIds?.values() ?? [])].includes(block.tool_use_id)
                ) {
                  finishTaskChild(
                    block.tool_use_id,
                    block.is_error === true ? 'failed' : 'completed',
                  );
                }
              }
            }
          }
        }

        const nativeSessionId = resolvedSessionId ?? currentSession.sessionId;
        if (
          nativeSessionId &&
          ['anthropic-claude', 'anthropic-vertex', 'anthropic-api'].includes(
            currentSession.accountBinding?.provider ?? '',
          )
        ) {
          const retraction = nativeRetractions.observe(
            msg,
            nativeSessionId,
            observedMessageId,
            toolIdToMessageId,
            nativeStreamMessageId,
          );
          for (const target of retraction.targets) {
            if (!target.toolId && currentSession.currentSnapshot?.messageId === target.messageId)
              currentSession.currentSnapshot = null;
            emit(v2('message_retracted', target), nativeSessionId);
          }
          if (retraction.unavailable && !retractionWarningSent) {
            retractionWarningSent = true;
            const correlationId = randomUUID();
            retainRuntimeFailure(correlationId, msg, () =>
              log.warn('Claude replacement could not be matched to observed output', {
                code: 'claude_retraction_unavailable',
                stage: 'provider_retraction',
                sessionId: nativeSessionId,
                correlationId,
              }),
            );
            emit(
              v2('error', {
                nonfatal: true,
                code: 'claude_retraction_unavailable',
                stage: 'provider_retraction',
                correlationId,
                error:
                  'Claude reported replaced output, but its original message could not be verified. Conversation history is retained.',
              }),
              nativeSessionId,
            );
          }
          if (msg.type === 'result') retractionWarningSent = false;
        }
      }
    } catch (err: unknown) {
      caughtError = true;
      terminalError = err instanceof Error ? err : new Error('Provider stream failed');
      if (!firstEventReceived) {
        reportFirstEventOutcome(
          err instanceof Error ? err : new Error('Provider failed before its first event'),
        );
      }
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : 'unknown',
      });
      // Every caught stream failure leaves a structured diagnostic, whether or
      // not this loop still owns a registered session (an abort can remove
      // ownership before the throw arrives). An expected abort (user Stop, owner
      // close, retirement) is not an error, but it still gets a named reason: a
      // silent end hid the cause of a dead chat.
      const failureCorrelationId = randomUUID();
      const runtimeFailure = findSessionRuntimeError(err);
      const failureMessage =
        runtimeFailure?.publicMessage() ?? (err instanceof Error ? err.message : 'Unknown error');
      const failureDiagnostic = {
        clientId,
        sessionId: resolvedSessionId ?? currentOwnerSession()?.sessionId,
        stage: 'provider_stream',
        errorName: err instanceof Error ? err.name : typeof err,
        correlationId: failureCorrelationId,
      };
      if (timedOut) {
        log.warn('query loop timed out waiting for first event', {
          ...failureDiagnostic,
          code: 'query_loop_first_event_timeout',
          stage: 'provider_first_event',
          seconds: Math.round(QUERY_FIRST_EVENT_TIMEOUT_MS / 1000),
        });
      } else if (abortController.signal.aborted && !runtimeFailure) {
        const reason: unknown = abortController.signal.reason;
        log.info('query loop stopped by abort', {
          ...failureDiagnostic,
          code: 'query_loop_aborted',
          reason:
            findSessionRuntimeError(reason)?.code ??
            (reason instanceof Error
              ? reason.name
              : reason === undefined
                ? 'unspecified'
                : typeof reason),
        });
      } else {
        log.warn('query loop error', {
          ...failureDiagnostic,
          error: failureMessage,
          code: 'query_loop_stream_failed',
          ...(runtimeFailure ? { runtimeCode: runtimeFailure.code } : {}),
        });
      }
      const currentSession = currentOwnerSession();
      if (currentSession) {
        const failureSessionId = resolvedSessionId ?? currentSession.sessionId;
        const initialPromptAccepted =
          failureSessionId &&
          options?.initialClientMsgId &&
          store?.hasUserMessage(failureSessionId, options.initialClientMsgId);
        const sendFailure = (message: string) => {
          if (initialPromptAccepted) {
            // Accepted input makes this query failure runtime feedback, even
            // after later inputs have been accepted by the same SDK iterator.
            emit(v2('error', { sessionId: failureSessionId, error: message }), failureSessionId);
          } else {
            // Pre-echo failure remains correlated by the startup transport.
            send(currentSession.transport, { type: 'error', error: message });
          }
        };
        if (timedOut) {
          const seconds = Math.round(QUERY_FIRST_EVENT_TIMEOUT_MS / 1000);
          sendFailure(
            `Agent did not respond within ${seconds}s — the selected model may be unavailable on this provider.`,
          );
        } else if (!abortController.signal.aborted || runtimeFailure) {
          if (runtimeFailure && initialPromptAccepted && failureSessionId && store)
            reportRetainedRuntimeFailure({
              store,
              sessionId: failureSessionId,
              session: currentSession,
              error: runtimeFailure,
              deliver: (event) =>
                deliverRetainedSessionEvent(event, clientId, registry, connRegistry),
            });
          else sendFailure(failureMessage);
        }
      }
    } finally {
      loopFinished = true;
      clearTimeout(firstEventTimer);
      // An input refusal aborts the SDK after retaining its diagnostic. The SDK
      // may then close normally or throw a generic AbortError. Preserve a caught
      // runtime failure, but do not let an SDK abort hide the retained refusal
      // from the terminal callback and its outer chat.start span.
      const retainedAbort = findSessionRuntimeError(abortController.signal.reason);
      if (retainedAbort) {
        caughtError = true;
        if (!findSessionRuntimeError(terminalError)) terminalError = retainedAbort;
        recordRuntimeFailure(span, retainedAbort);
      }
      // Reporting is fallible (store writes and trusted observers can throw).
      // Preserve the first cause while completing every independent cleanup stage.
      const cleanup = (stage: string, action: () => void) => {
        try {
          action();
        } catch (error) {
          caughtError = true;
          terminalError ??= error instanceof Error ? error : new Error('Query cleanup failed');
          log.error('query cleanup failed', {
            code: 'claude_child_cleanup_failed',
            stage,
            clientId,
            sessionId: resolvedSessionId,
            correlationId: randomUUID(),
            err: error,
          });
        }
      };
      cleanup('child_reporter_unbind', () => unbindChildDiagnostic?.());
      if (!firstEventReceived) {
        cleanup('first_event_outcome', () =>
          reportFirstEventOutcome(
            new Error(
              timedOut
                ? 'Provider timed out before its first event'
                : 'Provider ended before its first event',
            ),
          ),
        );
      }
      // NOTE: finalSession is captured before registry.remove() below. After remove(),
      // the object reference remains valid (Map.delete doesn't mutate the value).
      // It is read in two places after remove: (1) span attributes block reads
      // cumulativeCostUsd, (2) fallback usage recorder reads cumulativeCostUsd.
      // Both are safe due to reference semantics, but keep the ordering if refactoring.
      // SessionRegistry.abort() removes the entry synchronously before the
      // async iterator unwinds. Keep using the exact session object captured
      // at loop start so an explicit user stop can still publish terminal
      // state; never fall back this way for a non-abort ownership mismatch.
      const finalSession =
        currentOwnerSession() ?? (abortController.signal.aborted ? ownedSession : undefined);
      if (finalSession) {
        // Query lifetime ending is not evidence that a background task stopped.
        // Publish uncertainty before parent finalization, retaining its output.
        retireUnresolvedChildren(finalSession, 'query_close', (action) =>
          cleanup('child_outcome', action),
        );
        // Abort may remove registry ownership before the iterator unwinds. Use
        // the same exact-session fence as session_end for durable/watch delivery.
        cleanup('compaction_close', () =>
          closeUnconfirmedCompaction(finalSession.sessionId ?? resolvedSessionId),
        );
        finalSession.currentSnapshot = null;
        // An interrupted turn that produced no result must not hide a later
        // runtime's failure.
        finalSession.userInterruptRequested = false;
        messageState.clear();
        if (!doneSent) {
          // Use sendOrBuffer to persist to EventStore (not just send) so that
          // reconnect replay includes session_end and clears stale running state.
          const sid = finalSession.sessionId ?? resolvedSessionId;
          const endMsg = v2('session_end', {
            sessionId: sid,
            ...(caughtError ? { terminalReason: 'failed' } : {}),
          });
          cleanup('session_end', () =>
            sendOrBuffer(endMsg, clientId, registry, store, sid, connRegistry),
          );
          if (sid && connRegistry?.hasOpenWatchers(sid)) {
            // Clear active session only on connections whose active is this session
            for (const { connectionId: cid } of connRegistry.getConnectionsWatching(sid, true)) {
              const conn = connRegistry.get(cid);
              if (conn?.activeSession === sid) {
                cleanup('watcher_release', () => connRegistry.setActive(cid, null));
              }
            }
          }
        }
        cleanup('registry_remove', () => registry.remove(clientId));
      }
      // Persist best-effort usage for sessions that never received an SDK result
      // (disconnect, abort, timeout). The normal path records full SDK-provided
      // metrics; this fallback uses live counters so partial sessions aren't zero.
      if (!doneSent && store && resolvedSessionId) {
        const usageSessionId = resolvedSessionId;
        const fallbackDurationMs = Date.now() - sessionStartedAt;
        cleanup('usage_record', () =>
          store.recordUsage(usageSessionId, {
            inputTokens: latestInputTokens,
            outputTokens: cumulativeOutputTokens,
            cacheReadTokens: latestCacheReadTokens,
            cacheCreationTokens: latestCacheCreationTokens,
            totalCostUsd: finalSession?.cumulativeCostUsd ?? 0,
            numTurns: turnIndex,
            durationMs: fallbackDurationMs,
            durationApiMs: 0, // only available from SDK result
          }),
        );
      }
      // Mark session as ended in durable store (P1: setSessionState syncs is_active)
      if (store && resolvedSessionId) {
        const stateSessionId = resolvedSessionId;
        cleanup('session_state', () =>
          store.setSessionState(stateSessionId, 'ENDED', {
            clientId,
            reason: caughtError ? 'error' : 'completed',
          }),
        );
      }
      // Clean up any open subagent spans (ERROR if catch was entered)
      const subagentCleanupStatus = SpanStatusCode.ERROR;
      for (const [, sub] of activeSubagents) {
        cleanup('child_spans', () =>
          endSubagentSpans(
            sub,
            subagentCleanupStatus,
            abortController.signal.aborted
              ? 'cancelled'
              : caughtError
                ? 'session_error'
                : 'session_ended',
            {
              sessionKey: turnUsageSessionKey,
              meta: usageMeta(sub.model, sub.attribution),
            },
          ),
        );
      }
      activeSubagents.clear();
      // Clean up any open tool spans
      for (const [, ts] of toolSpans) {
        cleanup('tool_span', () => {
          ts.setAttribute(
            'tool.completion',
            abortController.signal.aborted
              ? 'cancelled'
              : caughtError
                ? 'session_error'
                : 'session_ended',
          );
          ts.setStatus({ code: SpanStatusCode.ERROR });
          ts.end();
        });
      }
      toolSpans.clear();
      // Clean up open turn span
      cleanup('turn_span', () => endCurrentTurnSpan());

      // Ensure span attributes are set even if the SDK result event never arrived.
      // The result handler (msg.type === 'result') sets these, but sessions that
      // abort, timeout, or lose connection skip that path. Use live counters as fallback.
      if (!doneSent) {
        span.setAttribute('session.total_tokens', liveSessionTokens);
        span.setAttribute('session.num_turns', turnIndex);
        // Cost is only available from the SDK result event. For multi-query sessions
        // (compaction), earlier result events may have set cumulativeCostUsd before abort.
        if (finalSession && finalSession.cumulativeCostUsd > 0) {
          span.setAttribute('session.cost_usd', finalSession.cumulativeCostUsd);
        }
      }
      // Always set session.id if we resolved it (idempotent with first-event handler)
      if (resolvedSessionId) {
        span.setAttribute('session.id', resolvedSessionId);
      }

      span.setStatus({ code: caughtError ? SpanStatusCode.ERROR : SpanStatusCode.OK });
      log.info('query loop ended', { clientId, doneSent, caughtError });
      reportTerminalOutcome(
        terminalError ?? (caughtError ? new Error('Provider returned an error result') : undefined),
      );
    }
  } finally {
    span.end();
  }
}
