import { constants, type Dirent } from 'node:fs';
import { lstat, open, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { foreignEntries } from '../scripts/lib/tagged-output.mjs';
import { measureBucket } from './disk-guard.js';
import {
  GitRetirementError,
  REGENERABLE_DIRECTORY_NAMES,
  findCheckoutInCache,
  gitIgnoredDirectories,
  inspectGitWorkspace,
  inspectTaggedDirectory,
  removeTree,
  retireGitWorkspace,
  type GitWorkspaceInspection,
} from './git-workspace-retirement.js';
import { createLogger, type Logger } from './logger.js';
import { BUILD_CACHE_DIRECTORIES } from './workspace-build-caches.js';

const log = createLogger('disk-retention');
const DAY_MS = 86_400_000;
/** `.mitzo-devtools` children dropped from idle workspaces. Toolchains stay so a
 * resumed chat only reinstalls dependencies (matches the manual reclaim script).
 * Build caches are store clones that the next turn provisions again. */
const IDLE_DEVTOOLS_CACHES = new Set([
  'tmp',
  'cache',
  'node-gyp',
  'browsers',
  ...BUILD_CACHE_DIRECTORIES,
]);
const ACTIVITY_SCAN_LIMIT = 50_000;
const CACHE_SCAN_DEPTH = 8;
/** Left in a chat's directory to say where its retired checkouts went. */
const RETIRED_NOTE = 'RETIRED-CHECKOUTS.md';

export interface RetentionPolicy {
  /** apply: act (deploy.sh sets it when the operator has not chosen a mode);
   * report (server fallback): decide and log only; off: do not sweep. */
  mode: 'apply' | 'report' | 'off';
  /** Idle hours before tagged build output (Cargo's target/) is dropped. It is
   * the largest cache and rebuilds in about a minute, so it goes before the rest. */
  buildOutputIdleHours: number;
  cacheIdleDays: number;
  retireIdleDays: number;
  snapshotRetentionDays: number;
  archivePruneDays: number;
}

export function resolveRetentionPolicy(
  env: Record<string, string | undefined> = process.env,
): RetentionPolicy {
  const duration = (name: string, fallback: number) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const mode = env.MITZO_DISK_RETENTION;
  return {
    mode: mode === 'apply' || mode === 'off' ? mode : 'report',
    buildOutputIdleHours: duration('MITZO_RETENTION_BUILD_OUTPUT_IDLE_HOURS', 12),
    cacheIdleDays: duration('MITZO_RETENTION_CACHE_IDLE_DAYS', 3),
    retireIdleDays: duration('MITZO_RETENTION_RETIRE_IDLE_DAYS', 14),
    snapshotRetentionDays: duration('MITZO_RETENTION_SNAPSHOT_DAYS', 180),
    archivePruneDays: duration('MITZO_RETENTION_ARCHIVE_PRUNE_DAYS', 7),
  };
}

/** One workspace and what its owners say about it. `owned` retirement goes
 * through the workspace's existing owner (which rechecks its own authority);
 * `direct` is a Git retirement for session worktrees and unowned directories;
 * `contents` retires each Git checkout inside an ordinary chat's directory and
 * keeps the directory, whose identity the chat needs to resume. */
export interface RetentionTarget {
  directory: string;
  bucket: string;
  owner: 'live' | 'uncertain' | 'stopped' | 'unowned';
  ownerReason: string;
  /** The owning chat was closed or removed, or no chat owns the directory. */
  closed: boolean;
  retirement: 'owned' | 'direct' | 'contents' | 'none';
  retire?(): Promise<void>;
  /** `contents`: the owner's own stopped-work check; throws to refuse. */
  assertStopped?(): void;
  /** Newest message in any chat that references the directory. */
  lastUsedAt?: number;
  /** Chats that reference this directory, rechecked before each effect. */
  sessionIds?: readonly string[];
  /** The Git checkout to inspect when it is nested inside `directory`. */
  inspectDirectory?: string;
}

export type RetentionAction = 'keep' | 'drop-caches' | 'retire' | 'prune';
export interface RetentionDecision {
  directory: string;
  bucket: string;
  action: RetentionAction;
  reason: string;
  /** Why the owner counts as live or uncertain, on keeps decided by the owner. */
  ownerReason?: string;
  /** `unchanged`: an apply sweep found no cache to drop. */
  outcome?: 'applied' | 'unchanged' | 'reported' | 'failed';
  /** Which policy and mode acted, for example `disk-retention:apply`. */
  policy?: string;
  /** Exactly what was deleted. */
  deletedPaths?: string[];
  /** Snapshot keeping anything unpublished from a retired workspace. */
  snapshot?: string;
  /** The same, one per checkout retired from a chat's directory. */
  snapshots?: string[];
  /** Checkouts in a chat's directory that were refused while others retired. */
  retained?: RetainedCheckout[];
  /** Build output or caches left in place because they hold a file their tool did
   * not write, or a Git checkout, with the first one found: Git ignores it, so it
   * may be the only copy. */
  keptBuildOutput?: KeptBuildOutput[];
  /** Why retirement was refused (`retire-refused:<code>`), first line, capped. */
  refusalDetail?: string;
  freedBytes?: number;
  error?: { code: string; stage: string; message?: string };
}
interface KeptBuildOutput {
  path: string;
  holds: string;
}
interface RetainedCheckout {
  path: string;
  code: string;
  detail?: string;
}
export interface RetentionReport {
  mode: RetentionPolicy['mode'];
  /** Set on the dry run that precedes the first apply sweep after each start:
   * what apply mode would do, recorded before it deletes anything. */
  dryRunFor?: 'apply';
  policy: RetentionPolicy;
  startedAt: string;
  finishedAt: string;
  decisions: RetentionDecision[];
  /** Kept workspaces per reason; owner keeps add the owner reason, for example
   * `owner-live:session-running`, so a sweep that keeps everything is visible. */
  kept: Record<string, number>;
  freedBytes: number;
  failed: number;
}

/** The drop-caches reason that removes only tagged build output. */
const BUILD_OUTPUT_REASON = 'idle-build-output';

/** Inactivity, in days, below which no decision changes: the scan stops there. */
const activityHorizonDays = (policy: RetentionPolicy) =>
  Math.min(policy.cacheIdleDays, policy.buildOutputIdleHours / 24);

/** Idle long enough to drop build output, not yet long enough for other caches. */
const inBuildOutputWindow = (target: RetentionTarget, idleDays: number, policy: RetentionPolicy) =>
  target.owner !== 'live' &&
  target.owner !== 'uncertain' &&
  idleDays < policy.cacheIdleDays &&
  idleDays * 24 >= policy.buildOutputIdleHours;

export function planWorkspaceRetention(
  target: RetentionTarget,
  facts: {
    idleDays: number;
    /** Days since a referencing chat was last used; unset when not recorded. */
    usedDays?: number;
    merged?: boolean;
    refusal?: string;
    /** Set for `contents`: how many checkouts can be retired. */
    checkouts?: number;
    /** Set in the build-output window: whether tagged build output exists. */
    hasBuildOutput?: boolean;
    /** Set with it: whether some was left because it holds other files. */
    keptBuildOutput?: boolean;
  },
  policy: RetentionPolicy,
): { action: RetentionAction; reason: string } {
  if (target.owner === 'live') return { action: 'keep', reason: 'owner-live' };
  if (target.owner === 'uncertain') return { action: 'keep', reason: 'owner-uncertain' };
  if (facts.idleDays < policy.cacheIdleDays) {
    if (facts.idleDays * 24 < policy.buildOutputIdleHours)
      return { action: 'keep', reason: 'recently-active' };
    return facts.hasBuildOutput === false
      ? {
          action: 'keep',
          reason: facts.keptBuildOutput ? 'build-output-holds-other-files' : 'no-build-output',
        }
      : { action: 'drop-caches', reason: BUILD_OUTPUT_REASON };
  }
  if (facts.idleDays < policy.retireIdleDays) return { action: 'drop-caches', reason: 'idle' };
  if (target.retirement === 'none')
    return { action: 'drop-caches', reason: 'retirement-unsupported' };
  // A chat can be used without changing a file.
  if (facts.usedDays !== undefined && facts.usedDays < policy.retireIdleDays)
    return { action: 'drop-caches', reason: 'chat-used-recently' };
  if (facts.refusal) return { action: 'drop-caches', reason: `retire-refused:${facts.refusal}` };
  if (facts.checkouts === 0) return { action: 'drop-caches', reason: 'no-checkout-to-retire' };
  // Unmerged work is not lost: retirement keeps it in a verified snapshot.
  return {
    action: 'retire',
    reason: target.closed
      ? 'closed-and-idle'
      : facts.merged
        ? 'merged-and-idle'
        : 'unmerged-and-idle',
  };
}

const isCache = (name: string, parent: string) =>
  REGENERABLE_DIRECTORY_NAMES.has(name) ||
  (basename(parent) === '.mitzo-devtools' && IDLE_DEVTOOLS_CACHES.has(name));

/** Newest modification outside caches, tagged build output and Git metadata,
 * in days: a build is not editing activity. Of build output that holds files its
 * tool did not write, only those files count. */
async function idleDays(
  directory: string,
  now: number,
  recentDays: number,
): Promise<number | undefined> {
  const recent = now - recentDays * DAY_MS;
  let newest = (await lstat(directory)).mtimeMs;
  let visited = 0;
  // Stops early once anything recent is seen: the workspace is kept either way.
  const walk = async (
    paths: Iterable<string> | AsyncIterable<string>,
  ): Promise<'done' | 'recent' | 'truncated'> => {
    for await (const path of paths) {
      if (++visited > ACTIVITY_SCAN_LIMIT) return 'truncated';
      const name = basename(path);
      if (name === '.git' || isCache(name, dirname(path))) continue;
      const info = await lstat(path).catch(() => undefined);
      if (!info) continue;
      const tagged = info.isDirectory() ? await inspectTaggedDirectory(path) : undefined;
      if (tagged?.regenerable) continue;
      // A build changes the directory itself too, so only the other files count.
      if (!tagged?.foreign) newest = Math.max(newest, info.mtimeMs);
      if (newest > recent) return 'recent';
      if (tagged) {
        const result = await walk(tagged.foreign ? foreignEntries(path) : await children(path));
        if (result !== 'done') return result;
      }
    }
    return 'done';
  };
  const children = async (path: string) => (await readdir(path)).map((name) => join(path, name));
  if (newest <= recent && (await walk(await children(directory))) === 'truncated') return undefined;
  return Math.max(0, (now - newest) / DAY_MS);
}

/** An empty .git directory is not a repository. */
async function isRepository(path: string, entries: readonly Dirent[]): Promise<boolean> {
  const git = entries.find((entry) => entry.name === '.git');
  return (
    !!git &&
    (!git.isDirectory() || !!(await lstat(join(path, '.git', 'HEAD')).catch(() => undefined)))
  );
}

/** The outermost Git checkouts in a chat's directory that can be retired, linked
 * worktrees first so the repository they belong to can follow. One that is
 * refused stays without holding back the others. */
async function findRetirableCheckouts(directory: string): Promise<{
  checkouts: string[];
  retained: RetainedCheckout[];
  merged: boolean;
  error?: GitRetirementError;
}> {
  const found: string[] = [];
  const walk = async (path: string, depth: number): Promise<void> => {
    const entries = await readdir(path, { withFileTypes: true });
    if (await isRepository(path, entries)) return void found.push(path);
    if (depth === CACHE_SCAN_DEPTH) return;
    for (const entry of entries)
      if (entry.isDirectory() && entry.name !== '.git' && !isCache(entry.name, path))
        await walk(join(path, entry.name), depth + 1);
  };
  await walk(directory, 0);
  const linked = new Set<string>();
  const independent: string[] = [];
  let merged = true;
  const retained: RetainedCheckout[] = [];
  let unreadable: GitRetirementError | undefined;
  const inspect = async (path: string, allowWorktrees?: ReadonlySet<string>) => {
    try {
      return await inspectGitWorkspace(path, { allowWorktrees });
    } catch (error) {
      if (!(error instanceof GitRetirementError)) throw error;
      unreadable ??= error;
      retained.push({ path, code: error.code, detail: firstLine(error.message) });
      return undefined;
    }
  };
  const waiting: string[] = [];
  const accept = (path: string, inspection: GitWorkspaceInspection | undefined) => {
    if (!inspection) return;
    if (inspection.refusal)
      retained.push({
        path,
        code: inspection.refusal.code,
        detail: firstLine(inspection.refusal.detail),
      });
    else if (inspection.kind === 'linked' && path === directory)
      retained.push({ path, code: 'linked_directory_not_keepable' });
    else {
      merged &&= inspection.merged;
      if (inspection.kind === 'linked') linked.add(path);
      else independent.push(path);
    }
  };
  for (const path of found) {
    const inspection = await inspect(path);
    if (inspection?.refusal?.code === 'linked_worktrees_elsewhere') waiting.push(path);
    else accept(path, inspection);
  }
  for (const path of waiting) accept(path, await inspect(path, linked));
  const checkouts = [...linked, ...independent];
  return {
    checkouts,
    retained,
    merged,
    ...(unreadable ? { error: unreadable } : {}),
  };
}

/** Whether a cache directory may go, looking inside it: also asked again right
 * before it is deleted. `holds` is what keeps it. */
async function inspectCache(path: string): Promise<{ removable: boolean; holds?: string }> {
  if (isCache(basename(path), dirname(path))) {
    const holds = await findCheckoutInCache(path);
    return holds ? { removable: false, holds } : { removable: true };
  }
  const { regenerable, foreign, checkout } = await inspectTaggedDirectory(path);
  return { removable: regenerable, holds: foreign ?? checkout };
}

/** Cache directories that are safe to drop. `.mitzo-devtools` caches are
 * Mitzo's own setup output. Any other cache-named or tagged build-output
 * directory must be ignored by the Git repository that contains it: tracked
 * lookalikes and directories outside any repository are kept. With
 * `buildOutputOnly`, only tagged build output (Cargo's target/) is returned.
 * One that holds a file its tool did not write, or a cache that holds a Git
 * checkout, is in `kept` instead; below it only pure build output still goes.
 * A repository Git cannot read keeps its own candidates (`error`) without
 * protecting caches elsewhere in the workspace. */
async function findCaches(
  directory: string,
  { buildOutputOnly = false }: { buildOutputOnly?: boolean } = {},
): Promise<{ paths: string[]; kept: KeptBuildOutput[]; error?: GitRetirementError }> {
  const devtools: string[] = [];
  const kept: KeptBuildOutput[] = [];
  const candidates = new Map<string, string[]>();
  const walk = async (
    path: string,
    depth: number,
    repository: string | undefined,
    mixed = false,
  ) => {
    if (depth > CACHE_SCAN_DEPTH) return;
    const entries = await readdir(path, { withFileTypes: true });
    const owner = (await isRepository(path, entries)) ? path : repository;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.git') continue;
      const child = join(path, entry.name);
      const named = isCache(entry.name, path);
      // Named caches are never descended into, even when only build output goes.
      // Beside somebody's own files a name proves nothing, so there they are.
      if (named && buildOutputOnly && !mixed) continue;
      const { removable, holds } =
        named && mixed ? { removable: false, holds: undefined } : await inspectCache(child);
      if (!removable) {
        if (holds) kept.push({ path: child, holds });
        if (!named || mixed) await walk(child, depth + 1, owner, mixed || !!holds);
      } else if (named && basename(path) === '.mitzo-devtools') devtools.push(child);
      else if (owner) candidates.set(owner, [...(candidates.get(owner) ?? []), child]);
    }
  };
  await walk(directory, 0, undefined);
  const ignored: string[] = [];
  let unreadable: GitRetirementError | undefined;
  for (const [repository, paths] of candidates) {
    const relative = paths.map((path) => path.slice(repository.length + 1));
    try {
      for (const path of await gitIgnoredDirectories(repository, relative))
        ignored.push(join(repository, path));
    } catch (error) {
      if (!(error instanceof GitRetirementError)) throw error;
      unreadable ??= error;
    }
  }
  return { paths: [...devtools, ...ignored], kept, ...(unreadable ? { error: unreadable } : {}) };
}

