// Which release changes count as app changes. A temporary Git repository,
// because the answer depends on how Git reads the pathspecs.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_SOURCE_PATHSPECS } from '../app-build-inputs.js';
import { clientBuildStatus } from '../git-version.js';

const gitIn = (directory: string, args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'commit.gpgsign=false',
    ].concat(args),
    { cwd: directory, encoding: 'utf8' },
  ).trim();

/** The frontend installs react, zod (through the shared protocol) and the iOS runtime. */
function lockfile(changes: Record<string, object> = {}): string {
  return JSON.stringify({
    lockfileVersion: 3,
    packages: {
      frontend: {
        dependencies: { '@mitzo/protocol': '*', react: '*' },
        devDependencies: { '@capacitor/ios': '*', vitest: '*' },
      },
      'packages/protocol': {
        dependencies: { zod: '*' },
        peerDependencies: { sqlite: '*' },
        peerDependenciesMeta: { sqlite: { optional: true } },
      },
      'node_modules/@mitzo/protocol': { link: true, resolved: 'packages/protocol' },
      'node_modules/@capacitor/ios': { version: '8.0.0' },
      'node_modules/react': { version: '19.0.0', dependencies: { scheduler: '*' } },
      'node_modules/scheduler': { version: '1.0.0' },
      'node_modules/zod': { version: '4.0.0' },
      'node_modules/sqlite': { version: '1.0.0' },
      'node_modules/server-sdk': { version: '1.0.0' },
      'node_modules/vitest': { version: '1.0.0' },
      ...changes,
    },
  });
}

describe('app changes between a build and the release', () => {
  let repository: string;
  let build: string;
  const write = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repository, path)), { recursive: true });
      writeFileSync(join(repository, path), content);
    }
  };
  const commit = () => {
    gitIn(repository, ['add', '-A']);
    gitIn(repository, ['commit', '-q', '-m', 'change']);
    return gitIn(repository, ['rev-parse', 'HEAD']);
  };
  beforeAll(() => {
    repository = mkdtempSync(join(tmpdir(), 'mitzo-app-inputs-'));
    gitIn(repository, ['init', '-q']);
    write({ 'package-lock.json': lockfile(), 'frontend/src/App.tsx': 'app' });
    build = commit();
  });
  afterAll(() => rmSync(repository, { recursive: true, force: true }));

  const status = (files: Record<string, string>) => {
    gitIn(repository, ['checkout', '-q', '--detach', build]);
    write(files);
    const release = commit();
    return clientBuildStatus(build, release, async (args) => gitIn(repository, args));
  };

  it.each<[string, Record<string, string>]>([
    ['server code', { 'server/app.ts': 'x', 'packages/harness/src/index.ts': 'x' }],
    [
      'server-only modules of a shared package',
      {
        'packages/protocol/src/event-store.ts': 'x',
        'packages/protocol/src/pr-monitor-store.ts': 'x',
      },
    ],
    [
      'tests and docs',
      {
        'frontend/src/components/__tests__/App.test.tsx': 'x',
        'frontend/src/lib/a.test.ts': 'x',
        'frontend/ios/MitzoShared/Tests/ATests.swift': 'x',
        'frontend/AGENTS.md': 'x',
        'packages/client/__tests__/a.test.ts': 'x',
        'docs/onboarding.md': 'x',
      },
    ],
    [
      'server and development dependencies',
      {
        'package-lock.json': lockfile({
          'node_modules/server-sdk': { version: '2.0.0' },
          'node_modules/sqlite': { version: '2.0.0' },
          'node_modules/vitest': { version: '2.0.0' },
        }),
      },
    ],
    [
      'the same packages hoisted elsewhere',
      {
        'package-lock.json': lockfile({
          'node_modules/scheduler': { version: '0.9.0' },
          'node_modules/react/node_modules/scheduler': { version: '1.0.0' },
        }),
      },
    ],
  ])('shows nothing for %s', async (_name, files) => {
    expect(await status(files)).toBe('current');
  });

  it.each<[string, Record<string, string>]>([
    ['web source', { 'frontend/src/App.tsx': 'changed' }],
    ['native iOS source', { 'frontend/ios/App/App/AppDelegate.swift': 'x' }],
    ['a bundled protocol module', { 'packages/protocol/src/index.ts': 'x' }],
    ['a bundled client module', { 'packages/client/src/store.ts': 'x' }],
    ['the bundled quote catalog', { 'content/quotes/catalog.json': '[]' }],
    [
      'a transitive frontend dependency',
      { 'package-lock.json': lockfile({ 'node_modules/scheduler': { version: '1.0.1' } }) },
    ],
    [
      'a bundled package’s dependency',
      { 'package-lock.json': lockfile({ 'node_modules/zod': { version: '4.0.1' } }) },
    ],
    [
      'the iOS runtime',
      { 'package-lock.json': lockfile({ 'node_modules/@capacitor/ios': { version: '8.0.1' } }) },
    ],
  ])('shows the notice for %s', async (_name, files) => {
    expect(await status(files)).toBe('behind');
  });

  it('counts every file the app’s entry points import from this repository', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const counted = new Set(
      gitIn(root, [
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        ...APP_SOURCE_PATHSPECS,
      ]).split('\n'),
    );
    const reached = new Set<string>();
    const visit = (file: string) => {
      if (reached.has(file)) return;
      reached.add(file);
      if (!/\.tsx?$/.test(file)) return;
      // Type-only imports are erased from the bundle.
      const source = readFileSync(file, 'utf8').replace(
        /^(import|export) type [^;]*?from '[^']+';/gm,
        '',
      );
      for (const [, specifier] of source.matchAll(
        /(?:\bfrom |\bimport\(\s*|^import )'(\.[^'?]+)/gm,
      )) {
        const target = resolve(dirname(file), specifier);
        const stem = target.replace(/\.js$/, '');
        const found = [target, `${stem}.ts`, `${stem}.tsx`, join(stem, 'index.ts')].find(
          (candidate) => existsSync(candidate) && /\.\w+$/.test(candidate),
        );
        if (!found) throw new Error(`Unresolved import ${specifier} in ${file}`);
        visit(found);
      }
    };
    for (const entry of [
      'frontend/src/main.tsx',
      'packages/protocol/src/index.ts',
      'packages/client/src/index.ts',
      'packages/client/src/hooks/index.ts',
    ])
      visit(join(root, entry));
    const paths = [...reached].map((file) => relative(root, file));
    expect(paths).toContain('content/quotes/catalog.json');
    expect(paths.filter((path) => !counted.has(path))).toEqual([]);
  });
});
