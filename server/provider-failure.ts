import type {
  ProviderFailure,
  ProviderFailureCategory,
  ProviderUsageLimitType,
} from '@mitzo/protocol';
import {
  MODEL_INPUT_MODALITY_UNSUPPORTED_CODE,
  MODEL_INPUT_MODALITY_UNSUPPORTED_MESSAGE,
} from '@mitzo/protocol';

const MAX_RETRY_AFTER_SECONDS = 300;
const MAX_TIMESTAMP_MS = 8_640_000_000_000;
const MAX_ACCOUNT_LABEL_LENGTH = 120;
const USAGE_LIMIT_TYPES = new Set<ProviderUsageLimitType>([
  'five_hour',
  'seven_day',
  'seven_day_opus',
  'seven_day_sonnet',
  'seven_day_overage_included',
  'overage',
  'credits',
  'spend_limit',
]);
const PROJECT_ACCESS_CODE = 'not_authorized_invalid_project';
const PROJECT_ACCESS_MESSAGE =
  'The selected account’s project is unavailable or archived. Check its project configuration before starting a new turn.';
const MAX_NATIVE_CODE_MESSAGE_LENGTH = 2_000;
const MODEL_CAPACITY_MESSAGE =
  'The selected model is at capacity. Wait for capacity or choose another available model. Your progress is saved.';
const ACCOUNT_LIMIT_MESSAGE =
  'The selected account has reached a usage or budget limit. Check its limits or choose another available account. Inspect saved work before continuing.';
/** Claude's assistant `billing_error`: the account cannot pay, not a plan window. */
export const CLAUDE_BILLING_CODE = 'claude_billing_error';

const SAFE_PROVIDER_CODES = new Set([
  'server_is_overloaded',
  'server_overloaded',
  'server_error',
  'service_unavailable_error',
  'rate_limit_error',
  'slow_down',
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'project_spend_limit_exceeded',
  'context_length_exceeded',
  'invalid_api_key',
  'authentication_error',
  'permission_denied',
  'request_timeout',
  MODEL_INPUT_MODALITY_UNSUPPORTED_CODE,
]);
const NON_RETRYABLE_LIMIT_CODES = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'project_spend_limit_exceeded',
]);

