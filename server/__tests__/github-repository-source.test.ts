import { GitHubCliHostPublisher } from '../connections/capabilities/github-publish-pr-transport.js';
import { RepositoryWorkspaces } from '../repository-workspaces.js';
import type { AccountBinding } from '@mitzo/protocol';
import { executeTrustedGitCommit } from '../trusted-native-operation.js';
import { inspectHostGithubRepository, exportHostGithubBundle } from '../github-host-source.js';
import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdtemp,
  realpath,
  rm,
  writeFile,
  readFile,
  access,
  mkdir,
  truncate,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runGithubRepositoryCommand,
  canonicalRepositorySelection,
  GithubRepositoryPreviewSchema,
  inspectGithubRepositorySource,
  prepareGithubRepositorySource,
} from '../github-repository-source.js';

const roots: string[] = [];
const services: RepositoryWorkspaces[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  services.splice(0).forEach((service) => service.close());
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-repository-source-')));
  roots.push(root);
  // Each test owns its shared-mirror root; nothing leaks or is shared across tests.
  vi.stubEnv('MITZO_GIT_MIRROR_ROOT', join(root, 'git-mirrors'));
  const source = join(root, 'upstream');
  const git = (directory: string, ...args: string[]) =>
    execFileSync('git', ['-C', directory, '-c', 'core.hooksPath=/dev/null', ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', source]);
  git(source, 'config', 'user.name', 'Test');
  git(source, 'config', 'user.email', 'test@example.invalid');
  await writeFile(join(source, 'file.txt'), 'original\n');
  await writeFile(join(source, '.gitattributes'), '*.txt filter=untrusted');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'base');
  const oid = git(source, 'rev-parse', 'HEAD');
  const run = vi.fn(async (command: string, args: readonly string[]) => {
    if (command === 'gh') {
      const endpoint = args.at(-1)!;
      return {
        stdout: JSON.stringify(
          endpoint.endsWith('/branches/main')
            ? { name: 'main', commit: { sha: oid } }
            : { full_name: 'example/repo', default_branch: 'main', size: 1, archived: false },
        ),
        stderr: '',
      };
    }
    const actual = args.map((value) =>
      args[0] === 'clone' && value === 'https://github.com/example/repo.git' ? source : value,
    );
    return {
      stdout: execFileSync(command, actual, {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          // The shared mirror fetches its configured GitHub remote from this source.
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: `url.${source}.insteadOf`,
          GIT_CONFIG_VALUE_0: 'https://github.com/example/repo.git',
        },
      }),
      stderr: '',
    };
  });
  const signal = new AbortController().signal;
  return { root, source, oid, git, run, signal };
}

it('accepts GitHub names and canonical URLs and refuses credentials and other hosts', () => {
  expect(canonicalRepositorySelection('Example/Repo')).toBe('example/repo');
  expect(canonicalRepositorySelection('https://github.com/Example/Repo.git')).toBe('example/repo');
  for (const value of [
    'https://token@github.com/example/repo',
    'https://evil.test/example/repo',
    'file:///tmp/repo',
    '--upload-pack=evil',
    'example/../repo',
    'https://github.com/example/repo?token=secret',
  ]) {
    expect(() => canonicalRepositorySelection(value)).toThrow();
  }
});

it('previews the canonical default branch and exact remote commit without cloning', async () => {
  const f = await fixture();
  expect(await inspectGithubRepositorySource('Example/Repo', f.signal, f.run)).toMatchObject({
    repository: 'example/repo',
    baseBranch: 'main',
    baseOid: f.oid,
  });
  expect(f.run.mock.calls.every(([command]) => command === 'gh')).toBe(true);
});

it('previews through the shared REST broker without an unmetered gh call', async () => {
  const f = await fixture();
  const read = vi.fn(async (endpoint: string) => ({
    status: 200,
    body: JSON.stringify(
      endpoint === '/repos/example/repo/branches/main'
        ? { name: 'main', commit: { sha: f.oid } }
        : { full_name: 'example/repo', default_branch: 'main', size: 1, archived: false },
    ),
  }));
  expect(await inspectGithubRepositorySource('example/repo', f.signal, f.run, read)).toMatchObject({
    repository: 'example/repo',
    baseBranch: 'main',
    baseOid: f.oid,
  });
  expect(read.mock.calls.map(([endpoint]) => endpoint)).toEqual([
    '/repos/example/repo',
    '/repos/example/repo/branches/main',
  ]);
  expect(f.run).not.toHaveBeenCalled();
});

