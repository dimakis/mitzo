// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const native = vi.hoisted(() => ({ platform: 'ios' }));
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => native.platform,
    isNativePlatform: () => native.platform !== 'web',
  },
}));
vi.mock('../api-base-url', () => ({ getApiBaseUrl: () => 'https://mitzo.test' }));
vi.mock('../api-fetch', () => ({ getStoredAuthToken: () => 'stored-token' }));

import {
  _resetForTest,
  clientBuild,
  installClientErrorReporting,
  reportBootMilestones,
  reportBuildStatusUnavailable,
  reportClientBoot,
  reportClientError,
  reportReadFailure,
  reportResponseInvalid,
  reportTransportReset,
  stackFrames,
} from '../client-diagnostics';

const fetchMock = vi.fn(
  async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 }),
);

function sent() {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
}

beforeEach(() => {
  _resetForTest();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  window.history.replaceState(null, '', '/chat/session-123');
});
afterEach(() => vi.unstubAllGlobals());

describe('client diagnostics', () => {
  it('announces the running build on every boot without using the app auth flow', async () => {
    reportClientBoot();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://mitzo.test/api/telemetry/client/events',
      expect.objectContaining({
        method: 'POST',
        keepalive: true,
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stored-token' },
      }),
    );
    expect(sent()[0]).toEqual({
      kind: 'boot',
      build: clientBuild,
      platform: 'ios',
      route: 'chat',
      uptimeMs: expect.any(Number),
      bootId: expect.stringMatching(/^[a-f0-9]{16}$/),
    });
  });

  it('reports each replaced chat stream with its reason, bounded per page load', () => {
    native.platform = 'web';
    try {
      for (let index = 0; index < 25; index++)
        reportTransportReset({ reason: 'liveness_probe_timeout', watchedSessions: 3 });
      expect(fetchMock).toHaveBeenCalledTimes(20);
      expect(sent()[0]).toEqual({
        kind: 'transport_reset',
        build: clientBuild,
        platform: 'web',
        route: 'chat',
        uptimeMs: expect.any(Number),
        bootId: expect.stringMatching(/^[a-f0-9]{16}$/),
        reason: 'liveness_probe_timeout',
        watchedSessions: 3,
      });
      expect(JSON.stringify(sent())).not.toContain('session-123');
    } finally {
      native.platform = 'ios';
    }
  });

  it('skips the boot announcement for web bundles, which the server itself serves', () => {
    native.platform = 'web';
    reportClientBoot();
    reportClientError('window_error', new Error('web error'));
    expect(sent()).toEqual([expect.objectContaining({ kind: 'error', platform: 'web' })]);
    native.platform = 'ios';
  });

  it('reports uncaught errors and rejections with frames but never the message', () => {
    installClientErrorReporting();
    installClientErrorReporting();
    const error = new TypeError('private chat text');
    error.stack = [
      'TypeError: private chat text',
      '    at render (https://mitzo.test/assets/index-abc.js?v=1:1:2345)',
      'commit@https://mitzo.test/assets/react-def.js:2:10',
    ].join('\n');
    window.dispatchEvent(new ErrorEvent('error', { error, message: error.message }));
    const rejection = new Event('unhandledrejection') as Event & { reason?: unknown };
    rejection.reason = new RangeError('another private text');
    window.dispatchEvent(rejection);
    const [windowError, unhandled] = sent();
    expect(windowError).toMatchObject({
      kind: 'error',
      source: 'window_error',
      errorName: 'TypeError',
      frames: [
        'at render (https://mitzo.test/assets/index-abc.js:1:2345)',
        'commit@https://mitzo.test/assets/react-def.js:2:10',
      ],
    });
    expect(unhandled).toMatchObject({ source: 'unhandled_rejection', errorName: 'RangeError' });
    expect(JSON.stringify(sent())).not.toContain('private');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('deduplicates and caps reports so an error loop cannot flood the server', () => {
    const repeated = new Error('loop');
    for (let i = 0; i < 5; i += 1) reportClientError('error_boundary', repeated);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 50; i += 1) reportClientError('error_boundary', { name: `E${i}` });
    expect(fetchMock).toHaveBeenCalledTimes(10);
  });

  it('deduplicates read failures on their own budget, so Retry cannot silence error reports', () => {
    const failure = {
      read: 'session_metadata',
      code: 'runtime_session_metadata_unavailable',
      stage: 'http' as const,
      errorName: 'MetadataReadError',
      httpStatus: 503,
    };
    for (let i = 0; i < 30; i += 1) reportReadFailure(failure);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // A different code is a different failure, even at the same stage.
    reportReadFailure({ ...failure, code: 'session_metadata_other' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 30; i += 1) reportReadFailure({ ...failure, httpStatus: 500 + i });
    expect(sent().filter((event) => event.kind === 'read_failed')).toHaveLength(10);
    reportClientError('window_error', new Error('still reported'));
    expect(sent().at(-1)).toMatchObject({ kind: 'error', source: 'window_error' });
  });

  it('never throws into the failure path that reports, even when sending throws synchronously', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockImplementationOnce(() => {
      throw new TypeError('sync');
    });
    try {
      expect(() =>
        reportReadFailure({
          read: 'session_metadata',
          code: 'runtime_session_metadata_unavailable',
          stage: 'timeout',
          errorName: 'TimeoutError',
        }),
      ).not.toThrow();
      expect(warn).toHaveBeenCalledWith('[mitzo] Client diagnostic not delivered', {
        code: 'client_diagnostic_send_failed',
        kind: 'read_failed',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps an undelivered report from becoming another unhandled rejection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    reportClientError('boot', new Error('chunk failed'));
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('[mitzo] Client diagnostic not delivered', {
        code: 'client_diagnostic_send_failed',
        kind: 'error',
      }),
    );
    warn.mockRestore();
  });

  it('reports an unreadable server response through the same beacon', () => {
    const report = {
      apiRoute: '/api/session-collaborations/source-setup',
      issues: [{ code: 'unrecognized_keys', path: '', keys: ['seatOrder'] }],
      clientBundle: 'index-OLD00000',
      serverBundle: 'index-NEW00000',
    };
    reportResponseInvalid(report);
    expect(sent()).toEqual([
      expect.objectContaining({
        kind: 'response_invalid',
        build: clientBuild,
        platform: 'ios',
        route: 'chat',
        ...report,
      }),
    ]);
  });

  it('keeps a rejected report observable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }));
    reportClientError('boot', new Error('chunk failed'));
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('[mitzo] Client diagnostic not delivered', {
        code: 'client_diagnostic_rejected',
        kind: 'error',
        status: 429,
      }),
    );
    warn.mockRestore();
  });

  it('keeps only stack frames', () => {
    expect(stackFrames('Error: secret: 1:2\n    at x (a.js:1:2)')).toEqual(['at x (a.js:1:2)']);
    expect(stackFrames(undefined)).toEqual([]);
  });
});

