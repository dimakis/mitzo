import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('child_process', () => ({ execFileSync: vi.fn(), execFile: vi.fn() }));
const logged = vi.hoisted(() => ({ warn: [] as unknown[][] }));
vi.mock('../logger.js', () => ({
  createLogger: () => ({
    warn: (...args: unknown[]) => logged.warn.push(args),
    info: () => {},
    error: () => {},
    debug: () => {},
  }),
}));

import { execFile, execFileSync } from 'child_process';
import {
  clientBuildStatus,
  getLocalCommit,
  getRemoteCommit,
  isUpdateAvailable,
} from '../git-version.js';

const mockExec = vi.mocked(execFile);
const mockSync = vi.mocked(execFileSync);
function result(stdout: string) {
  mockExec.mockImplementationOnce((...args: unknown[]) => {
    (args.at(-1) as (err: Error | null, stdout: string, stderr: string) => void)(null, stdout, '');
    return {} as ReturnType<typeof execFile>;
  });
}
function failure() {
  mockExec.mockImplementationOnce((...args: unknown[]) => {
    (args.at(-1) as (err: Error) => void)(new Error('git failed'));
    return {} as ReturnType<typeof execFile>;
  });
}
beforeEach(() => vi.resetAllMocks());

describe('getLocalCommit', () => {
  it('reads the startup commit', () => {
    mockSync.mockReturnValueOnce(Buffer.from('abc1234\n'));
    expect(getLocalCommit()).toBe('abc1234');
  });
  it('returns null on error', () => {
    mockSync.mockImplementationOnce(() => {
      throw new Error('not a git repo');
    });
    expect(getLocalCommit()).toBeNull();
  });
});

describe('getRemoteCommit', () => {
  it('fetches and reads the remote commit without synchronous subprocesses', async () => {
    result('');
    result('def5678\n');
    expect(await getRemoteCommit()).toBe('def5678');
    expect(mockSync).not.toHaveBeenCalled();
    expect(mockExec).toHaveBeenNthCalledWith(
      1,
      'git',
      ['fetch', 'origin', 'main', '--quiet'],
      expect.objectContaining({ timeout: 5000 }),
      expect.any(Function),
    );
  });
  it('returns null if fetch fails', async () => {
    failure();
    expect(await getRemoteCommit()).toBeNull();
    expect(mockExec).toHaveBeenCalledTimes(1);
  });
});

describe('isUpdateAvailable', () => {
  it('compares commits asynchronously', async () => {
    result('abc1234\n');
    result('');
    result('def5678\n');
    expect(await isUpdateAvailable()).toBe(true);
    expect(mockSync).not.toHaveBeenCalled();
  });
  it('returns false for matching commits', async () => {
    result('abc1234\n');
    result('');
    result('abc1234\n');
    expect(await isUpdateAvailable()).toBe(false);
  });
  it('returns false when local lookup fails', async () => {
    failure();
    expect(await isUpdateAvailable()).toBe(false);
  });
  it('shares a pending check while allowing unrelated event-loop work', async () => {
    let finish!: (err: Error | null, stdout: string, stderr: string) => void;
    mockExec.mockImplementationOnce((...args: unknown[]) => {
      finish = args.at(-1) as typeof finish;
      return {} as ReturnType<typeof execFile>;
    });
    const first = isUpdateAvailable();
    const second = isUpdateAvailable();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockSync).not.toHaveBeenCalled();
    expect(mockExec).toHaveBeenCalledTimes(1);
    result('');
    result('def5678\n');
    finish(null, 'abc1234\n', '');
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(mockExec).toHaveBeenCalledTimes(3);
    result('abc1234\n');
    result('');
    result('abc1234\n');
    expect(await isUpdateAvailable()).toBe(false);
  });
});

