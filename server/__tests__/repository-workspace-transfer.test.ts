import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AccountBindingSchema, type AccountBinding } from '@mitzo/protocol';
import { RepositoryWorkspaces } from '../repository-workspaces.js';
import { WorkspaceTransferError, WorkspaceTransferredError } from '../workspace-transfer.js';

// Disposable Git/SQLite fixtures only: the custody moves of a worker rotation
// (docs/features/worker-rotation.md, "Workspace transfer"). No model call.
const roots: string[] = [];
const services = new Set<RepositoryWorkspaces>();
afterEach(async () => {
  for (const service of services) service.close();
  services.clear();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const binding = {
  accountId: 'offline-account',
  accountLabel: 'Offline',
  provider: 'anthropic-vertex' as const,
  model: 'fixture-model',
  profileRevision: 'profile-1',
};
const runtimeBinding = {
  version: 2 as const,
  account: {
    accountId: binding.accountId,
    provider: binding.provider,
    profileRevision: 'profile-1',
  },
  harness: { implementation: 'claude-sdk' as const },
  execution: { location: 'local' as const, targetId: 'mac', targetRevision: 'target-r1' },
};
const PRED = 'predecessor-chat';
const SUCC = 'successor-chat';
const HOLDER = 'rotation-1';
const stopped = () => {};

/** One claimed Local Mac repository task owned by PRED, through the ordinary owners. */
async function claimedTask() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-workspace-transfer-')));
  roots.push(root);
  const git = (directory: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-C', directory, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null',
        },
      },
    ).trim();
  const source = join(root, 'source');
  execFileSync('git', ['init', '-q', '-b', 'main', source]);
  git(source, 'config', 'user.name', 'Offline fixture');
  git(source, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(source, 'task.txt'), 'accepted source');
  git(source, 'add', 'task.txt');
  git(source, 'commit', '-qm', 'offline base');
  const oid = git(source, 'rev-parse', 'HEAD');
  const inspect = async () => ({ repository: 'example/repo', baseBranch: 'main', baseOid: oid });
  const service = new RepositoryWorkspaces(join(root, 'private'), {
    authorize: vi.fn(async () => ({ revision: 1, allowedBaseBranches: ['main'] })),
    inspect,
    prepare: async (_preview: unknown, directory: string, featureBranch: string) => {
      await cp(source, directory, { recursive: true });
      git(directory, 'checkout', '-qb', featureBranch);
      return { ...(await inspect()), directory, featureBranch };
    },
    verify: async () => {},
    ordinaryPreparation: {
      capture: async (account: AccountBinding) => ({
        version: 1 as const,
        originalBinding: AccountBindingSchema.parse(account),
        runtimeBinding,
        credentialDigest: 'a'.repeat(64),
      }),
      assert: async () => {},
    },
  });
  services.add(service);
  const signal = new AbortController().signal;
  const preview = await service.preview(binding, 'connection', 'example/repo', signal, {
    runOn: 'local',
    runtime: { account: runtimeBinding.account, harness: 'claude-sdk', targetId: 'mac' },
  });
  const prepared = await service.prepare(preview.id, binding, signal);
  const taskRoot = join(root, 'tasks');
  await mkdir(taskRoot, { mode: 0o700 });
  const input = {
    id: prepared.id,
    binding,
    conversationId: PRED,
    taskRoot,
    runtimeBinding,
    commandFingerprint: 'f'.repeat(64),
    signal,
  };
  await service.reserveHostTask(input);
  const claimed = await service.claimReservedHostTask(input);
  const release = (overrides: Partial<Parameters<typeof service.releaseForRotation>[0]> = {}) =>
    service.releaseForRotation({
      workspaceId: prepared.id,
      fromConversationId: PRED,
      holder: HOLDER,
      rotationId: HOLDER,
      assertStopped: stopped,
      now: 1_000,
      ...overrides,
    });
  const adopt = (overrides: Partial<Parameters<typeof service.adoptForRotation>[0]> = {}) =>
    service.adoptForRotation({
      workspaceId: prepared.id,
      holder: HOLDER,
      toConversationId: SUCC,
      binding,
      runtimeBinding,
      commandFingerprint: 'e'.repeat(64),
      ...overrides,
    });
  const reservation = (conversationId: string, commandFingerprint?: string) => ({
    id: prepared.id,
    binding,
    conversationId,
    taskRoot,
    runtimeBinding,
    ...(commandFingerprint ? { commandFingerprint } : {}),
  });
  return {
    root,
    service,
    id: prepared.id,
    directory: claimed.directory!,
    git,
    release,
    adopt,
    reservation,
  };
}

function refusal(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw Error('expected a refusal');
}

