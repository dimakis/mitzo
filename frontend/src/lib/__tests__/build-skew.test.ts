// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseServerResponse } from '@mitzo/client';
import { z } from 'zod';
import {
  buildSkew,
  observeServerBuild,
  recordClientBuild,
  resetBuildIdentityForTest,
} from '../build-identity';
import { reloadStaleWebClientOnReturn, reportResponseValidationFailures } from '../build-skew';

const stops: Array<() => void> = [];
beforeEach(() => {
  resetBuildIdentityForTest();
  sessionStorage.clear();
});
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.restoreAllMocks();
});

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
}

it('detects skew only between two production builds', () => {
  recordClientBuild('https://mitzo.example/assets/index-OLD00000.js');
  observeServerBuild('index-OLD00000');
  expect(buildSkew()).toBeNull();
  observeServerBuild('index-NEW00000');
  expect(buildSkew()).toEqual({ client: 'index-OLD00000', server: 'index-NEW00000' });
  // Development entries are not content-addressed and never report skew.
  recordClientBuild('http://localhost:5173/src/main.tsx');
  expect(buildSkew()).toBeNull();
});

it('reloads a stale web tab once when the user returns to it', () => {
  const reload = vi.fn();
  stops.push(reloadStaleWebClientOnReturn({ native: false, reload }));
  recordClientBuild('https://mitzo.example/assets/index-OLD00000.js');
  observeServerBuild('index-NEW00000');

  setVisibility('hidden');
  expect(reload).not.toHaveBeenCalled();
  setVisibility('visible');
  expect(reload).toHaveBeenCalledTimes(1);
  // A reload that still serves the old build must not loop.
  setVisibility('visible');
  expect(reload).toHaveBeenCalledTimes(1);
});

it('never reloads a current tab or a native app bundle', () => {
  const reload = vi.fn();
  stops.push(reloadStaleWebClientOnReturn({ native: false, reload }));
  recordClientBuild('https://mitzo.example/assets/index-SAME0000.js');
  observeServerBuild('index-SAME0000');
  setVisibility('visible');

  const nativeReload = vi.fn();
  stops.push(reloadStaleWebClientOnReturn({ native: true, reload: nativeReload }));
  // Reloading a native app only reloads its own bundled assets.
  observeServerBuild('index-NEW00000');
  setVisibility('visible');
  expect(reload).toHaveBeenCalledTimes(1);
  expect(nativeReload).not.toHaveBeenCalled();
});

it('reports each distinct response failure to the server once, with build identity', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const post = vi.fn().mockResolvedValue(undefined);
  stops.push(reportResponseValidationFailures(post, 'ios'));
  recordClientBuild('capacitor://localhost/assets/index-OLD00000.js');
  observeServerBuild('index-NEW00000');

  const fail = () =>
    expect(() =>
      parseServerResponse(z.strictObject({}), { seatOrder: [] }, '/api/example?x=1'),
    ).toThrow();
  fail();
  fail();

  expect(post).toHaveBeenCalledExactlyOnceWith({
    code: 'response_validation_failed',
    stage: 'response_parse',
    route: '/api/example',
    issues: [{ code: 'unrecognized_keys', path: '', keys: ['seatOrder'] }],
    clientBuild: 'index-OLD00000',
    serverBuild: 'index-NEW00000',
    platform: 'ios',
  });
});

it('keeps an undeliverable report observable without masking the original failure', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  stops.push(reportResponseValidationFailures(() => Promise.reject(new Error('offline')), 'web'));
  expect(() => parseServerResponse(z.strictObject({}), { extra: 1 }, '/api/example')).toThrow(
    'couldn’t read',
  );
  await vi.waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      '[mitzo] Client diagnostic not delivered',
      expect.objectContaining({ code: 'client_diagnostic_unavailable', route: '/api/example' }),
    ),
  );
});
