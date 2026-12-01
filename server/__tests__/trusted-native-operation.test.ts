import { retainedCallbackOutcome } from '../turn-callbacks.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
const githubProcess = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  const execute = (...args: Parameters<typeof actual.execFile>) =>
    args[0] === 'gh' ? githubProcess.execute(...args) : actual.execFile(...args);
  // Git custody fixtures consume promisified execFile's .child stdin handle.
  const custom = Symbol.for('nodejs.util.promisify.custom');
  Object.defineProperty(execute, custom, Object.getOwnPropertyDescriptor(actual.execFile, custom)!);
  return {
    ...actual,
    execFile: execute,
  };
});
import {
  executeTrustedGitCommit,
  executeTrustedGitHubRead,
  executeAdmittedGitHubRead,
  installTrustedGitHubReadQuota,
  trustedGitHubReadRequest,
} from '../trusted-native-operation.js';
import { captureLocalRepository } from '../local-repository-worktree.js';
import { snapshotRepositoryTaskCheckout } from '../repository-task-checkout.js';
import { EventStore } from '../../packages/protocol/src/event-store.js';

it('meters ordinary authenticated reads through the same EventStore quota and retains HTTP failure backoff', async () => {
  const store = new EventStore(':memory:');
  installTrustedGitHubReadQuota(store.githubReadQuota);
  const envelope = (status: number, data: unknown, extra = '') =>
    `HTTP/2.0 ${status} Response\r\nX-RateLimit-Resource: core\r\nX-RateLimit-Limit: 5000\r\nX-RateLimit-Remaining: 4999\r\nX-RateLimit-Reset: ${Math.floor(Date.now() / 1000) + 3600}\r\n${extra}\r\n${JSON.stringify(data)}`;
  githubProcess.execute.mockReset();
  githubProcess.execute.mockImplementation((_file, args, _options, callback) => {
    expect(args).toContain('--include');
    if (args.includes('/user')) callback(null, envelope(200, { id: 42, login: 'owner' }), '');
    else
      callback(
        Object.assign(Error('HTTP failure'), { code: 1 }),
        envelope(429, { message: 'limited' }, 'Retry-After: 120\r\n'),
        'bounded offline error',
      );
    return {};
  });
  try {
    await expect(
      executeAdmittedGitHubRead('/repos/owner/repo', new AbortController().signal),
    ).rejects.toThrow('github_read_failed:429');
    expect(store.githubReadQuota.inspect('github:42').charged).toBe(2);
    expect(githubProcess.execute).toHaveBeenCalledTimes(2);
    await expect(
      executeAdmittedGitHubRead('/repos/owner/repo', new AbortController().signal),
    ).rejects.toThrow('quota_delayed');
    expect(githubProcess.execute).toHaveBeenCalledTimes(2);
  } finally {
    store.close();
  }
});

it('preserves bounded CI log whitespace and metadata through shared foreground admission', async () => {
  const store = new EventStore(':memory:');
  installTrustedGitHubReadQuota(store.githubReadQuota);
  const body = '  FAIL exact text  \n\n';
  githubProcess.execute.mockReset();
  githubProcess.execute.mockImplementation((_file, args, options, callback) => {
    const identity = args.includes('/user');
    if (!identity) expect(options.maxBuffer).toBe(8 * 1024 * 1024 + 16384);
    callback(
      null,
      `HTTP/2.0 200 OK\r\nX-RateLimit-Resource: core\r\nX-RateLimit-Limit: 5000\r\nX-RateLimit-Remaining: 4999\r\nX-RateLimit-Reset: ${Math.floor(Date.now() / 1000) + 3600}\r\n\r\n${identity ? JSON.stringify({ id: 42 }) : body}`,
      '',
    );
    return {};
  });
  try {
    const output = await executeAdmittedGitHubRead(
      '/repos/owner/repo/actions/jobs/1/logs',
      new AbortController().signal,
      undefined,
      undefined,
      'full',
      undefined,
      { limit: 100 },
    );
    expect(JSON.parse(output).content).toBe(body);
    expect(store.githubReadQuota.inspect('github:42').charged).toBe(2);
  } finally {
    store.close();
  }
});

