import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  GitRetirementError,
  inspectGitWorkspace,
  readGitSnapshotManifest,
  removeInspectedWorkspace,
  restoreGitWorkspaceSnapshot,
  snapshotInspectedWorkspace,
  type RestoreGitSnapshotOptions,
} from './git-workspace-retirement.js';
import { workspacePreservationProgram } from './workspace-preservation-helper.js';

const identity = z.strictObject({
  dev: z.number().int().nonnegative().safe(),
  ino: z.number().int().nonnegative().safe(),
});
const canonical = z.string().refine((path) => isAbsolute(path) && resolve(path) === path);
export const WorkspaceArchiveSchema = z.strictObject({
  version: z.literal(1),
  directory: canonical,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  files: z.number().int().nonnegative().max(100000),
  bytes: z.number().int().nonnegative().max(2147483648),
});
export type WorkspaceArchive = z.infer<typeof WorkspaceArchiveSchema>;
/** Git-native preservation: a manifest plus only the unpushed bundle, the
 * uncommitted patch and meaningful ignored files. Caches are never kept. */
export const GitWorkspaceSnapshotSchema = z.strictObject({
  version: z.literal(2),
  directory: canonical,
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  clean: z.boolean(),
});
export type GitWorkspaceSnapshot = z.infer<typeof GitWorkspaceSnapshotSchema>;
export const WorkspaceRetirementReceiptSchema = z
  .strictObject({
    version: z.literal(1),
    operationId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
    workspaceId: z.string().min(1).max(200),
    directory: canonical,
    rootIdentity: identity,
    state: z.enum(['archiving', 'verified', 'retired']),
    archive: WorkspaceArchiveSchema.optional(),
    snapshot: GitWorkspaceSnapshotSchema.optional(),
    archiveAttempts: z.array(z.uuid()).max(100).optional(),
  })
  .refine(
    (value) => value.state === 'archiving' || !!value.archive || !!value.snapshot,
    'Verified preservation required',
  );
export type WorkspaceRetirementReceipt = z.infer<typeof WorkspaceRetirementReceiptSchema>;
/** Fresh exclusive authority from the existing allocation owner. Its current
 * fence must bind operator/account, exact durable record, no active/queued work,
 * no resume/history references and its retirement lease on every await. Archive
 * data and historical preparation approvals are never this authority. */
export interface WorkspaceRetirementOwner {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly directory: string;
  readonly rootIdentity: Readonly<{ dev: number; ino: number }>;
  readonly archiveRoot: string;
  readonly previousReceipt?: WorkspaceRetirementReceipt;
  assertCurrent(): Promise<void>;
  record(receipt: WorkspaceRetirementReceipt): Promise<void>;
  /** Existing current effect boundary owns removal; no generic force fallback. */
  remove(
    expected: Readonly<{ dev: number; ino: number }>,
    archive: WorkspaceArchive,
  ): Promise<void>;
}
const proofSchema = WorkspaceArchiveSchema.omit({ version: true, directory: true });
function helper(input: object): Promise<z.infer<typeof proofSchema>> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/python3',
      ['-I', '-c', workspacePreservationProgram],
      {
        timeout: 60000,
        maxBuffer: 16384,
        env: { PATH: '/usr/bin:/bin', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' },
      },
      (error, stdout, stderr) => {
        if (error)
          return reject(Error(stderr.trim().split('\n').at(-1) || 'Workspace preservation failed'));
        try {
          resolve(proofSchema.parse(JSON.parse(stdout)));
        } catch (cause) {
          reject(cause);
        }
      },
    );
    child.stdin?.end(JSON.stringify(input));
  });
}
const isSameIdentity = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) =>
  a.dev === b.dev && a.ino === b.ino;
/** A recorded root identity, re-pinned to the volume's current device number.
 * macOS numbers APFS volumes at mount time, so a restart changes `st_dev` while
 * the inode and canonical path still name the same directory. Re-pinned only for
 * that exact directory, on the same volume as its parent (never a mount point
 * of another volume); anything else returns the record for the usual refusal. */