describe('clientBuildStatus', () => {
  const release = '7b1b01f2a1c3d4e5f60718293a4b5c6d7e8f9012';
  it('calls an ancestor of the release behind when app sources changed since', async () => {
    const run = vi.fn(async (args: string[]) =>
      args[0] === 'diff' ? 'M\tfrontend/src/App.tsx' : '',
    );
    expect(await clientBuildStatus('6c34e38e', release, run)).toBe('behind');
    expect(run).toHaveBeenCalledWith(['merge-base', '--is-ancestor', '6c34e38e', release]);
  });
  it('treats the release itself (full or short) as current without Git', async () => {
    const run = vi.fn(async () => '');
    expect(await clientBuildStatus(release, release, run)).toBe('current');
    expect(await clientBuildStatus('7b1b01f2', release, run)).toBe('current');
    expect(run).not.toHaveBeenCalled();
  });
  const exit = (code: number | string, signal?: string) =>
    Object.assign(new Error(`git failed: ${code}`), { code, signal });
  it('is unknown, and stays cached, when Git answers that it cannot place the build', async () => {
    logged.warn = [];
    const run = vi.fn(async (args: string[]) => {
      throw exit(args[2] === 'aaaaaaaa' ? 1 : 128);
    });
    expect(await clientBuildStatus('aaaaaaaa', release, run)).toBe('unknown');
    expect(await clientBuildStatus('aaaaaaaa', release, run)).toBe('unknown');
    expect(await clientBuildStatus('bbbbbbbb', release, run)).toBe('unknown');
    expect(await clientBuildStatus('unknown', release, run)).toBe('unknown');
    expect(await clientBuildStatus('--help', release, run)).toBe('unknown');
    expect(await clientBuildStatus('6c34e38e', null, run)).toBe('unknown');
    expect(run).toHaveBeenCalledTimes(2);
    expect(logged.warn).toEqual([]);
  });
  it('reports a Git failure that is not an answer and retries it on the next read', async () => {
    logged.warn = [];
    const run = vi
      .fn<(args: string[]) => Promise<string>>()
      .mockRejectedValueOnce(exit(null as unknown as number, 'SIGTERM'))
      .mockRejectedValueOnce(exit('ENOENT'))
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('M\tfrontend/src/App.tsx');
    expect(await clientBuildStatus('cccccccc', release, run)).toBe('unknown');
    expect(await clientBuildStatus('cccccccc', release, run)).toBe('unknown');
    expect(await clientBuildStatus('cccccccc', release, run)).toBe('behind');
    expect(run).toHaveBeenCalledTimes(4);
    expect(logged.warn).toHaveLength(2);
    expect(logged.warn[0][1]).toMatchObject({
      code: 'client_build_status_git_failed',
      stage: 'merge_base_is_ancestor',
      clientBuild: 'cccccccc',
      serverBuild: release,
      signal: 'SIGTERM',
    });
    expect(logged.warn[1][1]).toMatchObject({ errorCode: 'ENOENT' });
  });
  it('reports a failure while comparing and retries it, whatever Git exits with', async () => {
    logged.warn = [];
    // After the ancestor answer, exit 1 or 128 is a failed read, not an answer.
    let failing: string | null = 'diff';
    const run = vi.fn(async (args: string[]) => {
      if (args[0] === failing) throw exit(128);
      if (args[0] === 'diff') return 'M\tpackage-lock.json';
      return args[0] === 'show' ? '{"packages":{"frontend":{}}}' : '';
    });
    for (const next of ['diff', 'show']) {
      failing = next;
      expect(await clientBuildStatus('dddddddd', release, run)).toBe('unknown');
    }
    failing = null;
    expect(await clientBuildStatus('dddddddd', release, run)).toBe('current');
    expect(logged.warn.map(([, fields]) => fields)).toMatchObject([
      { stage: 'app_changes', exitCode: 128 },
      { stage: 'app_changes', exitCode: 128 },
    ]);
  });
  it.each([
    ['eeeeeee1', 'M', 'not a lockfile', 'Lockfile is not readable JSON'],
    ['eeeeeee2', 'M', '{"packages":{}}', 'Lockfile has no frontend workspace'],
    ['eeeeeee3', 'A', '', 'Lockfile is missing at one commit'],
  ])(
    'reports once and stays unknown for a lockfile it can never compare (%s)',
    async (client, change, lockfile, reason) => {
      logged.warn = [];
      const run = vi.fn(async (args: string[]) => {
        if (args[0] === 'diff') return `${change}\tpackage-lock.json`;
        return args[0] === 'show' ? lockfile : '';
      });
      expect(await clientBuildStatus(client, release, run)).toBe('unknown');
      const calls = run.mock.calls.length;
      expect(await clientBuildStatus(client, release, run)).toBe('unknown');
      expect(run).toHaveBeenCalledTimes(calls);
      expect(logged.warn.map(([, fields]) => fields)).toEqual([
        {
          code: 'client_build_status_lockfile_unusable',
          stage: 'app_changes',
          reason,
          clientBuild: client,
          serverBuild: release,
        },
      ]);
    },
  );
  it('asks Git once per build and release', async () => {
    const run = vi.fn(async () => '');
    expect(await clientBuildStatus('5a5a5a5a', release, run)).toBe('current');
    expect(await clientBuildStatus('5a5a5a5a', release, run)).toBe('current');
    expect(run).toHaveBeenCalledTimes(2);
  });
});