const PUBLIC_MESSAGES: Record<ProviderFailureCategory, string> = {
  overloaded:
    'The provider is temporarily unavailable or busy. Wait before trying a new turn. Inspect saved work before retrying.',
  rate_limited:
    'The provider is limiting requests. Wait for the limit to reset. Inspect saved work before retrying.',
  usage_exhausted:
    'Usage limit reached on the selected account. Reset time unknown. Your message was kept; retry after the reset or choose another account.',
  timeout:
    'The provider request timed out. Its outcome may be unknown; inspect saved work before continuing.',
  transport: 'The provider connection ended before the turn completed. This turn is saved.',
  policy: 'OpenShell blocked the provider request because it did not satisfy the active policy.',
  context: 'The provider rejected the turn because its context is too large.',
  input_modality: MODEL_INPUT_MODALITY_UNSUPPORTED_MESSAGE,
  authentication: 'The provider rejected the configured account credentials or permissions.',
  unknown:
    'Unrecognized provider failure. Inspect saved work before continuing and report the chat and time if the problem persists.',
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function diagnosticText(value: unknown, depth = 0): string {
  if (depth > 3) return '';
  if (typeof value === 'string') return value.slice(0, 2_000);
  const object = record(value);
  if (!object) return '';
  return ['message', 'type', 'code', 'status', 'error', 'details', 'additionalDetails']
    .map((key) => diagnosticText(object[key], depth + 1))
    .filter(Boolean)
    .join(' ');
}

function sanitizedCode(value: unknown): string | undefined {
  const object = record(value);
  if (!object) return undefined;
  for (const candidate of [
    object.codex_error_info,
    object.codexErrorInfo,
    record(object.error)?.codex_error_info,
    record(object.error)?.code,
    object.code,
    object.type,
  ]) {
    if (typeof candidate === 'string' && SAFE_PROVIDER_CODES.has(candidate)) return candidate;
  }
  return undefined;
}

/** Recognize only the native auth-code field or exact structured code, never
 * an arbitrary mention of a code or the upstream explanation. */
function projectAccessCode(value: unknown): string | undefined {
  const object = record(value);
  const error = record(object?.error);
  if (object?.code === PROJECT_ACCESS_CODE || error?.code === PROJECT_ACCESS_CODE)
    return PROJECT_ACCESS_CODE;
  const messages = [typeof value === 'string' ? value : undefined, object?.message, error?.message];
  return messages.some(
    (message) =>
      typeof message === 'string' &&
      message.length <= MAX_NATIVE_CODE_MESSAGE_LENGTH &&
      /(?:^|[,;\n])\s*auth error code:\s*not_authorized_invalid_project(?=$|[,;\s])/.test(message),
  )
    ? PROJECT_ACCESS_CODE
    : undefined;
}

// Only reviewed native tags become public codes; provider-controlled payloads
// and unknown tag details never enter messages or telemetry.
function nativeFailure(
  value: unknown,
): { category: ProviderFailureCategory; code: string; permanent?: boolean } | undefined {
  const object = record(value);
  const info =
    object?.codex_error_info ?? object?.codexErrorInfo ?? record(object?.error)?.codex_error_info;
  const known: Record<
    string,
    { category: ProviderFailureCategory; code: string; permanent?: boolean }
  > = {
    serverOverloaded: { category: 'overloaded', code: 'server_overloaded' },
    server_overloaded: { category: 'overloaded', code: 'server_overloaded' },
    contextWindowExceeded: { category: 'context', code: 'context_window_exceeded' },
    context_window_exceeded: { category: 'context', code: 'context_window_exceeded' },
    usageLimitExceeded: {
      category: 'usage_exhausted',
      code: 'usage_limit_exceeded',
      permanent: true,
    },
    usage_limit_exceeded: {
      category: 'usage_exhausted',
      code: 'usage_limit_exceeded',
      permanent: true,
    },
    sessionBudgetExceeded: {
      category: 'rate_limited',
      code: 'session_budget_exceeded',
      permanent: true,
    },
    session_budget_exceeded: {
      category: 'rate_limited',
      code: 'session_budget_exceeded',
      permanent: true,
    },
    rateLimitExceeded: { category: 'rate_limited', code: 'rate_limit_exceeded' },
    rate_limit_exceeded: { category: 'rate_limited', code: 'rate_limit_exceeded' },
    unauthorized: { category: 'authentication', code: 'unauthorized' },
    internalServerError: { category: 'overloaded', code: 'internal_server_error' },
    internal_server_error: { category: 'overloaded', code: 'internal_server_error' },
  };
  return typeof info === 'string' && Object.hasOwn(known, info) ? known[info] : undefined;
}

function httpStatus(value: unknown): number | undefined {
  const object = record(value);
  if (!object) return undefined;
  const raw = object.status ?? object.statusCode ?? record(object.error)?.status;
  const status = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

function retryAfterMs(value: unknown, now = Date.now()): number | undefined {
  const object = record(value);
  if (!object) return undefined;
  const raw = object.retry_after ?? object.retryAfter ?? record(object.error)?.retry_after;
  const numeric = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  const delayMs = Number.isFinite(numeric)
    ? numeric * 1_000
    : typeof raw === 'string'
      ? Date.parse(raw) - now
      : NaN;
  if (!Number.isFinite(delayMs) || delayMs <= 0 || delayMs > MAX_RETRY_AFTER_SECONDS * 1_000)
    return undefined;
  return Math.ceil(delayMs);
}

function categoryFor(text: string, status?: number): ProviderFailureCategory {
  if (text === PROJECT_ACCESS_CODE) return 'authentication';
  if (text === MODEL_INPUT_MODALITY_UNSUPPORTED_CODE) return 'input_modality';
  if (
    /(?:server_is_overloaded|server_overloaded|server_error|service_unavailable_error|temporar(?:ily)? overloaded|high demand|model is at capacity)/i.test(
      text,
    )
  )
    return 'overloaded';
  if (
    /(?:rate[_ -]?limit|too many requests|slow_down|insufficient_quota|spend[_ -]?limit|usage[_ -]?limit|quota|credit[_ -]balance)/i.test(
      text,
    )
  )
    return 'rate_limited';
  if (/timed? out|timeout/i.test(text)) return 'timeout';
  if (
    /(?:fetch failed|network error|ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|stream.*disconnect|connection.*(?:closed|lost)|provider[_ -]?transport|transport.*(?:closed|lost|failed))/i.test(
      text,
    )
  )
    return 'transport';
  if (
    /(?:credential.*traffic.*denied|credential[ -]bearing.*cannot be inspected|request body.*could not be inspected|openshell.*(?:denied|blocked)|policy.*(?:denied|blocked))/i.test(
      text,
    )
  )
    return 'policy';
  if (/(?:context[_ -]length[_ -]exceeded|context.*too large|too many tokens)/i.test(text))
    return 'context';
  if (
    /(?:unauthenticated|unauthorized|forbidden|invalid[_ -]api[_ -]key|authentication|credential)/i.test(
      text,
    )
  )
    return 'authentication';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'authentication';
  if (status !== undefined && status >= 500) return 'overloaded';
  return 'unknown';
}

/** The operator's own account label, bounded to one plain line. */
export function sanitizedAccountLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const label = value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  if (!label) return undefined;
  return label.length > MAX_ACCOUNT_LABEL_LENGTH
    ? `${label.slice(0, MAX_ACCOUNT_LABEL_LENGTH - 1)}…`
    : label;
}

/** A provider-reported reset instant in epoch milliseconds, when plausible. */
export function sanitizedResetsAt(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_TIMESTAMP_MS
    ? value
    : undefined;
}

export function sanitizedUsageLimitType(value: unknown): ProviderUsageLimitType | undefined {
  return typeof value === 'string' && USAGE_LIMIT_TYPES.has(value as ProviderUsageLimitType)
    ? (value as ProviderUsageLimitType)
    : undefined;
}

/** Host-local wall time with its zone, e.g. "Thu 10 Dec, 04:00 GMT". */
export function formatUsageReset(resetsAt: number, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
    ...(timeZone ? { timeZone } : {}),
  })
    .format(new Date(resetsAt))
    .replace(/^(\w{3}),? /, '$1 ')
    .replace(/ at /, ', ');
}