async function sizeOf(path: string): Promise<number> {
  const measured = await measureBucket({ name: 'retention', path });
  return measured.available ? measured.bytes : 0;
}

/** Tell a chat that resumes here why a checkout is gone. The chat controls this
 * path, so only a plain file of its own is written: never through a link, and
 * never waiting on a pipe. */
async function appendRetiredNote(directory: string, line: string): Promise<void> {
  const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = constants;
  const unsafe = (cause?: unknown) =>
    new GitRetirementError(
      'retirement_note_unsafe',
      `${RETIRED_NOTE} is not a plain file${cause instanceof Error ? `: ${cause.message}` : ''}`,
    );
  const note = await open(
    join(directory, RETIRED_NOTE),
    O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK,
    0o600,
  ).catch((error: NodeJS.ErrnoException) => {
    throw ['ELOOP', 'ENXIO', 'EISDIR'].includes(error.code ?? '') ? unsafe(error) : error;
  });
  try {
    const info = await note.stat();
    if (!info.isFile() || info.nlink !== 1) throw unsafe();
    await note.appendFile(line);
  } finally {
    await note.close();
  }
}

const MAX_ERROR_MESSAGE = 200;

function firstLine(text: string): string {
  return text.split('\n')[0].trim().slice(0, MAX_ERROR_MESSAGE);
}