it('refuses a broker non-200 without falling back to an unmetered gh call', async () => {
  const f = await fixture();
  const read = vi.fn(async () => ({ status: 404, body: '' }));
  await expect(
    inspectGithubRepositorySource('example/repo', f.signal, f.run, read),
  ).rejects.toThrow('GitHub repository lookup failed with status 404');
  expect(read).toHaveBeenCalledTimes(1);
  expect(f.run).not.toHaveBeenCalled();
});

it('prepares a retained repository-chat draft with Mitzo-sized metadata and expanded source', async () => {
  const f = await fixture();
  // Mitzo measured 73,054 KiB on GitHub and about 87 MiB expanded on 21 October.
  // A compressible real blob exercises materialization without network or a large Git history.
  await writeFile(join(f.source, 'large.txt'), Buffer.alloc(90 * 1024 * 1024, 'x'));
  f.git(f.source, 'add', 'large.txt');
  f.git(f.source, 'commit', '-qm', 'representative expanded source');
  const oid = f.git(f.source, 'rev-parse', 'HEAD');
  const runGit = f.run.getMockImplementation()!;
  f.run.mockImplementation(async (command, args) =>
    command === 'gh'
      ? {
          stdout: JSON.stringify(
            args.at(-1)!.includes('/branches/')
              ? { name: 'main', commit: { sha: oid } }
              : { full_name: 'example/repo', default_branch: 'main', size: 73054, archived: false },
          ),
          stderr: '',
        }
      : await (async () => {
          const result = await runGit(command, args);
          if (args[0] === 'init' && args.at(-1)!.endsWith('/.git')) {
            const padding = join(args.at(-1)!, 'history-padding');
            await writeFile(padding, '');
            await truncate(padding, 40 * 1024 * 1024);
          }
          return result;
        })(),
  );
  const binding = {
    accountId: 'offline',
    provider: 'openai',
    model: 'fixture',
    profileRevision: 'v1',
  } as AccountBinding;
  const service = new RepositoryWorkspaces(join(f.root, 'private'), {
    authorize: async () => ({ revision: 1, allowedBaseBranches: ['main'] }),
    inspect: (repository, signal) => inspectGithubRepositorySource(repository, signal, f.run),
    prepare: (preview, directory, branch, signal) =>
      prepareGithubRepositorySource(preview, directory, branch, signal, f.run),
  });
  services.push(service);
  const draft = await service.prepareChat(
    binding,
    'source-chat',
    'github',
    'example/repo',
    'Develop this repository',
    f.signal,
  );
  expect(draft).toMatchObject({
    state: 'ready',
    sourceConversationId: 'source-chat',
    baseOid: oid,
  });
  expect(service.chatPreparation(draft.id, binding, 'source-chat')).toEqual(draft);
  const tasks = join(f.root, 'tasks');
  await mkdir(tasks);
  const claimed = await service.claim(draft.id, binding, 'development-chat', tasks, false);
  expect(f.git(claimed.directory!, 'rev-parse', 'HEAD')).toBe(oid);
  expect((await readFile(join(claimed.directory!, 'large.txt'))).length).toBe(90 * 1024 * 1024);
}, 30000);

it('rejects metadata over the bounded 512 MiB limit before fetching the branch', async () => {
  const run = vi.fn(async () => ({
    stdout: JSON.stringify({
      full_name: 'example/repo',
      default_branch: 'main',
      size: 512 * 1024 + 1,
      archived: false,
    }),
    stderr: '',
  }));
  await expect(
    inspectGithubRepositorySource('example/repo', new AbortController().signal, run),
  ).rejects.toThrow('512 MiB');
  expect(run).toHaveBeenCalledTimes(1);
});

