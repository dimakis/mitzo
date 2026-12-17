// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ platform: 'ios' }));
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => native.platform,
    isNativePlatform: () => native.platform !== 'web',
  },
}));

import { attributedFetch, resetRequestAttributionForTest } from '../api-fetch';
import { resetClientIdentityForTest } from '../client-identity';

const SERVER = 'https://mitzo.example.ts.net';
const ATTRIBUTION = /^(ios|web);(?:[a-f0-9]{7,40}|unknown);[a-f0-9]{16}$/;
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const sentHeader = (call: number) =>
  new Headers(fetchMock.mock.calls[call]?.[1]?.headers).get('X-Mitzo-Client');
const accepted = () => new Response('{}', { headers: { 'X-Mitzo-Client-Accepted': '1' } });

beforeEach(() => {
  resetRequestAttributionForTest();
  resetClientIdentityForTest();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('request attribution', () => {
  it('always attributes a same-origin request, with one boot id per page load', async () => {
    native.platform = 'web';
    fetchMock.mockImplementation(async () => new Response('{}'));
    await attributedFetch('/api/sessions', { headers: { Authorization: 'Bearer t' } });
    await attributedFetch(`${location.origin}/api/version`, {});
    expect(sentHeader(0)).toMatch(ATTRIBUTION);
    expect(sentHeader(0)).toMatch(/^web;/);
    expect(sentHeader(1)).toBe(sentHeader(0));
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('Authorization')).toBe('Bearer t');
    native.platform = 'ios';
  });

  it('attributes cross-origin requests only while the server says it accepts them', async () => {
    fetchMock.mockImplementationOnce(async () => accepted());
    await attributedFetch(`${SERVER}/api/auth/check`, {});
    // The first request cannot know: it goes without the header.
    expect(sentHeader(0)).toBeNull();
    fetchMock.mockImplementationOnce(async () => new Response('{}'));
    await attributedFetch(`${SERVER}/api/seats`, {});
    expect(sentHeader(1)).toMatch(/^ios;/);
    // That response no longer said so (another server): the next goes without.
    fetchMock.mockImplementationOnce(async () => accepted());
    await attributedFetch(`${SERVER}/api/seats`, {});
    expect(sentHeader(2)).toBeNull();
  });

  it('retries a failed read once without the header and stops attributing', async () => {
    fetchMock.mockImplementationOnce(async () => accepted());
    await attributedFetch(`${SERVER}/api/auth/check`, {});
    // A server whose preflight refuses the header fails the request outright.
    fetchMock
      .mockImplementationOnce(async () => {
        throw new TypeError('Load failed');
      })
      .mockImplementationOnce(async () => new Response('{"seats":[]}'));
    const response = await attributedFetch(`${SERVER}/api/seats`, { method: 'GET' });
    expect(await response.json()).toEqual({ seats: [] });
    expect(sentHeader(1)).toMatch(ATTRIBUTION);
    expect(sentHeader(2)).toBeNull();
    expect(console.warn).toHaveBeenCalledWith(
      '[mitzo] Request attribution disabled after a failed request',
      { code: 'client_attribution_disabled' },
    );
    fetchMock.mockImplementationOnce(async () => new Response('{}'));
    await attributedFetch(`${SERVER}/api/sessions`, {});
    expect(sentHeader(3)).toBeNull();
  });

  it('never resends a failed write, and leaves an aborted request alone', async () => {
    fetchMock.mockImplementationOnce(async () => accepted());
    await attributedFetch(`${SERVER}/api/auth/check`, {});
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError('Load failed');
    });
    await expect(
      attributedFetch(`${SERVER}/api/seats/mitzo/terms`, { method: 'POST', body: '{}' }),
    ).rejects.toThrow('Load failed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockImplementationOnce(async () => accepted());
    await attributedFetch(`${SERVER}/api/auth/check`, {});
    const controller = new AbortController();
    controller.abort();
    fetchMock.mockImplementationOnce(async () => {
      throw new DOMException('Aborted', 'AbortError');
    });
    await expect(
      attributedFetch(`${SERVER}/api/seats`, { signal: controller.signal }),
    ).rejects.toThrow('Aborted');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