export async function currentRootIdentity(
  path: string,
  recorded: Readonly<{ dev: number; ino: number }>,
): Promise<{ dev: number; ino: number }> {
  const kept = { dev: recorded.dev, ino: recorded.ino };
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (
    !info ||
    info.dev === recorded.dev ||
    info.ino !== recorded.ino ||
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (await realpath(path)) !== path ||
    (await lstat(dirname(path))).dev !== info.dev
  )
    return kept;
  return { dev: info.dev, ino: info.ino };
}
/** The same root across a device renumbering: see {@link currentRootIdentity}. */
export const isSameRootAcrossRestart = (
  a: Readonly<{ dev: number; ino: number }>,
  b: Readonly<{ dev: number; ino: number }>,
) => a.ino === b.ino;
const inside = (path: string, root: string) => {
  const suffix = relative(root, path);
  return (
    suffix === '' || (!suffix.startsWith(`..${sep}`) && suffix !== '..' && !isAbsolute(suffix))
  );
};
async function privateRoot(path: string) {
  canonical.parse(path);
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (await realpath(path)) !== path ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  )
    throw Error('Private canonical archive root required');
}
async function sourceIdentity(path: string, expected: WorkspaceRetirementOwner['rootIdentity']) {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (await realpath(path)) !== path ||
    info.dev !== expected.dev ||
    info.ino !== expected.ino
  )
    throw Object.assign(Error('Workspace identity changed'), {
      code: 'workspace_identity_changed',
    });
}
/** Open editor handles may still write into the retained original tree. Keep
 * those bytes and refuse automatic restoration of an older archive snapshot. */
async function assertRetainedSourceUnchanged(archive: WorkspaceArchive): Promise<void> {
  const retained = join(archive.directory, 'retained-source');
  const exists = await lstat(retained).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!exists) return; // Historical archives predate retained-source retirement.
  const current = await helper({ mode: 'verify', source: retained });
  if (
    current.sha256 !== archive.sha256 ||
    current.files !== archive.files ||
    current.bytes !== archive.bytes
  )
    throw Error(
      'Retained source changed after preservation; reconcile its preserved newer work before restoring',
    );
}
/** Restore to a fresh destination and verify every file, link and mode against
 * the retained digest. Never executes Git/config/hooks or overwrites a checkout. */
export async function restoreWorkspaceArchive(
  archive: WorkspaceArchive,
  destination: string,
  attempt: {
    id: string;
    assertCurrent(): Promise<void>;
    recordPrepared?(rootIdentity: { dev: number; ino: number }): Promise<void>;
  } = {
    id: randomUUID(),
    assertCurrent: async () => {},
  },
): Promise<void> {
  const value = WorkspaceArchiveSchema.parse(archive);
  canonical.parse(destination);
  const { sha256, files, bytes } = value;
  const attemptId = z.uuid().parse(attempt.id);
  const scratch = join(value.directory, `restore-attempt-${attemptId}`);
  const current = attempt.assertCurrent;
  const recordPrepared = attempt.recordPrepared;
  const assertCurrent = async () => {
    if (
      attempt.id !== attemptId ||
      attempt.assertCurrent !== current ||
      attempt.recordPrepared !== recordPrepared
    )
      throw Error('Original restoration attempt changed');
    await current.call(attempt);
  };
  await assertCurrent();
  await privateRoot(value.directory);
  await assertCurrent();
  await assertRetainedSourceUnchanged(value);
  await assertCurrent();
  // A failed copy remains private under its journalled attempt. Only a complete,
  // verified tree can ever become the live checkout; retries use fresh attempts.
  await helper({
    mode: 'restore',
    source: join(value.directory, 'checkout'),
    destination: scratch,
    proof: { sha256, files, bytes },
  });
  await assertCurrent();
  const copied = await lstat(scratch);
  await assertCurrent();
  if (recordPrepared) {
    await recordPrepared.call(attempt, { dev: copied.dev, ino: copied.ino });
    await assertCurrent();
  }
  await assertRetainedSourceUnchanged(value);
  await assertCurrent();
  await helper({
    mode: 'publish',
    source: scratch,
    destination,
    identity: { dev: copied.dev, ino: copied.ino },
    proof: { sha256, files, bytes },
  });
  await assertCurrent();
  await assertRetainedSourceUnchanged(value);
  await assertCurrent();
}
/** Read-only reconciliation for a restore interrupted before its final journal
 * write. Only exact archive equality can qualify the existing restored bytes. */