it.each(['storage', 'expanded source'])(
  'rejects oversized %s before checkout and cleans its own destination',
  async (kind) => {
    const f = await fixture();
    const runGit = f.run.getMockImplementation()!;
    f.run.mockImplementation(async (command, args) => {
      if (kind === 'expanded source' && args.includes('ls-tree'))
        return {
          stdout: `100644 blob ${'a'.repeat(40)} ${512 * 1024 * 1024 + 1}\tlarge.txt\0`,
          stderr: '',
        };
      const result = await runGit(command, args);
      if (kind === 'storage' && args[0] === 'init' && args.at(-1)!.endsWith('/.git')) {
        const padding = join(args.at(-1)!, 'oversized-storage');
        await writeFile(padding, '');
        await truncate(padding, 512 * 1024 * 1024 + 1);
      }
      return result;
    });
    const target = join(f.root, 'oversized-task');
    await expect(
      prepareGithubRepositorySource(
        { repository: 'example/repo', baseBranch: 'main', baseOid: f.oid },
        target,
        'mitzo/task',
        f.signal,
        f.run,
      ),
    ).rejects.toThrow('512 MiB');
    expect(f.run.mock.calls.some(([, args]) => args.includes('checkout-index'))).toBe(false);
    await expect(access(target)).rejects.toThrow();
    expect(await readFile(join(f.source, 'file.txt'), 'utf8')).toBe('original\n');
  },
);

it('creates an independent feature checkout pinned to the preview without executing repository code', async () => {
  const f = await fixture();
  const preview = await inspectGithubRepositorySource('example/repo', f.signal, f.run);
  const target = join(f.root, 'task');
  const result = await prepareGithubRepositorySource(
    preview,
    target,
    'mitzo/task-123',
    f.signal,
    f.run,
  );
  expect(result).toMatchObject({ ...preview, directory: target, featureBranch: 'mitzo/task-123' });
  expect(await readFile(join(target, 'file.txt'), 'utf8')).toBe('original\n');
  expect(f.git(target, 'symbolic-ref', '--short', 'HEAD')).toBe('mitzo/task-123');
  expect(f.git(target, 'rev-parse', 'HEAD')).toBe(f.oid);
  expect(f.git(target, 'rev-parse', 'origin/main')).toBe(f.oid);
  expect(f.git(target, 'remote', 'get-url', 'origin')).toBe('https://github.com/example/repo.git');
  expect(await readFile(join(target, '.git/objects/info/alternates'), 'utf8').catch(() => '')).toBe(
    '',
  );
  await writeFile(join(target, 'file.txt'), 'task change\n');
  expect(await readFile(join(f.source, 'file.txt'), 'utf8')).toBe('original\n');
});

it('prepares a consultation checkout at the reviewed head with its base comparison', async () => {
  const f = await fixture();
  // A feature branch diverged from main, as a lead's review head would be.
  f.git(f.source, 'checkout', '-q', '-b', 'mitzo/lead-1');
  await writeFile(join(f.source, 'file.txt'), 'the reviewed change\n');
  f.git(f.source, 'commit', '-qam', 'reviewed');
  const head = f.git(f.source, 'rev-parse', 'HEAD');
  const target = join(f.root, 'head-task');
  const result = await prepareGithubRepositorySource(
    {
      repository: 'example/repo',
      baseBranch: 'main',
      baseOid: head,
      comparison: { baseTipOid: f.oid, mergeBaseOid: f.oid, headRef: 'mitzo/lead-1' },
    },
    target,
    'mitzo/task-123',
    f.signal,
    f.run,
  );
  expect(result).toMatchObject({ baseOid: head, directory: target });
  // The reviewer starts at the head, on the task branch.
  expect(f.git(target, 'symbolic-ref', '--short', 'HEAD')).toBe('mitzo/task-123');
  expect(f.git(target, 'rev-parse', 'HEAD')).toBe(head);
  expect(await readFile(join(target, 'file.txt'), 'utf8')).toBe('the reviewed change\n');
  // The base branch refs show the tip the review compares against, and the
  // lead's branch is named for display, so a diff against origin/main works.
  expect(f.git(target, 'rev-parse', 'refs/heads/main')).toBe(f.oid);
  expect(f.git(target, 'rev-parse', 'refs/remotes/origin/main')).toBe(f.oid);
  expect(f.git(target, 'rev-parse', 'refs/remotes/origin/mitzo/lead-1')).toBe(head);
  expect(f.git(target, 'diff', '--name-only', 'origin/main..HEAD')).toBe('file.txt');
});

it('refuses a comparison whose head ref equals the base branch', async () => {
  const f = await fixture();
  await expect(
    prepareGithubRepositorySource(
      {
        repository: 'example/repo',
        baseBranch: 'main',
        baseOid: f.oid,
        comparison: { baseTipOid: f.oid, mergeBaseOid: f.oid, headRef: 'main' },
      },
      join(f.root, 'bad-comparison'),
      'mitzo/task-123',
      f.signal,
      f.run,
    ),
  ).rejects.toThrow('Head ref must differ from the base branch');
});

