import { describe, expect, it, vi } from 'vitest';
import { assertSuccessorUnused, createSeatWorkerWorkspacePorts } from '../seat-rotation-runtime.js';
import { WorkspaceTransferError } from '../workspace-transfer.js';

// The production decisions of a worker rotation's workspace step
// (docs/features/worker-rotation.md, "Workspace transfer"), over fake owners.
function fixture(
  binding: { harness: string; location: string } | null = {
    harness: 'claude-sdk',
    location: 'local',
  },
) {
  const order: string[] = [];
  const workspaces = {
    rotationCustody: vi.fn((_holder: string) => undefined as unknown),
    preflightRotationRelease: vi.fn(async () => {
      order.push('preflight');
    }),
    releaseForRotation: vi.fn(
      async (input: { assertStopped(record: unknown): void; holder: string }) => {
        order.push('release');
        input.assertStopped({});
        return {};
      },
    ),
    returnFromRotation: vi.fn((input: { assertChildUnused(child: string): void }) => {
      try {
        input.assertChildUnused('child');
      } catch (error) {
        throw new WorkspaceTransferError('owner_running', 'not stopped', { cause: error });
      }
      return {};
    }),
    markRotationReturnPending: vi.fn(),
    rotationReturnsPending: vi.fn(() => [
      { workspaceId: 'ws-1', rotationId: 'r-1', holder: 'r-1', since: 5, escalatedAt: null },
    ]),
    markRotationReturnEscalated: vi.fn(() => true),
    get: vi.fn(() => ({ directory: '/tasks/repo-ws-1' })),
  };
  const deps = {
    getSession: vi.fn(
      () => ({ repositoryWorkspaceId: 'ws-1' }) as { repositoryWorkspaceId?: string },
    ),
    runtimeBinding: vi.fn(() =>
      binding
        ? {
            version: 2,
            harness: { implementation: binding.harness },
            execution: { location: binding.location },
          }
        : null,
    ),
    workspaces: () => workspaces as never,
    busy: vi.fn(() => false),
    stop: vi.fn(() => order.push('stop')),
    assertStopped: vi.fn(() => order.push('proof')),
    assertUnused: vi.fn(),
    returnAdoption: vi.fn(),
    gitState: vi.fn(async () => ({}) as never),
  };
  return { deps, workspaces, order, port: createSeatWorkerWorkspacePorts(deps) };
}
const input = { rotationId: 'r-1', holder: 'r-1', chatId: 'w1' };