export async function verifyWorkspaceArchiveRestoration(
  archive: WorkspaceArchive,
  directory: string,
): Promise<void> {
  const value = WorkspaceArchiveSchema.parse(archive);
  await assertRetainedSourceUnchanged(value);
  const actual = await helper({ mode: 'verify', source: canonical.parse(directory) });
  if (
    actual.sha256 !== value.sha256 ||
    actual.files !== value.files ||
    actual.bytes !== value.bytes
  )
    throw Error('Restored workspace differs from retained archive');
}
/** Retire the original inode tree into its owned archive on the same filesystem.
 * Never unlink user data: post-proof writes through editor handles remain in
 * retained-source and must be reconciled before restoring. */
export async function removePreservedWorkspace(
  directory: string,
  expected: WorkspaceRetirementOwner['rootIdentity'],
  archive: WorkspaceArchive,
): Promise<void> {
  const value = WorkspaceArchiveSchema.parse(archive);
  await privateRoot(value.directory);
  const proof = { sha256: value.sha256, files: value.files, bytes: value.bytes };
  const archived = await helper({ mode: 'verify', source: join(value.directory, 'checkout') });
  if (JSON.stringify(archived) !== JSON.stringify(proof))
    throw Error('Retained archive verification failed');
  await helper({
    mode: 'remove',
    source: canonical.parse(directory),
    identity: identity.parse(expected),
    retainedSource: join(value.directory, 'retained-source'),
    proof,
  });
}
export async function retireOwnedWorkspace(
  owner: WorkspaceRetirementOwner,
): Promise<WorkspaceRetirementReceipt> {
  if (!Object.isFrozen(owner)) throw Error('Original workspace retirement owner required');
  const { assertCurrent, record, remove } = owner;
  const previousReceipt =
    owner.previousReceipt && WorkspaceRetirementReceiptSchema.parse(owner.previousReceipt);
  const base = WorkspaceRetirementReceiptSchema.parse({
    version: 1,
    operationId: owner.operationId,
    workspaceId: owner.workspaceId,
    directory: owner.directory,
    rootIdentity: owner.rootIdentity,
    state: 'archiving',
    ...(previousReceipt?.archiveAttempts
      ? { archiveAttempts: previousReceipt.archiveAttempts }
      : {}),
  });
  const archiveRoot = canonical.parse(owner.archiveRoot);
  const archiveDirectory = join(archiveRoot, base.operationId);
  if (inside(archiveRoot, base.directory) || inside(base.directory, archiveRoot))
    throw Error('Archive and workspace must have separate ownership roots');
  const current = async () => {
    if (
      owner.assertCurrent !== assertCurrent ||
      owner.record !== record ||
      owner.remove !== remove ||
      owner.operationId !== base.operationId ||
      owner.workspaceId !== base.workspaceId ||
      owner.directory !== base.directory ||
      owner.rootIdentity.dev !== base.rootIdentity.dev ||
      owner.rootIdentity.ino !== base.rootIdentity.ino ||
      owner.archiveRoot !== archiveRoot
    )
      throw Error('Original workspace retirement owner changed');
    await assertCurrent.call(owner);
  };
  const retain = async (receipt: WorkspaceRetirementReceipt) => {
    await current();
    await record.call(owner, structuredClone(receipt));
    await current();
  };
  if (
    previousReceipt &&
    (previousReceipt.operationId !== base.operationId ||
      previousReceipt.workspaceId !== base.workspaceId ||
      previousReceipt.directory !== base.directory ||
      !isSameIdentity(previousReceipt.rootIdentity, base.rootIdentity))
  )
    throw Error('Original retirement receipt required');
  await current();
  await privateRoot(archiveRoot);
  await current();
  let archive: WorkspaceArchive;
  if (owner.previousReceipt?.state === 'verified' || owner.previousReceipt?.state === 'retired') {
    const previous = previousReceipt!;
    if (
      previous.operationId !== base.operationId ||
      previous.workspaceId !== base.workspaceId ||
      previous.directory !== base.directory ||
      previous.rootIdentity.dev !== base.rootIdentity.dev ||
      previous.rootIdentity.ino !== base.rootIdentity.ino ||
      !previous.archive ||
      !(
        previous.archive.directory === archiveDirectory ||
        previous.archiveAttempts?.some(
          (id) => previous.archive!.directory === join(archiveDirectory, id),
        )
      )
    )
      throw Error('Original retirement receipt required');
    archive = previous.archive;
    await privateRoot(archiveDirectory);
    await current();
    await privateRoot(archive.directory);
    await current();
    const proof = await helper({ mode: 'verify', source: join(archive.directory, 'checkout') });
    if (
      JSON.stringify(proof) !==
      JSON.stringify({ sha256: archive.sha256, files: archive.files, bytes: archive.bytes })
    )
      throw Error('Retained archive verification failed');
    await current();
    try {
      await sourceIdentity(base.directory, base.rootIdentity);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const retired = { ...base, state: 'retired' as const, archive };
      await retain(retired);
      return retired;
    }
  } else {
    await sourceIdentity(base.directory, base.rootIdentity);
    await current();
    if ((base.archiveAttempts?.length ?? 0) >= 100)
      throw Error('Archive attempt retention limit reached; reconcile retained attempts');
    const attemptId = randomUUID();
    base.archiveAttempts = [...(base.archiveAttempts ?? []), attemptId];
    await retain(base);
    await mkdir(archiveDirectory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST' || !previousReceipt) throw error;
    });
    await current();
    await privateRoot(archiveDirectory);
    await current();
    const attemptDirectory = join(archiveDirectory, attemptId);
    await mkdir(attemptDirectory, { mode: 0o700 });
    await current();
    const proof = await helper({
      mode: 'archive',
      source: base.directory,
      destination: join(attemptDirectory, 'checkout'),
      identity: base.rootIdentity,
    });
    await current();
    archive = WorkspaceArchiveSchema.parse({ version: 1, directory: attemptDirectory, ...proof });
    const restore = join(attemptDirectory, 'restore-verification');
    await restoreWorkspaceArchive(archive, restore, { id: randomUUID(), assertCurrent: current });
    await current();
    // Only this freshly created verification copy is disposable scratch. The
    // durable archive/source survive every failure and all uncertain operations.
    await rm(restore, { recursive: true });
    await current();
    await retain({ ...base, state: 'verified', archive });
  }
  const actual = await helper({
    mode: 'verify',
    source: base.directory,
    identity: base.rootIdentity,
  });
  if (
    actual.sha256 !== archive.sha256 ||
    actual.files !== archive.files ||
    actual.bytes !== archive.bytes
  )
    throw Error('Workspace changed after preservation');
  await current();
  await sourceIdentity(base.directory, base.rootIdentity);
  await current();
  await remove.call(owner, base.rootIdentity, archive);
  await current();
  const retired = { ...base, state: 'retired' as const, archive };
  await retain(retired);
  return retired;
}

