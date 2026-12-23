import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertRetentionOwnerIdle,
  classifyRetentionOwner,
  collectRetentionTargets,
  type RetentionOwnerFacts,
} from '../disk-retention-targets.js';
import type { WorkspaceLifecycleClaim } from '../workspace-lifecycle.js';

const claim = (overrides: Partial<WorkspaceLifecycleClaim> = {}): WorkspaceLifecycleClaim => ({
  id: 'claim',
  directory: '/root/w',
  state: 'resumable',
  ownership: 'unknown',
  activeCommands: 0,
  queuedCommands: 0,
  resumeReferences: ['chat'],
  leaseState: 'unknown',
  ...overrides,
});
const facts = (overrides: Partial<RetentionOwnerFacts> = {}): RetentionOwnerFacts => ({
  isRunning: () => false,
  session: () => ({ isActive: false, executionPhase: 'TERMINAL', closedBy: null, isHidden: false }),
  hasUncertainCommand: () => false,
  liveDirectories: () => new Set(),
  ...overrides,
});

describe('retention owner classification', () => {
  it('treats running, active or non-terminal chats as live or uncertain', () => {
    expect(
      classifyRetentionOwner(claim(), '/root/w', facts({ isRunning: () => true })),
    ).toMatchObject({ owner: 'live', ownerReason: 'session-running' });
    expect(classifyRetentionOwner(claim({ activeCommands: 1 }), '/root/w', facts())).toMatchObject({
      owner: 'live',
      ownerReason: 'active-work',
    });
    expect(classifyRetentionOwner(claim({ state: 'uncertain' }), '/root/w', facts())).toMatchObject(
      { owner: 'uncertain', ownerReason: 'operation-uncertain' },
    );
    expect(
      classifyRetentionOwner(claim(), '/root/w', facts({ hasUncertainCommand: () => true })),
    ).toMatchObject({ owner: 'uncertain', ownerReason: 'command-uncertain' });
    expect(
      classifyRetentionOwner(
        claim(),
        '/root/w',
        facts({
          session: () => ({
            isActive: false,
            executionPhase: 'RUNNING',
            closedBy: null,
            isHidden: false,
          }),
        }),
      ),
    ).toMatchObject({ owner: 'uncertain', ownerReason: 'execution-not-terminal' });
    expect(
      classifyRetentionOwner(claim({ ownership: 'external' }), '/root/w', facts()),
    ).toMatchObject({ owner: 'uncertain', ownerReason: 'external-owner' });
    expect(
      classifyRetentionOwner(
        undefined,
        '/root/w',
        facts({ liveDirectories: () => new Set(['/root/w']) }),
      ),
    ).toMatchObject({ owner: 'live', ownerReason: 'session-running' });
  });

  it('marks stopped chats closed only when every referencing chat is closed or removed', () => {
    expect(classifyRetentionOwner(claim(), '/root/w', facts())).toMatchObject({
      owner: 'stopped',
      closed: false,
    });
    expect(
      classifyRetentionOwner(
        claim(),
        '/root/w',
        facts({
          session: () => ({
            isActive: false,
            executionPhase: 'TERMINAL',
            closedBy: 'user',
            isHidden: false,
          }),
        }),
      ),
    ).toMatchObject({ owner: 'stopped', closed: true });
    expect(classifyRetentionOwner(undefined, '/root/w', facts())).toMatchObject({
      owner: 'unowned',
      closed: true,
    });
  });

  it('protects a workspace from live paths inside it, not from a live session at an ancestor such as the repository root', () => {
    const repoRoot = '/repo';
    const workspace = '/repo/.claude/worktrees/w1';
    const atRoot = facts({ liveDirectories: () => new Set([repoRoot]) });
    // A chat whose cwd is the repository root does not own every workspace below it.
    expect(classifyRetentionOwner(undefined, workspace, atRoot)).toMatchObject({
      owner: 'unowned',
    });
    expect(
      classifyRetentionOwner(claim({ directory: workspace }), workspace, atRoot),
    ).toMatchObject({ owner: 'stopped' });
    expect(() => assertRetentionOwnerIdle({ directory: workspace }, atRoot)).not.toThrow();
    // The workspace itself or anything inside it still counts as live.
    for (const live of [workspace, `${workspace}/nested/checkout`])
      expect(
        classifyRetentionOwner(
          undefined,
          workspace,
          facts({ liveDirectories: () => new Set([live]) }),
        ),
      ).toMatchObject({ owner: 'live', ownerReason: 'session-running' });
    expect(() =>
      assertRetentionOwnerIdle(
        { directory: workspace },
        facts({ liveDirectories: () => new Set([`${workspace}/nested`]) }),
      ),
    ).toThrow(expect.objectContaining({ code: 'owner_live' }));
    // The workspace's own chat is still checked through its claim.
    expect(
      classifyRetentionOwner(claim({ directory: workspace }), workspace, {
        ...atRoot,
        isRunning: (id) => id === 'chat',
      }),
    ).toMatchObject({ owner: 'live', ownerReason: 'session-running' });
  });

  it('refuses an effect when the owner became live after collection', () => {
    expect(() =>
      assertRetentionOwnerIdle(
        { directory: '/root/w', sessionIds: ['chat'] },
        facts({ isRunning: () => true }),
      ),
    ).toThrow(expect.objectContaining({ code: 'owner_live' }));
    expect(() =>
      assertRetentionOwnerIdle({ directory: '/root/w', sessionIds: ['chat'] }, facts()),
    ).not.toThrow();
    // A whole turn ran and ended in between.
    const used = facts({ session: () => ({ ...facts().session('chat')!, lastSpeakerAt: 200 }) });
    const target = { directory: '/root/w', sessionIds: ['chat'] };
    expect(() => assertRetentionOwnerIdle({ ...target, lastUsedAt: 100 }, used)).toThrow(
      expect.objectContaining({ code: 'owner_used' }),
    );
    expect(() => assertRetentionOwnerIdle({ ...target, lastUsedAt: 200 }, used)).not.toThrow();
  });
});

