import { afterEach, expect, it, vi } from 'vitest';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deniedByReadPattern, freezeDenyOnlyReadPatterns } from '../repository-read-denials.js';
import { repositoryCredentialFilePatterns } from '../home-credential-stores.js';
import { captureLocalRepositoryReader } from '../local-repository-native-reader.js';
import * as sandbox from '../sandboxed-command.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
it('retains only qualified private-file family denials without broadening read access', () => {
  const input = [
    '/offline/.env.runtime-*',
    '/offline/.env.before-runtime-*',
    '/offline/tmp/mitzo-sdk-sandbox-*',
    '/offline/tmp/mitzo-sdk-scratch-*',
  ];
  const result = freezeDenyOnlyReadPatterns(input);
  expect(result).toEqual(input);
  input.splice(0);
  expect(result).toHaveLength(4);
  expect(() => (result as string[]).splice(0)).toThrow();
  for (const invalid of [
    ['/'],
    ['/offline/*'],
    ['/offline/mitzo-sdk-*'],
    ['/offline/mitzo-sdk-sessions-*'],
    ['relative/.env.runtime-*'],
    ['/offline/../.env.runtime-*'],
  ])
    expect(() => freezeDenyOnlyReadPatterns(invalid)).toThrow();
});

it('admits repository credential file patterns and matches only .env files to depth 3', () => {
  const patterns = repositoryCredentialFilePatterns('/offline/home');
  expect(freezeDenyOnlyReadPatterns(patterns)).toEqual(patterns);
  for (const invalid of [
    ['/offline/home/*/*/*/*/.env'],
    ['/offline/*/home/.env'],
    ['/offline/home/*/.envrc'],
    ['/offline/home/*/.env*'],
  ])
    expect(() => freezeDenyOnlyReadPatterns(invalid)).toThrow();
  const denied = (path: string) => patterns.some((pattern) => deniedByReadPattern(pattern, path));
  for (const path of [
    '/offline/home/.env',
    '/offline/home/projects/centaur/.env',
    '/offline/home/projects/centaur/.env.local',
    '/offline/home/projects/centaur-releases/abc/.env',
    '/offline/home/tools/mitzo/frontend/.env.ios',
    '/offline/home/projects/centaur/.env/nested',
  ])
    expect({ path, denied: denied(path) }).toEqual({ path, denied: true });
  for (const path of [
    '/offline/home/projects/centaur/.envrc',
    '/offline/home/projects/centaur/README.md',
    '/offline/home/projects/centaur/src/app/.env',
    '/offline/home/redhat/mgmt/.claude/repository-tasks/t1/.env',
    '/offline/other/projects/centaur/.env',
  ])
    expect({ path, denied: denied(path) }).toEqual({ path, denied: false });
  // The private-file families keep their prefix semantics.
  expect(deniedByReadPattern('/offline/.env.runtime-*', '/offline/.env.runtime-a/b')).toBe(true);
  expect(deniedByReadPattern('/offline/.env.runtime-*', '/offline/.env.example')).toBe(false);
});

it.skipIf(process.platform !== 'darwin')(
  'enforces original private patterns before anchored reads and forwards them to the one helper sandbox',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'repository-read-policy-')));
    roots.push(root);
    const source = join(root, 'source');
    const denied = join(root, '.env.runtime-private');
    await mkdir(source);
    await mkdir(denied);
    const execute = vi.spyOn(sandbox, 'executeSandboxedCommand').mockImplementation(async () => {
      const info = await lstat(source, { bigint: true });
      const content = JSON.stringify({
        rootPath: source,
        identity: { dev: String(info.dev), ino: String(info.ino) },
      });
      return {
        content: '',
        isError: false,
        stdout: `{"content": ${JSON.stringify(content)}, "is_error": false}\n`,
      };
    });
    const scope = Object.freeze({
      readableRoots: Object.freeze(['/']),
      workspaceRoots: Object.freeze([root]),
      deniedRoots: Object.freeze([]),
      deniedReadPatterns: Object.freeze([join(root, '.env.runtime-*')]),
    });
    const signal = new AbortController().signal;
    const reader = await captureLocalRepositoryReader(
      scope,
      signal,
      () => {},
      async () => {},
      { deadline: Date.now() + 30_000 },
    );
    try {
      await expect(reader.captureReadAnchor(denied)).rejects.toThrow();
      expect(execute).not.toHaveBeenCalled();
      await reader.captureReadAnchor(source);
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0][0]).toMatchObject({
        deniedReadPatterns: scope.deniedReadPatterns,
        privateOutput: 'separate',
      });
    } finally {
      await reader.dispose();
    }
  },
);
