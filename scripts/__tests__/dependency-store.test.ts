import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { it } from 'vitest';

it('passes the dependency-free offline store contract', async () => {
  await promisify(execFile)(
    process.execPath,
    [
      '--test',
      '--test-concurrency=1',
      join(import.meta.dirname, 'dependency-store.node-test.mjs'),
      join(import.meta.dirname, 'prepare-development-store.node-test.mjs'),
      join(import.meta.dirname, 'host-dependency-store.node-test.mjs'),
      join(import.meta.dirname, 'reclaim-nested-clones.node-test.mjs'),
      join(import.meta.dirname, 'reclaim-build-output.node-test.mjs'),
    ],
    { env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=1024' } },
  ).catch((cause: Error & { stdout?: string }) => {
    throw new Error(`Offline dependency-store tests failed:\n${cause.stdout ?? ''}`, { cause });
  });
}, 60_000);
