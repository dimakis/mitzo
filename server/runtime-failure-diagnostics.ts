import { SpanStatusCode, type Span } from '@opentelemetry/api';
import { findSessionRuntimeError } from './session-runtime-error.js';
import { createLogger } from './logger.js';

// Host call sites supply constant check names. Never derive these from provider
// messages, paths, credentials or request payloads. Keep original Error identity
// (especially reviewed runtime/auth failures) and retain non-Error causes too.
const checks = new WeakMap<Error, string[]>();
interface RetainedRuntimeFailure {
  cause: unknown;
  diagnosticCause?: unknown;
}
const retainedFailures = new Map<string, RetainedRuntimeFailure>();
/** Host-internal bounded inspection only. Never serialize retained exceptions. */
export function retainedRuntimeFailure(
  diagnosticId: string,
): Readonly<RetainedRuntimeFailure> | undefined {
  return retainedFailures.get(diagnosticId);
}
/** Retain before attempting optional diagnostics so a failed sink cannot replace
 * the operation's response or discard either original exception identity. */
export function retainRuntimeFailure(
  diagnosticId: string,
  cause: unknown,
  writeDiagnostic: () => void,
): void {
  const retained: RetainedRuntimeFailure = { cause };
  retainedFailures.delete(diagnosticId);
  retainedFailures.set(diagnosticId, retained);
  if (retainedFailures.size > 32) retainedFailures.delete(retainedFailures.keys().next().value!);
  try {
    writeDiagnostic();
  } catch (diagnosticCause) {
    retained.diagnosticCause = diagnosticCause;
  }
}

export function annotateAuthorityFailure(cause: unknown, check: string): Error {
  const error = cause instanceof Error ? cause : new Error('Runtime authority failed', { cause });
  const retained = checks.get(error) ?? [];
  if (retained[0] !== check && retained.length < 32) retained.unshift(check);
  checks.set(error, retained);
  return error;
}

/** Host-derived identity of one MCP source failure. `sourceId` is the existing
 * hashed source identity; names, commands and peer messages are never retained. */
export interface McpSourceFailure {
  sourceId: string;
  stage: 'connect' | 'list_tools';
  reason: 'timeout' | 'failed';
}
const mcpSourceFailures = new WeakMap<Error, McpSourceFailure>();
/** Attach the failing MCP source and stage to the original exception identity. */
export function annotateMcpSourceFailure(cause: unknown, failure: McpSourceFailure): Error {
  const error =
    cause instanceof Error ? cause : new Error('MCP source discovery failed', { cause });
  if (!mcpSourceFailures.has(error)) mcpSourceFailures.set(error, { ...failure });
  return error;
}
const catalogPolicyFailures = new WeakSet<Error>();
/** A host catalog limit or malformed catalog refused discovery (not a source I/O). */
export function catalogPolicyFailure(message: string): Error {
  const error = new Error(message);
  catalogPolicyFailures.add(error);
  return error;
}
/** True only when Tool Library discovery itself failed: an attributed source
 * failure or a host catalog policy refusal. Cancellation and authority loss are not. */
export function isToolDiscoveryFailure(cause: unknown): boolean {
  const seen = new Set<Error>();
  for (let depth = 0; depth < 16 && cause instanceof Error && !seen.has(cause); depth++) {
    seen.add(cause);
    if (mcpSourceFailures.has(cause) || catalogPolicyFailures.has(cause)) return true;
    cause = cause.cause;
  }
  return false;
}

/** The MCP SDK reports its own request deadline as McpError -32001. */
export function isMcpTimeout(cause: unknown): boolean {
  const seen = new Set<Error>();
  for (let depth = 0; depth < 16 && cause instanceof Error && !seen.has(cause); depth++) {
    seen.add(cause);
    const code = Object.getOwnPropertyDescriptor(cause, 'code')?.value;
    if (code === -32001 || cause.name === 'TimeoutError') return true;
    cause = cause.cause;
  }
  return false;
}