/** Credits, billing and spend caps do not reset on their own, so they never
 * promise a reset. Without an account label the stored legacy text is kept. */
export function accountLimitMessage(accountLabel: unknown): string {
  const account = sanitizedAccountLabel(accountLabel);
  return account
    ? `Usage or budget limit reached on ${account}. Check its limits or choose another available account. Inspect saved work before continuing.`
    : ACCOUNT_LIMIT_MESSAGE;
}

/** A persisted limit that is a credit, billing or spend cap, not a plan window. */
function isAccountBudgetLimit(failure: Record<string, unknown>): boolean {
  return (
    failure.limitType === 'credits' ||
    failure.limitType === 'spend_limit' ||
    failure.code === CLAUDE_BILLING_CODE ||
    (typeof failure.code === 'string' && NON_RETRYABLE_LIMIT_CODES.has(failure.code))
  );
}

/** Usage exhaustion names the account and reset; it never repeats upstream text. */
export function usageExhaustedMessage(
  failure: { accountLabel?: unknown; resetsAt?: unknown },
  options?: { timeZone?: string },
): string {
  const account = sanitizedAccountLabel(failure.accountLabel) ?? 'the selected account';
  const resetsAt = sanitizedResetsAt(failure.resetsAt);
  const reset = resetsAt
    ? `Resets ${formatUsageReset(resetsAt, options?.timeZone)}.`
    : 'Reset time unknown.';
  return `Usage limit reached on ${account}. ${reset} Your message was kept; retry after the reset or choose another account.`;
}

