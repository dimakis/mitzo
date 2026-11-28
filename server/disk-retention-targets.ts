import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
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
}

/** Reuses the lifecycle inventory claims. Anything that might be running or is
 * not settled is `live` or `uncertain`, which the policy never touches. */
export function classifyRetentionOwner(
  claim: WorkspaceLifecycleClaim | undefined,
  directory: string,
  facts: RetentionOwnerFacts,
): RetentionOwner {
  const sessionIds = [...(claim?.resumeReferences ?? [])];
  const result = (owner: RetentionOwner['owner'], ownerReason: string, closed = false) => ({
    owner,
    ownerReason,
    closed,
    sessionIds,
  });
  if (facts.liveDirectories().has(directory)) return result('live', 'session-running');
  if (!claim) return result('unowned', 'no-owner-claim', true);
  if (claim.state === 'active' || claim.activeCommands > 0 || claim.queuedCommands > 0)
    return result('live', 'active-work');
  if (claim.leaseState === 'active') return result('live', 'active-lease');
  if (claim.state === 'uncertain') return result('uncertain', 'operation-uncertain');
  if (claim.ownership === 'external') return result('uncertain', 'external-owner');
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
  target: { directory: string; sessionIds?: readonly string[] },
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
}): Promise<Array<RetentionTarget & { sessionIds: string[] }>> {
  const claims = new Map(input.claims.map((claim) => [claim.directory, claim]));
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
      const claim = claims.get(directory) ?? input.fallbackClaim?.(directory);
      if (claim?.state === 'retired' || claim?.protectedReason) continue;
      let owner = classifyRetentionOwner(claim, directory, input.facts);
      if (owner.owner === 'unowned' && input.claimsTruncated)
        owner = { ...owner, owner: 'uncertain', ownerReason: 'inventory-truncated', closed: false };
      const retire = claim && input.ownedRetirement(claim);
      targets.push({
        directory,
        bucket: root.bucket,
        ...owner,
        retirement: retire ? 'owned' : claim?.ownership === 'owned' ? 'none' : root.retirement,
        ...(retire ? { retire } : {}),
      });
    }
  }
  return targets;
}
