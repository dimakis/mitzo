import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { annotateAuthorityFailure } from './runtime-failure-diagnostics.js';
import type {
  HostRepositoryReservationInput,
  RepositoryWorkspace,
  RepositoryWorkspaces,
} from './repository-workspaces.js';
import type { OrdinaryWorkspaceRecord } from './ordinary-workspace-custody.js';
import { tallyPhysicalWorkspaceCheck } from './workspace-check-tally.js';
import { currentIdentity } from './volume-identity.js';
import { reuseWorkspaceCheck } from './workspace-check-scope.js';

export type LocalWorkspaceKind = 'repository' | 'ordinary';
export type LocalWorkspaceRecord<K extends LocalWorkspaceKind = 'repository'> = K extends 'ordinary'
  ? OrdinaryWorkspaceRecord
  : RepositoryWorkspace;
export type LocalWorkspaceReservation = Omit<HostRepositoryReservationInput, 'signal'>;
/** Current custody operations shared by original and qualified post-CAS owners. */
export type LocalWorkspaceCustodyOwner<K extends LocalWorkspaceKind = LocalWorkspaceKind> = Pick<
  OrdinaryLocalWorkspaceOwner<K>,
  'kind' | 'get' | 'assertCurrentSync' | 'revalidate' | 'validate'
>;
const unavailable = () => new Error('Original local workspace custody unavailable');

/** The reserved task root must still be the exact private directory recorded at
 * reservation. Each refusal names its own stable check so a resume failure
 * identifies whether the root disappeared, moved, changed owner/permissions or
 * was replaced by a new directory at the same path (for example, a recreated
 * `.claude/repository-tasks`). The identity requirement itself is unchanged. */
function assertTaskRootIdentity(
  taskRoot: string,
  expected: { dev: number; ino: number },
  privateRoot: boolean,
): void {
  const refuse = (reason: string, cause?: unknown) => {
    throw annotateAuthorityFailure(
      cause instanceof Error ? cause : unavailable(),
      `workspace.root_identity.${reason}`,
    );
  };
  let root: ReturnType<typeof lstatSync>;
  try {
    root = lstatSync(taskRoot);
  } catch (cause) {
    return refuse('missing', cause);
  }
  if (root.isSymbolicLink()) return refuse('symlink');
  if (!root.isDirectory()) return refuse('not_directory');
  let canonical: string;
  try {
    canonical = realpathSync(taskRoot);
  } catch (cause) {
    return refuse('path_changed', cause);
  }
  if (canonical !== taskRoot) return refuse('path_changed');
  if (privateRoot && root.uid !== process.getuid?.()) return refuse('owner');
  if (privateRoot && (root.mode & 0o077) !== 0) return refuse('permissions');
  const current = currentIdentity(taskRoot, expected);
  if (root.dev !== current.dev || root.ino !== current.ino) return refuse('replaced');
}

/** Private policy adapter over the existing allocation owner. Kind originates in
 * the server composition and must agree with durable session/preparation identity. */
