import { execFile, execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkoutServesTls, claudeExecutable, claudeExecutableAvailable } from './parity-server.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');

/**
 * Preconditions checked once, before any scenario starts a server. Each one
 * failing means a scenario could touch something it must not, or prove nothing.
 */
export default async function parityPreconditions() {
  assertHooksUnreachableFromProduction();
  await assertNetworkFenceRefuses();
  assertClaudeExecutable();
  assertPlainHttpCheckout();
}

/** The harness and its network fence speak plain HTTP on the server's one port. */
function assertPlainHttpCheckout() {
  if (checkoutServesTls())
    throw new Error(
      'This checkout has certs/cert.pem and certs/key.pem, so a Mitzo server started from it ' +
        'serves HTTPS on PORT and plain HTTP on PORT + 1. The parity suite needs plain HTTP: ' +
        'run it from a checkout without certs/.',
    );
}

/** The SDK module hook and test entry are loaded only by tests/parity. */
function assertHooksUnreachableFromProduction() {
  const names = ['offline-claude-sdk', 'server-loader.mjs', 'server-entry.mjs', 'network-fence'];
  const pattern = names.map((name) => name.replace('.', '\\.')).join('|');
  let matches = '';
  try {
    matches = execFileSync('git', ['grep', '-l', '-E', pattern, '--', '.', ':!tests/parity'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
  } catch (error) {
    // git grep exits 1 when nothing matches: the expected result.
    if ((error as { status?: number }).status !== 1) throw error;
  }
  if (matches.trim())
    throw new Error(`Parity test hooks are referenced outside tests/parity:\n${matches}`);
}

const listen = () =>
  new Promise<Server>((done, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => done(server));
  });

/** Negative control: the fence must refuse every port but the allowed ones. */
async function assertNetworkFenceRefuses() {
  const allowed = await listen();
  const other = await listen();
  try {
    const port = (server: Server) => (server.address() as { port: number }).port;
    // Run asynchronously so this process keeps accepting on both listeners.
    const result = await new Promise<string>((done, reject) =>
      execFile(
        process.execPath,
        [join(here, 'fence-probe.mjs'), String(port(allowed)), String(port(other))],
        { timeout: 20_000 },
        (error, stdout) => (error ? reject(error) : done(stdout)),
      ),
    );
    const outcome = JSON.parse(result) as Record<string, string>;
    const expected = {
      allowed: 'opened',
      otherLoopbackPort: 'ECONNREFUSED',
      otherLoopbackPortByFetch: 'ECONNREFUSED',
      contexginDefault: 'ECONNREFUSED',
      nonLoopback: 'ECONNREFUSED',
    };
    if (JSON.stringify(outcome) !== JSON.stringify(expected))
      throw new Error(
        `Parity network fence negative control failed: ${JSON.stringify(outcome)} (expected ${JSON.stringify(expected)})`,
      );
  } finally {
    allowed.close();
    other.close();
  }
}

/** In CI a missing CLI must fail the job: a suite that skips there proves nothing. */
function assertClaudeExecutable() {
  if (claudeExecutableAvailable) return;
  const message = `Claude Code CLI for ${process.platform}-${process.arch} is not installed at ${claudeExecutable}`;
  if (process.env.CI) throw new Error(`${message}; the parity suite cannot run`);
  console.warn(`[parity] ${message}; every scenario will be skipped`);
}
