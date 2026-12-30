import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { RetentionTarget } from './disk-retention.js';
import type { WorkspaceLifecycleClaim } from './workspace-lifecycle.js';

/** Current owner facts, read from the session registry and event store. */
export interface RetentionOwnerFacts {
  isRunning(sessionId: string): boolean;
  session(sessionId: string): {
    isActive: boolean;
    executionPhase: string | null;
    closedBy: string | null;
    isHidden: boolean;
    /** When the chat last had a message; null before that was recorded. */
    lastSpeakerAt?: number | null;
  } | null;
  hasUncertainCommand(sessionId: string): boolean;
  /** Working directories and worktrees of every session the registry holds. */
  liveDirectories(): ReadonlySet<string>;
}

export interface RetentionOwner {
  owner: RetentionTarget['owner'];
  ownerReason: string;
  closed: boolean;
  sessionIds: string[];
  lastUsedAt?: number;
}

/** `path` is `directory` or inside it. */
export function isWithinDirectory(path: string, directory: string): boolean {
  return (
    path === directory || path.startsWith(directory.endsWith(sep) ? directory : directory + sep)
  );
}

/** Reuses the lifecycle inventory claims. Every claim and live session path at
 * or inside the directory counts, so a nested owner (for example a repository
 * task at `repo-<id>/mgmt`) protects its parent. A live path that only contains
 * the directory does not: a session whose cwd is the repository root would
 * otherwise mark every workspace under it live and retention would reclaim
 * nothing. The directory's own owners are still checked through its claims.
 * Anything that might be running or is not settled is `live` or `uncertain`,
 * which the policy never touches. */
export function classifyRetentionOwner(
  claim: WorkspaceLifecycleClaim | readonly WorkspaceLifecycleClaim[] | undefined,
  directory: string,
  facts: RetentionOwnerFacts,
): RetentionOwner {
  const claims = claim === undefined ? [] : Array.isArray(claim) ? claim : [claim];
  const sessionIds = [...new Set(claims.flatMap((item) => item.resumeReferences))];
  const used = sessionIds
    .map((id) => facts.session(id)?.lastSpeakerAt)
    .filter((at): at is number => typeof at === 'number');
  const result = (owner: RetentionOwner['owner'], ownerReason: string, closed = false) => ({
    owner,
    ownerReason,
    closed,
    sessionIds,
    ...(used.length ? { lastUsedAt: Math.max(...used) } : {}),
  });
  for (const path of facts.liveDirectories())
    if (isWithinDirectory(path, directory)) return result('live', 'session-running');
  if (!claims.length) return result('unowned', 'no-owner-claim', true);
  for (const item of claims) {
    if (item.state === 'active' || item.activeCommands > 0 || item.queuedCommands > 0)
      return result('live', 'active-work');
    if (item.leaseState === 'active') return result('live', 'active-lease');
  }
  for (const item of claims) {
    if (item.state === 'uncertain') return result('uncertain', 'operation-uncertain');
    if (item.ownership === 'external') return result('uncertain', 'external-owner');
  }
  let closed = true;
  for (const id of sessionIds) {
    if (facts.isRunning(id)) return result('live', 'session-running');
    if (facts.hasUncertainCommand(id)) return result('uncertain', 'command-uncertain');
    const meta = facts.session(id);
    if (meta?.isActive) return result('live', 'session-active');
    if (meta?.executionPhase && meta.executionPhase !== 'TERMINAL')
      return result('uncertain', 'execution-not-terminal');
    if (!meta || !(meta.closedBy || meta.isHidden)) closed = false;
  }
  return result('stopped', sessionIds.length ? 'session-stopped' : 'no-session-reference', closed);
}

/** Fresh owner check before every retention effect. */
export function assertRetentionOwnerIdle(
  target: { directory: string; sessionIds?: readonly string[]; lastUsedAt?: number },
  facts: RetentionOwnerFacts,
): void {
  const fresh = classifyRetentionOwner(
    {
      id: target.directory,
      directory: target.directory,
      state: 'resumable',
      ownership: 'owned',
      activeCommands: 0,
      queuedCommands: 0,
      resumeReferences: target.sessionIds ?? [],
      leaseState: 'settled',
    },
    target.directory,
    facts,
  );
  if (fresh.owner === 'live' || fresh.owner === 'uncertain')
    throw Object.assign(new Error(`Workspace owner is ${fresh.owner}: ${fresh.ownerReason}`), {
      code: fresh.owner === 'live' ? 'owner_live' : 'owner_uncertain',
    });
  // A whole turn may have run and ended since the decision.
  if (fresh.lastUsedAt !== undefined && fresh.lastUsedAt !== target.lastUsedAt)
    throw Object.assign(new Error('A chat used this workspace after it was selected'), {
      code: 'owner_used',
    });
}

export interface RetentionRoot {
  path: string;
  bucket: string;
  /** How a workspace without its own owner retirement is retired here. */
  retirement: 'direct' | 'none';
}

/** Workspace directories directly under each root, joined to their claims. */
export async function collectRetentionTargets(input: {
  roots: readonly RetentionRoot[];
  claims: readonly WorkspaceLifecycleClaim[];
  /** The claim inventory was truncated: an unclaimed directory may still have an owner. */
  claimsTruncated?: boolean;
  /** Owner lookup for a directory the inventory did not claim (for example a
   * session worktree named after its session). */
  fallbackClaim?(directory: string): WorkspaceLifecycleClaim | undefined;
  facts: RetentionOwnerFacts;
  ownedRetirement(claim: WorkspaceLifecycleClaim): (() => Promise<void>) | undefined;
  /** The stopped-work check of an ordinary chat that owns this directory, whose
   * checkouts may be retired; undefined for any other owner. */
  contentsRetirement?(claim: WorkspaceLifecycleClaim): (() => void) | undefined;
}): Promise<Array<RetentionTarget & { sessionIds: string[] }>> {
  const targets: Array<RetentionTarget & { sessionIds: string[] }> = [];
  for (const root of input.roots) {
    const entries = await readdir(root.path, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      },
    );
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const directory = join(root.path, entry.name);
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(directory)) !== directory)
        continue;
      const found = input.claims.filter(
        (claim) =>
          isWithinDirectory(claim.directory, directory) &&
          claim.state !== 'retired' &&
          !claim.protectedReason,
      );
      if (!found.length) {
        const fallback = input.fallbackClaim?.(directory);
        if (fallback) found.push(fallback);
      }
      if (!found.length && input.claims.some((claim) => claim.directory === directory)) continue;
      let owner = classifyRetentionOwner(found, directory, input.facts);
      if (owner.owner === 'unowned' && input.claimsTruncated)
        owner = { ...owner, owner: 'uncertain', ownerReason: 'inventory-truncated', closed: false };
      // Owned retirement only when exactly one owner holds the whole directory.
      const retire = found.length === 1 ? input.ownedRetirement(found[0]) : undefined;
      const assertStopped =
        !retire && found.length === 1 && found[0].directory === directory
          ? input.contentsRetirement?.(found[0])
          : undefined;
      targets.push({
        directory,
        bucket: root.bucket,
        ...owner,
        retirement: retire
          ? 'owned'
          : assertStopped
            ? 'contents'
            : found.some((claim) => claim.ownership === 'owned')
              ? 'none'
              : root.retirement,
        ...(assertStopped ? { assertStopped } : {}),
        ...(retire ? { retire, inspectDirectory: found[0].directory } : {}),
      });
    }
  }
  return targets;
}
