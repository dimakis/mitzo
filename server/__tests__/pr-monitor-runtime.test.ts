import { afterEach, expect, it, vi } from 'vitest';
import { EventStore } from '../../packages/protocol/src/event-store.js';
import { createPrMonitorObservationRuntime } from '../pr-monitor-runtime.js';
import { PR_MONITOR_MAX_REQUESTS } from '../pr-monitor-observer.js';
const id = '9c6bb0d4-081f-4f55-86f8-60c703452053',
  head = 'a'.repeat(40),
  base = 'b'.repeat(40);
const stores: EventStore[] = [];
afterEach(() => stores.splice(0).forEach((s) => s.close()));
it.each([0, 3, 5, 10, 11])(
  'composes durable Watch and %i workflows through actual bounded quota admission without a model port',
  async (workflows) => {
    const store = new EventStore(':memory:');
    stores.push(store);
    store.upsertSession({ sessionId: 'chat' });
    store.prMonitor.create('create', {
      version: 1,
      id,
      revision: 1,
      operatorId: 'ordinary:user',
      conversationId: 'chat',
      github: {
        connectionId: id,
        identityRevision: '1',
        repositoryId: 'repo-node',
        prNodeId: 'pr-node',
        owner: 'owner',
        name: 'repo',
        pr: 7,
      },
      execution: {
        binding: {
          version: 2,
          account: { accountId: 'a', provider: 'openai-codex', profileRevision: '1' },
          harness: { implementation: 'codex' },
          execution: { location: 'local', targetId: 'mac', targetRevision: '1' },
        },
        selectionRevision: '1',
        profileRevision: '1',
        workspaceId: 'w',
      },
      head: null,
      watch: null,
      autoFix: null,
      merge: null,
      lifecycle: 'paused',
      lastAttemptAt: null,
      lastSuccessfulRefreshAt: null,
      nextRefreshAt: null,
      snapshotRevision: 0,
      eligibilityRevision: 0,
      eligibilityDigest: '0'.repeat(64),
    });
    const scope = {
      connectionId: id,
      connectionRevision: '1',
      githubPrincipalId: 'github:42',
      repositoryId: 'repo-node',
      prNodeId: 'pr-node',
    };
    const resetAt = Date.now() + 3600000;
    const transport = vi.fn(async (endpoint: string) => ({
      status: 200,
      headers: {
        'x-ratelimit-resource': 'core',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '4999',
        'x-ratelimit-reset': String(Math.floor(resetAt / 1000)),
      },
      data:
        endpoint === '/user'
          ? { id: 42 }
          : endpoint.includes('/reviews') || endpoint.includes('/comments')
            ? []
            : endpoint.includes('/status?')
              ? { sha: head, total_count: 0, statuses: [] }
              : endpoint.includes('/check-runs')
                ? {
                    total_count: workflows,
                    check_runs: Array.from({ length: workflows }, (_, i) => ({
                      id: i + 1,
                      name: `job ${i}`,
                      head_sha: head,
                      status: 'queued',
                      conclusion: null,
                      started_at: null,
                      completed_at: null,
                      app: { id: 15368 },
                      check_suite: { id: i + 1 },
                    })),
                  }
                : {
                    node_id: 'pr-node',
                    number: 7,
                    title: 'PR',
                    state: 'open',
                    merged: false,
                    head: { sha: head },
                    base: {
                      sha: base,
                      repo: { node_id: 'repo-node', name: 'repo', owner: { login: 'owner' } },
                    },
                  },
    }));
    const runtime = createPrMonitorObservationRuntime({
      eventStore: store,
      consent: {
        hasPersistentRevocationAuthority: () => true,
        isInteractive: () => true,
        isLoginCurrent: () => true,
        assertConversation: () => undefined,
        connection: () => scope,
      },
      transport,
      eligibleAuthors: ['trusted'],
    });
    runtime.consent.issue(
      { id: 'login', expiresAt: Date.now() + 3600000 },
      {
        requestId: 'issue',
        conversationId: 'chat',
        subscriptionId: id,
        expectedRevision: 1,
        expectedAuthorityRevision: 0,
        durationMinutes: 30,
        reviewedScope: scope,
      },
    );
    await runtime.reconcileDue();
    // Opening and closing PR reads attest the principal (2 each); the check-runs
    // page, commit status, reviews, issue comments and review comments cost one
    // each, however many workflows are running.
    const view = store.prMonitor.read('ordinary:user', 'chat', id);
    // A fresh quota epoch's background burst admits one whole collection, so
    // multi-workflow heads complete right after each reset (#1427).
    expect(9).toBeLessThanOrEqual(PR_MONITOR_MAX_REQUESTS);
    expect(view.refreshState).toBe('current');
    expect(view.snapshot?.headSha).toBe(head);
    expect(view.counters.modelTurns).toBe(0);
    expect(transport).toHaveBeenCalledTimes(9);
    expect(store.githubReadQuota.inspect('github:42').charged).toBe(9);
    await runtime.close();
    await runtime.reconcileDue();
    expect(transport).toHaveBeenCalledTimes(9);
  },
);
