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

it('reports each distinct response failure once, with both bundles, keeping the original error', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const send = vi.fn();
  stops.push(reportResponseValidationFailures(send));
  recordClientBuild('capacitor://localhost/assets/index-OLD00000.js');
  observeServerBuild('index-NEW00000');

  const fail = () =>
    expect(() =>
      parseServerResponse(z.strictObject({}), { seatOrder: [] }, '/api/example?x=1'),
    ).toThrow('couldn’t read');
  fail();
  fail();

  const report = {
    apiRoute: '/api/example',
    issues: [{ code: 'unrecognized_keys', path: '', keys: ['seatOrder'] }],
    clientBundle: 'index-OLD00000',
    serverBundle: 'index-NEW00000',
  };
  expect(send).toHaveBeenCalledExactlyOnceWith(report);
  // Every occurrence stays visible locally even when the server report is deduplicated.
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledWith('[mitzo] Server response could not be read', {
    code: 'client_response_invalid',
    ...report,
  });
});
