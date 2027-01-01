import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedSession } from '@mitzo/harness';
import { readRepositoryWorkspaceForConversation } from './repository-workspace-runtime.js';
import { currentIdentity } from './volume-identity.js';

/** The private claim ledger supplies repository membership. Mutable Git config,
 * matching remotes and names supplied by an agent cannot enroll a workspace. */
export function repositoryCapabilityIdentity(session: ManagedSession): string | undefined {
  try {
    if (!session.sessionId || session.ordinaryRuntimeOwner?.location === 'openshell') return;
    // A primary repository grant cannot silently cover secondary repositories.
    if ([...session.worktreePaths.values()].some((entry) => entry.path !== session.cwd)) return;
    const record = readRepositoryWorkspaceForConversation(session.sessionId);
    const same = (path: string, recorded: { dev: number; ino: number }) => {
      if (realpathSync(path) !== path) throw Error('Noncanonical repository');
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Repository unavailable');
      return isDeepStrictEqual(
        { dev: stat.dev, ino: stat.ino },
        currentIdentity(path, { dev: recorded.dev, ino: recorded.ino }),
      );
    };
    if (
      !record ||
      record.sandbox ||
      record.directory !== session.cwd ||
      !record.taskIdentity ||
      !isDeepStrictEqual(record.binding, session.accountBinding) ||
      !same(session.cwd!, record.taskIdentity.root)
    )
      return;
    const source = record.localSource;
    if (
      source &&
      (!same(source.path, source.root) || !same(source.commonDirectory, source.commonRoot))
    )
      return;
    // The digest keeps the recorded identity, so a grant outlives a restart.
    return createHash('sha256')
      .update(
        JSON.stringify([
          record.connectionId,
          record.connectionRevision,
          record.repository,
          source ? [source.path, source.root, source.commonDirectory, source.commonRoot] : null,
        ]),
      )
      .digest('hex');
  } catch {
    return;
  }
}
