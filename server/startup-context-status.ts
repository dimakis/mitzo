import { isDeepStrictEqual } from 'node:util';
import type { ManagedSession } from '@mitzo/harness';
import { createLogger } from './logger.js';
import { runtimeFailureDiagnostics } from './runtime-failure-diagnostics.js';

const log = createLogger('startup-context-status');

/** What a Claude command started without, or with only in an older revision.
 * Public projection: fixed reasons, a short accepted commit and a verification
 * time. Never paths, document content or publisher/adapter output. */
export interface StartupContextDegradation {
  knowledge?:
    | {
        state: 'stale';
        /** `refresh_in_progress` or a bounded publication failure category. */
        reason: string;
        sourceCommit: string;
        verifiedAt: number;
      }
    | { state: 'omitted'; reason: 'refresh_in_progress' | 'timeout' };
  project?: { state: 'omitted'; reason: 'timeout' };
}
export interface StartupContextStatus extends StartupContextDegradation {
  live: boolean;
}

const bindings = new WeakMap<ManagedSession, StartupContextDegradation>();
const listeners = new Set<() => void>();

function publish(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (cause) {
      log.warn('Startup context status notification unavailable', {
        code: 'startup_context_status_notify_failed',
        stage: 'notification',
        ...runtimeFailureDiagnostics(cause),
      });
    }
  }
}

/** Each prepared command replaces the chat's status; a healthy start clears a
 * previous notice. Only a change is announced to open clients. */
export function bindStartupContextStatus(
  session: ManagedSession,
  degradation: StartupContextDegradation,
): void {
  const previous = bindings.get(session);
  bindings.set(session, degradation);
  if (!isDeepStrictEqual(previous ?? {}, degradation)) publish();
}

export function hasStartupContextStatus(session: ManagedSession): boolean {
  return bindings.has(session);
}

export function readStartupContextStatus(
  session: ManagedSession | undefined,
): StartupContextStatus {
  const degradation = session ? bindings.get(session) : undefined;
  return { live: !!degradation, ...(degradation ?? {}) };
}

export function startupContextDegraded(status: StartupContextDegradation): boolean {
  return !!status.knowledge || !!status.project;
}

/** Content-free invalidation; clients reread their own authorized chat status. */
export function bindStartupContextStatusBroadcast(registry: {
  broadcast(event: string, data: Record<string, unknown>): void;
}): () => void {
  const refresh = () => registry.broadcast('startup_context_status', { action: 'refresh' });
  listeners.add(refresh);
  return () => {
    listeners.delete(refresh);
  };
}