/** Fresh exclusive authority for a Git-native retirement. Same fence contract as
 * WorkspaceRetirementOwner; removal is owned by the inspection fence. */
export interface GitWorkspaceRetirementOwner {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly directory: string;
  readonly rootIdentity: Readonly<{ dev: number; ino: number }>;
  readonly archiveRoot: string;
  readonly previousReceipt?: WorkspaceRetirementReceipt;
  /** Logged with the deletion, for example `chat-removal`. */
  readonly reason?: string;
  assertCurrent(): Promise<void>;
  record(receipt: WorkspaceRetirementReceipt): Promise<void>;
}

const manifestDigest = async (directory: string) =>
  createHash('sha256')
    .update(await readFile(join(directory, 'manifest.json')))
    .digest('hex');

/** Retire a Git workspace (independent clone or linked worktree) by keeping only
 * a verified bundle/patch/ignored-file snapshot, then deleting the checkout. Each
 * attempt writes a fresh snapshot directory under the operation; an interrupted
 * attempt is retained and never reused. After a verified snapshot, a retry
 * deletes only if a fresh inspection still matches the snapshot fingerprint. */
export async function retireOwnedGitWorkspace(
  owner: GitWorkspaceRetirementOwner,
): Promise<WorkspaceRetirementReceipt> {
  if (!Object.isFrozen(owner)) throw Error('Original workspace retirement owner required');
  const { assertCurrent, record } = owner;
  const previous =
    owner.previousReceipt && WorkspaceRetirementReceiptSchema.parse(owner.previousReceipt);
  const base = WorkspaceRetirementReceiptSchema.parse({
    version: 1,
    operationId: owner.operationId,
    workspaceId: owner.workspaceId,
    directory: owner.directory,
    rootIdentity: owner.rootIdentity,
    state: 'archiving',
    ...(previous?.archiveAttempts ? { archiveAttempts: previous.archiveAttempts } : {}),
  });
  if (
    previous &&
    (previous.operationId !== base.operationId ||
      previous.workspaceId !== base.workspaceId ||
      previous.directory !== base.directory ||
      !isSameIdentity(previous.rootIdentity, base.rootIdentity) ||
      previous.archive)
  )
    throw Error('Original retirement receipt required');
  const archiveRoot = canonical.parse(owner.archiveRoot);
  const archiveDirectory = join(archiveRoot, base.operationId);
  if (inside(archiveRoot, base.directory) || inside(base.directory, archiveRoot))
    throw Error('Archive and workspace must have separate ownership roots');
  const current = async () => {
    if (
      owner.assertCurrent !== assertCurrent ||
      owner.record !== record ||
      owner.operationId !== base.operationId ||
      owner.directory !== base.directory ||
      owner.archiveRoot !== archiveRoot
    )
      throw Error('Original workspace retirement owner changed');
    await assertCurrent.call(owner);
  };
  const retain = async (receipt: WorkspaceRetirementReceipt) => {
    await current();
    await record.call(owner, structuredClone(receipt));
    await current();
  };
  const ownedSnapshot = (snapshot: GitWorkspaceSnapshot) =>
    !!previous?.archiveAttempts?.some((id) => snapshot.directory === join(archiveDirectory, id));
  await current();
  await privateRoot(archiveRoot);
  await current();
  if (previous?.snapshot && previous.state !== 'archiving') {
    const snapshot = previous.snapshot;
    if (!ownedSnapshot(snapshot)) throw Error('Original retirement receipt required');
    if ((await manifestDigest(snapshot.directory)) !== snapshot.manifestSha256)
      throw Error('Retained snapshot verification failed');
    await current();
    const sourcePresent = await sourceIdentity(base.directory, base.rootIdentity).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      },
    );
    if (!sourcePresent) {
      const retired = { ...base, state: 'retired' as const, snapshot };
      await retain(retired);
      return retired;
    }
    if (previous.state === 'retired') throw Error('A retired workspace directory reappeared');
    const manifest = await readGitSnapshotManifest(snapshot.directory);
    const inspection = await inspectGitWorkspace(base.directory);
    await current();
    if (!inspection.refusal && inspection.fingerprint === manifest.fingerprint) {
      await removeInspectedWorkspace(inspection, {
        reason: owner.reason ?? 'task-retirement',
        snapshot: snapshot.directory,
      });
      await current();
      const retired = { ...base, state: 'retired' as const, snapshot };
      await retain(retired);
      return retired;
    }
    // Changed after the verified snapshot: keep it and take a fresh one.
  }
  await sourceIdentity(base.directory, base.rootIdentity);
  await current();
  if ((base.archiveAttempts?.length ?? 0) >= 100)
    throw Error('Archive attempt retention limit reached; reconcile retained attempts');
  const attemptId = randomUUID();
  base.archiveAttempts = [...(base.archiveAttempts ?? []), attemptId];
  await retain(base);
  await mkdir(archiveDirectory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST' || !previous) throw error;
  });
  await current();
  await privateRoot(archiveDirectory);
  await current();
  const inspection = await inspectGitWorkspace(base.directory);
  if (inspection.refusal)
    throw new GitRetirementError(inspection.refusal.code, inspection.refusal.detail);
  await current();
  const destination = join(archiveDirectory, attemptId);
  await snapshotInspectedWorkspace(inspection, destination);
  await current();
  const snapshot = GitWorkspaceSnapshotSchema.parse({
    version: 2,
    directory: destination,
    manifestSha256: await manifestDigest(destination),
    clean: inspection.cleanAndPushed,
  });
  await retain({ ...base, state: 'verified', snapshot });
  await sourceIdentity(base.directory, base.rootIdentity);
  await current();
  await removeInspectedWorkspace(inspection, {
    reason: owner.reason ?? 'task-retirement',
    snapshot: snapshot.directory,
  });
  await current();
  const retired = { ...base, state: 'retired' as const, snapshot };
  await retain(retired);
  return retired;
}

