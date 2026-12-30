import { describe, expect, it } from 'vitest';
import { assertNativeApiBase } from '../ios-build-env.js';

describe('assertNativeApiBase', () => {
  it('accepts an absolute http(s) API origin for the ios mode', () => {
    expect(() =>
      assertNativeApiBase('ios', { VITE_API_BASE_URL: 'https://mitzo.example:3100' }),
    ).not.toThrow();
    expect(() =>
      assertNativeApiBase('ios', { VITE_API_BASE_URL: 'http://192.168.1.10:3100' }),
    ).not.toThrow();
  });

  // A native bundle without a server origin sends every request to its own
  // capacitor:// origin, so the installed app cannot load anything.
  it.each([
    ['missing', {}],
    ['empty', { VITE_API_BASE_URL: '  ' }],
    ['relative', { VITE_API_BASE_URL: '/api' }],
    ['not http', { VITE_API_BASE_URL: 'capacitor://localhost' }],
  ])('refuses an ios build when VITE_API_BASE_URL is %s', (_label, env) => {
    expect(() => assertNativeApiBase('ios', env)).toThrow(/VITE_API_BASE_URL.*\.env\.ios/);
  });

  it('leaves browser builds same-origin', () => {
    expect(() => assertNativeApiBase('production', {})).not.toThrow();
    expect(() => assertNativeApiBase('development', {})).not.toThrow();
  });
});