it('refuses a moved starting commit and cleans only its own preparation directory', async () => {
  const f = await fixture();
  const preview = await inspectGithubRepositorySource('example/repo', f.signal, f.run);
  await writeFile(join(f.source, 'file.txt'), 'upstream change\n');
  f.git(f.source, 'commit', '-qam', 'advance');
  const target = join(f.root, 'task');
  await expect(
    prepareGithubRepositorySource(preview, target, 'mitzo/task-123', f.signal, f.run),
  ).rejects.toThrow('Starting commit changed');
  await expect(access(target)).rejects.toThrow();
  expect(await readFile(join(f.source, 'file.txt'), 'utf8')).toBe('upstream change\n');
});

it('preserves an existing destination rather than overwriting it', async () => {
  const f = await fixture();
  const preview = await inspectGithubRepositorySource('example/repo', f.signal, f.run);
  await expect(
    prepareGithubRepositorySource(preview, f.source, 'mitzo/task-123', f.signal, f.run),
  ).rejects.toThrow();
  expect(await readFile(join(f.source, 'file.txt'), 'utf8')).toBe('original\n');
});

it('lets the independent checkout commit changes and export them through the existing publisher boundary', async () => {
  const f = await fixture();
  const preview = await inspectGithubRepositorySource('example/repo', f.signal, f.run);
  const target = join(f.root, 'publishable-task');
  await prepareGithubRepositorySource(preview, target, 'mitzo/task-123', f.signal, f.run);
  await writeFile(join(target, 'file.txt'), 'task change\n');
  f.git(target, 'add', 'file.txt');
  f.git(target, 'commit', '-qm', 'task change');
  const source = {
    workspace: target,
    gitStorageRoots: [],
    repositoryPath: target,
    baseBranch: 'main',
    signal: f.signal,
  };
  const inspection = await inspectHostGithubRepository(source);
  expect(inspection).toMatchObject({
    sourceBranch: 'mitzo/task-123',
    commitsAhead: 1,
    changedFiles: ['file.txt'],
  });
  const bundle = await exportHostGithubBundle({
    ...source,
    sourceBranch: 'mitzo/task-123',
    sourceOid: inspection.sourceOid,
    maxBytes: 1024 * 1024,
  });
  expect(bundle.length).toBeGreaterThan(0);
  expect(f.git(target, 'log', '-1', '--format=%an <%ae>')).toBe(
    'Mitzo Sandbox <sandbox@mitzo.invalid>',
  );
  expect(await readFile(join(f.source, 'file.txt'), 'utf8')).toBe('original\n');
});

async function claimedFixture() {
  const f = await fixture();
  const binding = {
    accountId: 'offline',
    provider: 'openai',
    model: 'fixture',
    profileRevision: 'v1',
  } as AccountBinding;
  const service = new RepositoryWorkspaces(join(f.root, 'private'), {
    authorize: async () => ({ revision: 1, allowedBaseBranches: ['main'] }),
    inspect: (repository, signal) => inspectGithubRepositorySource(repository, signal, f.run),
    prepare: (preview, directory, branch, signal) =>
      prepareGithubRepositorySource(preview, directory, branch, signal, f.run),
  });
  services.push(service);
  const tasks = join(f.root, 'tasks');
  await mkdir(tasks);
  const preview = await service.preview(binding, 'github', 'example/repo', f.signal);
  await service.prepare(preview.id, binding, f.signal);
  const claimed = await service.claim(preview.id, binding, 'conversation', tasks, false);
  const task = await service.validateHostTask('conversation', claimed.directory!);
  return { ...f, service, target: claimed.directory!, task };
}

it('supports the native approved commit tool on a prepared standalone checkout', async () => {
  const f = await claimedFixture();
  const target = f.target;
  await writeFile(join(target, 'file.txt'), 'native task change\n');
  await executeTrustedGitCommit(
    target,
    ['file.txt'],
    'native task change',
    f.signal,
    undefined,
    undefined,
    undefined,
    f.task,
  );
  expect(f.git(target, 'rev-list', '--count', 'origin/main..HEAD')).toBe('1');
  expect(f.git(target, 'status', '--porcelain')).toBe('');
  expect(await f.service.validateHostTask('conversation', target)).toEqual(f.task);
  await expect(
    executeTrustedGitCommit(
      f.source,
      ['file.txt'],
      'wrong workspace',
      f.signal,
      undefined,
      undefined,
      undefined,
      f.task,
    ),
  ).rejects.toThrow('verified repository task');
  expect(await readFile(join(f.source, 'file.txt'), 'utf8')).toBe('original\n');
});

