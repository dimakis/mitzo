import net from 'node:net';

/**
 * Loopback ports where a developer's live services listen: Mitzo (3100, its
 * plain listener 3101, former staging 3190), ContexGin (4195), Yapper (8700)
 * and Centaur (8642). Tests must never connect to them. This is a denylist,
 * not an allowlist: tests that start their own servers on other ports are
 * unaffected. Guarded by tests/support/__tests__/live-service-port-guard.test.ts.
 */
export const LIVE_SERVICE_PORTS: ReadonlySet<number> = new Set([
  3100, 3101, 3190, 4195, 8700, 8642,
]);
const LOOPBACK_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  '::ffff:127.0.0.1',
  '0.0.0.0',
  '',
]);

export function liveServiceRefusal(host: string | undefined, port: number): Error | null {
  if (!LOOPBACK_HOSTS.has(host ?? '') || !LIVE_SERVICE_PORTS.has(port)) return null;
  return Object.assign(
    new Error(
      `Tests must not connect to live local service port ${port} on ${host || 'localhost'}. ` +
        'Use a fake server on a random port, or stub the client.',
    ),
    { code: 'ECONNREFUSED' },
  );
}

const GUARD = Symbol.for('mitzo.test.liveServicePortGuard');
type Guarded = { [GUARD]?: true };

function installSocketGuard() {
  const prototype = net.Socket.prototype as typeof net.Socket.prototype & Guarded;
  if (prototype[GUARD]) return;
  const connect = prototype.connect;
  prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    // net.connect() passes its normalized [options, callback] array as one argument.
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const options =
      typeof first === 'object' && first !== null
        ? (first as { port?: unknown; host?: string; path?: string })
        : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
    if (options.path === undefined && options.port !== undefined) {
      const refusal = liveServiceRefusal(options.host, Number(options.port));
      if (refusal) {
        process.nextTick(() => this.destroy(refusal));
        return this;
      }
    }
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof prototype.connect;
  prototype[GUARD] = true;
}

function installFetchGuard() {
  const original = globalThis.fetch as typeof fetch & Guarded;
  if (!original || original[GUARD]) return;
  const guarded = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    let url: URL | undefined;
    try {
      url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    } catch {
      // Relative or unusual URLs are left to the fetch being called.
    }
    if (url && (url.protocol === 'http:' || url.protocol === 'https:')) {
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      const refusal = liveServiceRefusal(url.hostname, port);
      if (refusal) return Promise.reject(new TypeError('fetch failed', { cause: refusal }));
    }
    return original(input, init);
  }) as typeof fetch & Guarded;
  guarded[GUARD] = true;
  globalThis.fetch = guarded;
}

installSocketGuard();
installFetchGuard();
