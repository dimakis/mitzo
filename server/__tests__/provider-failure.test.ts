import { describe, expect, it } from 'vitest';
import {
  accountLimitFailure,
  classifyProviderFailure,
  formatUsageReset,
  modelInputModalityFailure,
  providerFailureTelemetry,
  publicProviderFailureMessage,
  usageExhaustedFailure,
} from '../provider-failure.js';

describe('input modality failure', () => {
  it('carries the stable code and reviewed guidance, never provider text', () => {
    expect(modelInputModalityFailure('turn-123')).toEqual({
      category: 'input_modality',
      code: 'model_input_modality_unsupported',
      retryable: false,
      ambiguous: false,
      attempt: 1,
      correlationId: 'turn-123',
      message:
        "This model can't read images. Switch to a model with image input, or send the file path as text.",
    });
  });

  it('classifies a persisted modality code back into its category', () => {
    expect(
      classifyProviderFailure(
        { code: 'model_input_modality_unsupported', type: 'invalid_request_error' },
        { attempt: 1, correlationId: 'turn-123' },
      ),
    ).toMatchObject({ category: 'input_modality', code: 'model_input_modality_unsupported' });
    expect(
      publicProviderFailureMessage({
        category: 'input_modality',
        code: 'model_input_modality_unsupported',
      }),
    ).toMatch(/can't read images/);
  });
});

describe('usage exhaustion', () => {
  const resetsAt = Date.UTC(2026, 11, 10, 4, 0);

  it('names the account and its reset in the host time zone', () => {
    const failure = usageExhaustedFailure({
      correlationId: 'turn-usage',
      code: 'claude_usage_limit',
      accountLabel: 'Personal Max',
      resetsAt,
      limitType: 'five_hour',
    });
    expect(failure).toEqual({
      category: 'usage_exhausted',
      code: 'claude_usage_limit',
      retryable: false,
      ambiguous: false,
      attempt: 1,
      correlationId: 'turn-usage',
      resetsAt,
      limitType: 'five_hour',
      accountLabel: 'Personal Max',
      message: expect.stringMatching(/^Usage limit reached on Personal Max\. Resets .+\./),
    });
    expect(formatUsageReset(resetsAt, 'UTC')).toBe('Thu 10 Dec, 04:00 UTC');
    expect(publicProviderFailureMessage(failure, { timeZone: 'UTC' })).toBe(
      'Usage limit reached on Personal Max. Resets Thu 10 Dec, 04:00 UTC. Your message was kept; retry after the reset or choose another account.',
    );
    expect(providerFailureTelemetry(failure)).toMatchObject({
      providerFailureCategory: 'usage_exhausted',
      providerFailureResetsAt: resetsAt,
      providerFailureLimitType: 'five_hour',
    });
  });

  it('says the reset is unknown and drops unreviewed fields', () => {
    const failure = usageExhaustedFailure({
      correlationId: 'turn-usage',
      code: 'PRIVATE CODE',
      accountLabel: '  Work\n\u0007 account  ',
      resetsAt: Number.NaN,
      limitType: 'PRIVATE_WINDOW',
    });
    expect(failure).not.toHaveProperty('code');
    expect(failure).not.toHaveProperty('resetsAt');
    expect(failure).not.toHaveProperty('limitType');
    expect(failure.accountLabel).toBe('Work account');
    expect(failure.message).toBe(
      'Usage limit reached on Work account. Reset time unknown. Your message was kept; retry after the reset or choose another account.',
    );
    expect(
      usageExhaustedFailure({ correlationId: 'x', accountLabel: 'a'.repeat(500) }).accountLabel,
    ).toHaveLength(120);
  });

  it('re-renders persisted metadata, never its stored text', () => {
    const failure = usageExhaustedFailure({
      correlationId: 'x',
      accountLabel: 'Personal',
      resetsAt,
    });
    expect(
      publicProviderFailureMessage(
        { ...failure, message: 'Bearer sk-secret' },
        { timeZone: 'UTC' },
      ),
    ).toBe(
      'Usage limit reached on Personal. Resets Thu 10 Dec, 04:00 UTC. Your message was kept; retry after the reset or choose another account.',
    );
    expect(
      publicProviderFailureMessage({ category: 'usage_exhausted', accountLabel: { private: 1 } }),
    ).toContain('Usage limit reached on the selected account. Reset time unknown.');
  });

  it('keeps the earlier account-limit text for previously stored rate_limited records', () => {
    expect(
      publicProviderFailureMessage({
        category: 'rate_limited',
        code: 'usage_limit_exceeded',
        retryable: false,
      }),
    ).toBe(
      'The selected account has reached a usage or budget limit. Check its limits or choose another available account. Inspect saved work before continuing.',
    );
  });

  it('keeps the earlier account-limit text for a stored record without an account label', () => {
    for (const code of ['insufficient_quota', 'project_spend_limit_exceeded', undefined])
      expect(
        publicProviderFailureMessage({
          category: 'rate_limited',
          ...(code ? { code } : {}),
          retryable: false,
          message: 'PRIVATE',
        }),
      ).toBe(
        'The selected account has reached a usage or budget limit. Check its limits or choose another available account. Inspect saved work before continuing.',
      );
  });

  it('never renders a reset for a credit, spend or billing limit stored as usage exhaustion', () => {
    for (const failure of [
      { limitType: 'credits' },
      { limitType: 'spend_limit' },
      { code: 'claude_billing_error' },
      { code: 'insufficient_quota' },
    ])
      expect(
        publicProviderFailureMessage(
          { category: 'usage_exhausted', accountLabel: 'Work', resetsAt, ...failure },
          { timeZone: 'UTC' },
        ),
      ).toBe(
        'Usage or budget limit reached on Work. Check its limits or choose another available account. Inspect saved work before continuing.',
      );
    for (const limitType of ['five_hour', 'seven_day', 'seven_day_opus'])
      expect(
        publicProviderFailureMessage(
          { category: 'usage_exhausted', accountLabel: 'Work', resetsAt, limitType },
          { timeZone: 'UTC' },
        ),
      ).toBe(
        'Usage limit reached on Work. Resets Thu 10 Dec, 04:00 UTC. Your message was kept; retry after the reset or choose another account.',
      );
  });

  it('never records a credit or spend cap as a plan usage window', () => {
    expect(usageExhaustedFailure({ correlationId: 'x', limitType: 'credits' })).not.toHaveProperty(
      'limitType',
    );
    expect(accountLimitFailure({ correlationId: 'x', limitType: 'spend_limit' })).toMatchObject({
      category: 'rate_limited',
      limitType: 'spend_limit',
      retryable: false,
    });
  });

  it('names the Codex account whose usage limit was reached', () => {
    const failure = classifyProviderFailure(
      { codexErrorInfo: 'usageLimitExceeded', message: "You've hit your usage limit PRIVATE" },
      { correlationId: 'codex-turn', attempt: 2, accountLabel: 'ChatGPT Pro' },
    );
    expect(failure).toMatchObject({
      category: 'usage_exhausted',
      code: 'usage_limit_exceeded',
      retryable: false,
      ambiguous: false,
      attempt: 2,
      accountLabel: 'ChatGPT Pro',
    });
    expect(failure.message).toContain('Usage limit reached on ChatGPT Pro. Reset time unknown.');
    expect(JSON.stringify(failure)).not.toContain('PRIVATE');
  });

  it('keeps a per-session budget as a request limit, not account exhaustion', () => {
    expect(
      classifyProviderFailure({ codexErrorInfo: 'sessionBudgetExceeded' }, { correlationId: 'x' }),
    ).toMatchObject({ category: 'rate_limited', retryable: false });
  });
});

describe('classifyProviderFailure', () => {
  it('classifies temporary OpenAI overload without retaining provider text', () => {
    expect(
      classifyProviderFailure(
        {
          message:
            'We are currently experiencing high demand. Bearer sk-secret https://private.example',
          type: 'service_unavailable_error',
          code: 'server_is_overloaded',
          retry_after: 12,
        },
        { attempt: 2, correlationId: 'turn-123' },
      ),
    ).toEqual({
      category: 'overloaded',
      code: 'server_is_overloaded',
      retryable: true,
      ambiguous: true,
      attempt: 2,
      correlationId: 'turn-123',
      retryAfterMs: 12_000,
      message:
        'The provider is temporarily unavailable or busy. Wait before trying a new turn. Inspect saved work before retrying.',
    });
  });

  it('distinguishes retryable rate limiting from non-retryable quota exhaustion', () => {
    expect(
      classifyProviderFailure(
        { message: 'Too many requests', type: 'rate_limit_error', code: 'slow_down' },
        { correlationId: 'turn-rate' },
      ),
    ).toMatchObject({ category: 'rate_limited', code: 'slow_down', retryable: true });

    expect(
      classifyProviderFailure(
        {
          message: 'Quota exhausted',
          type: 'insufficient_quota',
          code: 'project_spend_limit_exceeded',
        },
        { correlationId: 'turn-quota' },
      ),
    ).toMatchObject({
      category: 'rate_limited',
      code: 'project_spend_limit_exceeded',
      limitType: 'spend_limit',
      retryable: false,
      ambiguous: false,
    });

    expect(
      classifyProviderFailure(
        {
          message: 'Quota exhausted',
          type: 'rate_limit_error',
          error: { code: 'insufficient_quota' },
        },
        { correlationId: 'turn-nested-quota' },
      ),
    ).toMatchObject({
      category: 'rate_limited',
      code: 'insufficient_quota',
      limitType: 'credits',
      retryable: false,
    });

    expect(
      classifyProviderFailure(
        { message: 'Quota exhausted. Update billing to continue.' },
        { correlationId: 'turn-quota-without-code' },
      ),
    ).toMatchObject({ category: 'rate_limited', retryable: false });
  });

  it.each([
    [{ code: 'insufficient_quota' }, 'credits'],
    [{ code: 'credit_balance_exhausted' }, 'credits'],
    [{ code: 'organization_spend_limit_exceeded' }, 'spend_limit'],
    [{ code: 'organization_usage_limit_exceeded' }, 'spend_limit'],
    [{ code: 'project_spend_limit_exceeded' }, 'spend_limit'],
    [{ message: 'Quota exhausted. Update billing to continue.' }, undefined],
  ] as const)(
    'gives billing guidance, never a reset, for a credit or spend cap: %j',
    (input, limitType) => {
      const failure = classifyProviderFailure(input, {
        correlationId: 'turn-cap',
        accountLabel: 'OpenAI API',
      });
      expect(failure).toMatchObject({
        category: 'rate_limited',
        retryable: false,
        ambiguous: false,
        accountLabel: 'OpenAI API',
      });
      expect(failure.limitType).toBe(limitType);
      expect(failure.message).toBe(
        'Usage or budget limit reached on OpenAI API. Check its limits or choose another available account. Inspect saved work before continuing.',
      );
      expect(failure.message).not.toMatch(/reset/i);
      expect(publicProviderFailureMessage({ ...failure, message: 'PRIVATE' })).toBe(
        failure.message,
      );
    },
  );

  it.each([
    ['timeout', { message: 'request timed out' }, true],
    ['transport', { message: 'stream disconnected before completion' }, true],
    ['policy', { message: 'credential-bearing request body could not be inspected' }, false],
    ['context', { message: 'context_length_exceeded' }, false],
    ['authentication', { message: 'unauthorized credential' }, false],
    ['unknown', { message: 'something private happened at https://internal.invalid' }, false],
  ] as const)('classifies %s failures', (category, value, retryable) => {
    expect(classifyProviderFailure(value, { correlationId: `turn-${category}` })).toMatchObject({
      category,
      retryable,
      correlationId: `turn-${category}`,
      attempt: 1,
    });
  });

  it('drops unsafe provider codes and clamps invalid retry delays', () => {
    expect(
      classifyProviderFailure(
        {
          message: 'high demand',
          code: 'Bearer sk-secret https://private.example',
          retry_after: 999_999,
        },
        { correlationId: 'turn-safe' },
      ),
    ).toEqual(
      expect.objectContaining({
        category: 'overloaded',
        correlationId: 'turn-safe',
      }),
    );
    expect(
      classifyProviderFailure(
        {
          message: 'high demand',
          code: 'Bearer sk-secret https://private.example',
          retry_after: 999_999,
        },
        { correlationId: 'turn-safe' },
      ),
    ).not.toHaveProperty('code');
    expect(
      classifyProviderFailure(
        {
          message: 'high demand',
          code: 'Bearer sk-secret https://private.example',
          retry_after: 999_999,
        },
        { correlationId: 'turn-safe' },
      ),
    ).not.toHaveProperty('retryAfterMs');

    expect(
      classifyProviderFailure(
        { message: 'high demand', code: 'sk-secret' },
        { correlationId: 'turn-code-shaped-secret' },
      ),
    ).not.toHaveProperty('code');
  });

  it('classifies native Responses HTTP failures and honors both Retry-After forms', () => {
    expect(
      classifyProviderFailure(
        { status: 503, retryAfter: '4', code: 'service_unavailable_error' },
        { correlationId: 'message-overload' },
      ),
    ).toMatchObject({
      category: 'overloaded',
      retryable: true,
      retryAfterMs: 4_000,
      correlationId: 'message-overload',
    });

    const now = Date.now();
    const failure = classifyProviderFailure(
      { status: 429, retryAfter: new Date(now + 20_000).toUTCString() },
      { correlationId: 'message-rate-limit' },
    );
    expect(failure.category).toBe('rate_limited');
    expect(failure.retryable).toBe(true);
    expect(failure.retryAfterMs).toBeGreaterThanOrEqual(19_000);
    expect(failure.retryAfterMs).toBeLessThanOrEqual(20_000);

    expect(
      classifyProviderFailure(new TypeError('fetch failed'), {
        correlationId: 'message-network',
      }),
    ).toMatchObject({ category: 'transport', retryable: true, ambiguous: true });

    expect(
      classifyProviderFailure(
        { status: 403, message: 'OpenShell policy blocked the credential-bearing request' },
        { correlationId: 'message-policy' },
      ),
    ).toMatchObject({ category: 'policy', retryable: false });
  });

  it('produces only stable, sanitized telemetry fields', () => {
    expect(
      providerFailureTelemetry({
        category: 'authentication',
        retryable: false,
        ambiguous: false,
        attempt: 1,
        correlationId: 'message-auth',
        message: 'safe public text',
      }),
    ).toEqual({
      providerFailureCategory: 'authentication',
      providerFailureRetryable: false,
      providerFailureAmbiguous: false,
      providerFailureAttempt: 1,
      providerFailureCorrelationId: 'message-auth',
    });
  });
});

it.each([
  {
    message: 'Selected model is at capacity. Please try a different model.',
    codex_error_info: 'server_overloaded',
  },
  { codex_error_info: 'server_overloaded' },
  {
    message: 'Bearer sk-private credential at https://private.invalid',
    codex_error_info: 'server_overloaded',
  },
])('classifies structured native capacity failures without retaining raw diagnostics', (error) => {
  const failure = classifyProviderFailure(error, { correlationId: 'native-turn', attempt: 3 });
  expect(failure).toMatchObject({
    category: 'overloaded',
    code: 'server_overloaded',
    retryable: true,
    ambiguous: true,
    attempt: 3,
  });
  expect(failure.message).toBe(
    'The selected model is at capacity. Wait for capacity or choose another available model. Your progress is saved.',
  );
  expect(providerFailureTelemetry(failure)).toMatchObject({
    providerFailureCode: 'server_overloaded',
    providerFailureAmbiguous: true,
  });
  expect(JSON.stringify(failure)).not.toMatch(/sk-private|private.invalid|Bearer/);
});

it.each([
  ['serverOverloaded', 'overloaded', true],
  ['contextWindowExceeded', 'context', false],
  ['usageLimitExceeded', 'usage_exhausted', false],
  ['sessionBudgetExceeded', 'rate_limited', false],
  ['rateLimitExceeded', 'rate_limited', true],
  ['unauthorized', 'authentication', false],
  ['internalServerError', 'overloaded', true],
] as const)('uses allowlisted native %s ahead of raw messages', (code, category, retryable) => {
  const failure = classifyProviderFailure(
    { codexErrorInfo: code, message: 'Bearer secret credential' },
    { correlationId: 'turn-known' },
  );
  expect(failure).toMatchObject({ category, retryable });
  expect(failure).toHaveProperty('code');
  expect(failure.message).not.toContain('secret');
  if (code === 'internalServerError') expect(failure.message).not.toContain('model is at capacity');
});

it('keeps unknown structured tags and details private with an actionable fallback', () => {
  const failure = classifyProviderFailure(
    {
      codex_error_info: { other: { private: 'sk-private' } },
      message: 'unfamiliar detail at https://private.invalid',
    },
    { correlationId: 'turn-unknown' },
  );
  expect(failure.category).toBe('unknown');
  expect(failure).not.toHaveProperty('code');
  expect(failure.message).toMatch(/Unrecognized provider failure.*chat and time/);
  expect(JSON.stringify(failure)).not.toMatch(/sk-private|private.invalid/);
});

const projectMessage =
  'The selected account’s project is unavailable or archived. Check its project configuration before starting a new turn.';
const nativeProjectMessage =
  'unexpected status 401 Unauthorized: The project you are requesting has been archived and is no longer accessible, url: https://private.invalid/v1/responses, Bearer sk-private, auth error: 401, auth error code: not_authorized_invalid_project';
it.each([
  { code: 'not_authorized_invalid_project', message: 'Bearer sk-private' },
  { error: { code: 'not_authorized_invalid_project', message: 'PRIVATE_PROJECT' } },
  { message: nativeProjectMessage },
  nativeProjectMessage,
  { codexErrorInfo: 'unauthorized', message: nativeProjectMessage },
])('retains a specific safe unavailable-project diagnostic', (value) => {
  const failure = classifyProviderFailure(value, { correlationId: 'project-turn', attempt: 2 });
  expect(failure).toEqual({
    category: 'authentication',
    code: 'not_authorized_invalid_project',
    retryable: false,
    ambiguous: false,
    attempt: 2,
    correlationId: 'project-turn',
    message: projectMessage,
  });
  expect(providerFailureTelemetry(failure)).toMatchObject({
    providerFailureCode: 'not_authorized_invalid_project',
  });
  expect(JSON.stringify({ failure, telemetry: providerFailureTelemetry(failure) })).not.toMatch(
    /sk-private|private.invalid|PRIVATE_PROJECT|Bearer/,
  );
});
it.each([
  'Unauthorized: see not_authorized_invalid_project in documentation',
  'Unauthorized, auth error code: not_authorized_invalid_project_extra',
  'Unauthorized, auth error code: not_authorized_invalid_project-other',
  'Unauthorized, ' + 'x'.repeat(2000) + ', auth error code: not_authorized_invalid_project',
])('does not infer a project code from mentions, near matches or unbounded text', (message) => {
  const failure = classifyProviderFailure({ message }, { correlationId: 'generic-auth' });
  expect(failure.category).toBe('authentication');
  expect(failure).not.toHaveProperty('code');
  expect(failure.message).toBe(
    'The provider rejected the configured account credentials or permissions.',
  );
});
it('preserves unrelated authoritative native failure categories over project text', () => {
  const failure = classifyProviderFailure(
    { codexErrorInfo: 'server_overloaded', message: nativeProjectMessage },
    { correlationId: 'capacity-turn' },
  );
  expect(failure).toMatchObject({
    category: 'overloaded',
    code: 'server_overloaded',
    retryable: true,
    ambiguous: true,
  });
});

it.each([
  { codex_error_info: 'usageLimitExceeded' },
  { codex_error_info: 'sessionBudgetExceeded' },
  { code: 'insufficient_quota' },
  { message: 'model is at capacity' },
  { codex_error_info: 'serverOverloaded' },
  { code: 'rate_limit_error' },
  { code: 'not_authorized_invalid_project' },
])('restores the same actionable public failure from persisted metadata: %j', (input) => {
  const live = classifyProviderFailure(input, { correlationId: 'restore-test' });
  expect(publicProviderFailureMessage(live)).toBe(live.message);
  expect(
    publicProviderFailureMessage({ ...live, message: 'Bearer sk-secret https://private.example' }),
  ).not.toContain('sk-secret');
});