describe('worker rotation workspace custody', () => {
  it('moves a stopped predecessor’s workspace to the rotation, then to the successor, leaving one writer at each step', async () => {
    const f = await claimedTask();
    await writeFile(join(f.directory, 'task.txt'), 'uncommitted work');

    const held = await f.release();
    expect(held.transfer).toMatchObject({
      phase: 'held',
      holder: HOLDER,
      fromConversationId: PRED,
    });
    // Held by the rotation: no chat owns it.
    expect(f.service.getForConversation(PRED)).toBeUndefined();
    expect(f.service.rotationCustody(HOLDER)?.id).toBe(f.id);

    const adopted = f.adopt();
    expect(adopted).toMatchObject({ id: f.id, conversationId: SUCC, directory: f.directory });
    expect(f.service.getForConversation(SUCC)).toMatchObject({ id: f.id, directory: f.directory });
    expect(f.service.getForConversation(PRED)).toBeUndefined();
    // The successor's own prepared first command is admissible in the claimed tree.
    expect(f.service.getHostReservation(f.reservation(SUCC, 'e'.repeat(64)))).toMatchObject({
      conversationId: SUCC,
      state: 'claimed',
    });
    expect(f.service.isRotationAdoptedFirst(f.reservation(SUCC, 'e'.repeat(64)))).toBe(true);
    expect(f.service.isRotationAdoptedFirst(f.reservation(SUCC, 'd'.repeat(64)))).toBe(false);
    // Nothing in the tree changed.
    expect(await readFile(join(f.directory, 'task.txt'), 'utf8')).toBe('uncommitted work');
  });

  it('refuses the predecessor with workspace_transferred, naming the rotation and then the successor', async () => {
    const f = await claimedTask();
    await f.release();
    const whileHeld = refusal(() => f.service.getHostReservation(f.reservation(PRED)));
    expect(whileHeld).toBeInstanceOf(WorkspaceTransferredError);
    expect(whileHeld).toMatchObject({
      code: 'workspace_transferred',
      successorChatId: null,
      rotationId: HOLDER,
    });
    expect(() => f.service.assertNotTransferred(PRED, f.id)).toThrow(WorkspaceTransferredError);

    f.adopt();
    const afterAdopt = refusal(() => f.service.getHostReservation(f.reservation(PRED)));
    expect(afterAdopt).toMatchObject({ code: 'workspace_transferred', successorChatId: SUCC });
    expect((afterAdopt as Error).message).toContain(`/chat/${SUCC}`);
    await expect(f.service.validateHostTask(PRED, f.directory)).rejects.toThrow();
    // A cold reopen of the same ledger keeps the refusal.
    expect(() => f.service.assertNotTransferred(PRED, f.id)).toThrow(/workspace_transferred/);
    expect(() => f.service.assertNotTransferred(SUCC, f.id)).not.toThrow();
  });

  it('refuses a running owner and writes nothing', async () => {
    const f = await claimedTask();
    const before = f.service.get(f.id);
    const error = await f
      .release({
        assertStopped: () => {
          throw Error('live runtime');
        },
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WorkspaceTransferError);
    expect(error).toMatchObject({ code: 'owner_running' });
    expect(f.service.get(f.id)).toEqual(before);
    expect(f.service.getForConversation(PRED)?.id).toBe(f.id);
  });

  it('refuses a damaged workspace and another owner, writing nothing', async () => {
    const f = await claimedTask();
    await expect(f.release({ fromConversationId: 'someone-else' })).rejects.toMatchObject({
      code: 'another_owner',
    });
    await rm(join(f.directory, '.git'), { recursive: true, force: true });
    await expect(f.release()).rejects.toMatchObject({ code: 'workspace_damaged' });
    expect(f.service.getForConversation(PRED)?.id).toBe(f.id);
  });

  it('is idempotent for its holder and locked against any other holder', async () => {
    const f = await claimedTask();
    const first = await f.release();
    expect(await f.release()).toEqual(first);
    await expect(
      f.release({ holder: 'rotation-2', rotationId: 'rotation-2' }),
    ).rejects.toMatchObject({
      code: 'workspace_locked',
    });
    expect(() => f.adopt({ holder: 'rotation-2' })).toThrow(WorkspaceTransferError);
    const adopted = f.adopt();
    expect(f.adopt()).toEqual(adopted);
    // A second successor never takes the same tree.
    expect(() => f.adopt({ toConversationId: 'another-successor' })).toThrow(
      WorkspaceTransferError,
    );
  });

  it('lets no other owner claim, retire or count as resumable a workspace the rotation holds', async () => {
    const f = await claimedTask();
    await f.release();
    expect(f.service.retirableTask(f.id)).toBeUndefined();
    await expect(
      f.service.retireTask(f.id, binding, {
        assertCurrent: async () => {},
        assertTaskStopped: () => {},
      }),
    ).rejects.toThrow();
    const claim = f.service.lifecycleClaims().find((entry) => entry.id === f.id);
    expect(claim).toMatchObject({ state: 'uncertain', leaseState: 'unknown' });
    await expect(
      f.service.claimReservedHostTask({
        ...f.reservation(PRED),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
    expect(f.service.get(f.id).transfer).toMatchObject({ phase: 'held' });
  });

  it('gives a held workspace back to the predecessor, exactly once', async () => {
    const f = await claimedTask();
    await f.release();
    const returned = f.service.returnFromRotation({
      workspaceId: f.id,
      holder: HOLDER,
      assertChildUnused: () => {
        throw Error('no child was adopted');
      },
    });
    expect(returned.transfer).toMatchObject({ phase: 'returned' });
    expect(f.service.getForConversation(PRED)?.id).toBe(f.id);
    expect(
      f.service.returnFromRotation({
        workspaceId: f.id,
        holder: HOLDER,
        assertChildUnused: stopped,
      }),
    ).toEqual(returned);
    // The predecessor may use it again; a later rotation can take it once more.
    expect(f.service.getHostReservation(f.reservation(PRED))).toMatchObject({
      conversationId: PRED,
    });
    expect(() => f.adopt()).toThrow(WorkspaceTransferError);
    await expect(f.release({ holder: 'rotation-1:attempt-2' })).resolves.toMatchObject({
      transfer: { phase: 'held', holder: 'rotation-1:attempt-2' },
    });
  });

  it('gives an adopted workspace back only from a successor that ran nothing', async () => {
    const f = await claimedTask();
    await f.release();
    f.adopt();
    expect(() =>
      f.service.returnFromRotation({
        workspaceId: f.id,
        holder: HOLDER,
        assertChildUnused: () => {
          throw Error('the successor ran a command');
        },
      }),
    ).toThrow(WorkspaceTransferError);
    expect(f.service.getForConversation(SUCC)?.id).toBe(f.id);
    const checked: string[] = [];
    f.service.returnFromRotation({
      workspaceId: f.id,
      holder: HOLDER,
      assertChildUnused: (child) => checked.push(child),
    });
    expect(checked).toEqual([SUCC]);
    expect(f.service.getForConversation(PRED)?.id).toBe(f.id);
    expect(f.service.get(f.id).ordinaryFirstReservation?.conversationId).toBe(PRED);
    expect(refusal(() => f.service.getHostReservation(f.reservation(SUCC)))).toMatchObject({
      code: 'workspace_transferred',
      successorChatId: PRED,
    });
  });

  it('keeps a pending return with the refused child, which runs nothing, until the give-back completes', async () => {
    const f = await claimedTask();
    await f.release();
    f.adopt();
    const pending = f.service.markRotationReturnPending({
      workspaceId: f.id,
      holder: HOLDER,
      reason: 'uncertain command',
      now: 2_000,
    });
    expect(pending.transfer).toMatchObject({
      phase: 'adopted',
      returnPending: { reason: 'uncertain command', at: 2_000 },
    });
    expect(f.service.rotationReturnsPending()).toEqual([
      { workspaceId: f.id, rotationId: HOLDER, holder: HOLDER, since: 2_000, escalatedAt: null },
    ]);
    // The one-time escalation is recorded on custody; a repeat writes nothing.
    expect(
      f.service.markRotationReturnEscalated({ workspaceId: f.id, holder: HOLDER, at: 9_000 }),
    ).toBe(true);
    const marked = f.service.get(f.id);
    expect(marked.transfer?.returnPending).toMatchObject({ at: 2_000, escalatedAt: 9_000 });
    expect(
      f.service.markRotationReturnEscalated({ workspaceId: f.id, holder: HOLDER, at: 9_500 }),
    ).toBe(false);
    expect(f.service.get(f.id)).toEqual(marked);
    // Idempotent: the first reason is kept.
    expect(
      f.service.markRotationReturnPending({
        workspaceId: f.id,
        holder: HOLDER,
        reason: 'other',
        now: 3_000,
      }).transfer?.returnPending,
    ).toEqual({ reason: 'uncertain command', at: 2_000, escalatedAt: 9_000 });
    // The child still holds custody but no command is admitted for it...
    expect(f.service.getForConversation(SUCC)?.id).toBe(f.id);
    expect(() => f.service.getHostReservation(f.reservation(SUCC, 'e'.repeat(64)))).toThrow(
      /workspace_return_pending/,
    );
    // ...and the predecessor stays refused, naming the child.
    expect(refusal(() => f.service.getHostReservation(f.reservation(PRED)))).toMatchObject({
      code: 'workspace_transferred',
      successorChatId: SUCC,
    });
    const returned = f.service.returnFromRotation({
      workspaceId: f.id,
      holder: HOLDER,
      assertChildUnused: () => {},
      now: 4_000,
    });
    expect(returned.transfer).toMatchObject({ phase: 'returned', returnedAt: 4_000 });
    expect(returned.transfer?.returnPending).toBeUndefined();
    expect(f.service.rotationReturnsPending()).toEqual([]);
    expect(f.service.getForConversation(PRED)?.id).toBe(f.id);
    // Only an adopted successor of this rotation can hold a pending return.
    expect(() =>
      f.service.markRotationReturnPending({
        workspaceId: f.id,
        holder: HOLDER,
        reason: 'late',
        now: 5_000,
      }),
    ).toThrow(WorkspaceTransferError);
  });
});
