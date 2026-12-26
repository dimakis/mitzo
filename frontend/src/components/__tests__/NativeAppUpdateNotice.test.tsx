// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const api = vi.hoisted(() => ({
  reply: { status: 200, body: {} as unknown },
  calls: [] as string[],
}));
vi.mock('../../lib/api-fetch', () => ({
  apiFetch: async (url: string) => {
    api.calls.push(url);
    return new Response(JSON.stringify(api.reply.body), { status: api.reply.status });
  },
}));
const beacon = vi.hoisted(() => ({ reports: [] as unknown[], reads: [] as unknown[] }));
vi.mock('../../lib/client-diagnostics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/client-diagnostics')>()),
  reportBuildStatusUnavailable: (report: unknown) => beacon.reports.push(report),
  reportReadFailure: (report: unknown) => beacon.reads.push(report),
}));
import { NativeAppUpdateNotice } from '../NativeAppUpdateNotice';
import { resetNativeBuildStatusForTest } from '../../lib/native-build-status';

// Dimitri's iPhone, 8 Dec: the app ran 6c34e38e while Mitzo was on 7b1b01f2.
const installed = { sha: '6c34e38e19f0' };
const settle = () => act(async () => {});
beforeEach(() => {
  resetNativeBuildStatusForTest();
  localStorage.clear();
  beacon.reports = [];
  beacon.reads = [];
  api.calls = [];
  api.reply = { status: 200, body: { status: 'behind', server: '7b1b01f2a1c3d4e5' } };
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const notice = () => screen.queryByRole('status', { name: 'App update available' });
const dismiss = () => fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
/** A new page or, after an app restart, a new launch. */
async function open({ restart = false } = {}) {
  cleanup();
  if (restart) resetNativeBuildStatusForTest();
  render(<NativeAppUpdateNotice native build={installed} />);
  await settle();
}

it('tells the iOS app a newer version exists and where to install it', async () => {
  await open();
  expect(notice()?.textContent).toBe(
    'App update available. There’s a newer version of this app. Install it from TestFlight once it’s uploaded there.Dismiss',
  );
  expect(api.calls).toEqual(['/api/version/client?sha=6c34e38e19f0']);
  dismiss();
  expect(notice()).toBeNull();
  // Dismissed for this release across pages; no second read this launch.
  await open();
  expect(notice()).toBeNull();
  expect(api.calls).toHaveLength(1);
});

it('keeps Dismiss across app restarts, until a later release', async () => {
  await open();
  dismiss();
  await open({ restart: true });
  expect(api.calls).toHaveLength(2);
  expect(notice()).toBeNull();
  api.reply.body = { status: 'behind', server: '9d2c4b7e0f1a2b3c' };
  await open({ restart: true });
  expect(notice()).not.toBeNull();
});

it('still dismisses for this run when storage fails, and reports it', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const refuse = () => {
    throw new DOMException('denied', 'SecurityError');
  };
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse);
  await open();
  dismiss();
  expect(notice()).toBeNull();
  await open();
  expect(notice()).toBeNull();
  for (const operation of ['read', 'write'])
    expect(warn).toHaveBeenCalledWith(
      '[mitzo] App update dismissal not stored',
      expect.objectContaining({ code: 'native_update_dismissal_storage_failed', operation }),
    );
  expect(beacon.reads).toContainEqual({
    read: 'app_update_dismissal',
    code: 'native_update_dismissal_storage_failed',
    stage: 'unknown',
    errorName: 'SecurityError',
  });
});

it('shows nothing in a browser, for an unknown build, or when the app is current', async () => {
  render(<NativeAppUpdateNotice native={false} build={installed} />);
  render(<NativeAppUpdateNotice native build={{ sha: 'unknown' }} />);
  await settle();
  expect(api.calls).toEqual([]);
  api.reply.body = { status: 'current', server: '6c34e38e19f0' };
  render(<NativeAppUpdateNotice native build={installed} />);
  await settle();
  expect(screen.queryByRole('status')).toBeNull();
});

it('logs a failed read with a stable code and shows nothing', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  api.reply = { status: 503, body: { error: 'unavailable' } };
  render(<NativeAppUpdateNotice native build={installed} />);
  await settle();
  expect(screen.queryByRole('status')).toBeNull();
  expect(warn).toHaveBeenCalledWith(
    '[mitzo] App build status unavailable',
    expect.objectContaining({
      code: 'native_build_status_unavailable',
      clientBuild: '6c34e38e19f0',
    }),
  );
  // The WebView console is unwatched in TestFlight builds: the server hears too.
  expect(beacon.reports).toEqual([{ reason: 'http', httpStatus: 503 }]);
  api.reply = { status: 200, body: { status: 'older' } };
  cleanup();
  render(<NativeAppUpdateNotice native build={installed} />);
  await settle();
  expect(beacon.reports).toEqual([
    { reason: 'http', httpStatus: 503 },
    { reason: 'invalid', httpStatus: null },
  ]);
});