it('refuses external object storage before committing an acquired standalone checkout', async () => {
  const f = await claimedFixture();
  const target = f.target;
  await writeFile(join(target, 'file.txt'), 'retained task edit\n');
  await writeFile(join(target, '.git/objects/info/alternates'), join(f.source, '.git/objects'));
  await expect(
    executeTrustedGitCommit(
      target,
      ['file.txt'],
      'must refuse',
      f.signal,
      undefined,
      undefined,
      undefined,
      f.task,
    ),
  ).rejects.toThrow('External standalone Git storage');
  expect(f.git(target, 'rev-parse', 'HEAD')).toBe(f.oid);
  expect(await readFile(join(target, 'file.txt'), 'utf8')).toBe('retained task edit\n');
});

it('refuses trusted commits to the primary standalone checkout without a controller task claim', async () => {
  const f = await fixture();
  const before = f.git(f.source, 'rev-parse', 'HEAD');
  await writeFile(join(f.source, 'file.txt'), 'primary checkout edit\n');
  await expect(
    executeTrustedGitCommit(f.source, ['file.txt'], 'must refuse', f.signal),
  ).rejects.toThrow('verified repository task');
  expect(f.git(f.source, 'rev-parse', 'HEAD')).toBe(before);
  expect(f.git(f.source, 'diff', '--cached')).toBe('');
});

