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
  | 'workspace_revalidation';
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
function beginPhase(phase: Phase) {
  const observation = beginOperationObservation(`local_codex.${phase}`),
    start = performance.now();
  return {
    run: observation.run,
    end(outcome: 'success' | 'failed', failure?: { cause: unknown }) {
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
        if (outcome === 'failed')
          log.warn('Local Codex phase completed', {
            phase,
            elapsedMs,
            outcome,
            ...(failure
              ? {
                  ...runtimeFailureDiagnostics(failure.cause),
                  ...findSessionRuntimeError(failure.cause)?.telemetry(),
                  ...(() => {
                    const causeSite = localCodexCauseSite(failure.cause);
                    return causeSite ? { causeSite } : {};
                  })(),
                }
              : {}),
          });
        else if (elapsedMs >= 500)
          log.info('Local Codex phase completed', { phase, elapsedMs, outcome });
      } catch {
        // Diagnostics cannot replace a result (including owned scratch whose
        // disposer the caller must retain) or the original operation failure.
      }
    },
  };
}
/** Bounded phase names only: no prompts, paths, credential material or provider errors. */
export async function observeLocalCodexPhase<T>(phase: Phase, work: () => Promise<T>): Promise<T> {
  const observation = beginPhase(phase);
  let outcome: 'success' | 'failed' = 'success';
  let failure: { cause: unknown } | undefined;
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
    outcome = 'failed';
    failure = { cause: error };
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
