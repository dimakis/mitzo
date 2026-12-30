import { expect, it, vi } from 'vitest';
import {
  assertOrdinaryTaskRetirement,
  assertRepositoryTaskRetirement,
} from '../repository-task-retirement.js';
import type { RepositoryWorkspace } from '../repository-workspaces.js';

function fixture(implementation = 'codex') {
  const binding = {
    accountId: 'account',
    provider: 'openai',
    model: 'offline',
    profileRevision: 'one',
  };
  const record = {
    id: 'workspace',
    binding,
    conversationId: 'conversation',
    directory: '/tasks/checkout',
    taskIdentity: { directory: '/tasks/checkout' },
  } as RepositoryWorkspace;
  const session = {
    sessionId: 'conversation',
    cwd: record.directory,
    repositoryWorkspaceId: record.id,
    accountBinding: binding,
    isActive: false,
    executionPhase: 'TERMINAL' as string | null,
  };
  const owners = {
    events: {
      getSession: vi.fn(() => session),
      assertNoOtherWorkspaceReferences: vi.fn(),
      getSessionRuntimeBinding: vi.fn(() => ({
        execution: { location: 'local' },
        harness: { implementation },
      })),
      hasUncertainOrdinaryCommand: vi.fn(() => false),
      getEventsOfType: vi.fn(() => [] as Array<{ payload: { policy: string } }>),
      getPendingOrdinaryLocalVertexCommandIds: vi.fn(() => [] as string[]),
    },
    registry: { findBySessionId: vi.fn(() => undefined as unknown) },
    assertNativeStopped: vi.fn(),
    protectedDirectories: ['/application/release'],
  };
  return { record, session, owners };
}
it('allows an exact stopped local task only after its native owner proves no pending work', () => {
  const f = fixture();
  expect(() => assertRepositoryTaskRetirement(f.record, f.owners as never)).not.toThrow();
  expect(f.owners.assertNativeStopped).toHaveBeenCalledWith(f.record);
  f.owners.assertNativeStopped.mockImplementation(() => {
    throw Error('unsettled native turn');
  });
  expect(() => assertRepositoryTaskRetirement(f.record, f.owners as never)).toThrow(
    expect.objectContaining({ code: 'native_work_unsettled', message: 'unsettled native turn' }),
  );
  // A native refusal that names its own diagnosis keeps it.
  f.owners.assertNativeStopped.mockImplementation(() => {
    throw Object.assign(Error('recovery can resume'), { code: 'native_recovery_unacknowledged' });
  });
  expect(() => assertRepositoryTaskRetirement(f.record, f.owners as never)).toThrow(
    expect.objectContaining({ code: 'native_recovery_unacknowledged' }),
  );
});
it('allows a stopped task whose chat predates the execution ledger', () => {
  const f = fixture();
  f.session.executionPhase = null;
  expect(() => assertRepositoryTaskRetirement(f.record, f.owners as never)).not.toThrow();
  // The native owner still has to prove there is no pending work.
  expect(f.owners.assertNativeStopped).toHaveBeenCalledWith(f.record);
});
it.each([
  ['active', 'session_active'],
  ['executing', 'execution_not_terminal'],
  ['live', 'session_running'],
  ['uncertain', 'command_uncertain'],
  ['external', 'external_owner'],
  ['wrong-workspace', 'workspace_mismatch'],
  ['release', 'protected_directory'],
])('protects a task when its current state is %s and says why (%s)', (reason, code) => {
  const f = fixture();
  if (reason === 'active') f.session.isActive = true;
  if (reason === 'executing') f.session.executionPhase = 'STOPPING';
  if (reason === 'live') f.owners.registry.findBySessionId.mockReturnValue({});
  if (reason === 'uncertain') f.owners.events.hasUncertainOrdinaryCommand.mockReturnValue(true);
  if (reason === 'external')
    f.owners.events.getEventsOfType.mockReturnValue([{ payload: { policy: 'external-owner' } }]);
  if (reason === 'wrong-workspace') f.session.repositoryWorkspaceId = 'other';
  if (reason === 'release') f.owners.protectedDirectories = ['/tasks/checkout/runtime'];
  expect(() => assertRepositoryTaskRetirement(f.record, f.owners as never)).toThrow(
    expect.objectContaining({ code }),
  );
  expect(f.owners.assertNativeStopped).not.toHaveBeenCalled();
});
it('checks the durable Vertex queue and refuses unknown provider owners', () => {
  const f = fixture('claude-sdk');
  expect(() => assertRepositoryTaskRetirement(f.record, f.owners as never)).not.toThrow();
  expect(f.owners.assertNativeStopped).not.toHaveBeenCalled();
  f.owners.events.getPendingOrdinaryLocalVertexCommandIds.mockReturnValue(['queued']);
  expect(() => assertRepositoryTaskRetirement(f.record, f.owners as never)).toThrow();
  const unknown = fixture('unknown');
  expect(() => assertRepositoryTaskRetirement(unknown.record, unknown.owners as never)).toThrow();
});

it('protects a stopped owner whose workspace is retained by another conversation', () => {
  const f = fixture();
  f.owners.events.assertNoOtherWorkspaceReferences.mockImplementation(() => {
    throw Error('Retained peer workspace reference');
  });
  expect(() => assertRepositoryTaskRetirement(f.record, f.owners as never)).toThrow(/reference/);
  expect(f.owners.assertNativeStopped).not.toHaveBeenCalled();
});

it('holds an ordinary chat to the same stopped-owner evidence under its own workspace', () => {
  const f = fixture();
  Object.assign(f.session, { repositoryWorkspaceId: null, ordinaryWorkspaceId: 'ordinary' });
  const task = {
    conversationId: 'conversation',
    directory: '/tasks/checkout',
    binding: f.record.binding,
  };
  const retire = (id = 'ordinary') => assertOrdinaryTaskRetirement(id, task, f.owners as never);
  expect(() => retire()).not.toThrow();
  expect(f.owners.assertNativeStopped).toHaveBeenCalledWith(task);
  expect(() => retire('other')).toThrow(expect.objectContaining({ code: 'workspace_mismatch' }));
  f.session.isActive = true;
  expect(() => retire()).toThrow(expect.objectContaining({ code: 'session_active' }));
});
