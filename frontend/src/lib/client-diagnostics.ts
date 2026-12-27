// Boot and error beacons so a black screen can be tied to the exact client
// bundle. Reports carry the build, platform, top-level route and stack frames,
// never error messages, chat content or full paths. Plain fetch keeps a failed
// beacon from changing the app's authentication state.
import { Capacitor } from '@capacitor/core';
import { getApiBaseUrl } from './api-base-url';
import { getStoredAuthToken } from './api-fetch';
import type { TransportResetReason } from '@mitzo/client';
import { clientBootId, clientBuild } from './client-identity';

export { clientBuild };

export type ClientErrorSource = 'window_error' | 'unhandled_rejection' | 'error_boundary' | 'boot';

const MAX_ERROR_REPORTS = 10;
const MAX_TRANSPORT_RESET_REPORTS = 20;
const MAX_READ_FAILURE_REPORTS = 10;
let errorReports = 0;
let transportResetReports = 0;
let readFailureReports = 0;
const reported = new Set<string>();
const reportedReadFailures = new Set<string>();
let installed = false;
let buildStatusReported = false;

/** @internal test-only */
export function _resetForTest(): void {
  errorReports = 0;
  transportResetReports = 0;
  readFailureReports = 0;
  reported.clear();
  reportedReadFailures.clear();
  installed = false;
  buildStatusReported = false;
}

export function stackFrames(stack: string | undefined): string[] {
  if (!stack) return [];
  return stack
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => (line.startsWith('at ') || line.includes('@')) && /:\d+:\d+\)?$/.test(line))
    .slice(0, 10)
    .map((line) => line.replace(/\?[^:)\s]*/g, '').slice(0, 300));
}

/** The top-level route segment, reduced to the server's `[a-z0-9-]{0,40}`. */
export function routeSegment(pathname: string): string {
  return (pathname.split('/')[1] ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 40);
}

function context() {
  return {
    build: clientBuild,
    platform: Capacitor.getPlatform(),
    route: routeSegment(location.pathname),
    uptimeMs: Math.round(performance.now()),
  };
}

/**
 * Context plus this load's boot id. Only for kinds every server accepts it on:
 * servers before the boot id validate `build_status_unavailable`,
 * `response_invalid` and `read_failed` strictly and would reject the field,
 * losing exactly the reports that explain a client/server mismatch.
 */
function bootContext() {
  return { ...context(), bootId: clientBootId() };
}