/** A failure's code and stage, with the first line of its message (capped) so
 * an unexpected error stays diagnosable from the decision record. */
function failure(error: unknown, stage: string) {
  const code = (error as { code?: unknown })?.code;
  const message = error instanceof Error ? firstLine(error.message) : '';
  return {
    code: typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'retention_failed',
    stage,
    ...(message ? { message } : {}),
  };
}

/** One sweep: decide per workspace, act (or only report), prune expired
 * retention snapshots, and log every non-keep decision with its reason. Every
 * effect rechecks the owner first; any failure retains the workspace. */
export async function runRetentionSweep(input: {
  targets: readonly RetentionTarget[];
  policy: RetentionPolicy;
  snapshotRoot: string;
  assertStillEligible(target: RetentionTarget): Promise<void>;
  now?: () => number;
  /** Settled archive leftovers from the archive owner (see RepositoryWorkspaces). */
  archivePrunes?(): Promise<Array<{ directory: string; reason: string }>>;
  log?: Pick<Logger, 'info' | 'warn'>;
}): Promise<RetentionReport> {
  const logger = input.log ?? log;
  const now = input.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const apply = input.policy.mode === 'apply';
  const policyName = `disk-retention:${input.policy.mode}`;
  const decisions: RetentionDecision[] = [];
  const record = (decision: RetentionDecision) => {
    decisions.push(decision);
    const fields = { ...decision };
    if (decision.outcome === 'failed') {
      logger.warn('disk retention decision failed', fields);
      return;
    }
    if (decision.error) logger.warn('disk retention workspace unreadable', fields);
    if (decision.keptBuildOutput) logger.info('disk retention kept build output', fields);
    // The deletion record: every effect is logged here, readable or not.
    if (decision.action !== 'keep' && decision.outcome !== 'unchanged')
      logger.info('disk retention decision', fields);
  };

  for (const target of input.targets) {
    const base: Pick<
      RetentionDecision,
      'directory' | 'bucket' | 'error' | 'retained' | 'keptBuildOutput' | 'refusalDetail'
    > = {
      directory: target.directory,
      bucket: target.bucket,
    };
    let facts: Parameters<typeof planWorkspaceRetention>[1];
    let checkouts: string[] = [];
    let refused: { code: string; detail?: string } | undefined;
    try {
      const idle =
        target.owner === 'live' || target.owner === 'uncertain'
          ? 0
          : await idleDays(target.directory, now(), activityHorizonDays(input.policy));
      if (idle === undefined) {
        record({ ...base, action: 'keep', reason: 'activity-scan-truncated' });
        continue;
      }
      facts = {
        idleDays: idle,
        ...(target.lastUsedAt === undefined
          ? {}
          : { usedDays: Math.max(0, (now() - target.lastUsedAt) / DAY_MS) }),
      };
      if (inBuildOutputWindow(target, idle, input.policy)) {
        // Only a workspace that has build output gets a decision in this window.
        // An unreadable repository may hold some: the drop then records the failure.
        const buildOutput = await findCaches(target.directory, { buildOutputOnly: true });
        if (buildOutput.kept.length) base.keptBuildOutput = buildOutput.kept;
        facts = {
          ...facts,
          hasBuildOutput: buildOutput.paths.length > 0 || !!buildOutput.error,
          keptBuildOutput: buildOutput.kept.length > 0,
        };
      }
      if (
        Math.min(idle, facts.usedDays ?? idle) >= input.policy.retireIdleDays &&
        target.retirement !== 'none' &&
        target.owner !== 'live' &&
        target.owner !== 'uncertain'
      ) {
        // A repository Git cannot read is never retired, but its caches still go.
        if (target.retirement === 'contents') {
          const found = await findRetirableCheckouts(target.directory);
          checkouts = found.checkouts;
          if (checkouts.length && found.retained.length) base.retained = found.retained;
          if (found.error) base.error = failure(found.error, 'inspect');
          refused = checkouts.length ? undefined : found.retained[0];
          facts = {
            ...facts,
            merged: found.merged,
            refusal: refused?.code,
            checkouts: checkouts.length,
          };
        } else {
          const inspection = await inspectGitWorkspace(
            target.inspectDirectory ?? target.directory,
          ).catch((error: unknown) => {
            if (!(error instanceof GitRetirementError)) throw error;
            base.error = failure(error, 'inspect');
            return { merged: false, refusal: { code: error.code, detail: error.message } };
          });
          refused = inspection.refusal;
          facts = { ...facts, merged: inspection.merged, refusal: refused?.code };
        }
        if (refused?.detail) base.refusalDetail = firstLine(refused.detail);
        // Borrowed objects are gone: as unreadable as a Git failure, so it is
        // warned about on every sweep, naming the missing directory.
        if (refused?.code === 'alternates_missing' && !base.error)
          base.error = { code: refused.code, stage: 'inspect', message: base.refusalDetail };
      }
    } catch (error) {
      record({
        ...base,
        action: 'keep',
        reason: 'inspection-failed',
        outcome: 'failed',
        error: failure(error, 'inspect'),
      });
      continue;
    }
    const plan = planWorkspaceRetention(target, facts, input.policy);
    if (plan.action === 'keep' || !apply) {
      record({
        ...base,
        ...plan,
        ...(plan.reason === 'owner-live' || plan.reason === 'owner-uncertain'
          ? { ownerReason: target.ownerReason }
          : {}),
        ...(plan.action === 'keep' ? {} : { outcome: 'reported' as const }),
      });
      continue;
    }
    // Everything actually deleted is recorded, including before a later failure.
    const deletedPaths: string[] = [];
    let freed = 0;
    let snapshot: string | undefined;
    const snapshots: string[] = [];
    const operation = `${target.bucket}-${basename(target.directory)}-${now()}`;
    const retireDirectly = async (directory: string, operationId: string) =>
      (
        await retireGitWorkspace(directory, {
          archiveRoot: input.snapshotRoot,
          operationId: operationId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 128),
          // Only an ordinary chat's own directory is kept.
          keepDirectory: target.retirement === 'contents' && directory === target.directory,
          assertCurrent: async () => {
            await input.assertStillEligible(target);
            target.assertStopped?.();
          },
          reason: `disk-retention:${plan.reason}`,
        })
      ).snapshot.directory;
    const effect: typeof base & typeof plan & { policy: string } = {
      ...base,
      ...plan,
      policy: policyName,
    };
    try {
      await input.assertStillEligible(target);
      if (plan.action === 'drop-caches') {
        const buildOutputOnly = plan.reason === BUILD_OUTPUT_REASON;
        const caches = await findCaches(target.directory, { buildOutputOnly });
        if (caches.kept.length) effect.keptBuildOutput = caches.kept;
        const kept = [...caches.kept];
        for (const cache of caches.paths) {
          const bytes = await sizeOf(cache);
          // Measuring and earlier deletions take time: ask again who uses the
          // workspace and what the cache holds, right before it goes.
          await input.assertStillEligible(target);
          const current = await inspectCache(cache);
          if (!current.removable) {
            kept.push({ path: cache, holds: current.holds ?? cache });
            effect.keptBuildOutput = kept;
            continue;
          }
          await input.assertStillEligible(target); // looking inside takes time too
          await removeTree(cache);
          deletedPaths.push(cache);
          freed += bytes;
        }
        if (caches.error) throw caches.error;
      } else if (target.retirement === 'contents') {
        target.assertStopped?.();
        for (const [index, checkout] of checkouts.entries()) {
          const bytes = await sizeOf(checkout);
          const kept = await retireDirectly(checkout, `${operation}-${index}`);
          snapshots.push(kept);
          deletedPaths.push(checkout);
          freed += bytes;
          await appendRetiredNote(
            target.directory,
            `- ${relative(target.directory, checkout) || '.'}: removed after ${input.policy.retireIdleDays} idle days. Clone it again to continue. Unpublished commits and uncommitted changes are in snapshot ${basename(kept)}, which the operator can restore for ${input.policy.snapshotRetentionDays} days from ${new Date(now()).toISOString().slice(0, 10)}.\n`,
          );
        }
      } else {
        const bytes = await sizeOf(target.directory);
        if (target.retirement === 'owned') await target.retire!();
        else snapshot = await retireDirectly(target.directory, operation);
        deletedPaths.push(target.inspectDirectory ?? target.directory);
        freed = bytes;
      }
      record({
        ...effect,
        outcome: deletedPaths.length ? 'applied' : 'unchanged',
        freedBytes: freed,
        deletedPaths,
        ...(snapshot ? { snapshot } : {}),
        ...(snapshots.length ? { snapshots } : {}),
      });
    } catch (error) {
      record({
        ...effect,
        outcome: 'failed',
        error: failure(error, plan.action),
        ...(deletedPaths.length ? { deletedPaths, freedBytes: freed } : {}),
        ...(snapshots.length ? { snapshots } : {}),
      });
    }
  }

  const prune = async (
    directory: string,
    bucket: string,
    reason: string,
    retentionDays: number,
  ) => {
    const base = { directory, bucket, action: 'prune' as const, reason, policy: policyName };
    try {
      const ageDays = (now() - (await lstat(directory)).mtimeMs) / DAY_MS;
      if (ageDays < retentionDays) return;
      if (!apply) return record({ ...base, outcome: 'reported' });
      const freed = await sizeOf(directory);
      await rm(directory, { recursive: true });
      record({ ...base, outcome: 'applied', freedBytes: freed, deletedPaths: [directory] });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      record({ ...base, outcome: 'failed', error: failure(error, 'prune') });
    }
  };
  const snapshots = await readdir(input.snapshotRoot, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT')
        logger.warn('retention snapshot inventory failed', failure(error, 'prune'));
      return [];
    },
  );
  for (const entry of snapshots)
    if (entry.isDirectory())
      await prune(
        join(input.snapshotRoot, entry.name),
        'retention-snapshots',
        'snapshot-expired',
        input.policy.snapshotRetentionDays,
      );
  // Leftovers the archive owner has declared settled: superseded archives,
  // interrupted attempts and restore scratch of finished operations.
  let leftovers: Array<{ directory: string; reason: string }> = [];
  try {
    leftovers = (await input.archivePrunes?.()) ?? [];
  } catch (error) {
    logger.warn('archive prune inventory failed', failure(error, 'archive-inventory'));
  }
  for (const leftover of leftovers)
    await prune(leftover.directory, 'archives', leftover.reason, input.policy.archivePruneDays);

  const kept: Record<string, number> = {};
  for (const decision of decisions)
    if (decision.action === 'keep') {
      const key = decision.ownerReason
        ? `${decision.reason}:${decision.ownerReason}`
        : decision.reason;
      kept[key] = (kept[key] ?? 0) + 1;
    }
  const report: RetentionReport = {
    mode: input.policy.mode,
    policy: input.policy,
    startedAt,
    finishedAt: new Date(now()).toISOString(),
    decisions,
    kept,
    freedBytes: decisions.reduce((total, decision) => total + (decision.freedBytes ?? 0), 0),
    failed: decisions.filter((decision) => decision.outcome === 'failed').length,
  };
  logger.info('disk retention sweep', {
    mode: report.mode,
    decisions: decisions.length,
    applied: decisions.filter((decision) => decision.outcome === 'applied').length,
    unchanged: decisions.filter((decision) => decision.outcome === 'unchanged').length,
    failed: report.failed,
    freedBytes: report.freedBytes,
    kept,
  });
  return report;
}

