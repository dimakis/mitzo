// The parity server's only network: its own port and the stub model's port on
// loopback. Host services also listen on loopback (ContexGin, Yapper, Centaur,
// a live Mitzo), so "loopback only" is not enough. Applied at the socket layer,
// it covers fetch, http and raw net clients in the server process.
import net from 'node:net';
import process from 'node:process';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1', undefined, '']);

export function installNetworkFence(allowedPorts) {
  const allowed = new Set(allowedPorts.map(Number));
  if ([...allowed].some((port) => !Number.isInteger(port) || port <= 0))
    throw new Error('Parity network fence needs explicit allowed ports');
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    // net.connect() passes its normalized [options, callback] array as one argument.
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options =
      typeof first === 'object' && first !== null
        ? first
        : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
    if (options.path === undefined) {
      const port = Number(options.port);
      if (!LOOPBACK.has(options.host) || !allowed.has(port)) {
        const error = Object.assign(
          new Error(`Parity server refused a connection to ${options.host ?? 'localhost'}:${port}`),
          { code: 'ECONNREFUSED' },
        );
        process.nextTick(() => this.destroy(error));
        return this;
      }
    }
    return connect.apply(this, args);
  };
}
