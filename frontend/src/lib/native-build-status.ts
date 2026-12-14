import { MitzoApiClient, type ClientBuildStatus } from '@mitzo/client';
import { apiFetch } from './api-fetch';
import { reportBuildStatusUnavailable } from './client-diagnostics';

const api = new MitzoApiClient(apiFetch);
/** One read per app launch, shared by every page that shows the notice. */
let statusRead: { sha: string; result: Promise<ClientBuildStatus | null> } | null = null;
let dismissedFor: string | null = null;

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

/** Dismissed for this release until the app restarts. */
export function dismissNativeUpdate(server: string): void {
  dismissedFor = server;
}

export function nativeUpdateDismissed(server: string): boolean {
  return dismissedFor === server;
}

/** @internal test-only */
export function resetNativeBuildStatusForTest(): void {
  statusRead = null;
  dismissedFor = null;
}
