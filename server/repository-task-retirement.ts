import { isAbsolute, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { SessionRegistry } from '@mitzo/harness';
import type { EventStore } from './event-store.js';
import type { RepositoryWorkspace } from './repository-workspaces.js';

/** Why a task workspace cannot be retired. Sweep logs record `code`. */
export class RepositoryTaskRetirementError extends Error {
  constructor(
    readonly code: string,
    message = 'Stop and reconcile this local task before retiring or restoring its workspace',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RepositoryTaskRetirementError';
  }
}

/** Names the owner that refused, keeping its message and any code of its own. */
function ownerCheck(code: string, check: () => void): void {
  try {
    check();
  } catch (error: unknown) {
    if (typeof (error as { code?: unknown } | null)?.code === 'string') throw error;
    throw new RepositoryTaskRetirementError(
      code,
      error instanceof Error ? error.message : undefined,
      { cause: error },
    );
  }
}

/** Current app owner evidence, additional to the repository's exclusive durable
 * retirement lease. Neither hidden chats nor absent processes establish it. */
export function assertRepositoryTaskRetirement(
  record: Readonly<RepositoryWorkspace>,
  owners: TaskRetirementOwners,
): void {
  if (
    !record.conversationId ||
    !record.directory ||
    record.taskIdentity?.directory !== record.directory
  )
    throw new RepositoryTaskRetirementError('task_identity_unavailable');
  assertStoppedLocalTask(
    record as Readonly<RepositoryWorkspace> & StoppedTask,
    (meta) => meta.repositoryWorkspaceId === record.id,
    owners,
  );
}

/** The same evidence for an ordinary chat, whose directory stays while the
 * checkouts inside it are retired. */
export function assertOrdinaryTaskRetirement(
  workspaceId: string,
  task: Readonly<StoppedTask>,
  owners: TaskRetirementOwners,
): void {
  assertStoppedLocalTask(task, (meta) => meta.ordinaryWorkspaceId === workspaceId, owners);
}

type StoppedTask = Pick<RepositoryWorkspace, 'binding'> & {
  conversationId: string;
  directory: string;
};
interface TaskRetirementOwners {
  events: Pick<
    EventStore,
    | 'getSession'
    | 'assertNoOtherWorkspaceReferences'
    | 'getSessionRuntimeBinding'
    | 'hasUncertainOrdinaryCommand'
    | 'getEventsOfType'
    | 'getPendingOrdinaryLocalVertexCommandIds'
  >;
  registry: Pick<SessionRegistry, 'findBySessionId'>;
  assertNativeStopped(task: Readonly<StoppedTask>): void;
  protectedDirectories: readonly string[];
}

function assertStoppedLocalTask(
  record: Readonly<StoppedTask>,
  ownsWorkspace: (meta: NonNullable<ReturnType<EventStore['getSession']>>) => boolean,
  owners: TaskRetirementOwners,
): void {
  const refuseIf = (refused: unknown, code: string) => {
    if (refused) throw new RepositoryTaskRetirementError(code);
  };
  const id = record.conversationId,
    directory = record.directory;
  const meta = owners.events.getSession(id),
    runtime = owners.events.getSessionRuntimeBinding(id);
  if (!meta) throw new RepositoryTaskRetirementError('session_unavailable');
  refuseIf(meta.cwd !== directory || !ownsWorkspace(meta), 'workspace_mismatch');
  refuseIf(!isDeepStrictEqual(meta.accountBinding, record.binding), 'account_binding_mismatch');
  refuseIf(meta.isActive, 'session_active');
  // No phase means the chat never ran under the execution ledger. As everywhere
  // else, only a recorded unfinished phase blocks; the owners below still prove
  // there is no pending work.
  refuseIf(meta.executionPhase && meta.executionPhase !== 'TERMINAL', 'execution_not_terminal');
  refuseIf(meta.sessionType === 'symposium' || meta.symposiumConfig, 'symposium_workspace');
  refuseIf(owners.registry.findBySessionId(id), 'session_running');
  if (runtime?.execution.location !== 'local')
    throw new RepositoryTaskRetirementError('runtime_not_local');
  refuseIf(owners.events.hasUncertainOrdinaryCommand(id), 'command_uncertain');
  refuseIf(
    owners.events
      .getEventsOfType(id, 'workspace_retention')
      .some((event) => event.payload.policy === 'external-owner'),
    'external_owner',
  );
  ownerCheck('workspace_referenced', () =>
    owners.events.assertNoOtherWorkspaceReferences(id, directory),
  );
  for (const protectedDirectory of owners.protectedDirectories) {
    const child = relative(directory, protectedDirectory);
    refuseIf(
      !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`),
      'protected_directory',
    );
  }
  if (runtime.harness.implementation === 'codex')
    ownerCheck('native_work_unsettled', () => owners.assertNativeStopped(record));
  else if (runtime.harness.implementation === 'claude-sdk')
    refuseIf(owners.events.getPendingOrdinaryLocalVertexCommandIds(id).length, 'commands_pending');
  else throw new RepositoryTaskRetirementError('runtime_unsupported');
}
