import { AsyncLocalStorage } from 'node:async_hooks';
import { dirname, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { trace } from '@opentelemetry/api';
import { createLogger } from './logger.js';
import { beginOperationObservation } from './operation-observation.js';
import {
  runtimeFailureAttributes,
  runtimeFailureDiagnostics,
} from './runtime-failure-diagnostics.js';
import { findSessionRuntimeError } from './session-runtime-error.js';

type Phase =
  | 'repository_selection'
  | 'repository_reservation'
  | 'repository_fetch'
  | 'repository_base_resolution'
  | 'repository_commit_resolution'
  | 'repository_credential_check'
  | 'repository_source_qualification'
  | 'repository_object_capture'
  | 'repository_approval'
  | 'repository_materialization'
  | 'bootstrap'
  | 'bootstrap_qualification'
  | 'bootstrap_login'
  | 'bootstrap_executable'
  | 'bootstrap_connect'
  | 'login_verification_keys'
  | 'keychain_read'
  | 'native_measurement'
  | 'native_capture'
  | 'native_launch_integrity'
  | 'native_version_check'
  | 'host_tool_admission'
  | 'host_tool_execution'
  | 'credential_check'
  | 'workspace_check'
  | 'model_qualification'
  | 'sdk_tool_discovery'
  | 'sdk_startup_context'
  | 'sdk_startup_knowledge'
  | 'sdk_startup_project'
  | 'sdk_startup_authority'
  | 'workspace_revalidation'
  // Sub-stages of one workspace check, so a slow check names its cost.
  | 'workspace_credential_proof'
  | 'workspace_physical_read'
  | 'workspace_reader_capture'
  | 'workspace_topology_read'
  | 'native_read_helper';
const log = createLogger('local-codex-dispatch');
// This module lives at <root>/server/*.ts in source runs and <root>/dist/*.js
// when built, so its grandparent directory is the Mitzo installation root.
const installationRoot = dirname(dirname(fileURLToPath(import.meta.url))) + sep;
/** Code location of a cause's throw site relative to the Mitzo installation,
 * e.g. `server/qualified-local-repository-actor.ts:225` (or `dist/…js:N` when
 * built without source maps). A failed phase whose cause carries no system code
 * or registered authority check would otherwise log only `causeType: "Error"`.
 * Only real `at` frames inside the installation (never dependencies or tests)
 * are considered; the message, absolute install path and any data are never
 * recorded. The innermost cause with such a frame wins, falling back outwards. */
export function localCodexCauseSite(cause: unknown): string | undefined {
  const chain: Error[] = [];
  for (let error = cause; error instanceof Error && chain.length < 16; error = error.cause) {
    if (chain.includes(error)) break;
    chain.push(error);
  }
  for (const error of chain.reverse()) {
    if (typeof error.stack !== 'string') continue;
    for (const line of error.stack.split('\n')) {
      if (!/^\s+at /.test(line) || /node_modules|__tests__/.test(line)) continue;
      const match = /(?:\(|\s)(file:\/\/)?([^\s()]+?):(\d+):\d+\)?$/.exec(line);
      if (!match) continue;
      let path = match[2];
      try {
        if (match[1]) path = fileURLToPath(match[1] + path);
      } catch {
        continue; // Not a local file frame; it cannot name an installation site.
      }
      if (!path.startsWith(installationRoot)) continue;
      const site = path.slice(installationRoot.length).replaceAll(sep, '/');
      if (/^(?:server|dist|packages\/[\w-]+\/(?:src|dist))\/[\w./-]+$/.test(site))
        return `${site}:${match[3]}`;
    }
  }
  return undefined;
}
/** Bounded shape of a cause chain: error class, DOMException name and a short
 * code only, innermost last, e.g. `["Error", "DOMException:AbortError"]`. A
 * wrapper such as `unavailable(cause)` otherwise hides whether the original
 * failure was an abort, a system error or a refused check. Messages, paths and
 * data are never recorded. */
export function localCodexCauseChain(cause: unknown): string[] {
  // Error objects are untrusted: a throwing getter (Proxy, exotic error) must
  // not drop the diagnostic record this chain is part of.
  try {
    const chain: string[] = [];
    const seen = new Set<unknown>();
    for (let error = cause; error !== undefined && chain.length < 8;) {
      if (seen.has(error)) break;
      seen.add(error);
      if (!(error instanceof Error) && !(error instanceof DOMException)) {
        chain.push(error === null ? 'null' : typeof error);
        break;
      }
      const constructorName: unknown = error.constructor?.name;
      const type =
        typeof constructorName === 'string' && /^[A-Za-z][\w$]{0,40}$/.test(constructorName)
          ? constructorName
          : 'Error';
      const name = error instanceof DOMException && /^\w{1,40}$/.test(error.name) ? error.name : '';
      // DOMException codes are legacy numbers implied by its name.
      const code = name ? undefined : (error as { code?: unknown }).code;
      const codeText =
        (typeof code === 'string' && /^[\w.-]{1,40}$/.test(code)) || Number.isSafeInteger(code)
          ? String(code)
          : '';
      chain.push(type + (name ? `:${name}` : '') + (codeText ? `(${codeText})` : ''));
      error = (error as { cause?: unknown }).cause;
    }
    return chain;
  } catch {
    return ['diagnostics_unavailable'];
  }
}

/** Whether `cause` is, or wraps, `reason` (the phase signal's abort reason):
 * only then did the cancellation cause the failure rather than follow it. */
function causedBy(cause: unknown, reason: unknown): boolean {
  try {
    const seen = new Set<unknown>();
    for (let error = cause; error !== undefined && seen.size < 16;) {
      if (error === reason) return true;
      if (seen.has(error) || (typeof error !== 'object' && typeof error !== 'function')) break;
      seen.add(error);
      error = (error as { cause?: unknown } | null)?.cause;
    }
  } catch {
    /* An unreadable chain cannot prove cancellation. */
  }
  return false;
}

/** The active phase and its enclosing phases, across awaits. */
interface PhaseFrame {
  readonly phase: Phase;
  readonly parent: PhaseFrame | undefined;
  /** Completed child phases rolled up by name: how many and how long in total,
   * so a slow phase names its cost even when every child is under the
   * per-line 500 ms threshold. */
  readonly children: Map<Phase, { count: number; ms: number }>;
}
/** Bounded rollup of a frame's children for one log line, e.g.
 * `{ native_read_helper: [3, 1240] }` (count, total milliseconds). */
function subPhaseSummary(frame: PhaseFrame): Record<string, [number, number]> | undefined {
  if (frame.children.size === 0) return undefined;
  const summary: Record<string, [number, number]> = {};
  for (const [name, { count, ms }] of frame.children) summary[name] = [count, Math.round(ms)];
  return summary;
}
const phaseStack = new AsyncLocalStorage<PhaseFrame>();
/** Failures already reported, with the frame of the phase that reported them.
 * An outer phase propagating the same error names that phase instead of
 * repeating its chain, but only when the reporter is actually nested inside
 * it: a shared object such as a long-lived signal's abort reason, thrown by
 * sibling or concurrent phases, keeps each phase's own record. */
const reportedFailures = new WeakMap<object, PhaseFrame>();
function reportedBy(cause: unknown, frame: PhaseFrame): Phase | undefined {
  try {
    const seen = new Set<unknown>();
    for (let error = cause; error !== undefined && seen.size < 16;) {
      if (typeof error !== 'object' || error === null || seen.has(error)) break;
      const reporter = reportedFailures.get(error);
      if (reporter) {
        for (let ancestor = reporter.parent; ancestor; ancestor = ancestor.parent)
          if (ancestor === frame) return reporter.phase;
      }
      seen.add(error);
      error = (error as { cause?: unknown }).cause;
    }
  } catch {
    /* Treat an unreadable chain as unreported. */
  }
  return undefined;
}
function beginPhase(phase: Phase) {
  const observation = beginOperationObservation(`local_codex.${phase}`),
    start = performance.now();
  const frame: PhaseFrame = { phase, parent: phaseStack.getStore(), children: new Map() };
  return {
    run: <T>(work: () => T): T => phaseStack.run(frame, () => observation.run(work)),
    end(
      outcome: 'success' | 'failed' | 'cancelled',
      failure?: { cause: unknown; abortReason?: unknown },
    ) {
      try {
        const elapsedMs = Math.round(performance.now() - start);
        if (failure) {
          // An unusual cause chain must never prevent the span from ending.
          try {
            observation.annotate(runtimeFailureAttributes(failure.cause));
          } catch {
            observation.annotate({ 'failure.diagnostics_unavailable': true });
          }
        }
        observation.annotate({ 'phase.elapsed_ms': elapsedMs, 'phase.outcome': outcome });
        observation.end(outcome === 'failed');
        if (frame.parent) {
          const rollup = frame.parent.children.get(phase) ?? { count: 0, ms: 0 };
          rollup.count++;
          rollup.ms += elapsedMs;
          frame.parent.children.set(phase, rollup);
        }
        const subPhases = subPhaseSummary(frame);
        // A phase interrupted because its own operation signal ended (its turn
        // closed, its admission timed out) is reported as cancelled with the
        // abort reason, so it is not mistaken for the check itself failing.
        // The innermost failing phase carries the bounded chains; an outer
        // phase propagating the same error names it instead of repeating them.
        if (outcome !== 'success') {
          const propagatedFrom = failure ? reportedBy(failure.cause, frame) : undefined;
          log.warn('Local Codex phase completed', {
            phase,
            elapsedMs,
            outcome,
            ...(subPhases ? { subPhases } : {}),
            ...(failure
              ? {
                  ...runtimeFailureDiagnostics(failure.cause),
                  ...findSessionRuntimeError(failure.cause)?.telemetry(),
                  ...(() => {
                    const causeSite = localCodexCauseSite(failure.cause);
                    return causeSite ? { causeSite } : {};
                  })(),
                  ...(propagatedFrom
                    ? { propagatedFrom }
                    : {
                        causeChain: localCodexCauseChain(failure.cause),
                        ...(outcome === 'cancelled'
                          ? { abortReasonChain: localCodexCauseChain(failure.abortReason) }
                          : {}),
                      }),
                }
              : {}),
          });
          if (
            failure &&
            !propagatedFrom &&
            typeof failure.cause === 'object' &&
            failure.cause !== null
          )
            reportedFailures.set(failure.cause, frame);
        } else if (elapsedMs >= 500)
          log.info('Local Codex phase completed', {
            phase,
            elapsedMs,
            outcome,
            ...(subPhases ? { subPhases } : {}),
          });
      } catch {
        // Diagnostics cannot replace a result (including owned scratch whose
        // disposer the caller must retain) or the original operation failure.
      }
    },
  };
}
/** Bounded phase names only: no prompts, paths, credential material or provider errors.
 * `signal` is the phase's own operation signal: a failure that is (or wraps)
 * its abort reason is reported as `cancelled`. */
export async function observeLocalCodexPhase<T>(
  phase: Phase,
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const observation = beginPhase(phase);
  let outcome: 'success' | 'failed' | 'cancelled' = 'success';
  let failure: { cause: unknown; abortReason?: unknown } | undefined;
  try {
    const result = await observation.run(work);
    // A native dynamic-tool failure is a fulfilled RPC with success:false.
    // Observe that outcome without throwing, inspecting content or changing
    // the original result. Other phase results have no such tool contract.
    if (phase === 'host_tool_execution' && result && typeof result === 'object') {
      try {
        const success = Object.getOwnPropertyDescriptor(result, 'success');
        if (success && 'value' in success && success.value === false) outcome = 'failed';
      } catch {
        /* Diagnostic inspection must not reject or replay an otherwise fulfilled RPC. */
      }
    }
    return result;
  } catch (error) {
    // Cancelled only when the failure IS the signal's abort reason (or wraps
    // it). A real failure may abort the same signal during its own cleanup
    // before reaching here; that remains a failure.
    const cancelled = signal?.aborted === true && causedBy(error, signal.reason);
    outcome = cancelled ? 'cancelled' : 'failed';
    failure = cancelled ? { cause: error, abortReason: signal!.reason } : { cause: error };
    throw error;
  } finally {
    observation.end(outcome, failure);
  }
}
/** Preserves synchronous qualification and throws without introducing an await. */
export function observeLocalCodexSyncPhase<T>(phase: Phase, work: () => T): T {
  const observation = beginPhase(phase);
  let outcome: 'success' | 'failed' = 'success';
  let failure: { cause: unknown } | undefined;
  try {
    return observation.run(work);
  } catch (error) {
    outcome = 'failed';
    failure = { cause: error };
    throw error;
  } finally {
    observation.end(outcome, failure);
  }
}

/** Failed native approval fences must remain diagnosable after the lifecycle
 * bridge retires their owner. Emit fixed labels only and preserve the exact
 * original exception, including native cancellation identities. Success adds
 * no spans, reads, owner checks or log entries.
 */
export function observeNativeApprovalCheck(
  stage: 'before_handler' | 'handler' | 'after_handler' | 'reply',
  check: 'signal' | 'identity' | 'file_items' | 'execution_policy',
  work: () => void,
): void {
  try {
    work();
  } catch (error) {
    try {
      trace.getActiveSpan()?.addEvent('native_approval.check_failed', { stage, check });
    } catch {
      /* Diagnostics cannot replace a cancellation or owner failure. */
    }
    try {
      log.warn('Native approval current check failed', { stage, check });
    } catch {
      /* Preserve the original failure even when logging is unavailable. */
    }
    throw error;
  }
}
