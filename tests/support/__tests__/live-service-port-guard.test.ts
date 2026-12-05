import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { isLoopbackHost } from '../live-service-port-guard.js';

// The worker setup file refuses live local service ports before any packet is
// sent. If this guard regresses, these cases fail instead of reaching a
// developer's running Mitzo or ContexGin.
const refusedConnect = (port: number, host: string) =>
  new Promise<Error>((resolve, reject) => {
    const socket = net.connect({ port, host });
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error(`connected to ${host}:${port}`));
    });
    socket.once('error', resolve);
  });

it.each([
  [3100, 'localhost'],
  [3100, '127.0.0.1'],
  [4195, '::1'],
  [4195, 'localhost'],
])('refuses a socket to live service port %i on %s', async (port, host) => {
  expect((await refusedConnect(port, host)).message).toContain(
    `must not connect to live local service port ${port}`,
  );
});

it('recognises every loopback spelling and nothing else', () => {
  for (const host of [
    '',
    'localhost',
    'LOCALHOST',
    'localhost.',
    'mitzo-staging.localhost',
    '127.0.0.1',
    '127.0.1.1',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    '0.0.0.0',
    '::',
  ])
    expect(isLoopbackHost(host), host).toBe(true);
  for (const host of ['example.test', 'localhost.example', '10.0.0.1', '128.0.0.1', '::2'])
    expect(isLoopbackHost(host), host).toBe(false);
});

it.each([
  'http://localhost:3100/__guard__',
  'http://127.0.0.1:4195/__guard__',
  'http://[::1]:3100/',
  'http://mitzo-staging.localhost:3190/',
  'http://127.0.1.1:8642/',
])('refuses fetch to %s', async (url) => {
  const error = (await fetch(url).catch((cause: unknown) => cause)) as Error & {
    cause?: Error;
  };
  expect(error.cause?.message).toContain('must not connect to live local service port');
});

// An agent shell can export NODE_ENV=production. Vite then resolves DOM
// suites' imports for the browser; the guard must still load and refuse.
it('loads and refuses in a DOM suite when NODE_ENV=production is inherited', () => {
  const root = resolve(__dirname, '../../..');
  const run = spawnSync(
    process.execPath,
    [
      join(root, 'node_modules/vitest/vitest.mjs'),
      'run',
      '--config',
      'tests/support/dom-port-guard.vitest.config.ts',
      '--maxWorkers=1',
    ],
    {
      cwd: root,
      encoding: 'utf8',
      // spawnSync blocks this worker, so the test timeout cannot fire: bound
      // the child itself, and report a hang with whatever it printed.
      timeout: 50_000,
      killSignal: 'SIGKILL',
      env: {
        PATH: process.env.PATH,
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
        NODE_ENV: 'production',
      },
    },
  );
  const output = `${run.stdout}\n${run.stderr}`;
  expect(run.error, `child Vitest did not finish: ${output}`).toBeUndefined();
  expect(run.status, output).toBe(0);
  expect(run.stdout).toContain('1 passed');
}, 60_000);

it('allows a test server on another loopback port', async () => {
  const server = createServer((_request, response) => response.end('ok'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('ok');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
