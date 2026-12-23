import { context, trace, type Span } from '@opentelemetry/api';
import { createLogger } from './logger.js';
import { timingObservation } from './command-timing-trace.js';
import { isOperatorCommandId } from './operator-command-id.js';

const log = createLogger('turn-usage');

/**
 * Per-turn provider token usage for the existing turn spans and one equivalent
 * structured log line per provider call. Input tokens are inclusive: uncached
 * input plus cached input for Anthropic-shaped usage, and the provider's
 * already-inclusive `inputTokens` for Codex responses. Missing usage is
 * recorded as absent, never as 0. No prompt, response content or credentials.
 */
export type TurnUsageStatus = 'reported' | 'partial' | 'observed' | 'absent';

export interface TurnUsageCounts {
  /** Absent when the provider reported no input-side fields at all. */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface TurnUsageResult {
  status: TurnUsageStatus;
  counts?: TurnUsageCounts;
}

export interface TurnUsageMeta {
  /** Provider stream that produced the turn; omitted when the runtime is unknown. */
  runtime?: 'claude-sdk' | 'codex' | 'openai-responses' | 'google-vertex';
  sessionId?: string;
  commandId?: string;
  accountId?: string;
  route?: string;
  model?: string;
  triggerKind?: TurnTriggerKind;
  turnIndex?: number;
  turnId?: string;
  subagent?: boolean;
  late?: boolean;
  /** Codex usage from a native subagent thread, not this conversation's thread. */
  nativeChildThread?: boolean;
}

export type TurnTriggerKind =
  | 'user_message'
  | 'timer'
  | 'pr_watch'
  | 'peer_message'
  | 'rotation'
  | 'collaboration'
  | 'retry'
  | 'other'
  | 'unknown';

const integer = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

interface RawUsage {
  input?: number;
  cacheRead?: number;
  cacheCreation?: number;
  output?: number;
}

/** Parse Anthropic-shaped usage without turning missing fields into 0. */
function parseRawUsage(raw: unknown): RawUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const usage = raw as Record<string, unknown>;
  const input = integer(usage.input_tokens);
  const cacheRead = integer(usage.cache_read_input_tokens);
  const cacheCreation = integer(usage.cache_creation_input_tokens);
  const output = integer(usage.output_tokens);
  if (
    input === undefined &&
    cacheRead === undefined &&
    cacheCreation === undefined &&
    output === undefined
  )
    return undefined;
  return { input, cacheRead, cacheCreation, output };
}

function counts(raw: RawUsage, includeOutput: boolean): TurnUsageCounts {
  // Input tokens are inclusive: uncached input plus cached input. A provider
  // that reported no input-side field at all leaves inputTokens absent rather
  // than coercing it to zero.
  const inputSide = raw.input ?? raw.cacheRead ?? raw.cacheCreation;
  return {
    ...(inputSide !== undefined
      ? { inputTokens: (raw.input ?? 0) + (raw.cacheRead ?? 0) + (raw.cacheCreation ?? 0) }
      : {}),
    ...(includeOutput && raw.output !== undefined ? { outputTokens: raw.output } : {}),
    ...(raw.cacheRead !== undefined ? { cacheReadTokens: raw.cacheRead } : {}),
    ...(raw.cacheCreation !== undefined ? { cacheCreationTokens: raw.cacheCreation } : {}),
  };
}

/**
 * Accumulates the provider-reported usage of one Claude SDK turn.
 * `message_start` seeds the input side; `message_delta` overlays the fields the
 * provider reports at completion (OpenAI Responses reports everything there).
 * Renderer-only synthetic messages carry no provider usage and stay undefined.
 */
export class TurnUsageTracker {
  private start?: RawUsage;
  private delta?: RawUsage;
  private sawDelta = false;
  private rendererOnly = false;

  seed(raw: unknown, options?: { rendererOnly?: boolean }): void {
    if (options?.rendererOnly) {
      this.rendererOnly = true;
      return;
    }
    this.start = parseRawUsage(raw);
  }

  overlay(raw: unknown, options?: { rendererOnly?: boolean }): void {
    if (options?.rendererOnly) return;
    const parsed = parseRawUsage(raw);
    if (!parsed) return;
    this.sawDelta = true;
    // Only fields the provider actually reported overlay the seed; a delta
    // without input tokens must not erase the start event's input side.
    const merged: RawUsage = { ...(this.delta ?? {}) };
    for (const [key, value] of Object.entries(parsed))
      if (value !== undefined) merged[key as keyof RawUsage] = value as number;
    this.delta = merged;
  }