function send(
  event: {
    kind:
      | 'boot'
      | 'error'
      | 'response_invalid'
      | 'transport_reset'
      | 'read_failed'
      | 'build_status_unavailable'
      | 'boot_milestones';
  } & Record<string, unknown>,
): void {
  const undelivered = () =>
    console.warn('[mitzo] Client diagnostic not delivered', {
      code: 'client_diagnostic_send_failed',
      kind: event.kind,
    });
  let sending: Promise<Response>;
  // A diagnostic must never break the failure path that reports it: a
  // synchronous throw (token read, URL, serialization) is an undelivered report.
  try {
    const token = getStoredAuthToken();
    sending = fetch(`${getApiBaseUrl()}/api/telemetry/client/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(event),
      credentials: 'include',
      keepalive: true,
    });
  } catch {
    undelivered();
    return;
  }
  sending.then((response) => {
    // A rejected report (invalid, rate limited) is as undelivered as a network failure.
    if (!response.ok)
      console.warn('[mitzo] Client diagnostic not delivered', {
        code: 'client_diagnostic_rejected',
        kind: event.kind,
        status: response.status,
      });
  }, undelivered);
}

/**
 * Announce the native bundle on every WebView load. A freshly loaded web bundle
 * is served by the server itself; a long-lived tab that outlives a deploy is
 * detected separately by build-skew.ts.
 */
export function reportClientBoot(): void {
  if (!Capacitor.isNativePlatform()) return;
  send({ kind: 'boot', ...bootContext() });
}

export type BootMilestone = 'js_start' | 'auth' | 'chats' | 'seats' | 'needs_you' | 'usable';

/**
 * One native cold boot's milestones, in ms since the WebView started loading
 * (the app's launch before the WebView is not observable from JavaScript).
 * A milestone not reached before the report is null; `complete` is false
 * when the report was sent on its deadline rather than on `usable`.
 */
export function reportBootMilestones(report: {
  milestones: Record<BootMilestone, number | null>;
  complete: boolean;
  /** The top-level route the app started on (`''` is Today). */
  startRoute: string;
}): void {
  if (!Capacitor.isNativePlatform()) return;
  send({ kind: 'boot_milestones', ...bootContext(), ...report });
}

/**
 * A replaced chat stream detaches every session it watched on the server, so
 * each reset names its stable reason. Bounded per page load: a reset loop must
 * not crowd out boot and error reports.
 */
export function reportTransportReset(event: {
  reason: TransportResetReason;
  watchedSessions: number;
}): void {
  if (transportResetReports >= MAX_TRANSPORT_RESET_REPORTS) return;
  transportResetReports += 1;
  send({
    kind: 'transport_reset',
    ...bootContext(),
    reason: event.reason,
    watchedSessions: Math.min(event.watchedSessions, 1000),
  });
}

/**
 * The native app couldn't learn whether its bundled build is behind the
 * server's release. Once per launch: the notice is optional and retried.
 */
export function reportBuildStatusUnavailable(report: {
  reason: 'http' | 'network' | 'invalid';
  httpStatus: number | null;
}): void {
  if (buildStatusReported) return;
  buildStatusReported = true;
  send({ kind: 'build_status_unavailable', ...context(), ...report });
}

/** A server response this client's schemas rejected: structure only, never values. */
export function reportResponseInvalid(report: {
  apiRoute: string;
  issues: Array<{ code: string; path: string; keys?: string[] }>;
  clientBundle: string | null;
  serverBundle: string | null;
}): void {
  send({ kind: 'response_invalid', ...context(), ...report });
}

export type ReadFailureStage = 'timeout' | 'network' | 'http' | 'identity' | 'schema' | 'unknown';

/** A required read the client could not complete: a stable read name, stage
 * and structure only (never identifiers, values or messages). Its own bounded,
 * deduplicated budget: repeated Retry cannot crowd out error reports. */
export function reportReadFailure(report: {
  read: string;
  code: string;
  stage: ReadFailureStage;
  errorName: string;
  httpStatus?: number;
  issues?: Array<{ code: string; path: string }>;
}): void {
  const key = [
    report.read,
    report.code,
    report.stage,
    report.httpStatus ?? '',
    report.errorName,
  ].join('|');
  if (reportedReadFailures.has(key) || readFailureReports >= MAX_READ_FAILURE_REPORTS) return;
  reportedReadFailures.add(key);
  readFailureReports += 1;
  send({ kind: 'read_failed', ...context(), ...report });
}

/** Device storage that could not be read: every saved draft and send depends on it. */
export function reportChatStorageFailure(report: { code: string; errorName: string }): void {
  reportReadFailure({
    read: 'chat_storage',
    code: report.code,
    stage: report.code.endsWith('_timeout') ? 'timeout' : 'unknown',
    errorName: report.errorName,
  });
}

/** A transcript that reached no view: the request failed, or applying it did. */
export function reportHistoryFailure(cause: unknown): void {
  const name = (cause as { name?: unknown } | null | undefined)?.name;
  const status = (cause as { status?: unknown } | null | undefined)?.status;
  const http = typeof status === 'number' && status >= 100 && status <= 599;
  reportReadFailure({
    read: 'chat_transcript',
    code: 'chat_transcript_restore_failed',
    stage: http ? 'http' : cause instanceof TypeError ? 'network' : 'unknown',
    errorName: typeof name === 'string' && /^[\w$.]{1,64}$/.test(name) ? name : 'NonError',
    ...(http ? { httpStatus: status as number } : {}),
  });
}

export function reportClientError(source: ClientErrorSource, error: unknown): void {
  if (errorReports >= MAX_ERROR_REPORTS) return;
  const value = error as { name?: unknown; stack?: unknown } | null | undefined;
  const name =
    typeof value?.name === 'string' && /^[\w$.]{1,64}$/.test(value.name)
      ? value.name
      : error instanceof Error
        ? 'Error'
        : 'NonError';
  const frames = stackFrames(typeof value?.stack === 'string' ? value.stack : undefined);
  const key = `${source}|${name}|${frames[0] ?? ''}`;
  if (reported.has(key)) return;
  reported.add(key);
  errorReports += 1;
  send({ kind: 'error', ...bootContext(), source, errorName: name, frames });
}

export function installClientErrorReporting(): void {
  if (installed) return;
  installed = true;
  window.addEventListener('error', (event) =>
    reportClientError('window_error', event.error ?? { name: 'ScriptError' }),
  );
  window.addEventListener('unhandledrejection', (event) =>
    reportClientError('unhandled_rejection', event.reason),
  );
}
