import type { ManagedSession } from '@mitzo/harness';
import type { UnavailableMcpSource } from './codex-mcp-tools.js';
import { createLogger } from './logger.js';
import { runtimeFailureDiagnostics } from './runtime-failure-diagnostics.js';

const log = createLogger('tool-library-status');

/** The live library operations this status owner needs; see tool-library-sdk.ts. */
export interface ToolLibraryStatusSource {
  unavailable(): readonly UnavailableMcpSource[];
  retryUnavailable(): Promise<UnavailableMcpSource[]>;
}

/** Public projection only: the operator's configured source name, the failed
 * discovery stage and whether it timed out. Peer errors are never included. */
export interface ToolLibraryStatus {
  live: boolean;
  retrying: boolean;
  unavailable: Array<Pick<UnavailableMcpSource, 'server' | 'stage' | 'reason'>>;
}

interface Binding {
  library: ToolLibraryStatusSource;
  retry?: Promise<ToolLibraryStatus>;
}
const bindings = new WeakMap<ManagedSession, Binding>();
const listeners = new Set<() => void>();

function publish(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (cause) {
      log.warn('Tool Library status notification unavailable', {
        code: 'tool_library_status_notify_failed',
        stage: 'notification',
        ...runtimeFailureDiagnostics(cause),
      });
    }
  }
}

function project(binding: Binding | undefined, live: boolean): ToolLibraryStatus {
  return {
    live,
    retrying: !!binding?.retry,
    unavailable: (binding?.library.unavailable() ?? []).map(({ server, stage, reason }) => ({
      server,
      stage,
      reason,
    })),
  };
}

/** The chat's SDK startup attaches its discovered library. A degraded start is
 * logged with stable codes and announced so open clients can show what is missing. */
export function bindToolLibraryStatus(
  session: ManagedSession,
  library: ToolLibraryStatusSource,
): void {
  bindings.set(session, { library });
  const missing = library.unavailable();
  if (!missing.length) return;
  log.warn('Claude started without some Tool Library sources', {
    code: 'tool_library_degraded',
    stage: 'sdk_tool_discovery',
    sessionId: session.sessionId,
    sources: missing.map(({ sourceId, stage, reason }) => ({ sourceId, stage, reason })),
  });
  publish();
}

export function hasToolLibraryStatus(session: ManagedSession): boolean {
  return bindings.has(session);
}

export function readToolLibraryStatus(session: ManagedSession | undefined): ToolLibraryStatus {
  return project(session ? bindings.get(session) : undefined, !!session && bindings.has(session));
}

/** Rediscover only the omitted sources of this live chat. Single-flight; the
 * outcome is reported, and a failed retry keeps the existing tools usable. */
export function retryToolLibrary(session: ManagedSession): Promise<ToolLibraryStatus> {
  const binding = bindings.get(session);
  if (!binding) return Promise.resolve(project(undefined, false));
  if (binding.retry) return binding.retry;
  binding.retry = (async () => {
    await Promise.resolve(); // Publish only once this retry is the visible owner.
    publish();
    try {
      const remaining = await binding.library.retryUnavailable();
      log.info('Tool Library retry finished', {
        code: 'tool_library_retry_finished',
        stage: 'tool_library_retry',
        sessionId: session.sessionId,
        remaining: remaining.map(({ sourceId, stage, reason }) => ({ sourceId, stage, reason })),
      });
    } catch (cause) {
      log.warn('Tool Library retry failed', {
        code: 'tool_library_retry_failed',
        stage: 'tool_library_retry',
        sessionId: session.sessionId,
        ...runtimeFailureDiagnostics(cause),
      });
      throw cause;
    } finally {
      binding.retry = undefined;
      publish();
    }
    return project(binding, true);
  })();
  return binding.retry;
}

/** Content-free invalidation; clients reread their own authorized chat status. */
export function bindToolLibraryStatusBroadcast(registry: {
  broadcast(event: string, data: Record<string, unknown>): void;
}): () => void {
  const refresh = () => registry.broadcast('tool_library_status', { action: 'refresh' });
  listeners.add(refresh);
  return () => {
    listeners.delete(refresh);
  };
}
