import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Span } from '@opentelemetry/api';
import { context, trace } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import {
  TurnUsageTracker,
  classifyTurnTrigger,
  parseCodexResponseUsage,
  recordTurnUsage,
} from '../turn-usage-telemetry.js';

// The production tracing bootstrap installs the async-hooks context manager
// through the same SDK; without it context.with would not propagate to the
// logger's OpenTelemetry mixin.
new NodeTracerProvider().register();

const capturedSpanId = vi.hoisted(() => ({ id: undefined as string | undefined }));
const logger = vi.hoisted(() => ({
  // The log line must be written inside the turn span's trace context, so the
  // active span is captured at log time (imports resolve when the mock runs).
  info: vi.fn((_message: string, _fields?: Record<string, unknown>) => {
    capturedSpanId.id = trace.getSpan(context.active())?.spanContext().spanId;
  }),
  warn: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('../logger.js', () => ({
  createLogger: () => logger,
}));

function fakeSpan() {
  return {
    setAttribute: vi.fn(),
    setAttributes: vi.fn(),
    setStatus: vi.fn(),
    end: vi.fn(),
    spanContext: () => ({
      traceId: '12345678901234567890123456789012',
      spanId: '1234567890123456',
      traceFlags: 1,
    }),
  } as unknown as Span;
}

beforeEach(() => {
  logger.info.mockClear();
  logger.warn.mockClear();
});

describe('TurnUsageTracker (Anthropic-shaped usage)', () => {
  it('reports a completed turn from message_start input plus message_delta output', () => {
    const tracker = new TurnUsageTracker();
    tracker.seed({
      input_tokens: 90,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 5,
      output_tokens: 2,
    });
    tracker.overlay({ output_tokens: 40 });
    expect(tracker.finish()).toEqual({
      status: 'reported',
      counts: {
        inputTokens: 105,
        outputTokens: 40,
        cacheReadTokens: 10,
        cacheCreationTokens: 5,
      },
    });
  });

  it('reports an OpenAI-style turn whose start usage is zero and delta is authoritative', () => {
    const tracker = new TurnUsageTracker();
    tracker.seed({ input_tokens: 0, output_tokens: 0 });
    tracker.overlay({
      input_tokens: 100,
      cache_read_input_tokens: 25,
      cache_creation_input_tokens: 0,
      output_tokens: 60,
    });
    expect(tracker.finish()).toEqual({
      status: 'reported',
      counts: {
        inputTokens: 125,
        outputTokens: 60,
        cacheReadTokens: 25,
        cacheCreationTokens: 0,
      },
    });
  });

  it('marks a turn aborted before any delta as partial and omits the seed output count', () => {
    const tracker = new TurnUsageTracker();
    tracker.seed({ input_tokens: 80, output_tokens: 1 });
    expect(tracker.finish()).toEqual({
      status: 'partial',
      counts: { inputTokens: 80 },
    });
  });

  it('records absent usage, never zero, when the provider reported nothing', () => {
    const tracker = new TurnUsageTracker();
    tracker.seed(undefined);
    tracker.overlay(undefined);
    expect(tracker.finish()).toEqual({ status: 'absent' });

    const zeroOnly = new TurnUsageTracker();
    zeroOnly.seed({ input_tokens: 0, output_tokens: 0 });
    expect(zeroOnly.finish()).toEqual({ status: 'absent' });
  });

  it('drops invalid usage fields and leaves unreported input absent, not zero', () => {
    const tracker = new TurnUsageTracker();
    tracker.seed({ input_tokens: -3, output_tokens: 'many', cache_read_input_tokens: 7.5 });
    tracker.overlay({ output_tokens: 12 });
    expect(tracker.finish()).toEqual({
      status: 'reported',
      counts: { outputTokens: 12 },
    });
  });

  it('ignores renderer-only synthetic usage', () => {
    const tracker = new TurnUsageTracker();
    tracker.seed(undefined, { rendererOnly: true });
    tracker.overlay(undefined, { rendererOnly: true });
    expect(tracker.finish()).toBeUndefined();
  });
});

describe('parseCodexResponseUsage', () => {
  const base = {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    tokenUsage: {
      total: {
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 30,
        reasoningOutputTokens: 5,
        totalTokens: 130,
      },
      last: {
        inputTokens: 40,
        cachedInputTokens: 15,
        outputTokens: 12,
        reasoningOutputTokens: 2,
        totalTokens: 52,
      },
      modelContextWindow: 1000,
    },
  };

  it('maps one provider response with inclusive input tokens', () => {
    expect(parseCodexResponseUsage(base)).toEqual({
      threadId: 'provider-thread',
      turnId: 'turn-1',
      inputTokens: 40,
      outputTokens: 12,
      cacheReadTokens: 15,
      totalTokens: 130,
    });
    // Legacy payloads without a thread id still parse; the thread is absent.
    const { threadId, ...legacy } = base;
    expect(threadId).toBe('provider-thread');
    expect(parseCodexResponseUsage(legacy)).not.toHaveProperty('threadId');
  });

  it('omits the cache creation attribute when the provider does not report it', () => {
    const parsed = parseCodexResponseUsage({
      ...base,
      tokenUsage: {
        total: base.tokenUsage.total,
        last: {
          inputTokens: 40,
          cachedInputTokens: 15,
          cacheWriteInputTokens: 3,
          outputTokens: 12,
          reasoningOutputTokens: 2,
          totalTokens: 52,
        },
      },
    });
    expect(parsed).toEqual({
      threadId: 'provider-thread',
      turnId: 'turn-1',
      inputTokens: 40,
      outputTokens: 12,
      cacheReadTokens: 15,
      cacheCreationTokens: 3,
      totalTokens: 130,
    });
  });

  it('rejects malformed updates', () => {
    expect(parseCodexResponseUsage(undefined)).toBeUndefined();
    expect(parseCodexResponseUsage({ tokenUsage: { last: {} } })).toBeUndefined();
    expect(parseCodexResponseUsage({ ...base, turnId: 42 })).toBeUndefined();
  });
});

describe('recordTurnUsage', () => {
  it('sets span attributes and logs one line inside the turn span context', () => {
    const span = fakeSpan();
    const session = {};
    const active = trace.setSpan(context.active(), span);
    context.with(active, () => {
      recordTurnUsage(
        span,
        { status: 'reported', counts: { inputTokens: 105, outputTokens: 40 } },
        {
          runtime: 'claude-sdk',
          sessionId: 'session-1',
          model: 'claude-opus-5',
          accountId: 'personal',
          route: 'anthropic-claude',
          turnIndex: 3,
        },
        session,
      );
    });
    expect(span.setAttribute).toHaveBeenCalledWith('gen_ai.usage.input_tokens', 105);
    expect(span.setAttribute).toHaveBeenCalledWith('gen_ai.usage.output_tokens', 40);
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.usage.status', 'reported');
    expect(span.setAttribute).toHaveBeenCalledWith('session.id', 'session-1');
    expect(logger.info).toHaveBeenCalledOnce();
    const line = logger.info.mock.calls[0][1];
    expect(line).toMatchObject({
      event: 'model_turn_usage',
      runtime: 'claude-sdk',
      sessionId: 'session-1',
      inputTokens: 105,
      outputTokens: 40,
      usageStatus: 'reported',
      turnIndex: 3,
    });
    // Correlated to the turn span: the pino mixin reads this same context.
    expect(capturedSpanId.id).toBe('1234567890123456');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns about absent usage once per session with a stable code', () => {
    const span = fakeSpan();
    const session = {};
    for (let i = 0; i < 2; i += 1) {
      recordTurnUsage(span, { status: 'absent' }, { runtime: 'claude-sdk', turnIndex: i }, session);
    }
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn.mock.calls[0][1]).toMatchObject({
      code: 'provider_turn_usage_absent',
      stage: 'turn_usage',
    });
    recordTurnUsage(span, { status: 'absent' }, { runtime: 'claude-sdk' }, {});
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('contains a throwing span without losing the log line', () => {
    const session = {};
    const throwing: Span = {
      setAttribute: () => {
        throw Error('span closed');
      },
    } as unknown as Span;
    expect(() =>
      recordTurnUsage(
        throwing,
        { status: 'reported', counts: { inputTokens: 5 } },
        {
          runtime: 'codex',
        },
        session,
      ),
    ).not.toThrow();
    expect(logger.info).toHaveBeenCalledOnce();
  });

  it('writes turn sums to the span while logging per-response counts', () => {
    const span = fakeSpan();
    recordTurnUsage(
      span,
      { status: 'observed', counts: { inputTokens: 40, outputTokens: 12 } },
      { runtime: 'codex' },
      {},
      { spanCounts: { inputTokens: 100, outputTokens: 30 } },
    );
    expect(span.setAttribute).toHaveBeenCalledWith('gen_ai.usage.input_tokens', 100);
    expect(span.setAttribute).toHaveBeenCalledWith('gen_ai.usage.output_tokens', 30);
    const line = logger.info.mock.calls[0][1];
    expect(line).toMatchObject({ inputTokens: 40, outputTokens: 12, usageStatus: 'observed' });
  });

  it('marks late codex responses without span attributes', () => {
    const span = fakeSpan();
    recordTurnUsage(
      span,
      { status: 'observed', counts: { inputTokens: 40, outputTokens: 12 } },
      { runtime: 'codex', sessionId: 'conversation-1', late: true, turnId: 'turn-9' },
      {},
    );
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.usage.status', 'observed');
    expect(logger.info.mock.calls[0][1]).toMatchObject({ late: true, turnId: 'turn-9' });
  });
});

describe('classifyTurnTrigger', () => {
  const lookups = {
    deliveryKind: (id: string) =>
      id === 'session-prompt:t1'
        ? ('timer' as const)
        : id === 'session-prompt:p1'
          ? ('pr-monitor' as const)
          : id === 'session-prompt:r1'
            ? ('rotation' as const)
            : id === 'session-prompt:a1'
              ? ('agent' as const)
              : undefined,
    agentCommunicationCommand: (id: string) => id === 'peer-1',
  };

  it('classifies each recorded kind', () => {
    expect(classifyTurnTrigger('session-prompt:t1', lookups)).toBe('timer');
    expect(classifyTurnTrigger('session-prompt:p1', lookups)).toBe('pr_watch');
    expect(classifyTurnTrigger('session-prompt:r1', lookups)).toBe('rotation');
    expect(classifyTurnTrigger('session-prompt:a1', lookups)).toBe('peer_message');
    expect(classifyTurnTrigger('agent-message:m1', lookups)).toBe('peer_message');
    expect(classifyTurnTrigger('peer-1', lookups)).toBe('peer_message');
    // Bare prefix, matching isOperatorCommandId's automated-collaboration rule.
    expect(classifyTurnTrigger('collaboration:x', lookups)).toBe('collaboration');
    expect(classifyTurnTrigger('collaboration-stop:y', lookups)).toBe('collaboration');
    expect(classifyTurnTrigger('sdk-retry:abc', lookups)).toBe('retry');
    // Store-queued continuations retry an earlier turn; the operator never
    // typed their ids.
    expect(classifyTurnTrigger('tool-recovery-' + 'a'.repeat(64), lookups)).toBe('retry');
    expect(classifyTurnTrigger('environment-' + 'a'.repeat(64), lookups)).toBe('retry');
    // Only ids the operator actually typed classify as user messages.
    expect(classifyTurnTrigger('plain-command', lookups)).toBe('user_message');
  });

  it('reports unknown when the command id is unavailable or the producer is automated', () => {
    // Missing, unselected ('unknown') attribution is not proof of an operator
    // turn: unsupported-provider attribution lands here too.
    expect(classifyTurnTrigger(undefined, lookups)).toBe('unknown');
    expect(classifyTurnTrigger('unknown', lookups)).toBe('unknown');
    // An automated producer without a known trigger kind never guesses user.
    expect(classifyTurnTrigger('worker-command:op1', lookups)).toBe('unknown');
    // An automated id whose delivery record is gone is unknown, not user.
    expect(classifyTurnTrigger('session-prompt:missing', lookups)).toBe('unknown');
    expect(
      classifyTurnTrigger('session-prompt:t1', {
        deliveryKind: () => {
          throw Error('store unavailable');
        },
        agentCommunicationCommand: () => false,
      }),
    ).toBe('unknown');
  });
});