describe('the worker workspace port', () => {
  it('stops an idle Local Mac Claude predecessor, then releases under the stopped-owner proof', async () => {
    const f = fixture();
    expect(await f.port.transfer(input)).toEqual({ mode: 'transferred', workspaceId: 'ws-1' });
    expect(f.order).toEqual(['preflight', 'stop', 'release', 'proof']);
    expect(f.workspaces.releaseForRotation).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'ws-1', fromConversationId: 'w1', holder: 'r-1' }),
    );
  });

  it('leaves the predecessor untouched when a refusal needs no stopped owner', async () => {
    const f = fixture();
    f.workspaces.preflightRotationRelease.mockRejectedValue(
      new WorkspaceTransferError('workspace_damaged', 'no .git'),
    );
    expect(await f.port.transfer(input)).toMatchObject({
      mode: 'fresh',
      reason: 'workspace_damaged',
    });
    expect(f.deps.stop).not.toHaveBeenCalled();
    expect(f.workspaces.releaseForRotation).not.toHaveBeenCalled();
  });

  it.each([
    ['runtime_not_supported', { harness: 'codex', location: 'local' }],
    ['openshell', { harness: 'claude-sdk', location: 'openshell' }],
    ['runtime_not_supported', null],
  ] as const)('falls back with %s and never stops the predecessor', async (reason, binding) => {
    const f = fixture(binding);
    expect(await f.port.transfer(input)).toEqual({ mode: 'fresh', workspaceId: 'ws-1', reason });
    expect(f.deps.stop).not.toHaveBeenCalled();
    expect(f.workspaces.releaseForRotation).not.toHaveBeenCalled();
  });

  it('never interrupts a running turn: a busy predecessor keeps its tree', async () => {
    const f = fixture();
    f.deps.busy.mockReturnValue(true);
    expect(await f.port.transfer(input)).toMatchObject({ mode: 'fresh', reason: 'owner_running' });
    expect(f.deps.stop).not.toHaveBeenCalled();
  });

  it('falls back with no_workspace, a named custody refusal, or transfer_unavailable', async () => {
    const none = fixture();
    none.deps.getSession.mockReturnValue({});
    expect(await none.port.transfer(input)).toEqual({
      mode: 'fresh',
      workspaceId: null,
      reason: 'no_workspace',
    });
    const refused = fixture();
    refused.workspaces.releaseForRotation.mockRejectedValue(
      new WorkspaceTransferError('workspace_damaged', 'no .git'),
    );
    expect(await refused.port.transfer(input)).toMatchObject({ reason: 'workspace_damaged' });
    const broken = fixture();
    broken.workspaces.releaseForRotation.mockRejectedValue(new Error('database is locked'));
    expect(await broken.port.transfer(input)).toMatchObject({ reason: 'transfer_unavailable' });
  });

  it('resumes custody its holder already has without stopping or releasing again', async () => {
    const f = fixture();
    f.workspaces.rotationCustody.mockReturnValue({ id: 'ws-1', transfer: { phase: 'held' } });
    expect(await f.port.transfer(input)).toEqual({ mode: 'transferred', workspaceId: 'ws-1' });
    expect(f.deps.stop).not.toHaveBeenCalled();
    expect(f.workspaces.releaseForRotation).not.toHaveBeenCalled();
  });

  it('gives back only through the unused-successor proof, and reads git state of the held tree', async () => {
    const f = fixture();
    f.port.giveBack({ holder: 'r-1', workspaceId: 'ws-1' });
    expect(f.deps.assertUnused).toHaveBeenCalledWith('child');
    // From the rotation (never adopted): no event-store adoption to return.
    expect(f.deps.returnAdoption).not.toHaveBeenCalled();
    // From an adopted successor: custody first, then its adoption row.
    f.workspaces.rotationCustody.mockReturnValue({
      id: 'ws-1',
      transfer: { phase: 'adopted', toConversationId: 'child' },
    });
    f.port.giveBack({ holder: 'r-1', workspaceId: 'ws-1' });
    expect(f.deps.returnAdoption).toHaveBeenCalledWith('child');
    expect(f.workspaces.returnFromRotation.mock.invocationCallOrder.at(-1)).toBeLessThan(
      f.deps.returnAdoption.mock.invocationCallOrder[0]!,
    );
    // A retry after custody was already returned still repairs the adoption row.
    f.workspaces.rotationCustody.mockReturnValue({
      id: 'ws-1',
      transfer: { phase: 'returned', toConversationId: 'child' },
    });
    f.port.giveBack({ holder: 'r-1', workspaceId: 'ws-1' });
    expect(f.deps.returnAdoption).toHaveBeenCalledTimes(2);
    // A child that is not proven stopped keeps the tree as a pending return.
    f.deps.assertUnused.mockImplementation(() => {
      throw new Error('uncertain command');
    });
    expect(() => f.port.giveBack({ holder: 'r-1', workspaceId: 'ws-1' })).toThrow(
      WorkspaceTransferError,
    );
    expect(f.workspaces.markRotationReturnPending).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'ws-1', holder: 'r-1', reason: 'uncertain command' }),
    );
    expect(f.deps.returnAdoption).toHaveBeenCalledTimes(2);
    expect(f.port.pendingReturns()).toEqual([
      { rotationId: 'r-1', workspaceId: 'ws-1', holder: 'r-1', since: 5, escalatedAt: null },
    ]);
    expect(f.port.markReturnEscalated({ workspaceId: 'ws-1', holder: 'r-1', at: 9 })).toBe(true);
    expect(f.workspaces.markRotationReturnEscalated).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      holder: 'r-1',
      at: 9,
    });
    await f.port.gitState('ws-1');
    expect(f.deps.gitState).toHaveBeenCalledWith('/tasks/repo-ws-1');
  });
});

describe('the unused-successor proof', () => {
  const owners = () => ({
    events: {
      getSession: vi.fn(() => ({ executionPhase: undefined }) as never),
      hasUncertainOrdinaryCommand: vi.fn(() => false),
      getPendingOrdinaryLocalVertexCommandIds: vi.fn(() => [] as string[]),
      getOrdinaryLocalVertexCustody: vi.fn(() => undefined as never),
      getOrdinarySessionPreparationForConversation: vi.fn(
        () => ({ firstCommandId: null }) as never,
      ),
    },
    registry: { findBySessionId: vi.fn(() => undefined as never) },
  });
  it('accepts a prepared chat that ran nothing and refuses any sign of a command', () => {
    const o = owners();
    expect(() => assertSuccessorUnused(o.events, o.registry, 'child')).not.toThrow();
    for (const ran of [
      () => o.registry.findBySessionId.mockReturnValue({} as never),
      () => o.events.getSession.mockReturnValue({ executionPhase: 'RUNNING' } as never),
      () => o.events.hasUncertainOrdinaryCommand.mockReturnValue(true),
      () => o.events.getPendingOrdinaryLocalVertexCommandIds.mockReturnValue(['c']),
      () => o.events.getOrdinaryLocalVertexCustody.mockReturnValue({} as never),
      () =>
        o.events.getOrdinarySessionPreparationForConversation.mockReturnValue({
          firstCommandId: 'c',
        } as never),
    ]) {
      const fresh = owners();
      Object.assign(o, fresh);
      ran();
      expect(() => assertSuccessorUnused(o.events, o.registry, 'child')).toThrow(/already ran/);
    }
  });
});
