import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  applyRuntimeEnvDefaults,
  applyRuntimeEnvDefaultsToFile,
  RUNTIME_ENV_DEFAULTS,
} from '../runtime-env-defaults.mjs';

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

it('defaults disk retention to apply when the operator has not set it', () => {
  expect(RUNTIME_ENV_DEFAULTS).toEqual({ MITZO_DISK_RETENTION: 'apply' });
  const result = applyRuntimeEnvDefaults('PORT=3100\n# MITZO_DISK_RETENTION=off\n');
  expect(result.text).toBe('PORT=3100\n# MITZO_DISK_RETENTION=off\nMITZO_DISK_RETENTION=apply\n');
  expect(result.decisions).toEqual([
    { key: 'MITZO_DISK_RETENTION', value: 'apply', source: 'deploy-default', applied: true },
  ]);
  // A file without a trailing newline keeps its last line intact.
  expect(applyRuntimeEnvDefaults('PORT=3100').text).toBe('PORT=3100\nMITZO_DISK_RETENTION=apply\n');
  expect(applyRuntimeEnvDefaults('').text).toBe('MITZO_DISK_RETENTION=apply\n');
});

it.each([
  ['MITZO_DISK_RETENTION=report', 'report'],
  ['MITZO_DISK_RETENTION=off', 'off'],
  ['MITZO_DISK_RETENTION=apply', 'apply'],
  ['export MITZO_DISK_RETENTION="off"', 'off'],
  ['  MITZO_DISK_RETENTION = report', 'report'],
  ['MITZO_DISK_RETENTION=', ''],
])('never overrides an explicit operator value: %s', (line, value) => {
  const text = `PORT=3100\n${line}\nOTHER=1\n`;
  const result = applyRuntimeEnvDefaults(text);
  expect(result.text).toBe(text);
  expect(result.decisions).toEqual([
    { key: 'MITZO_DISK_RETENTION', value, source: 'operator', applied: false },
  ]);
});

it('does not treat a similarly named key as the setting', () => {
  const result = applyRuntimeEnvDefaults('MITZO_DISK_RETENTION_DAYS=3\n');
  expect(result.decisions[0]).toMatchObject({ applied: true });
});

it('rewrites the file in place, keeping its permissions, and is idempotent', async () => {
  root = await mkdtemp(join(tmpdir(), 'mitzo-env-defaults-'));
  const env = join(root, '.env');
  await writeFile(env, 'SECRET=x\n', { mode: 0o600 });
  const first = await applyRuntimeEnvDefaultsToFile(env);
  expect(first[0]).toMatchObject({ applied: true });
  expect(await readFile(env, 'utf8')).toBe('SECRET=x\nMITZO_DISK_RETENTION=apply\n');
  expect((await stat(env)).mode & 0o777).toBe(0o600);
  const second = await applyRuntimeEnvDefaultsToFile(env);
  expect(second[0]).toMatchObject({ applied: false, source: 'operator', value: 'apply' });
  expect(await readFile(env, 'utf8')).toBe('SECRET=x\nMITZO_DISK_RETENTION=apply\n');
});

it('reports its decisions as one JSON line from the deploy command', async () => {
  root = await mkdtemp(join(tmpdir(), 'mitzo-env-defaults-'));
  const env = join(root, '.env');
  await writeFile(env, 'MITZO_DISK_RETENTION=report\n', { mode: 0o600 });
  const output = execFileSync(
    process.execPath,
    [resolve(__dirname, '../runtime-env-defaults.mjs'), '--env-file', env],
    { encoding: 'utf8' },
  );
  expect(JSON.parse(output)).toEqual({
    check: 'runtime-env-defaults',
    decisions: [
      { key: 'MITZO_DISK_RETENTION', value: 'report', source: 'operator', applied: false },
    ],
  });
  expect(await readFile(env, 'utf8')).toBe('MITZO_DISK_RETENTION=report\n');
});
