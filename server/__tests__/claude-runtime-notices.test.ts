import { describe, expect, it } from 'vitest';
import { ClaudeProviderSignals, claudeRuntimeNotice } from '../claude-runtime-notices.js';
import {
  LIMIT_NOW_MS,
  LIMIT_RESETS_AT_MS,
  LIMIT_SESSION,
  limitResult,
  rateLimitEvent,
  syntheticLimitReply,
  toolUseReply,
} from './fixtures/claude-usage-limit.js';

// The api_retry notice cases come from #1371 (fix/claude-runtime-retry-notices).
const uuid = '693ad15b-2a21-4b33-94e7-8bfc5ed4fe72';
const retry = {
  type: 'system',
  subtype: 'api_retry',
  session_id: 'session',
  uuid,
  attempt: 2,
  max_retries: 5,
  retry_delay_ms: 1500,
  error_status: 429,
  error: 'PRIVATE_NATIVE_ERROR',
};

describe('claudeRuntimeNotice', () => {
  it.each(['anthropic-claude', 'anthropic-vertex', 'anthropic-api'])(
    'shows actual SDK request retry without changing %s account or retrying a command',
    (provider) => {
      const notice = claudeRuntimeNotice(retry, 'session', provider);
      expect(notice).toMatchObject({
        nonfatal: true,
        code: 'claude_api_retry',
        correlationId: uuid,
      });
      expect(notice?.error).toMatch(/retry 2.*5/i);
      expect(notice?.error).toMatch(/2 seconds/);
      expect(JSON.stringify(notice)).not.toContain('PRIVATE');
    },
  );

  it.each([
    {},
    { attempt: -1, max_retries: Infinity, retry_delay_ms: NaN },
    { attempt: 'PRIVATE', max_retries: 5, retry_delay_ms: 'PRIVATE' },
  ])('does not invent missing or invalid attempt and timing data %#', (fields) => {
    const event = {
      ...retry,
      attempt: undefined,
      max_retries: undefined,
      retry_delay_ms: undefined,
      ...fields,
    };
    const notice = claudeRuntimeNotice(event, 'session', 'anthropic-vertex');
    expect(notice?.error).toMatch(/retrying/i);
    expect(notice?.error).toMatch(/timing.*unavailable/i);
    expect(JSON.stringify(notice)).not.toMatch(/PRIVATE|NaN|Infinity/);
  });

  it.each([
    [retry, 'foreign', 'anthropic-claude'],
    [retry, 'session', 'openai'],
    [{ ...retry, session_id: undefined }, 'session', 'anthropic-claude'],
    [{ ...retry, parent_tool_use_id: 'child' }, 'session', 'anthropic-claude'],
    [{ ...retry, subtype: 'unknown' }, 'session', 'anthropic-claude'],
    // A rejected limit is folded into the turn's one terminal error instead.
    [rateLimitEvent('rejected', {}, 'session'), 'session', 'anthropic-claude'],
  ] as const)('publishes no notice for foreign, child or non-retry events %#', (e, s, p) => {
    expect(claudeRuntimeNotice(e, s, p)).toBeUndefined();
  });

  it('replaces an unsafe correlation string instead of publishing it', () => {
    expect(
      claudeRuntimeNotice({ ...retry, uuid: 'PRIVATE' }, 'session', 'anthropic-claude')
        ?.correlationId,
    ).toMatch(/^[a-f0-9-]{36}$/i);
  });
});

