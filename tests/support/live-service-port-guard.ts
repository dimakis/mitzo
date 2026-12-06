// Loaded through the runtime, not a static import: this setup file also runs
// in DOM environments, where vite resolves imports for the browser and (e.g.
// under an inherited NODE_ENV=production) replaces `node:net` with an empty
// browser stub, which fails every DOM suite before its first test.
const net = process.getBuiltinModule('node:net') as typeof import('node:net');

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
/**
 * Every spelling of this machine a client may use: localhost and its
 * subdomains (e.g. the former staging host mitzo-staging.localhost), the whole
 * 127.0.0.0/8 block (also IPv4-mapped), ::1, the unspecified addresses and an
 * empty host (which Node treats as localhost). Case and a trailing dot are
 * ignored, as DNS does.
 */
export function isLoopbackHost(host: string | undefined): boolean {
  const name = (host ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '');
  if (name === '' || name === 'localhost' || name.endsWith('.localhost')) return true;
  if (name === '::1' || name === '::' || name === '0.0.0.0') return true;
  const ipv4 = name.replace(/^::ffff:/, '');
  return /^127(\.\d{1,3}){3}$/.test(ipv4);
}

export function liveServiceRefusal(host: string | undefined, port: number): Error | null {
  if (!isLoopbackHost(host) || !LIVE_SERVICE_PORTS.has(port)) return null;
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