describe('boot milestones report', () => {
  const milestones = {
    js_start: 100,
    auth: 600,
    chats: 1200,
    seats: null,
    needs_you: null,
    usable: 1300,
  };
  it('sends a native cold boot with the shared context and its boot id', () => {
    reportBootMilestones({ milestones, complete: true, startRoute: '' });
    expect(sent()[0]).toEqual({
      kind: 'boot_milestones',
      build: clientBuild,
      platform: 'ios',
      route: 'chat',
      uptimeMs: expect.any(Number),
      bootId: expect.stringMatching(/^[a-f0-9]{16}$/),
      milestones,
      complete: true,
      startRoute: '',
    });
  });

  it('sends nothing from a web page', () => {
    native.platform = 'web';
    try {
      reportBootMilestones({ milestones, complete: false, startRoute: '' });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      native.platform = 'ios';
    }
  });

  // Servers before the boot id validate these kinds strictly: an unknown
  // field would get the report refused, losing release-skew evidence.
  it('keeps the boot id off the kinds older servers validate strictly', () => {
    reportReadFailure({ read: 'seat_list', code: 'x', stage: 'http', errorName: 'Error' });
    reportResponseInvalid({
      apiRoute: '/api/seats',
      issues: [],
      clientBundle: null,
      serverBundle: null,
    });
    reportBuildStatusUnavailable({ reason: 'network', httpStatus: null });
    expect(sent().map((event) => event.kind)).toEqual([
      'read_failed',
      'response_invalid',
      'build_status_unavailable',
    ]);
    for (const event of sent()) expect(event).not.toHaveProperty('bootId');
  });
});
