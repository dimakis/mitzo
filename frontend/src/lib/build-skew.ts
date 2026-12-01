import { Capacitor } from '@capacitor/core';
import { onResponseValidationFailure } from '@mitzo/client';
import { buildSkew, builds } from './build-identity';
import { reportResponseInvalid } from './client-diagnostics';

const RELOAD_KEY = 'mitzo-build-reload:';
const MAX_REPORTS = 20;

/**
 * A stale web tab reloads when the user next returns to it, never mid-use.
 * Native apps are excluded: reloading only reloads their own bundled assets.
 * Reloads at most once per server build so a stale cache cannot cause a loop.
 */
export function reloadStaleWebClientOnReturn({
  native = Capacitor.isNativePlatform(),
  reload = () => window.location.reload(),
}: { native?: boolean; reload?: () => void } = {}): () => void {
  if (native) return () => undefined;
  const onVisibility = () => {
    const skew = buildSkew();
    if (document.visibilityState !== 'visible' || !skew) return;
    const key = RELOAD_KEY + skew.server;
    try {
      if (sessionStorage.getItem(key)) return;
      sessionStorage.setItem(key, '1');
    } catch {
      return; // Without the loop guard, leave the explicit Reload guidance to the user.
    }
    console.info('[mitzo] Reloading to the current Mitzo release', {
      code: 'client_build_skew_reload',
      clientBuild: skew.client,
      serverBuild: skew.server,
    });
    reload();
  };
  document.addEventListener('visibilitychange', onVisibility);
  return () => document.removeEventListener('visibilitychange', onVisibility);
}

/**
 * Log every response-validation failure locally and send each distinct one to
 * the server once, through the client diagnostics beacon (which owns delivery
 * failure reporting).
 */
export function reportResponseValidationFailures(
  send: typeof reportResponseInvalid = reportResponseInvalid,
): () => void {
  const reported = new Set<string>();
  return onResponseValidationFailure((error) => {
    const { client, server } = builds();
    const report = {
      apiRoute: error.route,
      issues: error.issues,
      clientBundle: client,
      serverBundle: server,
    };
    console.warn('[mitzo] Server response could not be read', {
      code: 'client_response_invalid',
      ...report,
    });
    const signature = JSON.stringify([error.route, error.issues]);
    if (reported.has(signature) || reported.size >= MAX_REPORTS) return;
    reported.add(signature);
    send(report);
  });
}
