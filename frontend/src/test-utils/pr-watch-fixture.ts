import type { PrMonitorAuthority, PrMonitorProjectionView } from '@mitzo/protocol';

/** Wire-valid PR Watch projection shared by unit and offline browser tests. */
export const PR_FIXTURE_HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const digest = 'e'.repeat(64);

export function prProjectionFixture(
  overrides: {
    conversationId?: string;
    id?: string;
    pr?: number;
    title?: string;
    now?: number;
    ci?: 'none' | 'pending' | 'passed' | 'failed' | 'partial';
    review?: 'none' | 'pending' | 'actionable' | 'partial';
    watch?: 'on' | 'off' | 'expired' | 'revoked' | 'paused';
  } = {},
): PrMonitorProjectionView {
  const now = overrides.now ?? Date.now();
  const watch = overrides.watch ?? 'on';
  const id = overrides.id ?? '5b0d7c1e-2f3a-4b5c-8d9e-0f1a2b3c4d5e';
  const pr = overrides.pr ?? 1432;
  return {
    version: 1,
    hiddenEvents: 0,
    compactedEvents: 0,
    revocationPending: null,
    baselinePending: false,
    failureCount: 0,
    subscription: {
      version: 1,
      id,
      revision: 3,
      operatorId: 'ordinary:user',
      conversationId: overrides.conversationId ?? 'chat-1',
      github: {
        connectionId: '0d6f2a4e-8b1c-4d3e-9f5a-6b7c8d9e0f1a',
        identityRevision: '4',
        principalId: '1001',
        repositoryId: 'R_repo',
        owner: 'dimakis',
        name: 'mitzo',
        pr,
        prNodeId: `PR_node_${pr}`,
      },
      head: { sha: PR_FIXTURE_HEAD, baseSha: 'c'.repeat(40), generation: 2 },
      execution: {
        binding: {
          version: 2,
          account: { accountId: 'personal', provider: 'openai-codex', profileRevision: '1' },
          harness: { implementation: 'codex' },
          execution: { location: 'local', targetId: 'mac', targetRevision: '1' },
        },
        selectionRevision: '1',
        profileRevision: '1',
        workspaceId: 'workspace',
      },
      watch:
        watch === 'off'
          ? null
          : {
              id: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
              revision: watch === 'revoked' ? 2 : 1,
              // v008 standing Watch has no expiry; 'expired' models an older bounded one.
              expiresAt: watch === 'expired' ? now - 60_000 : null,
            },
      autoFix: null,
      merge: null,
      lifecycle: watch === 'on' || watch === 'expired' ? 'watching' : 'paused',
      lastAttemptAt: now - 60_000,
      lastSuccessfulRefreshAt: now - 60_000,
      nextRefreshAt: now + 60_000,
      snapshotRevision: 5,
      eligibilityRevision: 2,
      eligibilityDigest: digest,
    },
    snapshot: {
      title: overrides.title ?? 'Wire passive PR Watch into retained application lifecycle',
      state: 'open',
      headSha: PR_FIXTURE_HEAD,
      baseSha: 'c'.repeat(40),
      complete: true,
      observedAt: now - 60_000,
      ci: overrides.ci ?? 'passed',
      review: overrides.review ?? 'none',
    },
    events: [],
    outbox: null,
    refreshState: 'current',
    diagnostic: null,
    counters: { observations: 7, distinctEvents: 1, modelTurns: 0 },
    // 'paused' (chat stopped) keeps an unrevoked authority; 'revoked' was Stopped.
    watchRevokedAt: watch === 'revoked' ? now - 30_000 : null,
  };
}

export function prWatchAuthorityFixture(
  projection: PrMonitorProjectionView,
  revoked: boolean,
  now = Date.now(),
): PrMonitorAuthority {
  const g = projection.subscription.github;
  return {
    version: 1,
    id: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
    revision: (projection.subscription.watch?.revision ?? 0) + 1,
    kind: 'pr-watch',
    subscriptionId: projection.subscription.id,
    conversationId: projection.subscription.conversationId,
    // v008 standing authority: no expiry, bounded by connection, chat and Stop.
    issuer: {
      realm: 'standing',
      subject: 'pr-owner-chat',
      grantedBy: 'operator',
      grantedAt: now - 60_000,
      authSessionId: 'auth',
      authExpiresAt: now + 9 * 3600_000,
    },
    scope: {
      connectionId: g.connectionId,
      connectionRevision: g.identityRevision,
      githubPrincipalId: g.principalId!,
      repositoryId: g.repositoryId,
      prNodeId: g.prNodeId,
    },
    settingsDigest: null,
    maxAttemptsPerBatch: null,
    maxCommandsPerHour: null,
    expiresAt: null,
    revokedAt: revoked ? now : null,
  };
}