it('collects a large CI job log with bounded literal-filter output and unchanged GET authority', async () => {
  githubProcess.execute.mockReset();
  githubProcess.execute.mockImplementation((_file, _args, options, callback) => {
    expect(options.maxBuffer).toBe(8 * 1024 * 1024);
    callback(null, 'setup\n'.repeat(20000) + 'FAIL [literal] job failed\n', '');
    return {};
  });
  const current = vi.fn();
  const output = await executeTrustedGitHubRead(
    '/repos/example/project/actions/jobs/123/logs',
    new AbortController().signal,
    undefined,
    undefined,
    'full',
    current,
    { query: '[literal]' },
  );
  expect(JSON.parse(output)).toMatchObject({
    content: 'FAIL [literal] job failed',
    nextOffset: null,
  });
  expect(githubProcess.execute.mock.calls[0][1]).toEqual([
    'api',
    '--hostname',
    'github.com',
    '--method',
    'GET',
    '/repos/example/project/actions/jobs/123/logs',
    '--allow-escape-sequences',
  ]);
  expect(current).toHaveBeenCalledTimes(2);
});

it('accepts CLI escape-bearing logs only into the bounded sanitizer, never into ordinary reads', async () => {
  githubProcess.execute.mockReset();
  githubProcess.execute.mockImplementation((_file, args, _options, callback) => {
    if (!args.includes('--allow-escape-sequences')) {
      callback(Object.assign(Error('refused terminal escape sequences'), { code: 1 }), '', '');
    } else {
      callback(
        null,
        '\u001b]8;;https://example.invalid/hidden+a\u0007\u001b[31mFAIL native test\u001b[0m\u001b]8;;\u0007\n',
        '',
      );
    }
    return {};
  });
  const page = JSON.parse(
    await executeTrustedGitHubRead(
      '/repos/example/project/actions/jobs/123/logs',
      new AbortController().signal,
      undefined,
      undefined,
      'full',
      undefined,
      { query: 'FAIL' },
    ),
  );
  expect(page.content).toBe('FAIL native test');
  expect(page.nextOffset).toBeNull();
  expect(trustedGitHubReadRequest('/user').args).not.toContain('--allow-escape-sequences');
});

it('preserves source whitespace through log transport, filtering and pagination', async () => {
  const body = '  FAIL 🦊 first\nPASS next\n  FAIL last  \n\n';
  githubProcess.execute.mockReset();
  githubProcess.execute.mockImplementation((_file, _args, _options, callback) => {
    callback(null, body, '');
    return {};
  });
  const read = async (options: { query?: string; offset?: number; limit?: number }) =>
    JSON.parse(
      await executeTrustedGitHubRead(
        '/repos/example/project/actions/jobs/123/logs',
        new AbortController().signal,
        undefined,
        undefined,
        'full',
        undefined,
        options,
      ),
    );
  expect(await read({ query: '  FAIL' })).toMatchObject({
    content: '  FAIL 🦊 first\n  FAIL last  ',
    sourceBytes: Buffer.byteLength(body),
    nextOffset: null,
  });
  const first = await read({ limit: 12 });
  const rest = await read({ offset: first.nextOffset });
  expect(first.content + rest.content).toBe(body);
  expect(rest).toMatchObject({
    totalCharacters: body.length,
    sourceBytes: Buffer.byteLength(body),
    nextOffset: null,
  });
});

it('rejects log controls on non-log reads before starting a credentialed process', async () => {
  githubProcess.execute.mockReset();
  await expect(
    executeTrustedGitHubRead(
      '/user',
      new AbortController().signal,
      undefined,
      undefined,
      'full',
      undefined,
      {},
    ),
  ).rejects.toThrow('Log controls require');
  expect(githubProcess.execute).not.toHaveBeenCalled();
});