describe('ClaudeProviderSignals', () => {
  const classify = (signals: ClaudeProviderSignals, now = LIMIT_NOW_MS) =>
    signals.classify({ correlationId: 'turn-1', accountLabel: 'Personal Max', now });

  it('names usage exhaustion with the account, reset and limit window', () => {
    const signals = new ClaudeProviderSignals();
    signals.observe(rateLimitEvent('rejected'), LIMIT_SESSION, 'anthropic-claude');
    signals.observe(syntheticLimitReply(), LIMIT_SESSION, 'anthropic-claude');
    const failure = classify(signals);
    expect(failure).toMatchObject({
      category: 'usage_exhausted',
      code: 'claude_usage_limit',
      retryable: false,
      ambiguous: false,
      resetsAt: LIMIT_RESETS_AT_MS,
      limitType: 'five_hour',
      accountLabel: 'Personal Max',
      correlationId: 'turn-1',
    });
    expect(failure?.message).toMatch(/^Usage limit reached on Personal Max\. Resets /);
    expect(failure?.message).toContain('Your message was kept');
    expect(signals.toolsStarted).toBe(false);
    expect(JSON.stringify(failure)).not.toContain('PRIVATE');
  });

  it('keeps the rejected state for a later turn without a new rate_limit_event', () => {
    const signals = new ClaudeProviderSignals();
    signals.observe(rateLimitEvent('rejected'), LIMIT_SESSION, 'anthropic-claude');
    signals.observe(syntheticLimitReply(), LIMIT_SESSION, 'anthropic-claude');
    signals.endTurn();
    // The SDK reports limit state only when it changes; a retry sees just the reply.
    signals.observe(syntheticLimitReply(), LIMIT_SESSION, 'anthropic-claude');
    expect(classify(signals)).toMatchObject({
      category: 'usage_exhausted',
      resetsAt: LIMIT_RESETS_AT_MS,
    });
  });

  it('clears exhaustion when the account reports allowed again', () => {
    const signals = new ClaudeProviderSignals();
    signals.observe(rateLimitEvent('rejected'), LIMIT_SESSION, 'anthropic-claude');
    signals.observe(rateLimitEvent('allowed'), LIMIT_SESSION, 'anthropic-claude');
    expect(classify(signals)).toBeUndefined();
  });

  it('does not treat a plan limit covered by extra usage as exhaustion', () => {
    const signals = new ClaudeProviderSignals();
    signals.observe(
      rateLimitEvent('rejected', { overageStatus: 'allowed', overageDisabledReason: undefined }),
      LIMIT_SESSION,
      'anthropic-claude',
    );
    expect(classify(signals)).toBeUndefined();
  });

  it('reports an unknown reset instead of a stale or invalid one', () => {
    for (const resetsAt of [LIMIT_RESETS_AT_MS / 1000 - 4 * 3600, -1, 'PRIVATE', 1e20]) {
      const signals = new ClaudeProviderSignals();
      signals.observe(rateLimitEvent('rejected', { resetsAt }), LIMIT_SESSION, 'anthropic-claude');
      const failure = classify(signals);
      expect(failure?.category).toBe('usage_exhausted');
      expect(failure).not.toHaveProperty('resetsAt');
      expect(failure?.message).toContain('Reset time unknown.');
    }
  });

  it.each([false, true])(
    'classifies a billing refusal as an account limit with billing guidance, never a reset (plan rejected: %s)',
    (planRejected) => {
      const signals = new ClaudeProviderSignals();
      if (planRejected)
        signals.observe(rateLimitEvent('rejected'), LIMIT_SESSION, 'anthropic-claude');
      signals.observe(syntheticLimitReply('billing_error'), LIMIT_SESSION, 'anthropic-claude');
      const failure = classify(signals);
      expect(failure).toEqual({
        category: 'rate_limited',
        code: 'claude_billing_error',
        retryable: false,
        ambiguous: false,
        attempt: 1,
        correlationId: 'turn-1',
        accountLabel: 'Personal Max',
        message:
          'Usage or budget limit reached on Personal Max. Check its limits or choose another available account. Inspect saved work before continuing.',
      });
      expect(failure?.message).not.toMatch(/reset/i);
    },
  );

  it.each([
    ['rate_limit', 'rate_limited', true],
    ['overloaded', 'overloaded', true],
    ['server_error', 'overloaded', true],
    ['authentication_failed', 'authentication', false],
  ] as const)('maps a native %s reply without plan evidence to %s', (error, category, retry) => {
    const signals = new ClaudeProviderSignals();
    signals.observe(syntheticLimitReply(error), LIMIT_SESSION, 'anthropic-vertex');
    expect(classify(signals)).toMatchObject({ category, retryable: retry });
  });

  it.each(['max_output_tokens', 'invalid_request', 'PRIVATE_UNKNOWN'])(
    'leaves an unreviewed native %s reply unclassified',
    (error) => {
      const signals = new ClaudeProviderSignals();
      signals.observe(syntheticLimitReply(error), LIMIT_SESSION, 'anthropic-claude');
      expect(classify(signals)).toBeUndefined();
      expect(JSON.stringify(signals.diagnostic(limitResult()))).not.toContain('PRIVATE');
    },
  );

  describe('input modality classification', () => {
    const classifyModality = (
      signals: ClaudeProviderSignals,
      imageInTurn: boolean,
      modelTextOnly: boolean,
    ) =>
      signals.classify({
        correlationId: 'turn-1',
        accountLabel: 'Personal Max',
        now: LIMIT_NOW_MS,
        imageInTurn,
        modelTextOnly,
      });

    it('classifies an invalid_request refusal with images in history for a text-only model', () => {
      const signals = new ClaudeProviderSignals();
      signals.observe(syntheticLimitReply('invalid_request'), LIMIT_SESSION, 'anthropic-api');
      expect(classifyModality(signals, true, true)).toEqual({
        category: 'input_modality',
        code: 'model_input_modality_unsupported',
        retryable: false,
        ambiguous: false,
        attempt: 1,
        correlationId: 'turn-1',
        message:
          "This model can't read images. Switch to a model with image input, or send the file path as text.",
      });
    });

    it.each(['PRIVATE_UNKNOWN', 'unknown', 'other'])(
      'does not attribute a generic %s refusal to the model modality',
      (error) => {
        const signals = new ClaudeProviderSignals();
        signals.observe(syntheticLimitReply(error), LIMIT_SESSION, 'anthropic-api');
        expect(classifyModality(signals, true, true)).toBeUndefined();
      },
    );

    it('does not attribute a refusal without an assistant error to the modality', () => {
      const signals = new ClaudeProviderSignals();
      const event = syntheticLimitReply('invalid_request');
      delete event.error;
      signals.observe(event, LIMIT_SESSION, 'anthropic-api');
      expect(classifyModality(signals, true, true)).toBeUndefined();
    });

    it('classifies a 400/422 retry refusal without an assistant error', () => {
      for (const error_status of [400, 422]) {
        const signals = new ClaudeProviderSignals();
        signals.observe(
          { ...retry, session_id: LIMIT_SESSION, error_status, error: 'PRIVATE_NATIVE_ERROR' },
          LIMIT_SESSION,
          'anthropic-api',
        );
        expect(classifyModality(signals, true, true)).toMatchObject({
          category: 'input_modality',
          code: 'model_input_modality_unsupported',
        });
      }
    });

    it.each([
      [false, true],
      [true, false],
      [false, false],
    ])('stays unclassified without both facts (images: %s, text-only: %s)', (images, textOnly) => {
      const signals = new ClaudeProviderSignals();
      signals.observe(syntheticLimitReply('invalid_request'), LIMIT_SESSION, 'anthropic-api');
      expect(classifyModality(signals, images, textOnly)).toBeUndefined();
    });

    it('keeps a reviewed cause over the modality classification', () => {
      const signals = new ClaudeProviderSignals();
      signals.observe(syntheticLimitReply('billing_error'), LIMIT_SESSION, 'anthropic-claude');
      expect(classifyModality(signals, true, true)).toMatchObject({
        code: 'claude_billing_error',
      });
    });

    it('does not classify a usage limit as a modality failure', () => {
      const signals = new ClaudeProviderSignals();
      signals.observe(rateLimitEvent('rejected'), LIMIT_SESSION, 'anthropic-claude');
      signals.observe(syntheticLimitReply(), LIMIT_SESSION, 'anthropic-claude');
      expect(classifyModality(signals, true, true)).toMatchObject({
        category: 'usage_exhausted',
        code: 'claude_usage_limit',
      });
    });
  });

  it.each([
    [rateLimitEvent('rejected', {}, 'foreign'), LIMIT_SESSION, 'anthropic-claude'],
    [rateLimitEvent('rejected'), LIMIT_SESSION, 'anthropic-vertex'],
    [rateLimitEvent('rejected'), LIMIT_SESSION, 'openai-codex'],
    [
      { ...rateLimitEvent('rejected'), parent_tool_use_id: 'child' },
      LIMIT_SESSION,
      'anthropic-claude',
    ],
    [rateLimitEvent('rejected'), '', 'anthropic-claude'],
  ] as const)('ignores foreign, child and non-subscription limit events %#', (e, s, p) => {
    const signals = new ClaudeProviderSignals();
    signals.observe(e, s, p);
    expect(classify(signals)).toBeUndefined();
  });

  it('records tool starts per turn', () => {
    const signals = new ClaudeProviderSignals();
    signals.observe(toolUseReply(), LIMIT_SESSION, 'anthropic-claude');
    expect(signals.toolsStarted).toBe(true);
    signals.endTurn();
    expect(signals.toolsStarted).toBe(false);
  });

  it('logs only reviewed enums and numbers', () => {
    const signals = new ClaudeProviderSignals();
    signals.observe(rateLimitEvent('rejected'), LIMIT_SESSION, 'anthropic-claude');
    signals.observe(retry, 'session', 'anthropic-claude');
    signals.observe(
      { ...retry, session_id: LIMIT_SESSION, error: 'rate_limit' },
      LIMIT_SESSION,
      'anthropic-claude',
    );
    signals.observe(syntheticLimitReply(), LIMIT_SESSION, 'anthropic-claude');
    const diagnostic = signals.diagnostic({ ...limitResult(), errors: ['PRIVATE_ERROR'] });
    expect(diagnostic).toEqual({
      resultSubtype: 'success',
      resultErrorCount: 1,
      assistantError: 'rate_limit',
      retryErrorStatus: 429,
      retryError: 'rate_limit',
      toolsStarted: false,
      rateLimitStatus: 'rejected',
      rateLimitType: 'five_hour',
      rateLimitResetsAt: LIMIT_RESETS_AT_MS,
      overageStatus: 'rejected',
      overageDisabledReason: 'out_of_credits',
    });
    expect(JSON.stringify(diagnostic)).not.toContain('PRIVATE');
  });
});