/** Periodic sweep. The latest report is kept for /api/disk. In apply mode the
 * first sweep after each start is a dry run: its decisions (what would be
 * dropped, retired or pruned, and why) are logged and kept as the preview in
 * /api/disk, so the first deletions after a deploy are auditable before they
 * happen. The next sweep applies. */
export function startDiskRetention(input: {
  policy: RetentionPolicy;
  snapshotRoot: string;
  collectTargets(): Promise<RetentionTarget[]>;
  archivePrunes?(): Promise<Array<{ directory: string; reason: string }>>;
  assertStillEligible(target: RetentionTarget): Promise<void>;
  intervalMs?: number;
  initialDelayMs?: number;
  log?: Pick<Logger, 'info' | 'warn'>;
}): {
  report(): RetentionReport | undefined;
  /** The dry run that preceded the first apply sweep, if any. */
  preview(): RetentionReport | undefined;
  runNow(): Promise<RetentionReport | undefined>;
  stop(): void;
} {
  const logger = input.log ?? log;
  let last: RetentionReport | undefined;
  let preview: RetentionReport | undefined;
  let running: Promise<RetentionReport | undefined> | undefined;
  const sweep = async (policy: RetentionPolicy) =>
    runRetentionSweep({
      targets: await input.collectTargets(),
      policy,
      snapshotRoot: input.snapshotRoot,
      assertStillEligible: input.assertStillEligible,
      archivePrunes: input.archivePrunes,
      log: logger,
    });
  const run = () => {
    if (input.policy.mode === 'off') return Promise.resolve(undefined);
    running ??= (async () => {
      try {
        if (input.policy.mode === 'apply' && !preview) {
          const dryRun = await sweep({ ...input.policy, mode: 'report' });
          const would = (action: RetentionAction) =>
            dryRun.decisions.filter((decision) => decision.action === action).length;
          logger.info('disk retention dry run before first apply', {
            mode: 'apply',
            wouldDropCaches: would('drop-caches'),
            wouldRetire: would('retire'),
            wouldPrune: would('prune'),
            failed: dryRun.failed,
          });
          preview = { ...dryRun, dryRunFor: 'apply' };
          last = preview;
          return structuredClone(last);
        }
        last = await sweep(input.policy);
        return last;
      } catch (error) {
        logger.warn('disk retention sweep failed', failure(error, 'sweep'));
        return undefined;
      } finally {
        running = undefined;
      }
    })();
    return running;
  };
  const first = setTimeout(() => void run(), input.initialDelayMs ?? 10 * 60_000);
  const timer = setInterval(() => void run(), input.intervalMs ?? 6 * 3600_000);
  first.unref?.();
  timer.unref?.();
  if (input.policy.mode === 'off') logger.info('disk retention disabled', { mode: 'off' });
  return {
    report: () => (last ? structuredClone(last) : undefined),
    preview: () => (preview ? structuredClone(preview) : undefined),
    runNow: run,
    stop() {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
