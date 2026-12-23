// Negative control for the parity network fence, run in its own process by the
// suite's global setup. Argument 1 is the allowed port (a listener the setup
// owns), argument 2 a refused loopback port (another listener it owns). Prints
// one JSON line: whether each connection opened. No bytes are ever written.
import net from 'node:net';
import console from 'node:console';
import process from 'node:process';
import { installNetworkFence } from './network-fence.mjs';

const [allowed, refused] = process.argv.slice(2).map(Number);
installNetworkFence([allowed]);

const attempt = (port, host = '127.0.0.1') =>
  new Promise((resolve) => {
    const socket = net.connect({ port, host });
    socket.once('connect', () => {
      socket.destroy();
      resolve('opened');
    });
    socket.once('error', (error) => resolve(error.code ?? 'error'));
  });

const fetchAttempt = async (port) => {
  try {
    await globalThis.fetch(`http://127.0.0.1:${port}/`, {
      signal: globalThis.AbortSignal.timeout(5_000),
    });
    return 'opened';
  } catch (error) {
    return error.cause?.code ?? error.code ?? 'error';
  }
};

console.log(
  JSON.stringify({
    allowed: await attempt(allowed),
    otherLoopbackPort: await attempt(refused),
    otherLoopbackPortByFetch: await fetchAttempt(refused),
    // ContexGin's default port: refused before any packet is sent.
    contexginDefault: await attempt(4195, 'localhost'),
    nonLoopback: await attempt(80, '192.0.2.1'),
  }),
);