it.each([
  ['Foo/a', 'foo/b'],
  ['É/a', 'E\u0301/b'],
  ['Foo', 'foo/b'],
])(
  'rejects normalized ancestor collisions between %s and %s before materialization',
  async (first, second) => {
    const f = await fixture();
    const preview = await inspectGithubRepositorySource('example/repo', f.signal, f.run);
    const blob = f.git(f.source, 'hash-object', '-w', 'file.txt');
    f.git(f.source, 'read-tree', '--empty');
    execFileSync('git', ['-C', f.source, 'update-index', '--index-info'], {
      input: `100644 ${blob}\t${first}\n100644 ${blob}\t${second}\n`,
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    const tree = f.git(f.source, 'write-tree');
    const oid = f.git(f.source, 'commit-tree', tree, '-p', f.oid, '-m', 'ambiguous paths');
    f.git(f.source, 'update-ref', 'refs/heads/main', oid);
    const target = join(f.root, 'colliding-task');
    await expect(
      prepareGithubRepositorySource(
        { ...preview, baseOid: oid },
        target,
        'mitzo/task',
        f.signal,
        f.run,
      ),
    ).rejects.toThrow('Repository paths are unsupported');
    expect(f.run.mock.calls.some(([, args]) => args.includes('checkout-index'))).toBe(false);
    await expect(access(target)).rejects.toThrow();
  },
);

it('allows distinct files sharing the exact same directory spelling', async () => {
  const f = await fixture();
  await mkdir(join(f.source, 'Foo'));
  await writeFile(join(f.source, 'Foo', 'a'), 'one');
  await writeFile(join(f.source, 'Foo', 'b'), 'two');
  f.git(f.source, 'add', 'Foo');
  f.git(f.source, 'commit', '-qm', 'shared directory');
  const oid = f.git(f.source, 'rev-parse', 'HEAD');
  const target = join(f.root, 'shared-task');
  await prepareGithubRepositorySource(
    { repository: 'example/repo', baseBranch: 'main', baseOid: oid },
    target,
    'mitzo/task',
    f.signal,
    f.run,
  );
  expect(await readFile(join(target, 'Foo', 'a'), 'utf8')).toBe('one');
  expect(await readFile(join(target, 'Foo', 'b'), 'utf8')).toBe('two');
});

it.each(['release+fix', 'release@2026', 'résumé/next+patch'])(
  'previews and prepares a valid Git default branch %s',
  async (baseBranch) => {
    const f = await fixture();
    f.git(f.source, 'branch', '-m', baseBranch);
    const runGit = f.run.getMockImplementation()!;
    f.run.mockImplementation(async (command, args) =>
      command === 'gh'
        ? {
            stdout: JSON.stringify(
              args.at(-1)!.includes('/branches/')
                ? { name: baseBranch, commit: { sha: f.oid } }
                : {
                    full_name: 'example/repo',
                    default_branch: baseBranch,
                    size: 1,
                    archived: false,
                  },
            ),
            stderr: '',
          }
        : runGit(command, args),
    );
    const preview = await inspectGithubRepositorySource('example/repo', f.signal, f.run);
    expect(preview.baseBranch).toBe(baseBranch);
    const target = join(f.root, 'special-branch-task');
    await prepareGithubRepositorySource(preview, target, 'mitzo/task', f.signal, f.run);
    expect(f.git(target, 'rev-parse', `refs/remotes/origin/${baseBranch}`)).toBe(f.oid);
    expect(await readFile(join(target, 'file.txt'), 'utf8')).toBe('original\n');
    await writeFile(join(target, 'file.txt'), 'edited special branch\n');
    f.git(target, 'add', 'file.txt');
    f.git(target, 'commit', '-qm', 'edit');
    const source = {
      workspace: target,
      gitStorageRoots: [],
      repositoryPath: target,
      baseBranch,
      signal: f.signal,
      privateDirectory: join(f.root, 'publication-inspection'),
    };
    const inspection = await inspectHostGithubRepository(source);
    expect(inspection).toMatchObject({
      sourceBranch: 'mitzo/task',
      commitsAhead: 1,
      changedFiles: ['file.txt'],
    });
    expect(
      (
        await exportHostGithubBundle({
          ...source,
          sourceBranch: 'mitzo/task',
          sourceOid: inspection.sourceOid,
          maxBytes: 1024 * 1024,
        })
      ).length,
    ).toBeGreaterThan(0);
    const publisher = new GitHubCliHostPublisher(async (_command, args) => ({
      stdout: JSON.stringify(
        args.at(-1)!.includes('/branches/')
          ? { protected: false }
          : { full_name: 'example/repo', default_branch: baseBranch },
      ),
      stderr: '',
    }));
    expect(
      await publisher.policy({
        repository: 'example/repo',
        sourceBranch: 'mitzo/task',
        signal: f.signal,
      }),
    ).toMatchObject({ defaultBranch: baseBranch, sourceBranchProtected: false });
  },
  30_000,
);

it.each([
  'bad..branch',
  'bad@{branch',
  '.hidden',
  'bad.lock',
  'bad branch',
  'bad\\branch',
  'bad//branch',
  'bad:branch',
])('rejects invalid Git ref syntax %s', (baseBranch) => {
  expect(
    GithubRepositoryPreviewSchema.safeParse({
      repository: 'example/repo',
      baseBranch,
      baseOid: 'a'.repeat(40),
    }).success,
  ).toBe(false);
});

it('rejects an archived repository during preview before fetching its branch or downloading source', async () => {
  const run = vi.fn(async () => ({
    stdout: JSON.stringify({
      full_name: 'example/repo',
      default_branch: 'main',
      size: 1,
      archived: true,
    }),
    stderr: '',
  }));
  await expect(
    inspectGithubRepositorySource('example/repo', new AbortController().signal, run),
  ).rejects.toThrow('Archived repositories cannot be published');
  expect(run).toHaveBeenCalledTimes(1);
});

it('reads long-path tree metadata above 2 MiB while Git storage and content remain below 64 MiB', async () => {
  const f = await fixture();
  // A shared parent keeps this fixture cheap while its repeated tree paths exceed
  // the former stdout cap. No network, credential access or model calls occur.
  const longDirectory = 'directory-'.padEnd(220, 'x');
  await mkdir(join(f.source, longDirectory));
  for (let start = 0; start < 9998; start += 100)
    await Promise.all(
      Array.from({ length: Math.min(100, 9998 - start) }, (_, offset) =>
        writeFile(join(f.source, longDirectory, `file-${start + offset}`), 'x'),
      ),
    );
  f.git(f.source, 'add', '.');
  f.git(f.source, 'commit', '-qm', 'long paths');
  const result = await runGithubRepositoryCommand(
    'git',
    ['-C', f.source, 'ls-tree', '-r', '-l', '-z', '--full-tree', 'HEAD'],
    f.signal,
  );
  expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(2 * 1024 * 1024);
  expect(result.stdout.split('\0').filter(Boolean)).toHaveLength(10000);
}, 30000);