  /** undefined while the turn is renderer-only or still streaming. */
  finish(): TurnUsageResult | undefined {
    if (this.rendererOnly) return undefined;
    const raw: RawUsage | undefined = this.delta ? { ...this.start, ...this.delta } : this.start;
    if (!raw) return { status: 'absent' };
    if (this.sawDelta) {
      const values = counts(raw, true);
      return (values.inputTokens ?? 0) === 0 && (values.outputTokens ?? 0) === 0
        ? { status: 'absent' }
        : { status: 'reported', counts: values };
    }
    // No completion delta: the start event's input side is real, but its output
    // count is an early seed, never a final charge.
    const partial = counts(raw, false);
    return (partial.inputTokens ?? 0) > 0
      ? { status: 'partial', counts: partial }
      : { status: 'absent' };
  }
}

export interface CodexResponseUsage extends TurnUsageCounts {
  /** Codex responses always report input tokens; parse rejects without them. */
  inputTokens: number;
  /** Provider turn that produced this response. */
  turnId: string;
  /** Provider thread that produced this response; absent on legacy payloads. */
  threadId?: string;
  /** Cumulative thread total, used to drop reconnect replays. */
  totalTokens?: number;
}

/** Parse one Codex `thread/tokenUsage/updated` response snapshot without defaults. */
export function parseCodexResponseUsage(params: unknown): CodexResponseUsage | undefined {
  if (!params || typeof params !== 'object') return undefined;
  const body = params as Record<string, unknown>;
  const turnId = body.turnId;
  const tokenUsage = body.tokenUsage;
  if (typeof turnId !== 'string' || !tokenUsage || typeof tokenUsage !== 'object') return undefined;
  const { last, total } = tokenUsage as Record<string, unknown>;
  if (!last || typeof last !== 'object' || !total || typeof total !== 'object') return undefined;
  const input = integer((last as Record<string, unknown>).inputTokens);
  const cacheRead = integer((last as Record<string, unknown>).cachedInputTokens);
  const cacheWrite = integer((last as Record<string, unknown>).cacheWriteInputTokens);
  const output = integer((last as Record<string, unknown>).outputTokens);
  const totalTokens = integer((total as Record<string, unknown>).totalTokens);
  const threadId = (body as Record<string, unknown>).threadId;
  if (input === undefined || cacheRead === undefined || output === undefined) return undefined;
  // Codex `inputTokens` already includes cached input.
  return {
    turnId,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    ...(typeof threadId === 'string' ? { threadId } : {}),
    ...(cacheWrite !== undefined ? { cacheCreationTokens: cacheWrite } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

const absentWarned = new WeakSet<object>();

function logLine(meta: TurnUsageMeta, fields: Record<string, unknown>): void {
  log.info('model turn usage', {
    event: 'model_turn_usage',
    ...meta,
    ...fields,
  });
}

/**
 * Record finished turn usage on its existing turn span and emit the equivalent
 * structured log line, correlated to the turn span through the trace context.
 * `sessionKey` scopes the once-per-session absent-usage warning. Telemetry
 * failures never alter turn execution. `options.spanCounts` writes a different
 * total to the span than the per-call log line (Codex turn sums).
 */
export function recordTurnUsage(
  span: Span | undefined,
  result: TurnUsageResult,
  meta: TurnUsageMeta,
  sessionKey: object,
  options?: { spanCounts?: TurnUsageCounts },
): void {
  timingObservation('turn_usage', () => {
    const counts = result.counts;
    const spanCounts = options?.spanCounts ?? counts;
    // A closed or invalid span must not lose the log line.
    timingObservation('turn_usage_span', () => {
      if (!span) return;
      span.setAttribute('mitzo.usage.status', result.status);
      if (meta.sessionId) span.setAttribute('session.id', meta.sessionId);
      if (spanCounts) {
        if (spanCounts.inputTokens !== undefined)
          span.setAttribute('gen_ai.usage.input_tokens', spanCounts.inputTokens);
        if (spanCounts.outputTokens !== undefined)
          span.setAttribute('gen_ai.usage.output_tokens', spanCounts.outputTokens);
        if (spanCounts.cacheReadTokens !== undefined)
          span.setAttribute('gen_ai.usage.cache_read_tokens', spanCounts.cacheReadTokens);
        if (spanCounts.cacheCreationTokens !== undefined)
          span.setAttribute('gen_ai.usage.cache_creation_tokens', spanCounts.cacheCreationTokens);
      }
    });
    if (result.status === 'absent' && !absentWarned.has(sessionKey)) {
      absentWarned.add(sessionKey);
      log.warn('Provider turn usage unavailable', {
        code: 'provider_turn_usage_absent',
        stage: 'turn_usage',
        ...meta,
        ...(meta.runtime === 'codex' ? { note: 'a late provider update may still arrive' } : {}),
      });
    }
    const write = () =>
      logLine(meta, {
        usageStatus: result.status,
        ...(counts?.inputTokens !== undefined ? { inputTokens: counts.inputTokens } : {}),
        ...(counts?.outputTokens !== undefined ? { outputTokens: counts.outputTokens } : {}),
        ...(counts?.cacheReadTokens !== undefined
          ? { cacheReadTokens: counts.cacheReadTokens }
          : {}),
        ...(counts?.cacheCreationTokens !== undefined
          ? { cacheCreationTokens: counts.cacheCreationTokens }
          : {}),
      });
    if (span) context.with(trace.setSpan(context.active(), span), write);
    else write();
  });
}

export interface TurnTriggerLookups {
  /** `SessionPromptStore` delivery kind for a `session-prompt:` command id. */
  deliveryKind?: (commandId: string) => 'timer' | 'agent' | 'pr-monitor' | 'rotation' | undefined;
  /** Recorded AgentCommunication ownership for a command id. */
  agentCommunicationCommand?: (commandId: string) => boolean;
}

/**
 * Classify what woke a model turn from its command id. Never guesses: an
 * unavailable or unselected id, and any automated producer without a known
 * trigger kind, records `unknown` rather than assuming an operator turn. Only
 * command ids the operator actually typed (`operator-command-id.ts`)
 * classify as user messages.
 */
export function classifyTurnTrigger(
  commandId: string | undefined,
  lookups: TurnTriggerLookups,
): TurnTriggerKind {
  // No attribution, or an unselected ('unknown') id, is not proof of an
  // operator turn: unsupported-provider attribution and attribution-free loops
  // land here too.
  if (!commandId || commandId === 'unknown') return 'unknown';
  if (commandId.startsWith('session-prompt:')) {
    try {
      const kind = lookups.deliveryKind?.(commandId);
      if (kind === 'timer') return 'timer';
      if (kind === 'pr-monitor') return 'pr_watch';
      if (kind === 'rotation') return 'rotation';
      if (kind === 'agent') return 'peer_message';
      // The id is known to be automated; an unresolvable record is unknown.
      return 'unknown';
    } catch (cause) {
      log.debug('session-prompt delivery lookup failed', {
        code: 'turn_trigger_lookup_failed',
        commandId,
        err: String(cause),
      });
      return 'unknown';
    }
  }
  if (commandId.startsWith('agent-message:')) return 'peer_message';
  // Bare prefix, matching isOperatorCommandId's automated-collaboration rule.
  if (commandId.startsWith('collaboration')) return 'collaboration';
  if (commandId.startsWith('sdk-retry:')) return 'retry';
  // Tool-failure and integration-environment continuations are queued
  // automatically by the conversation store, never typed by the operator;
  // they retry the unfinished part of an earlier turn.
  if (commandId.startsWith('tool-recovery-') || commandId.startsWith('environment-'))
    return 'retry';
  // The ordinary task worker dispatches on behalf of a task, not the operator;
  // it is an automated producer like the prefixes above, even though it is
  // not part of isOperatorCommandId's queue-ordering list.
  if (commandId.startsWith('worker-command:')) return 'unknown';
  try {
    if (lookups.agentCommunicationCommand?.(commandId)) return 'peer_message';
  } catch (cause) {
    log.debug('agent communication command lookup failed', {
      code: 'turn_trigger_lookup_failed',
      commandId,
      err: String(cause),
    });
    return 'unknown';
  }
  return isOperatorCommandId(commandId) ? 'user_message' : 'unknown';
}