/** Render persisted failure metadata from reviewed messages, never upstream text. */
export function publicProviderFailureMessage(
  value: unknown,
  options?: { timeZone?: string },
): string {
  const failure = record(value);
  if (failure?.category === 'usage_exhausted')
    return isAccountBudgetLimit(failure)
      ? accountLimitMessage(failure.accountLabel)
      : usageExhaustedMessage(failure, options);
  if (failure?.category === 'authentication' && failure.code === PROJECT_ACCESS_CODE)
    return PROJECT_ACCESS_MESSAGE;
  if (
    failure?.category === 'overloaded' &&
    (failure.code === 'server_overloaded' || failure.message === MODEL_CAPACITY_MESSAGE)
  )
    return MODEL_CAPACITY_MESSAGE;
  if (
    failure?.category === 'rate_limited' &&
    (failure.retryable === false ||
      failure.message === ACCOUNT_LIMIT_MESSAGE ||
      (typeof failure.code === 'string' && NON_RETRYABLE_LIMIT_CODES.has(failure.code)))
  )
    return accountLimitMessage(failure.accountLabel);
  return typeof failure?.category === 'string' && Object.hasOwn(PUBLIC_MESSAGES, failure.category)
    ? PUBLIC_MESSAGES[failure.category as ProviderFailureCategory]
    : PUBLIC_MESSAGES.unknown;
}

/** Usage exhaustion recognized by an adapter from reviewed native fields. */
export function usageExhaustedFailure(context: {
  correlationId: string;
  attempt?: number;
  code?: string;
  accountLabel?: unknown;
  resetsAt?: unknown;
  limitType?: unknown;
}): ProviderFailure {
  const accountLabel = sanitizedAccountLabel(context.accountLabel);
  const resetsAt = sanitizedResetsAt(context.resetsAt);
  const reviewed = sanitizedUsageLimitType(context.limitType);
  // Usage exhaustion is a plan window; a credit or spend cap is an account limit.
  const limitType = reviewed === 'credits' || reviewed === 'spend_limit' ? undefined : reviewed;
  const failure = {
    category: 'usage_exhausted' as const,
    ...(context.code && /^[a-z][a-z0-9_]{0,63}$/.test(context.code) ? { code: context.code } : {}),
    retryable: false,
    ambiguous: false,
    attempt: Math.max(1, Math.trunc(context.attempt ?? 1)),
    correlationId: context.correlationId,
    ...(resetsAt ? { resetsAt } : {}),
    ...(limitType ? { limitType } : {}),
    ...(accountLabel ? { accountLabel } : {}),
  };
  return { ...failure, message: publicProviderFailureMessage(failure) };
}

/**
 * A credit, billing or spend cap on the account. It keeps the earlier
 * non-retryable `rate_limited` category, so stored and new records render the
 * same billing guidance and it never becomes a "retry after the reset" refusal.
 */
export function accountLimitFailure(context: {
  correlationId: string;
  attempt?: number;
  code?: string;
  accountLabel?: unknown;
  limitType?: unknown;
}): ProviderFailure {
  const accountLabel = sanitizedAccountLabel(context.accountLabel);
  const limitType = sanitizedUsageLimitType(context.limitType);
  const failure = {
    category: 'rate_limited' as const,
    ...(context.code && /^[a-z][a-z0-9_]{0,63}$/.test(context.code) ? { code: context.code } : {}),
    retryable: false,
    ambiguous: false,
    attempt: Math.max(1, Math.trunc(context.attempt ?? 1)),
    correlationId: context.correlationId,
    ...(limitType ? { limitType } : {}),
    ...(accountLabel ? { accountLabel } : {}),
  };
  return { ...failure, message: publicProviderFailureMessage(failure) };
}

function limitTypeForCode(code: string | undefined): ProviderUsageLimitType | undefined {
  if (code === 'insufficient_quota' || code === 'credit_balance_exhausted') return 'credits';
  if (code && /spend_limit|organization_usage_limit/.test(code)) return 'spend_limit';
  return undefined;
}

