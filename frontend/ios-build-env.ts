/**
 * Native (Capacitor) bundles have no same-origin server: without an absolute
 * VITE_API_BASE_URL every request goes to the app's own capacitor:// origin and
 * the installed app cannot load anything. Fail the build instead.
 */
export function assertNativeApiBase(mode: string, env: Record<string, string | undefined>): void {
  if (mode !== 'ios') return;
  const value = env.VITE_API_BASE_URL?.trim() ?? '';
  let protocol = '';
  try {
    protocol = new URL(value).protocol;
  } catch {
    // Not an absolute URL; refused below.
  }
  if (protocol !== 'https:' && protocol !== 'http:') {
    throw new Error(
      'iOS build refused: VITE_API_BASE_URL must be the absolute http(s) server URL. ' +
        'Copy frontend/.env.ios.example to frontend/.env.ios and set it.',
    );
  }
}
