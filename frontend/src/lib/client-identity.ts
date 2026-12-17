// Which client made a request: platform, bundle build and a per-load boot id,
// so server request spans can tell iOS cold boots apart from web traffic
// (iOS investigation, 16 Dec 2026: HTTP spans carried no platform or build).
// No identifiers of the user, device or content: the boot id is random per
// page load and only correlates one load's requests with its diagnostics.
import { Capacitor } from '@capacitor/core';

/** Request header carrying `<platform>;<build sha>;<boot id>`. */
export const CLIENT_ATTRIBUTION_HEADER = 'X-Mitzo-Client';
/** A cross-origin server that allows the header says so on each response. */
export const CLIENT_ATTRIBUTION_ACCEPTED_HEADER = 'X-Mitzo-Client-Accepted';

export const clientBuild = {
  sha: typeof __MITZO_BUILD_SHA__ === 'string' ? __MITZO_BUILD_SHA__ : 'unknown',
  builtAt: typeof __MITZO_BUILD_TIME__ === 'string' ? __MITZO_BUILD_TIME__ : 'unknown',
};

function newBootId(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

let bootId: string | null = null;
/** Random for this page load: 16 lowercase hex characters. */
export function clientBootId(): string {
  bootId ??= newBootId();
  return bootId;
}

export type ClientPlatform = 'ios' | 'android' | 'web';
export function clientPlatform(): ClientPlatform {
  const platform = Capacitor.getPlatform();
  return platform === 'ios' || platform === 'android' ? platform : 'web';
}

/** `<platform>;<build>;<boot id>`, for CLIENT_ATTRIBUTION_HEADER. */
export function clientAttribution(): string {
  const sha = /^(?:[a-f0-9]{7,40}|unknown)$/.test(clientBuild.sha) ? clientBuild.sha : 'unknown';
  return `${clientPlatform()};${sha};${clientBootId()}`;
}

/** @internal test-only */
export function resetClientIdentityForTest(): void {
  bootId = null;
}