export function classifyProviderFailure(
  value: unknown,
  context: { correlationId: string; attempt?: number; accountLabel?: unknown },
): ProviderFailure {
  const text = diagnosticText(value);
  const native = nativeFailure(value);
  const projectCode =
    !native || native.category === 'authentication' ? projectAccessCode(value) : undefined;
  const code = projectCode ?? native?.code ?? sanitizedCode(value);
  const codedCategory = code ? categoryFor(code) : 'unknown';
  const permanentLimit =
    native?.permanent === true ||
    (!!code && NON_RETRYABLE_LIMIT_CODES.has(code)) ||
    /(?:insufficient[_ -]?quota|quota (?:exhausted|exceeded)|spend[_ -]?limit|usage[_ -]?limit|credit balance)/i.test(
      text,
    );
  const nativeOrInferred =
    native?.category ??
    (codedCategory !== 'unknown' ? codedCategory : categoryFor(text, httpStatus(value)));
  // Only a reviewed plan usage window (Codex usageLimitExceeded) is usage
  // exhaustion that resets. A permanent quota, credit or spend limit stays an
  // account limit with billing guidance. A per-session budget stays a request
  // limit: another turn elsewhere can run.
  if (nativeOrInferred === 'usage_exhausted')
    return usageExhaustedFailure({
      correlationId: context.correlationId,
      attempt: context.attempt,
      code,
      accountLabel: context.accountLabel,
    });
  if (nativeOrInferred === 'rate_limited' && permanentLimit && code !== 'session_budget_exceeded')
    return accountLimitFailure({
      correlationId: context.correlationId,
      attempt: context.attempt,
      code,
      accountLabel: context.accountLabel,
      limitType: limitTypeForCode(code),
    });
  const category = nativeOrInferred;
  const retryable =
    category === 'overloaded' ||
    category === 'timeout' ||
    category === 'transport' ||
    (category === 'rate_limited' && !permanentLimit);
  const delay = retryAfterMs(value);
  return {
    category,
    ...(code ? { code } : {}),
    retryable,
    ambiguous: retryable || category === 'unknown',
    attempt: Math.max(1, Math.trunc(context.attempt ?? 1)),
    correlationId: context.correlationId,
    ...(delay ? { retryAfterMs: delay } : {}),
    message: publicProviderFailureMessage({
      category,
      code,
      retryable,
      ...(category === 'overloaded' && /model is at capacity/i.test(text)
        ? { message: MODEL_CAPACITY_MESSAGE }
        : {}),
    }),
  };
}

/** Stable, secret-free fields shared by logs and traces on every OpenAI route. */
export function providerFailureTelemetry(failure: ProviderFailure) {
  return {
    providerFailureCategory: failure.category,
    ...(failure.code ? { providerFailureCode: failure.code } : {}),
    providerFailureRetryable: failure.retryable,
    providerFailureAmbiguous: failure.ambiguous,
    providerFailureAttempt: failure.attempt,
    providerFailureCorrelationId: failure.correlationId,
    ...(failure.retryAfterMs ? { providerFailureRetryAfterMs: failure.retryAfterMs } : {}),
    ...(failure.resetsAt ? { providerFailureResetsAt: failure.resetsAt } : {}),
    ...(failure.limitType ? { providerFailureLimitType: failure.limitType } : {}),
  };
}

/** The selected model cannot accept image input blocks. Non-retryable: the
 * operator must change the model or send the content another way. */
export function modelInputModalityFailure(correlationId: string): ProviderFailure {
  return {
    category: 'input_modality',
    code: MODEL_INPUT_MODALITY_UNSUPPORTED_CODE,
    retryable: false,
    ambiguous: false,
    attempt: 1,
    correlationId,
    message: MODEL_INPUT_MODALITY_UNSUPPORTED_MESSAGE,
  };
}

export class ProviderFailureError extends Error {
  constructor(
    readonly failure: ProviderFailure,
    diagnostic = failure.message,
  ) {
    super(diagnostic);
    this.name = 'ProviderFailureError';
  }
}

/** The first reviewed provider failure in an error chain, so an admission
 * refusal keeps its stable code across runtime wrapper boundaries (an owned
 * runtime may wrap the refusal before its caller reports it). */
export function findProviderFailure(error: unknown): ProviderFailure | undefined {
  const seen = new Set<Error>();
  for (let depth = 0; depth < 16 && error instanceof Error && !seen.has(error); depth++) {
    seen.add(error);
    if (error instanceof ProviderFailureError) return error.failure;
    error = error.cause as unknown;
  }
  return;
}