describe('retention target collection', () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('enumerates root directories, skips symlinks, retired and protected claims, and routes owned retirement', async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-retention-targets-')));
    const worktrees = join(root, 'worktrees');
    const ordinary = join(root, 'ordinary');
    for (const dir of ['a', 'b', 'c']) await mkdir(join(worktrees, dir), { recursive: true });
    await mkdir(join(ordinary, 'o'), { recursive: true });
    await mkdir(join(ordinary, 'chat'));
    const assertStopped = () => {};
    await symlink(join(worktrees, 'a'), join(worktrees, 'link'));
    const owned = async () => {};
    const targets = await collectRetentionTargets({
      roots: [
        { path: worktrees, bucket: 'worktrees', retirement: 'direct' },
        { path: ordinary, bucket: 'ordinary-tasks', retirement: 'none' },
      ],
      claims: [
        claim({ id: 'task', directory: join(worktrees, 'a'), ownership: 'owned' }),
        claim({ id: 'gone', directory: join(worktrees, 'b'), state: 'retired' }),
        claim({ id: 'ordinary', directory: join(ordinary, 'chat'), ownership: 'owned' }),
      ],
      facts: facts({ session: () => ({ ...facts().session('chat')!, lastSpeakerAt: 100 }) }),
      ownedRetirement: (found) => (found.id === 'task' ? owned : undefined),
      contentsRetirement: (found) => (found.id === 'ordinary' ? assertStopped : undefined),
    });
    const byDir = Object.fromEntries(targets.map((target) => [target.directory, target]));
    expect(Object.keys(byDir).sort()).toEqual(
      [
        join(worktrees, 'a'),
        join(worktrees, 'c'),
        join(ordinary, 'o'),
        join(ordinary, 'chat'),
      ].sort(),
    );
    expect(byDir[join(worktrees, 'a')]).toMatchObject({ retirement: 'owned', retire: owned });
    expect(byDir[join(worktrees, 'c')]).toMatchObject({ retirement: 'direct', owner: 'unowned' });
    expect(byDir[join(ordinary, 'o')]).toMatchObject({ retirement: 'none' });
    expect(byDir[join(ordinary, 'chat')]).toMatchObject({
      retirement: 'contents',
      assertStopped,
      lastUsedAt: 100,
    });
  });

  it('applies owners and live sessions found inside a workspace directory', async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-retention-targets-')));
    const tasks = join(root, 'repository-tasks');
    for (const dir of ['repo-1/mgmt', 'repo-2/mgmt'])
      await mkdir(join(tasks, dir), { recursive: true });
    const owned = async () => {};
    const targets = await collectRetentionTargets({
      roots: [{ path: tasks, bucket: 'repository-tasks', retirement: 'direct' }],
      claims: [
        claim({ id: 'task-1', directory: join(tasks, 'repo-1', 'mgmt'), ownership: 'owned' }),
        claim({ id: 'task-2', directory: join(tasks, 'repo-2', 'mgmt'), ownership: 'owned' }),
      ],
      facts: facts({ liveDirectories: () => new Set([join(tasks, 'repo-2', 'mgmt')]) }),
      ownedRetirement: (found) => (found.id === 'task-1' ? owned : undefined),
    });
    const byDir = Object.fromEntries(targets.map((target) => [target.directory, target]));
    expect(byDir[join(tasks, 'repo-1')]).toMatchObject({
      owner: 'stopped',
      retirement: 'owned',
      retire: owned,
      inspectDirectory: join(tasks, 'repo-1', 'mgmt'),
      sessionIds: ['chat'],
    });
    expect(byDir[join(tasks, 'repo-2')]).toMatchObject({
      owner: 'live',
      ownerReason: 'session-running',
    });
    expect(() =>
      assertRetentionOwnerIdle(
        { directory: join(tasks, 'repo-2'), sessionIds: [] },
        facts({ liveDirectories: () => new Set([join(tasks, 'repo-2', 'mgmt')]) }),
      ),
    ).toThrow(expect.objectContaining({ code: 'owner_live' }));
  });

  it('uses a fallback owner and treats unclaimed directories as uncertain when the inventory is truncated', async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-retention-targets-')));
    const worktrees = join(root, 'worktrees');
    for (const dir of ['session-1', 'orphan'])
      await mkdir(join(worktrees, dir), { recursive: true });
    const targets = await collectRetentionTargets({
      roots: [{ path: worktrees, bucket: 'worktrees', retirement: 'direct' }],
      claims: [],
      claimsTruncated: true,
      fallbackClaim: (directory) =>
        directory.endsWith('session-1')
          ? claim({ id: 'session-1', directory, resumeReferences: ['session-1'] })
          : undefined,
      facts: facts({ isRunning: (id) => id === 'session-1' }),
      ownedRetirement: () => undefined,
    });
    const byDir = Object.fromEntries(targets.map((target) => [target.directory, target]));
    expect(byDir[join(worktrees, 'session-1')]).toMatchObject({ owner: 'live' });
    expect(byDir[join(worktrees, 'orphan')]).toMatchObject({
      owner: 'uncertain',
      ownerReason: 'inventory-truncated',
    });
  });
});
