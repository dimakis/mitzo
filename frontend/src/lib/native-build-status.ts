import { MitzoApiClient, type ClientBuildStatus } from '@mitzo/client';
import { apiFetch } from './api-fetch';
import { reportBuildStatusUnavailable, reportReadFailure } from './client-diagnostics';

const api = new MitzoApiClient(apiFetch);
/** One read per app launch, shared by every page that shows the notice. */
let statusRead: { sha: string; result: Promise<ClientBuildStatus | null> } | null = null;
const DISMISSED_KEY = 'mitzo-app-update-dismissed';
/** The server release the notice was dismissed for; undefined until read. */
let dismissedFor: string | null | undefined;

/** The bundled build against the server's release, or null when it can't be read. */
export function readNativeBuildStatus(sha: string): Promise<ClientBuildStatus | null> {
  if (statusRead?.sha !== sha)
    statusRead = {
      sha,
      result: api.getClientBuildStatus(sha).catch((error: unknown) => {
        // Optional notice: a failed read shows nothing, but is never silent.
        // The WebView console is unwatched in TestFlight builds, so the
        // failure also goes to the server through the diagnostics beacon.
        const message = error instanceof Error ? error.message : String(error);
        const httpStatus = Number(/^API (\d{3})\b/.exec(message)?.[1]) || null;
        console.warn('[mitzo] App build status unavailable', {
          code: 'native_build_status_unavailable',
          clientBuild: sha,
          error: message,
        });
        reportBuildStatusUnavailable({
          reason: httpStatus ? 'http' : /build status/.test(message) ? 'invalid' : 'network',
          httpStatus,
        });
        statusRead = null;
        return null;
      }),
    };
  return statusRead.result;
}

/** Storage only carries Dismiss across restarts; without it, it holds for this run. */
function reportDismissalStorage(operation: 'read' | 'write', error: unknown): void {
  const name = (error as { name?: unknown } | null)?.name;
  console.warn('[mitzo] App update dismissal not stored', {
    code: 'native_update_dismissal_storage_failed',
    operation,
    error: error instanceof Error ? error.message : String(error),
  });
  reportReadFailure({
    read: 'app_update_dismissal',
    code: 'native_update_dismissal_storage_failed',
    stage: 'unknown',
    errorName: typeof name === 'string' && /^[\w$.]{1,64}$/.test(name) ? name : 'Error',
  });
}

/** Dismissed for this server release, across app restarts. */
export function dismissNativeUpdate(server: string): void {
  dismissedFor = server;
  try {
    localStorage.setItem(DISMISSED_KEY, server);
  } catch (error) {
    reportDismissalStorage('write', error);
  }
}

export function nativeUpdateDismissed(server: string): boolean {
  if (dismissedFor === undefined) {
    try {
      dismissedFor = localStorage.getItem(DISMISSED_KEY);
    } catch (error) {
      dismissedFor = null;
      reportDismissalStorage('read', error);
    }
  }
  return dismissedFor === server;
}

/** @internal test-only: forget what this run holds, as an app restart does. */
export function resetNativeBuildStatusForTest(): void {
  statusRead = null;
  dismissedFor = undefined;
}
