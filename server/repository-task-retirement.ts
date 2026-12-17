import { isAbsolute, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { SessionRegistry } from '@mitzo/harness';
import type { EventStore } from './event-store.js';
import type { RepositoryWorkspace } from './repository-workspaces.js';

/** The evidence a stopped-owner proof reads. */
export interface StoppedChatOwners {
  events: Pick<
    EventStore,
    | 'getSession'
    | 'getSessionRuntimeBinding'
    | 'hasUncertainOrdinaryCommand'
    | 'getPendingOrdinaryLocalVertexCommandIds'
  >;
  registry: Pick<SessionRegistry, 'findBySessionId'>;
}

/**
 * The stopped-owner proof shared by task retirement and a worker rotation's
 * workspace transfer: a Local Mac chat that is not active, whose execution is
 * terminal, with no live runtime, no uncertain ordinary command and (for the
 * Claude SDK) no queued command. Neither a hidden chat nor an absent process
 * establishes it. Returns the facts it read; throws without naming them.
 */
export function assertLocalChatStopped(id: string, owners: StoppedChatOwners) {
  const meta = owners.events.getSession(id),
    runtime = owners.events.getSessionRuntimeBinding(id);
  if (
    !meta ||
    meta.isActive ||
    meta.executionPhase !== 'TERMINAL' ||
    owners.registry.findBySessionId(id) ||
    runtime?.execution.location !== 'local' ||
    owners.events.hasUncertainOrdinaryCommand(id) ||
    (runtime.harness.implementation === 'claude-sdk' &&
      owners.events.getPendingOrdinaryLocalVertexCommandIds(id).length)
  )
    throw Error('The chat is still running or holds an unsettled command');
  return { meta, runtime };
}

/** Current app owner evidence, additional to the repository's exclusive durable
 * retirement lease. Neither hidden chats nor absent processes establish it. */
export function assertRepositoryTaskRetirement(
  record: Readonly<RepositoryWorkspace>,
  owners: StoppedChatOwners & {
    events: Pick<EventStore, 'assertNoOtherWorkspaceReferences' | 'getEventsOfType'>;
    assertNativeStopped(record: Readonly<RepositoryWorkspace>): void;
    protectedDirectories: readonly string[];
  },
): void {
  const unavailable = (cause?: unknown) =>
    Error(
      'Stop and reconcile this local task before retiring or restoring its workspace',
      cause === undefined ? undefined : { cause },
    );
  const id = record.conversationId,
    directory = record.directory;
  if (!id || !directory || !record.taskIdentity || record.taskIdentity.directory !== directory)
    throw unavailable();
  let stopped: ReturnType<typeof assertLocalChatStopped>;
  try {
    stopped = assertLocalChatStopped(id, owners);
  } catch (error) {
    throw unavailable(error);
  }
  const { meta, runtime } = stopped;
  if (
    meta.cwd !== directory ||
    meta.repositoryWorkspaceId !== record.id ||
    !isDeepStrictEqual(meta.accountBinding, record.binding) ||
    meta.sessionType === 'symposium' ||
    meta.symposiumConfig ||
    owners.events
      .getEventsOfType(id, 'workspace_retention')
      .some((event) => event.payload.policy === 'external-owner')
  )
    throw unavailable();
  // Chats this tree was transferred away from keep their (read-only) cwd; they
  // never own it again, so they do not keep the current owner from retiring it.
  owners.events.assertNoOtherWorkspaceReferences(
    id,
    directory,
    record.transfer?.formerConversationIds ?? [],
  );
  for (const protectedDirectory of owners.protectedDirectories) {
    const child = relative(directory, protectedDirectory);
    if (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`)) throw unavailable();
  }
  if (runtime.harness.implementation === 'codex') owners.assertNativeStopped(record);
  else if (runtime.harness.implementation !== 'claude-sdk') throw unavailable();
}
