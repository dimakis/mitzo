import { randomUUID } from 'node:crypto';
import type { ProviderFailure } from '@mitzo/protocol';
import {
  accountLimitFailure,
  CLAUDE_BILLING_CODE,
  classifyProviderFailure,
  modelInputModalityFailure,
  sanitizedResetsAt,
  sanitizedUsageLimitType,
  usageExhaustedFailure,
} from './provider-failure.js';

// Native retry notices first appeared in #1371 (fix/claude-runtime-retry-notices).
// This module carries that notice forward and adds usage-limit classification.

const CLAUDE_PROVIDERS = new Set(['anthropic-claude', 'anthropic-vertex', 'anthropic-api']);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
/** SDKAssistantMessageError values (claude-agent-sdk). Others are reported as "other". */
const ASSISTANT_ERRORS = new Set([
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'billing_error',
  'rate_limit',
  'overloaded',
  'invalid_request',
  'model_not_found',
  'server_error',
  'unknown',
  'max_output_tokens',
  'cloud_credential_error',
]);
const LIMIT_STATUSES = new Set(['allowed', 'allowed_warning', 'rejected']);
const OVERAGE_DISABLED_REASONS = new Set([
  'overage_not_provisioned',
  'org_level_disabled',
  'org_level_disabled_until',
  'out_of_credits',
  'seat_tier_level_disabled',
  'member_level_disabled',
  'seat_tier_zero_credit_limit',
  'group_zero_credit_limit',
  'member_zero_credit_limit',
  'org_service_level_disabled',
  'no_limits_configured',
  'fetch_error',
  'unknown',
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function enumValue(value: unknown, allowed: Set<string>): string | undefined {
  return typeof value === 'string' && allowed.has(value) ? value : undefined;
}

/** Native epoch seconds to milliseconds, rejecting implausible values. */
function epochSecondsToMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? sanitizedResetsAt(value * 1000)
    : undefined;
}

/** Only this session's top-level native events from a Claude account. */
function applicable(
  event: Record<string, unknown>,
  sessionId: string,
  provider: string | undefined,
): boolean {
  return (
    !!sessionId &&
    event.session_id === sessionId &&
    event.parent_tool_use_id == null &&
    CLAUDE_PROVIDERS.has(provider ?? '')
  );
}

/** Read-only native evidence. This never requests a retry or changes account/model. */
export function claudeRuntimeNotice(
  event: Record<string, unknown>,
  sessionId: string,
  provider: string | undefined,
) {
  if (!applicable(event, sessionId, provider)) return;
  if (event.type !== 'system' || event.subtype !== 'api_retry') return;
  const correlationId =
    typeof event.uuid === 'string' && UUID.test(event.uuid) ? event.uuid : randomUUID();
  const attempt = event.attempt,
    limit = event.max_retries,
    delay = event.retry_delay_ms;
  const counters =
    typeof attempt === 'number' &&
    Number.isSafeInteger(attempt) &&
    attempt >= 0 &&
    typeof limit === 'number' &&
    Number.isSafeInteger(limit) &&
    limit >= 1 &&
    limit <= 1000 &&
    attempt <= limit;
  const seconds =
    typeof delay === 'number' && Number.isFinite(delay) && delay >= 0 && delay <= 604800000
      ? Math.ceil(delay / 1000)
      : undefined;
  return {
    nonfatal: true as const,
    stage: 'provider_retry',
    code: 'claude_api_retry',
    correlationId,
    error: `${counters ? `Claude reported retry ${attempt} of up to ${limit}` : 'Claude is retrying'} after a failed request. ${seconds === undefined ? 'Retry timing is unavailable.' : `Reported delay: ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`} Your conversation and queued messages are retained.`,
  };
}

interface RateLimitState {
  status: string;
  resetsAt?: number;
  limitType?: string;
  overageStatus?: string;
  overageResetsAt?: number;
  overageDisabledReason?: string;
}

/**
 * Native Claude account signals for one query loop. The SDK sends
 * `rate_limit_event` only when the account's limit state changes, so the latest
 * state is kept for the session; assistant errors and tool starts are per turn.
 * Only reviewed enum values and numbers are retained, never native text.
 */
export class ClaudeProviderSignals {
  #rateLimit: RateLimitState | undefined;
  #assistantError: string | undefined;
  #toolsStarted = false;
  #retryStatus: number | undefined;
  #retryError: string | undefined;

  observe(event: Record<string, unknown>, sessionId: string, provider: string | undefined): void {
    if (!applicable(event, sessionId, provider)) return;
    if (event.type === 'rate_limit_event') {
      // Plan limits apply only to claude.ai subscription accounts.
      if (provider !== 'anthropic-claude') return;
      const info = record(event.rate_limit_info);
      const status = enumValue(info?.status, LIMIT_STATUSES);
      if (!info || !status) return;
      this.#rateLimit = {
        status,
        resetsAt: epochSecondsToMs(info.resetsAt),
        limitType: sanitizedUsageLimitType(info.rateLimitType),
        overageStatus: enumValue(info.overageStatus, LIMIT_STATUSES),
        overageResetsAt: epochSecondsToMs(info.overageResetsAt),
        overageDisabledReason: enumValue(info.overageDisabledReason, OVERAGE_DISABLED_REASONS),
      };
      return;
    }
    if (event.type === 'system' && event.subtype === 'api_retry') {
      const status = event.error_status;
      this.#retryStatus =
        typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
          ? status
          : undefined;
      this.#retryError =
        typeof event.error === 'string'
          ? ASSISTANT_ERRORS.has(event.error)
            ? event.error
            : 'other'
          : undefined;
      return;
    }
    if (event.type !== 'assistant') return;
    if (typeof event.error === 'string')
      this.#assistantError = ASSISTANT_ERRORS.has(event.error) ? event.error : 'other';
    const content = record(event.message)?.content;
    if (Array.isArray(content) && content.some((block) => record(block)?.type === 'tool_use'))
      this.#toolsStarted = true;
  }

  /** Whether a top-level tool call began during the current turn. */
  get toolsStarted(): boolean {
    return this.#toolsStarted;
  }

  /**
   * Classify a failed result from structured native evidence only. Returns
   * undefined when the evidence does not name a reviewed cause; the caller keeps
   * its unclassified error for that case.
   */
  classify(context: {
    correlationId: string;
    accountLabel?: string;
    now?: number;
    /** Whether image blocks are part of the conversation history this turn
     * re-sends; set by the query loop from its own delivery evidence. */
    imageInTurn?: boolean;
    /** Whether the model serving this turn accepts image input. */
    modelTextOnly?: boolean;
  }): ProviderFailure | undefined {
    const now = context.now ?? Date.now();
    const limit = this.#rateLimit;
    const planRejected =
      limit?.status === 'rejected' &&
      limit.overageStatus !== 'allowed' &&
      limit.overageStatus !== 'allowed_warning';
    const reset = limit?.resetsAt ?? limit?.overageResetsAt;
    const usage = (code: string) =>
      usageExhaustedFailure({
        correlationId: context.correlationId,
        code,
        accountLabel: context.accountLabel,
        // A reset already in the past is stale evidence, not a promise.
        resetsAt: planRejected && reset && reset > now ? reset : undefined,
        limitType: planRejected ? limit?.limitType : undefined,
      });
    const error = this.#assistantError;
    // A billing refusal does not reset on its own: it is an account limit with
    // billing guidance, never a plan window with a reset.
    if (error === 'billing_error')
      return accountLimitFailure({
        correlationId: context.correlationId,
        code: CLAUDE_BILLING_CODE,
        accountLabel: context.accountLabel,
      });
    if (planRejected && (error === 'rate_limit' || error === undefined))
      return usage('claude_usage_limit');
    if (error === 'rate_limit')
      return classifyProviderFailure(
        { code: 'rate_limit_error' },
        { correlationId: context.correlationId },
      );
    if (error === 'overloaded')
      return classifyProviderFailure(
        { code: 'server_overloaded' },
        { correlationId: context.correlationId },
      );
    if (error === 'server_error')
      return classifyProviderFailure(
        { code: 'server_error' },
        { correlationId: context.correlationId },
      );
    if (
      error === 'authentication_failed' ||
      error === 'oauth_org_not_allowed' ||
      error === 'account_on_hold'
    )
      return classifyProviderFailure(
        { code: 'authentication_error' },
        { correlationId: context.correlationId },
      );
    // A provider rejection of multimodal input while images are in the history
    // a text-only model re-receives is the modality failure, not an
    // unclassified error: the provider rejects the request on every turn until
    // the history is repaired. Only an explicit invalid_request classification
    // or a reviewed 400/422 status qualifies, so an unrelated failure that
    // merely coincides with an image in history keeps its own diagnosis.
    // Definitive reviewed causes above keep their classification.
    if (
      context.imageInTurn &&
      context.modelTextOnly &&
      (error === 'invalid_request' || this.#retryStatus === 400 || this.#retryStatus === 422)
    )
      return modelInputModalityFailure(context.correlationId);
    return undefined;
  }

  /** Sanitized evidence for logs: reviewed enums and numbers only. */
  diagnostic(result?: Record<string, unknown>): Record<string, unknown> {
    const limit = this.#rateLimit;
    return {
      ...(result
        ? {
            resultSubtype:
              typeof result.subtype === 'string' && /^[a-z_]{1,40}$/.test(result.subtype)
                ? result.subtype
                : undefined,
            resultErrorCount: Array.isArray(result.errors) ? result.errors.length : 0,
          }
        : {}),
      assistantError: this.#assistantError,
      retryErrorStatus: this.#retryStatus,
      retryError: this.#retryError,
      toolsStarted: this.#toolsStarted,
      ...(limit
        ? {
            rateLimitStatus: limit.status,
            rateLimitType: limit.limitType,
            rateLimitResetsAt: limit.resetsAt,
            overageStatus: limit.overageStatus,
            overageDisabledReason: limit.overageDisabledReason,
          }
        : {}),
    };
  }

  /** A result ends the turn; the account's limit state outlives it. */
  endTurn(): void {
    this.#assistantError = undefined;
    this.#toolsStarted = false;
    this.#retryStatus = undefined;
    this.#retryError = undefined;
  }
}