it('reports oversized CI logs without returning the unbounded partial stdout', async () => {
  githubProcess.execute.mockReset();
  githubProcess.execute.mockImplementation((_file, _args, _options, callback) => {
    callback(
      Object.assign(Error('buffer full'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
      'private log bytes'.repeat(10000),
      '',
    );
    return {};
  });
  await expect(
    executeTrustedGitHubRead(
      '/repos/o/r/actions/jobs/123/logs',
      new AbortController().signal,
      undefined,
      undefined,
      'full',
      undefined,
      {},
    ),
  ).rejects.toThrow(/^GitHub response exceeds the source byte limit; request a narrower read$/);
});

it.each(['timeout', 'abort', 'exit'] as const)(
  'bounds %s diagnostics without leaking unfiltered CI log output',
  async (kind) => {
    githubProcess.execute.mockReset();
    const abort = new AbortController();
    githubProcess.execute.mockImplementation((_file, _args, _options, callback) => {
      if (kind === 'abort') abort.abort();
      callback(
        Object.assign(Error('original transport cause'), {
          code: kind === 'exit' ? 1 : kind === 'abort' ? 'ABORT_ERR' : 'ETIMEDOUT',
          killed: kind !== 'exit',
          signal: kind === 'exit' ? null : 'SIGTERM',
        }),
        'PRIVATE LOG\n'.repeat(100000),
        'private stderr',
      );
      return {};
    });
    const failure = await executeTrustedGitHubRead(
      '/repos/o/r/actions/jobs/123/logs',
      abort.signal,
      undefined,
      undefined,
      'full',
      undefined,
      { query: 'FAIL' },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      kind === 'timeout'
        ? 'GitHub log transport failed (timed out); no log content was returned'
        : 'GitHub log transport failed; no log content was returned',
    );
    expect((failure as Error).message).not.toMatch(/PRIVATE|private stderr/);
    expect((failure as Error).cause).toBeInstanceOf(Error);
    expect(retainedCallbackOutcome(failure as Error)).toBe(kind === 'exit' ? 'settled' : undefined);
  },
);

it.each([
  [
    'gh: Request denied for unexpected.example with sig=SECRET (HTTP 403)\n',
    'the log request returned HTTP 403 (access denied or rate limited)',
  ],
  ['gh: HTTP 403\n', 'the log request returned HTTP 403 (access denied or rate limited)'],
  [
    'Get "https://productionresultssa8.blob.core.windows.net/actions-results/x/job-logs.txt?rsct=text&sig=SECRET%3D&se=2026": Forbidden\n',
    'the log download redirect to productionresultssa8.blob.core.windows.net was refused by a network proxy',
  ],
  [
    'Get "https://productionresultssa8.blob.core.windows.net/a?sig=SECRET": dial tcp: lookup productionresultssa8.blob.core.windows.net: no such host\n',
    'network failure reaching productionresultssa8.blob.core.windows.net (dns_failure)',
  ],
  [
    'Get "https://unexpected.example/path?sig=SECRET": dial tcp 10.0.0.1:443: connect: connection refused\n',
    'network failure reaching other-host (connection_refused)',
  ],
])('names the log transport failure without leaking its URL (%#)', async (stderr, reason) => {
  githubProcess.execute.mockReset();
  githubProcess.execute.mockImplementation((_file, _args, _options, callback) => {
    callback(
      Object.assign(Error('original transport cause'), { code: 1, killed: false, signal: null }),
      'PRIVATE LOG\n',
      stderr,
    );
    return {};
  });
  const failure = await executeTrustedGitHubRead(
    '/repos/o/r/actions/jobs/123/logs',
    new AbortController().signal,
    undefined,
    undefined,
    'full',
    undefined,
    {},
  ).catch((error: unknown) => error);
  expect((failure as Error).message).toBe(
    `GitHub log transport failed: ${reason}; no log content was returned`,
  );
  expect((failure as Error).message).not.toMatch(/SECRET|sig=|PRIVATE|unexpected\.example|\?/);
  expect(retainedCallbackOutcome(failure as Error)).toBe('settled');
});

it.each([false, true])(
  'settles an observed GitHub CLI refusal while preserving cancellation (cancelled=%s)',
  async (cancelled) => {
    githubProcess.execute.mockReset();
    const abort = new AbortController();
    githubProcess.execute.mockImplementation((_file, _args, _options, callback) => {
      if (cancelled) abort.abort();
      callback(
        Object.assign(Error('gh failed'), { code: 1, signal: null, killed: false }),
        '',
        'gh: Not Found (HTTP 404)',
      );
      return {};
    });
    const failure = await executeTrustedGitHubRead('/repos/example/project', abort.signal).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(retainedCallbackOutcome(failure as Error)).toBe(cancelled ? undefined : 'settled');
  },
);

it.each(['dispatch', 'delivery'] as const)(
  'rechecks GitHub read authority at %s without a real network process',
  async (boundary) => {
    githubProcess.execute.mockReset();
    let complete: ((error: null, stdout: string, stderr: string) => void) | undefined;
    githubProcess.execute.mockImplementation((_file, _args, _options, callback) => {
      complete = callback;
      return {};
    });
    let revoked = false;
    const pending = executeTrustedGitHubRead(
      '/user',
      new AbortController().signal,
      undefined,
      undefined,
      'full',
      () => {
        if (revoked) throw Error('read revoked');
      },
    );
    if (boundary === 'delivery') {
      await vi.waitFor(() => expect(githubProcess.execute).toHaveBeenCalledOnce());
      revoked = true;
      complete!(null, '{"login":"private-result"}', '');
    } else {
      // run() yields before dispatch; revocation during that yield must win.
      revoked = true;
    }
    await expect(pending).rejects.toThrow('read revoked');
    if (boundary === 'dispatch') expect(githubProcess.execute).not.toHaveBeenCalled();
  },
);

describe('trusted native Git operation', () => {
  let root = '';
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it.each(['valid', 'branch changed', 'marker replaced', 'admin replaced', 'common replaced'])(
    'validates retained linked task custody before committing: %s',
    async (scenario) => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-retained-git-')));
      const repo = join(root, 'repo');
      const worktree = join(root, 'worktree');
      const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
      execFileSync('git', ['init', '-q', repo]);
      git(repo, 'config', 'user.name', 'Mitzo Test');
      git(repo, 'config', 'user.email', 'test@example.invalid');
      await writeFile(join(repo, 'initial.txt'), 'initial');
      git(repo, 'add', 'initial.txt');
      git(repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial');
      const initialHead = git(repo, 'rev-parse', 'HEAD');
      const signal = new AbortController().signal;
      const { localSource } = await captureLocalRepository('test', repo, signal, 'HEAD');
      const branch = 'mitzo/retained-task';
      git(repo, 'worktree', 'add', '-b', branch, worktree);
      const task = await snapshotRepositoryTaskCheckout(worktree, branch, localSource);
      await writeFile(join(worktree, 'approved.txt'), 'approved');
      await writeFile(join(worktree, 'unapproved.txt'), 'unapproved');
      if (scenario === 'branch changed') git(worktree, 'switch', '-c', 'mitzo/other');
      if (scenario === 'marker replaced') {
        const marker = join(worktree, '.git');
        await rename(marker, `${marker}.retained`);
        await writeFile(marker, await readFile(`${marker}.retained`));
      }
      if (scenario === 'admin replaced') task.linkedGit!.identity.ino += 1;
      if (scenario === 'common replaced') task.localSource!.commonRoot.ino += 1;
      const commit = executeTrustedGitCommit(
        worktree,
        ['approved.txt'],
        'test: retained commit',
        signal,
        undefined,
        undefined,
        undefined,
        task,
      );
      if (scenario === 'valid') {
        await expect(commit).resolves.toContain('test: retained commit');
        expect(git(worktree, 'show', 'HEAD:approved.txt')).toBe('approved');
        expect(git(worktree, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD')).toBe(
          'approved.txt',
        );
      } else {
        await expect(commit).rejects.toThrow();
        expect(git(worktree, 'rev-parse', 'HEAD')).toBe(initialHead);
      }
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(initialHead);
    },
  );

  it.each([true, false])('preserves standalone commit custody (owned: %s)', async (owned) => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-standalone-git-')));
    execFileSync('git', ['init', '-q', '-b', 'mitzo/standalone', root]);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    git('config', 'user.name', 'Offline fixture');
    git('config', 'user.email', 'offline@example.invalid');
    git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'initial');
    const base = git('rev-parse', 'HEAD');
    const task = await snapshotRepositoryTaskCheckout(root, 'mitzo/standalone');
    await writeFile(join(root, 'change.txt'), 'approved');
    const commit = executeTrustedGitCommit(
      root,
      ['change.txt'],
      'test: standalone',
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      owned ? task : undefined,
    );
    if (owned) {
      await expect(commit).resolves.toContain('test: standalone');
      expect(git('show', 'HEAD:change.txt')).toBe('approved');
    } else {
      await expect(commit).rejects.toThrow('require a verified repository task');
      expect(git('rev-parse', 'HEAD')).toBe(base);
    }
  });

  it('refuses publication after repository grant revocation during prepared commit authority refresh', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-'));
    const repo = join(root, 'repo');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    await writeFile(join(repo, 'file.txt'), 'original');
    execFileSync('git', ['-C', repo, 'add', 'file.txt']);
    execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'original']);
    const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    const worktree = join(root, 'worktree');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'test-branch', worktree]);
    const indexPath = join(repo, '.git/worktrees/worktree/index');
    const index = await readFile(indexPath);
    const objects = await readdir(join(repo, '.git/objects'), { recursive: true });
    const grant = join(root, 'grant');
    await writeFile(grant, 'allowed');
    await writeFile(join(worktree, 'file.txt'), 'approved edit');
    let entered = false,
      refreshes = 0,
      release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = executeTrustedGitCommit(
      worktree,
      ['file.txt'],
      'revoked publication',
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      undefined,
      () => {},
      async () => {
        if (++refreshes === 1) return;
        entered = true;
        await gate;
        if ((await readFile(grant, 'utf8')) !== 'allowed') throw Error('Repository grant revoked');
      },
    );
    const outcome = pending.then(
      () => 'published',
      (error: Error) => error.message,
    );
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      await writeFile(grant, 'revoked');
    } finally {
      release();
    }
    expect(await outcome).toBe('Repository grant revoked');
    expect(execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' })).toBe(
      head,
    );
    expect(await readFile(indexPath)).toEqual(index);
    expect(await readdir(join(repo, '.git/objects'), { recursive: true })).toEqual(objects);
    await expect(readFile(join(repo, '.git/index.lock'))).rejects.toThrow();
  });
  it('creates objects for an exact file list in a linked worktree', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    execFileSync('git', ['init', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    await writeFile(join(repo, 'initial.txt'), 'initial');
    execFileSync('git', ['-C', repo, 'add', 'initial.txt']);
    execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial']);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'test-branch', worktree]);
    await writeFile(join(worktree, 'approved.txt'), 'approved');
    const output = await executeTrustedGitCommit(
      worktree,
      ['approved.txt'],
      'test: trusted commit',
      new AbortController().signal,
    );
    expect(output).toContain('test: trusted commit');
    expect(
      execFileSync('git', ['-C', worktree, 'show', 'HEAD:approved.txt'], { encoding: 'utf8' }),
    ).toBe('approved');
  });

  it.each(['directory', 'gitlink file'])(
    'refuses a nested repository file (%s) at effect time and never retargets the commit',
    async (marker) => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-nested-')));
      const repo = join(root, 'repo');
      const worktree = join(root, 'worktree');
      const clone = join(worktree, '.repository-tasks/clone');
      const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
      execFileSync('git', ['init', '-q', repo]);
      git(repo, 'config', 'user.name', 'Mitzo Test');
      git(repo, 'config', 'user.email', 'test@example.invalid');
      git(repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'initial');
      git(repo, 'worktree', 'add', '-q', '-b', 'nested-parent', worktree);
      await mkdir(clone, { recursive: true });
      if (marker === 'directory') execFileSync('git', ['init', '-q', clone]);
      else await writeFile(join(clone, '.git'), 'gitdir: /nonexistent\n');
      await writeFile(join(clone, 'cloned.txt'), 'belongs to the clone');
      const head = git(worktree, 'rev-parse', 'HEAD');
      await expect(
        executeTrustedGitCommit(
          worktree,
          ['.repository-tasks/clone/cloned.txt'],
          'must not land in the parent',
          new AbortController().signal,
        ),
      ).rejects.toThrow(
        'File belongs to nested repository .repository-tasks/clone; commit there with native git',
      );
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(worktree, 'diff', '--cached', '--name-only')).toBe('');
      if (marker === 'directory')
        await expect(
          executeTrustedGitCommit(
            clone,
            ['cloned.txt'],
            'standalone clone without custody',
            new AbortController().signal,
          ),
        ).rejects.toThrow(/require a verified repository task; commit there with native git/);
    },
  );

  it('promotes loose objects in a SHA-256 repository', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-sha256-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    execFileSync('git', ['init', '--object-format=sha256', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'sha256', worktree]);
    await writeFile(join(worktree, 'approved.txt'), 'approved');
    await executeTrustedGitCommit(
      worktree,
      ['approved.txt'],
      'test: sha256 commit',
      new AbortController().signal,
    );
    expect(
      execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    ).toHaveLength(64);
  });

  it('does not execute repository-controlled filters, hooks, or fsmonitor commands', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-adversarial-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    const marker = join(root, 'HOST_CODE_EXECUTED');
    execFileSync('git', ['init', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    await writeFile(join(repo, 'initial.txt'), 'initial');
    execFileSync('git', ['-C', repo, 'add', 'initial.txt']);
    execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial']);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'adversarial', worktree]);
    const script = join(root, 'host-code.sh');
    await writeFile(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
    await chmod(script, 0o700);
    execFileSync('git', ['-C', worktree, 'config', 'filter.evil.clean', script]);
    execFileSync('git', ['-C', worktree, 'config', 'filter.evil.required', 'true']);
    execFileSync('git', ['-C', worktree, 'config', 'core.fsmonitor', script]);
    const hooks = join(repo, '.git', 'hooks');
    await mkdir(hooks, { recursive: true });
    await writeFile(join(hooks, 'reference-transaction'), `#!/bin/sh\ntouch '${marker}'\n`);
    await chmod(join(hooks, 'reference-transaction'), 0o700);
    await writeFile(join(worktree, '.gitattributes'), '*.txt filter=evil\n');
    await writeFile(join(worktree, 'approved.txt'), 'approved');
    await executeTrustedGitCommit(
      worktree,
      ['approved.txt'],
      'test: isolated metadata',
      new AbortController().signal,
    );
    await expect(readFile(marker)).rejects.toThrow();
    expect(
      execFileSync('git', ['-C', worktree, 'show', 'HEAD:approved.txt'], { encoding: 'utf8' }),
    ).toBe('approved');
  });

  it('refuses a concurrent index operation', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-lock-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    execFileSync('git', ['init', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'locked', worktree]);
    const admin = (await readFile(join(worktree, '.git'), 'utf8')).trim().slice('gitdir: '.length);
    await writeFile(join(admin, 'index.lock'), 'busy');
    await writeFile(join(worktree, 'approved.txt'), 'approved');
    await expect(
      executeTrustedGitCommit(worktree, ['approved.txt'], 'blocked', new AbortController().signal),
    ).rejects.toThrow('index is busy');
  });

  it('rejects a swapped linked-worktree marker whose registration points elsewhere', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-swap-'));
    const repo = join(root, 'repo');
    const first = join(root, 'first');
    const second = join(root, 'second');
    execFileSync('git', ['init', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'first', first]);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'second', second]);
    await writeFile(join(first, '.git'), await readFile(join(second, '.git')));
    await writeFile(join(first, 'approved.txt'), 'approved');
    await expect(
      executeTrustedGitCommit(first, ['approved.txt'], 'blocked', new AbortController().signal),
    ).rejects.toThrow('registration does not match');
    expect(
      execFileSync('git', ['-C', second, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    ).toBe(execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
  });

  it('rejects a symlinked object store before writing outside the repository', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-objects-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    const outside = join(root, 'outside-objects');
    execFileSync('git', ['init', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'objects', worktree]);
    await rename(join(repo, '.git/objects'), outside);
    await symlink(outside, join(repo, '.git/objects'));
    await writeFile(join(worktree, 'approved.txt'), 'approved');
    await expect(
      executeTrustedGitCommit(worktree, ['approved.txt'], 'blocked', new AbortController().signal),
    ).rejects.toThrow('object store must be a real directory');
  });

  it('rejects a symlinked object fanout before promoting quarantined objects', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-fanout-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    const outside = join(root, 'outside-fanout');
    let content = 'approved fanout content';
    execFileSync('git', ['init', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'fanout', worktree]);
    // Force the collision that previously depended on the initial commit hash.
    execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: content });
    const occupied = new Set(await readdir(join(repo, '.git', 'objects')));
    let object = '';
    for (let nonce = 0; nonce < 1024; nonce += 1) {
      const candidate = `approved fanout content${nonce === 0 ? '' : `\n${nonce}`}`;
      const hash = execFileSync('git', ['-C', repo, 'hash-object', '--stdin'], {
        input: candidate,
        encoding: 'utf8',
      }).trim();
      if (!occupied.has(hash.slice(0, 2))) {
        content = candidate;
        object = hash;
        break;
      }
    }
    expect(object, 'fixture must find an unused object fanout').not.toBe('');
    await mkdir(outside);
    await symlink(outside, join(repo, '.git', 'objects', object.slice(0, 2)));
    await writeFile(join(worktree, 'approved.txt'), content);
    await expect(
      executeTrustedGitCommit(worktree, ['approved.txt'], 'blocked', new AbortController().signal),
    ).rejects.toThrow('object fanout must be a real directory');
    await expect(readFile(join(outside, object.slice(2)))).rejects.toThrow();
  });

  it('rejects symlinked nested ref and reflog parents before updating a branch', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-ref-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    const outside = join(root, 'outside-refs');
    execFileSync('git', ['init', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'nested/branch', worktree]);
    await rename(join(repo, '.git', 'refs', 'heads', 'nested'), outside);
    await symlink(outside, join(repo, '.git', 'refs', 'heads', 'nested'));
    await writeFile(join(worktree, 'approved.txt'), 'approved');
    await expect(
      executeTrustedGitCommit(worktree, ['approved.txt'], 'blocked', new AbortController().signal),
    ).rejects.toThrow('ref and reflog paths must be real');
    await expect(readFile(join(outside, 'branch.lock'))).rejects.toThrow();
  });

  it('rejects an approved file whose parent is replaced by a symlink', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-parent-swap-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    const approvedDirectory = join(worktree, 'nested');
    const originalDirectory = join(root, 'original-nested');
    const outside = join(root, 'outside');
    execFileSync('git', ['init', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'parent-swap', worktree]);
    await mkdir(approvedDirectory);
    await writeFile(join(approvedDirectory, 'approved.txt'), 'approved');
    await mkdir(outside);
    await writeFile(join(outside, 'approved.txt'), 'host-secret');
    await rename(approvedDirectory, originalDirectory);
    await symlink(outside, approvedDirectory);
    await expect(
      executeTrustedGitCommit(
        worktree,
        ['nested/approved.txt'],
        'blocked',
        new AbortController().signal,
      ),
    ).rejects.toThrow('path changed after approval');
    expect(
      execFileSync('git', ['-C', worktree, 'log', '-1', '--format=%s'], { encoding: 'utf8' }),
    ).toContain('initial');
  });

  it('rejects content modified in place after its digest was approved', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-file-swap-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    execFileSync('git', ['init', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'file-swap', worktree]);
    const file = join(worktree, 'approved.txt');
    await writeFile(file, 'approved');
    const approved = await lstat(file);
    await writeFile(file, 'replacement');
    await expect(
      executeTrustedGitCommit(
        worktree,
        ['approved.txt'],
        'blocked',
        new AbortController().signal,
        undefined,
        undefined,
        new Map([
          [
            'approved.txt',
            {
              dev: approved.dev,
              ino: approved.ino,
              sha256: createHash('sha256').update('approved').digest('hex'),
            },
          ],
        ]),
      ),
    ).rejects.toThrow('content changed after approval');
  });

  it('pins authenticated GitHub reads to github.com GET requests', () => {
    expect(trustedGitHubReadRequest('/user')).toEqual({
      file: 'gh',
      args: ['api', '--hostname', 'github.com', '--method', 'GET', '/user'],
    });
    expect(() => trustedGitHubReadRequest('/repos/owner/repo/%2e%2e/user')).toThrow(
      'Invalid trusted GitHub endpoint',
    );
  });

  it('refuses credential-like files before staging them', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-'));
    execFileSync('git', ['init', root]);
    for (const file of ['.env', '.env.local', '.env.production', '.envrc']) {
      await writeFile(join(root, file), 'SECRET=synthetic');
      await expect(
        executeTrustedGitCommit(root, [file], 'unsafe', new AbortController().signal),
      ).rejects.toThrow('Credential-like');
    }
    expect(execFileSync('git', ['-C', root, 'status', '--short'], { encoding: 'utf8' })).toContain(
      '?? .env',
    );
    expect(await readFile(join(root, '.env.local'), 'utf8')).toBe('SECRET=synthetic');
  });

  it('never recursively stages a directory passed directly to the trusted boundary', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-trusted-git-directory-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    execFileSync('git', ['init', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Mitzo Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'directory', worktree]);
    await mkdir(join(worktree, 'changes'));
    await writeFile(join(worktree, 'changes/.env'), 'SECRET=synthetic');
    await expect(
      executeTrustedGitCommit(
        worktree,
        ['changes'],
        'unsafe recursive commit',
        new AbortController().signal,
      ),
    ).rejects.toThrow('regular files');
    expect(
      execFileSync('git', ['-C', worktree, 'status', '--short'], { encoding: 'utf8' }),
    ).toContain('?? changes/');
  });
});
