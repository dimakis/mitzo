import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const script = new URL('../link-release-certs.sh', import.meta.url).pathname;

let root: string;
let releases: string;
let durable: string;
let next: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mitzo-release-certs-'));
  releases = join(root, 'releases');
  durable = join(root, 'production-config', 'certs');
  next = join(releases, '.build.x', 'release');
  mkdirSync(durable, { recursive: true });
  mkdirSync(next, { recursive: true });
  writeFileSync(join(durable, 'cert.pem'), 'cert');
  writeFileSync(join(durable, 'key.pem'), 'key');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function release(name: string, certs?: string): string {
  const dir = join(releases, name);
  mkdirSync(dir, { recursive: true });
  if (certs) symlinkSync(certs, join(dir, 'certs'));
  return dir;
}

function link(runtime: string) {
  return spawnSync('bash', [script, runtime, releases, next], { encoding: 'utf8' });
}

it('links the durable directory so pruning older releases keeps TLS', () => {
  const oldest = release('main-000000000001', durable);
  const live = release('main-000000000002', join(oldest, 'certs'));

  const result = link(live);

  expect(result.status, result.stderr).toBe(0);
  expect(readlinkSync(join(next, 'certs'))).toBe(realpathSync(durable));
  rmSync(oldest, { recursive: true });
  rmSync(live, { recursive: true });
  expect(readFileSync(join(next, 'certs', 'key.pem'), 'utf8')).toBe('key');
});

it('refuses a release whose runtime certs no longer resolve', () => {
  const live = release('main-000000000002', join(releases, 'main-pruned', 'certs'));

  const result = link(live);

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('would serve plain HTTP');
  expect(existsSync(join(next, 'certs'))).toBe(false);
});

it('refuses certs stored inside a release that retention can delete', () => {
  const holder = release('main-000000000001');
  mkdirSync(join(holder, 'certs'));
  writeFileSync(join(holder, 'certs', 'cert.pem'), 'cert');
  writeFileSync(join(holder, 'certs', 'key.pem'), 'key');
  const live = release('main-000000000002', join(holder, 'certs'));

  const result = link(live);

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('inside the release root');
  expect(lstatSync(next).isDirectory()).toBe(true);
  expect(existsSync(join(next, 'certs'))).toBe(false);
});

it('refuses a certificate directory without both PEM files', () => {
  rmSync(join(durable, 'key.pem'));
  const live = release('main-000000000002', durable);

  const result = link(live);

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('key.pem');
  expect(existsSync(join(next, 'certs'))).toBe(false);
});

it('leaves a runtime without certs on plain HTTP as before', () => {
  const live = release('main-000000000002');

  const result = link(live);

  expect(result.status, result.stderr).toBe(0);
  expect(existsSync(join(next, 'certs'))).toBe(false);
});
