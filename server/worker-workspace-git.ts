import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { gitConfigReview, safeGitArgs, safeGitEnv } from './git-workspace-retirement.js';

const run = promisify(execFile);

/**
 * The git state of a transferred workspace, recorded into the successor's
 * handover (docs/features/worker-rotation.md, "Workspace transfer", step 2).
 * Paths and stash subjects are agent-written data: the handover quotes them.
 */
export interface WorkerGitState {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  /** Tracked files with staged or unstaged changes (including conflicts). */
  dirty: number;
  dirtyPaths: string[];
  untracked: number;
  untrackedPaths: string[];
  stashes: number;
  stashEntries: string[];
}

/** How many paths and stash entries the handover names. */
const SHOWN = 5;
const TIMEOUT_MS = 15_000;

/** A tree whose git state is not read: its config could run a program. */
export class WorkerGitStateError extends Error {
  constructor(
    readonly code: 'git_config_not_allowlisted' | 'submodules_unsupported',
    message: string,
  ) {
    super(message);
    this.name = 'WorkerGitStateError';
  }
}

/**
 * Read-only: `git status --porcelain=v2 --branch` and `git stash list`, with
 * optional locks off so not even the index is refreshed. Nothing is cleaned,
 * reset, checked out or stashed. The checkout is agent-written, so this runs
 * Git as task retirement does: only for a repository whose local config is
 * allowlisted (no filters, textconv, includes or helpers that `git status`
 * could execute), with hooks and fsmonitor off, no system config, and
 * discovery confined to the directory. Throws when the tree cannot be read.
 */
export async function readWorkerGitState(directory: string): Promise<WorkerGitState> {
  const review = await gitConfigReview(directory);
  if (review.unsafe.length)
    throw new WorkerGitStateError(
      'git_config_not_allowlisted',
      `Repository config keys require review: ${review.unsafe.slice(0, 5).join(', ')}`,
    );
  if (review.submodules)
    throw new WorkerGitStateError(
      'submodules_unsupported',
      'Repositories with submodules are not read',
    );
  const env = safeGitEnv({ GIT_CEILING_DIRECTORIES: dirname(directory), LC_ALL: 'C' });
  const git = async (...args: string[]) =>
    (
      await run('git', ['-C', directory, ...safeGitArgs, ...args], {
        env,
        timeout: TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
      })
    ).stdout;
  const status = (await git('status', '--porcelain=v2', '--branch', '-z')).split('\0');
  const state: WorkerGitState = {
    branch: null,
    head: null,
    upstream: null,
    ahead: null,
    behind: null,
    dirty: 0,
    dirtyPaths: [],
    untracked: 0,
    untrackedPaths: [],
    stashes: 0,
    stashEntries: [],
  };
  const note = (paths: string[], path: string) => {
    if (paths.length < SHOWN) paths.push(path);
  };
  for (let i = 0; i < status.length; i++) {
    const entry = status[i]!;
    if (entry.startsWith('# branch.oid ')) {
      const oid = entry.slice('# branch.oid '.length);
      state.head = oid === '(initial)' ? null : oid;
    } else if (entry.startsWith('# branch.head ')) {
      const head = entry.slice('# branch.head '.length);
      state.branch = head === '(detached)' ? null : head;
    } else if (entry.startsWith('# branch.upstream ')) {
      state.upstream = entry.slice('# branch.upstream '.length);
    } else if (entry.startsWith('# branch.ab ')) {
      const match = /^\+(\d+) -(\d+)$/.exec(entry.slice('# branch.ab '.length));
      if (match) {
        state.ahead = Number(match[1]);
        state.behind = Number(match[2]);
      }
    } else if (entry.startsWith('1 ') || entry.startsWith('2 ') || entry.startsWith('u ')) {
      // Ordinary (8 fields), renamed (9, then the original path) and unmerged (10).
      const fields = entry[0] === '1' ? 8 : entry[0] === '2' ? 9 : 10;
      state.dirty++;
      note(state.dirtyPaths, entry.split(' ').slice(fields).join(' '));
      if (entry[0] === '2') i++;
    } else if (entry.startsWith('? ')) {
      state.untracked++;
      note(state.untrackedPaths, entry.slice(2));
    }
  }
  const stashes = (await git('stash', 'list', '--format=%gd: %gs'))
    .split('\n')
    .filter((line) => line.length > 0);
  state.stashes = stashes.length;
  state.stashEntries = stashes.slice(0, SHOWN);
  return state;
}