export class OrdinaryLocalWorkspaceOwner<K extends LocalWorkspaceKind = 'repository'> {
  constructor(
    private workspace: RepositoryWorkspaces,
    readonly kind: K,
    private reservation: LocalWorkspaceReservation,
  ) {}
  get(): LocalWorkspaceRecord<K> {
    const r = this.reservation;
    const value =
      this.kind === 'ordinary'
        ? this.workspace.getOrdinaryWorkspace(r.id)
        : this.workspace.getHostReservation(r);
    if (this.kind === 'ordinary') {
      const ordinary = value as OrdinaryWorkspaceRecord;
      if (
        ordinary.kind !== 'ordinary' ||
        ordinary.id !== r.id ||
        ordinary.conversationId !== r.conversationId ||
        !isDeepStrictEqual(ordinary.binding, r.binding) ||
        !isDeepStrictEqual(ordinary.settings.binding, r.runtimeBinding) ||
        ordinary.preparationFingerprint !== r.commandFingerprint ||
        ordinary.hostReservation.taskRoot !== r.taskRoot
      )
        throw unavailable();
    }
    if (this.kind === 'repository' && value.state === 'claimed') {
      const record = this.workspace.getForConversation(r.conversationId);
      if (
        !record ||
        record.id !== value.id ||
        record.directory !== value.directory ||
        !isDeepStrictEqual(record.binding, value.binding)
      )
        throw unavailable();
      return record as LocalWorkspaceRecord<K>;
    }
    return value as LocalWorkspaceRecord<K>;
  }
  assertCurrentSync(cwd: string): void {
    let check = 'workspace.reservation';
    try {
      const reservation = this.reservation;
      if (this.kind === 'ordinary') {
        const descriptor = this.get() as OrdinaryWorkspaceRecord;
        if (descriptor.directory !== cwd || !['reserved', 'claimed'].includes(descriptor.state))
          throw unavailable();
        check = 'workspace.root_identity';
        assertTaskRootIdentity(reservation.taskRoot, descriptor.hostReservation.rootIdentity, true);
        check = 'workspace.ordinary_claim';
        if (descriptor.state === 'claimed')
          this.workspace.validateOrdinaryWorkspace(reservation.conversationId, cwd);
        return;
      }
      const descriptor = this.workspace.getHostReservation(reservation);
      if (
        !isDeepStrictEqual(descriptor.binding, reservation.binding) ||
        descriptor.conversationId !== reservation.conversationId ||
        descriptor.id !== reservation.id ||
        descriptor.directory !== cwd ||
        descriptor.hostReservation.taskRoot !== reservation.taskRoot ||
        !['reserved', 'claimed'].includes(descriptor.state)
      )
        throw unavailable();
      check = 'workspace.root_identity';
      assertTaskRootIdentity(reservation.taskRoot, descriptor.hostReservation.rootIdentity, false);
      if (descriptor.state === 'claimed') {
        check = 'workspace.claim';
        // The existing repository ledger owns the materialized checkout identity.
        // Do not accept another directory merely because its reservation path matches.
        const claimed = this.workspace.getForConversation(reservation.conversationId);
        const identity = claimed?.taskIdentity;
        if (
          !claimed ||
          claimed.id !== descriptor.id ||
          claimed.conversationId !== descriptor.conversationId ||
          claimed.directory !== descriptor.directory ||
          claimed.sandbox ||
          !isDeepStrictEqual(claimed.binding, reservation.binding) ||
          claimed.featureBranch !== descriptor.featureBranch ||
          !identity ||
          identity.directory !== descriptor.directory ||
          identity.featureBranch !== claimed.featureBranch
        )
          throw unavailable();
        for (const [path, retained] of [
          [identity.directory, identity.root],
          [join(identity.directory, '.git'), identity.git],
        ] as const) {
          check =
            path === identity.directory ? 'workspace.checkout_identity' : 'workspace.git_identity';
          const current = lstatSync(path);
          const expected = currentIdentity(path, retained);
          if (
            (path === join(identity.directory, '.git') && identity.linkedGit
              ? !current.isFile()
              : !current.isDirectory()) ||
            current.isSymbolicLink() ||
            realpathSync(path) !== path ||
            current.dev !== expected.dev ||
            current.ino !== expected.ino
          )
            throw unavailable();
        }
        if (identity.linkedGit) {
          check = 'workspace.local_source';
          const linked = identity.linkedGit;
          if (
            !claimed.localSource ||
            !identity.localSource ||
            !isDeepStrictEqual(claimed.localSource, identity.localSource)
          )
            throw unavailable();
          for (const [path, retained] of [
            [linked.directory, linked.identity],
            [identity.localSource.commonDirectory, identity.localSource.commonRoot],
          ] as const) {
            check =
              path === linked.directory
                ? 'workspace.linked_git_identity'
                : 'workspace.common_git_identity';
            const current = lstatSync(path);
            const expected = currentIdentity(path, retained);
            if (
              !current.isDirectory() ||
              current.isSymbolicLink() ||
              realpathSync(path) !== path ||
              current.dev !== expected.dev ||
              current.ino !== expected.ino
            )
              throw unavailable();
          }
        }
      }
    } catch (error) {
      throw annotateAuthorityFailure(error, check);
    }
  }
  async revalidate(signal: AbortSignal): Promise<void> {
    let check = 'workspace.reservation';
    try {
      const record = this.get();
      check = 'workspace.reserve';
      if (this.kind === 'ordinary') {
        await this.workspace.revalidateOrdinaryWorkspace({
          ...structuredClone(this.reservation),
          signal,
        });
      } else await this.workspace.reserveHostTask({ ...structuredClone(this.reservation), signal });
      this.assertCurrentSync(record.directory!);
      check = 'workspace.validate';
      // The physical validation is reused only within the current request
      // (workspace-check-scope), as for tool admission; reservation, credential
      // and synchronous fences above and below run on every call. Deploy-12: one
      // send revalidated 14 times, about 1 s of repeated validation.
      if (record.state === 'claimed') {
        const cwd = record.directory!;
        await reuseWorkspaceCheck(this, cwd, record, signal, () => this.validate(cwd, signal));
        this.assertCurrentSync(cwd);
      }
    } catch (error) {
      throw annotateAuthorityFailure(error, check);
    }
  }
  async validate(cwd: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.assertCurrentSync(cwd);
    await tallyPhysicalWorkspaceCheck(async () => {
      if (this.kind === 'ordinary')
        this.workspace.validateOrdinaryWorkspace(this.reservation.conversationId, cwd);
      else await this.workspace.validateHostTask(this.reservation.conversationId, cwd);
    });
    signal?.throwIfAborted();
    this.assertCurrentSync(cwd);
  }
  async claim(signal: AbortSignal): Promise<LocalWorkspaceRecord<K>> {
    if (this.kind === 'ordinary')
      await this.workspace.claimOrdinaryWorkspace({ ...structuredClone(this.reservation), signal });
    else
      await this.workspace.claimReservedHostTask({ ...structuredClone(this.reservation), signal });
    return this.get();
  }
}