const systemCodes = new Set(['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'ELOOP', 'EIO', 'ETIMEDOUT']);
// Standard AbortSignal reasons: name a cancellation or deadline, not an
// unexplained failure. Other names stay generic because peers can choose them.
const cancellationNames = new Set(['AbortError', 'TimeoutError']);
/** Allowlisted diagnostics only; raw exceptions and stacks remain in memory. */
export function runtimeFailureDiagnostics(cause: unknown) {
  const seen = new Set<Error>();
  const authorityChecks: string[] = [];
  let causeType = 'unknown';
  let causeCode: string | undefined;
  let mcpSource: McpSourceFailure | undefined;
  for (let depth = 0; depth < 16 && cause instanceof Error && !seen.has(cause); depth++) {
    seen.add(cause);
    mcpSource ??= mcpSourceFailures.get(cause);
    for (const check of checks.get(cause) ?? []) {
      if (authorityChecks.length < 32 && authorityChecks.at(-1) !== check)
        authorityChecks.push(check);
    }
    causeType =
      cause instanceof TypeError
        ? 'TypeError'
        : cause instanceof RangeError
          ? 'RangeError'
          : cancellationNames.has(cause.name)
            ? cause.name
            : 'Error';
    const code = Object.getOwnPropertyDescriptor(cause, 'code')?.value;
    if (typeof code === 'string' && systemCodes.has(code)) causeCode = code;
    cause = cause.cause;
  }
  return {
    ...(authorityChecks.length ? { failedCheck: authorityChecks.at(-1)!, authorityChecks } : {}),
    causeType,
    ...(causeCode ? { causeCode } : {}),
    ...(mcpSource
      ? {
          mcpSourceId: mcpSource.sourceId,
          mcpStage: mcpSource.stage,
          mcpFailure: mcpSource.reason,
        }
      : {}),
  };
}

const failedSpans = new WeakSet<Span>();
export const hasRecordedRuntimeFailure = (span: Span) => failedSpans.has(span);

/** `failure` names the reported code and reference when it is not the one in the
 * chain (for example a named floor refusal); the failing stage still comes from `error`. */
export function runtimeFailureAttributes(
  error: unknown,
  failure = findSessionRuntimeError(error),
): Record<string, string> {
  const diagnostic = runtimeFailureDiagnostics(error);
  return {
    ...(failure
      ? {
          'runtime.failure_code': failure.code,
          'runtime.diagnostic_id': failure.diagnosticId,
        }
      : {}),
    'runtime.cause_type': diagnostic.causeType,
    ...(diagnostic.failedCheck
      ? {
          'runtime.failed_check': diagnostic.failedCheck,
          'runtime.authority_checks': diagnostic.authorityChecks!.join(' > '),
        }
      : {}),
    ...(diagnostic.causeCode ? { 'runtime.cause_code': diagnostic.causeCode } : {}),
    ...(diagnostic.mcpSourceId
      ? {
          'runtime.mcp_source_id': diagnostic.mcpSourceId,
          'runtime.mcp_stage': diagnostic.mcpStage!,
          'runtime.mcp_failure': diagnostic.mcpFailure!,
        }
      : {}),
  };
}

/** A handled failure is still a failed span. Do not serialize the raw cause. */
export function recordRuntimeFailure(
  span: Span,
  error: unknown,
  failure = findSessionRuntimeError(error),
) {
  if (!failure) return;
  failedSpans.add(span);
  try {
    const attributes = runtimeFailureAttributes(error, failure);
    span.setAttributes(attributes);
    span.addEvent('runtime.failure', attributes);
    span.setStatus({ code: SpanStatusCode.ERROR, message: failure.code });
  } catch (cause) {
    // Optional tracing cannot replace the original failure or skip finalization.
    createLogger('runtime-diagnostics').warn('Runtime failure trace unavailable', {
      code: 'runtime_failure_trace_unavailable',
      ...failure.telemetry(),
      ...runtimeFailureDiagnostics(cause),
    });
  }
}
