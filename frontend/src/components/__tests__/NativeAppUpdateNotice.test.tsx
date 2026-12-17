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
const beacon = vi.hoisted(() => ({ reports: [] as unknown[] }));
vi.mock('../../lib/client-diagnostics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/client-diagnostics')>()),
  reportBuildStatusUnavailable: (report: unknown) => beacon.reports.push(report),
}));
import { NativeAppUpdateNotice } from '../NativeAppUpdateNotice';
import { resetNativeBuildStatusForTest } from '../../lib/native-build-status';

// Dimitri's iPhone, 8 Dec: the app ran 6c34e38e while Mitzo was on 7b1b01f2.
const installed = { sha: '6c34e38e19f0', builtAt: '2026-12-07T15:51:58Z' };
const settle = () => act(async () => {});
beforeEach(() => {
  resetNativeBuildStatusForTest();
  beacon.reports = [];
  api.calls = [];
  api.reply = { status: 200, body: { status: 'behind', server: '7b1b01f2a1c3d4e5' } };
});
afterEach(cleanup);

it('tells the iOS app its build is older than the release, with both builds and the action', async () => {
  render(<NativeAppUpdateNotice native build={installed} />);
  await settle();
  const notice = screen.getByRole('status', { name: 'App update available' });
  expect(notice.textContent).toMatch(
    /This app runs build 6c34e38e from [^;]*Dec[^;]*; Mitzo is on 7b1b01f2/,
  );
  expect(notice.textContent).toMatch(/iOS TestFlight operator action for 7b1b01f2/);
  expect(api.calls).toEqual(['/api/version/client?sha=6c34e38e19f0']);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByRole('status', { name: 'App update available' })).toBeNull();
  // Dismissed for this release across pages; no second read this launch.
  cleanup();
  render(<NativeAppUpdateNotice native build={installed} />);
  await settle();
  expect(screen.queryByRole('status', { name: 'App update available' })).toBeNull();
  expect(api.calls).toHaveLength(1);
});

it('shows nothing in a browser, for an unknown build, or when the app is current', async () => {
  render(<NativeAppUpdateNotice native={false} build={installed} />);
  render(<NativeAppUpdateNotice native build={{ sha: 'unknown', builtAt: 'unknown' }} />);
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
  warn.mockRestore();
});