/** Restore a Git snapshot into private scratch beside it, journal the scratch
 * identity, then publish it to the destination with an exclusive rename. */
export async function restoreOwnedGitSnapshot(
  snapshot: GitWorkspaceSnapshot,
  destination: string,
  attempt: {
    id: string;
    assertCurrent(): Promise<void>;
    recordPrepared?(rootIdentity: { dev: number; ino: number }): Promise<void>;
  },
  options: RestoreGitSnapshotOptions = {},
): Promise<void> {
  const value = GitWorkspaceSnapshotSchema.parse(snapshot);
  canonical.parse(destination);
  const attemptId = z.uuid().parse(attempt.id);
  const scratch = join(value.directory, `restore-attempt-${attemptId}`);
  const current = attempt.assertCurrent;
  const recordPrepared = attempt.recordPrepared;
  const assertCurrent = async () => {
    if (
      attempt.id !== attemptId ||
      attempt.assertCurrent !== current ||
      attempt.recordPrepared !== recordPrepared
    )
      throw Error('Original restoration attempt changed');
    await current.call(attempt);
  };
  await assertCurrent();
  await privateRoot(value.directory);
  if ((await manifestDigest(value.directory)) !== value.manifestSha256)
    throw Error('Retained snapshot verification failed');
  const manifest = await readGitSnapshotManifest(value.directory);
  if (manifest.kind !== 'independent')
    throw Error('Linked worktree snapshots are restored from their source repository');
  await assertCurrent();
  await restoreGitWorkspaceSnapshot(value.directory, scratch, options, manifest);
  await assertCurrent();
  const copied = await lstat(scratch);
  await assertCurrent();
  if (recordPrepared) {
    await recordPrepared.call(attempt, { dev: copied.dev, ino: copied.ino });
    await assertCurrent();
  }
  const proof = await helper({ mode: 'verify', source: scratch });
  await assertCurrent();
  await helper({
    mode: 'publish',
    source: scratch,
    destination,
    identity: { dev: copied.dev, ino: copied.ino },
    proof,
  });
  await assertCurrent();
}

/** Read-only check that a restored directory carries the snapshot's commit and branch. */
export async function verifyGitSnapshotRestoration(
  snapshot: GitWorkspaceSnapshot,
  directory: string,
): Promise<void> {
  const value = GitWorkspaceSnapshotSchema.parse(snapshot);
  if ((await manifestDigest(value.directory)) !== value.manifestSha256)
    throw Error('Retained snapshot verification failed');
  const manifest = await readGitSnapshotManifest(value.directory);
  const restored = await inspectGitWorkspace(canonical.parse(directory));
  if (restored.head !== manifest.head || restored.branch !== manifest.branch)
    throw Error('Restored workspace differs from retained snapshot');
}
