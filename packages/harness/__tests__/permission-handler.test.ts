import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionRegistry } from '../src/session-registry.js';
import { ConnectionRegistry } from '../src/connection-registry.js';
import {
  buildPermissionHandler,
  onPermissionWaitSettled,
  permissionDisplayInput,
} from '../src/permission-handler.js';
import {
  resolvePending,
  onPermissionLifecycle,
  getPendingRequestsBySession,
} from '../src/permissions.js';
import { setSkillPolicy } from '../src/skill-policy.js';
import { applyTierOverrides } from '../src/tool-tiers.js';
import type { SessionTransport } from '../src/session-transport.js';
import type { TelosOutcomeProposal } from '@mitzo/protocol';
import { PERMISSION_EXPIRED_MESSAGE } from '../src/approval-outcome.js';
function fakeTransport(): SessionTransport & { sent: Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = [];
  return {
    sent,
    send: (data: Record<string, unknown>) => sent.push(data),
    isOpen: () => true,
  };
}

describe('onPermissionWaitSettled', () => {
  it.each(['once', 'deny'] as const)(
    'notifies once when a human wait settles with %s, and not for an automatic decision',
    async (decision) => {
      const registry = new SessionRegistry();
      const transport = fakeTransport();
      const abort = new AbortController();
      registry.register('wait-client', {
        transport,
        abortController: abort,
        mode: 'agent',
        sessionId: 'wait-session',
        cwd: '/workspace',
        sessionAllowList: new Set(),
      });
      const settled = vi.fn();
      const unsubscribe = onPermissionWaitSettled(settled);
      const decide = buildPermissionHandler('wait-client', registry);
      try {
        // A safe read is decided without a human wait.
        await decide(
          'Read',
          { file_path: '/workspace/a.txt' },
          {
            signal: abort.signal,
            toolUseID: 'auto',
          },
        );
        expect(settled).not.toHaveBeenCalled();
        const waiting = decide(
          'Bash',
          { command: 'rm -rf build' },
          { signal: abort.signal, toolUseID: 'human' },
        );
        await vi.waitFor(() => expect(transport.sent[0]?.type).toBe('permission_request'));
        expect(settled).not.toHaveBeenCalled();
        resolvePending(transport.sent[0].permId as string, decision);
        await waiting;
        expect(settled).toHaveBeenCalledOnce();
      } finally {
        unsubscribe();
        abort.abort();
        registry.dispose();
      }
    },
  );
});

describe('buildPermissionHandler', () => {
  it.each([false, true])(
    'refuses expired native approval when its observer throws: %s',
    async (throws) => {
      vi.useFakeTimers();
      const registry = new SessionRegistry();
      registry.register('expiry-client', {
        transport: fakeTransport(),
        abortController: new AbortController(),
        mode: 'agent',
        sessionId: 'expiry-session',
      });
      let pendingDuringExpiry: ReturnType<typeof getPendingRequestsBySession> | undefined;
      const onExpiry = vi.fn(() => {
        pendingDuringExpiry = getPendingRequestsBySession('expiry-session');
        if (throws) throw Error('observer unavailable');
      });
      try {
        const pending = buildPermissionHandler('expiry-client', registry)(
          'NativeCommandApproval',
          {},
          {
            signal: new AbortController().signal,
            toolUseID: 'expiry-rpc',
            nativeApproval: { assertCurrentSync() {}, expiresAt: Date.now() + 20, onExpiry },
          },
        );
        await vi.advanceTimersByTimeAsync(20);
        expect(await pending).toMatchObject({ behavior: 'deny' });
        expect(onExpiry).toHaveBeenCalledOnce();
        expect(pendingDuringExpiry).toEqual([]);
        expect(getPendingRequestsBySession('expiry-session')).toEqual([]);
      } finally {
        registry.dispose();
        vi.useRealTimers();
      }
    },
  );
  it.each(['skill', 'abort', 'owner'])(
    'rechecks %s after the workspace await before reusing GitHub read consent',
    async (change) => {
      const registry = new SessionRegistry();
      const transport = fakeTransport();
      const abort = new AbortController();
      registry.register('github-race', {
        transport,
        abortController: abort,
        mode: 'agent',
        sessionId: 'github-race-session',
        cwd: '/workspace',
        sessionAllowList: new Set(),
      });
      const handler = buildPermissionHandler('github-race', registry);
      const opts = { signal: abort.signal, toolUseID: 'github-race' };
      try {
        const first = handler('Bash', { command: 'gh run view 42 -R owner/repo --log' }, opts);
        await vi.waitFor(() => expect(transport.sent[0]?.type).toBe('permission_request'));
        resolvePending(transport.sent[0].permId as string, 'always');
        expect(await first).toMatchObject({ behavior: 'allow' });
        const reused = handler(
          'Bash',
          { command: 'gh api repos/owner/repo/actions/jobs/123/logs' },
          opts,
        );
        if (change === 'skill') setSkillPolicy(registry, 'github-race', []);
        else if (change === 'abort') abort.abort();
        else registry.get('github-race')!.sessionId = 'replacement-session';
        expect(await reused).toMatchObject({ behavior: 'deny' });
      } finally {
        abort.abort();
        registry.dispose();
      }
    },
  );

  it.each(['anthropic-claude', 'anthropic-vertex'])(
    'retains repository CI reads without a tool-wide shell grant for %s',
    async (provider) => {
      const registry = new SessionRegistry();
      const transport = fakeTransport();
      const abort = new AbortController();
      registry.register('github-client', {
        transport,
        abortController: abort,
        mode: 'agent',
        sessionId: 'github-session',
        cwd: '/workspace',
        sessionAllowList: new Set(),
        accountBinding: { accountId: 'selected', provider, profileRevision: 'revision' } as never,
      });
      const decide = buildPermissionHandler('github-client', registry);
      const opts = { signal: abort.signal, toolUseID: 'read' };
      try {
        const first = decide('Bash', { command: 'gh run view 42 -R owner/repo --log' }, opts);
        await vi.waitFor(() => expect(transport.sent[0]?.type).toBe('permission_request'));
        expect(transport.sent[0].sessionGrantDescription).toContain('CI logs for owner/repo');
        resolvePending(transport.sent[0].permId as string, 'always');
        expect(await first).toMatchObject({ behavior: 'allow' });
        expect(registry.get('github-client')!.sessionAllowList.has('Bash')).toBe(false);
        transport.sent.length = 0;
        expect(
          await decide('Bash', { command: 'gh api /repos/OWNER/REPO/actions/jobs/123/logs' }, opts),
        ).toMatchObject({ behavior: 'allow' });
        expect(transport.sent).toEqual([]);
        const write = decide('Bash', { command: 'gh run rerun 42 -R owner/repo' }, opts);
        await vi.waitFor(() => expect(transport.sent[0]?.type).toBe('permission_request'));
        resolvePending(transport.sent[0].permId as string, 'deny');
        expect(await write).toMatchObject({ behavior: 'deny' });
      } finally {
        abort.abort();
        registry.dispose();
      }
    },
  );

  it('rechecks a skill restriction installed while retained native consent awaits workspace policy', async () => {
    const registry = new SessionRegistry();
    registry.register('native-client', {
      transport: fakeTransport(),
      abortController: new AbortController(),
      mode: 'agent',
      sessionId: 'native-session',
      sessionAllowList: new Set(['exact-command']),
    });
    try {
      const pending = buildPermissionHandler('native-client', registry)(
        'NativeCommandApproval',
        {},
        {
          signal: new AbortController().signal,
          toolUseID: 'rpc',
          nativeApproval: {
            assertCurrentSync() {},
            allowSessionScope: true,
            sessionGrantKey: 'exact-command',
          },
        },
      );
      setSkillPolicy(registry, 'native-client', []);
      expect(await pending).toMatchObject({ behavior: 'deny' });
    } finally {
      registry.dispose();
    }
  });

  it.each(['ask', 'auto'] as const)(
    'requires an exact native approval in %s without retaining a tool grant',
    async (mode) => {
      const registry = new SessionRegistry();
      const transport = fakeTransport();
      registry.register('native-client', {
        transport,
        abortController: new AbortController(),
        mode,
        sessionId: 'native-session',
        sessionAllowList: new Set(['NativeCommandApproval']),
      });
      const pending = buildPermissionHandler('native-client', registry)(
        'NativeCommandApproval',
        { command: 'touch /extra/file', additionalPermissions: { write: ['/extra'] } },
        {
          signal: new AbortController().signal,
          toolUseID: 'native-rpc',
          nativeApproval: { assertCurrentSync() {} },
        },
      );
      await vi.waitFor(() =>
        expect(transport.sent[0]).toMatchObject({
          type: 'permission_request',
          approvalScope: 'request',
          allowSessionGrant: false,
        }),
      );
      expect(
        resolvePending(transport.sent[0].permId as string, 'always', undefined, 'native-session'),
      ).toBe(true);
      expect(await pending).toMatchObject({ behavior: 'allow' });
      expect(registry.get('native-client')!.sessionAllowList).toEqual(
        new Set(['NativeCommandApproval']),
      );
      registry.dispose();
    },
  );

  it('offers native session scope explicitly without using or adding a generic tool grant', async () => {
    const registry = new SessionRegistry();
    const transport = fakeTransport();
    registry.register('native-client', {
      transport,
      abortController: new AbortController(),
      mode: 'ask',
      sessionId: 'native-session',
      sessionAllowList: new Set(['NativePermissionsApproval']),
    });
    try {
      const result = buildPermissionHandler('native-client', registry)(
        'NativePermissionsApproval',
        { permissions: { fileSystem: { read: ['/approved'] } } },
        {
          signal: new AbortController().signal,
          toolUseID: 'scope-rpc',
          nativeApproval: { assertCurrentSync() {}, allowSessionScope: true },
          sessionGrantDescription: 'Only this exact native permission profile',
        },
      );
      await vi.waitFor(() =>
        expect(transport.sent[0]).toMatchObject({
          type: 'permission_request',
          approvalScope: 'session',
        }),
      );
      expect(transport.sent[0].allowSessionGrant).not.toBe(false);
      expect(
        resolvePending(transport.sent[0].permId as string, 'always', undefined, 'native-session'),
      ).toBe(true);
      expect(await result).toMatchObject({
        behavior: 'allow',
        decisionClassification: 'user_permanent',
      });
      expect(registry.get('native-client')!.sessionAllowList).toEqual(
        new Set(['NativePermissionsApproval']),
      );
    } finally {
      registry.dispose();
    }
  });

  it('records denial if native authority expires before the exact approval response', async () => {
    const registry = new SessionRegistry();
    const transport = fakeTransport();
    registry.register('native-client', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionId: 'native-session',
      sessionAllowList: new Set(),
    });
    let current = true;
    const lifecycle = vi.fn();
    const unsubscribe = onPermissionLifecycle(lifecycle);
    try {
      const pending = buildPermissionHandler('native-client', registry)(
        'NativeFileApproval',
        { itemId: 'file' },
        {
          signal: new AbortController().signal,
          toolUseID: 'native-rpc',
          nativeApproval: {
            assertCurrentSync() {
              if (!current) throw Error('revoked');
            },
          },
        },
      );
      await vi.waitFor(() => expect(transport.sent[0]?.permId).toBeDefined());
      current = false;
      resolvePending(transport.sent[0].permId as string, 'once', undefined, 'native-session');
      expect(await pending).toMatchObject({ behavior: 'deny' });
      expect(lifecycle).toHaveBeenLastCalledWith({
        type: 'resolved',
        permId: transport.sent[0].permId,
        resolution: 'denied',
      });
    } finally {
      unsubscribe();
      registry.dispose();
    }
  });

  it('returns a session decision without adding a broad tool grant when the caller owns consent', async () => {
    const registry = new SessionRegistry();
    const transport = fakeTransport();
    registry.register('client', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(),
    });
    const result = buildPermissionHandler('client', registry)(
      'RequestWebAccess',
      { operation: 'search' },
      {
        signal: new AbortController().signal,
        toolUseID: 'search',
        forcePrompt: true,
        allowSessionGrant: false,
        approvalScope: 'session',
      },
    );
    await Promise.resolve();
    resolvePending(transport.sent[0].permId as string, 'always');
    expect(await result).toMatchObject({
      behavior: 'allow',
      decisionClassification: 'user_permanent',
    });
    expect(registry.get('client')!.sessionAllowList.size).toBe(0);
    registry.dispose();
  });
  let registry: SessionRegistry;

  beforeEach(() => {
    registry = new SessionRegistry();
  });

  afterEach(() => {
    registry.dispose();
    applyTierOverrides({});
  });

  it.each(['mode', 'skill'])(
    'records the actual denial when a pending approval is rejected by a changed %s policy',
    async (policy) => {
      const transport = fakeTransport();
      registry.register('client-1', {
        transport,
        abortController: new AbortController(),
        mode: 'agent',
        sessionAllowList: new Set(),
      });
      const lifecycle = vi.fn();
      const unsubscribe = onPermissionLifecycle(lifecycle);
      try {
        const resultPromise = buildPermissionHandler('client-1', registry)(
          'mcp__custom__tool',
          {},
          {
            signal: new AbortController().signal,
            toolUseID: 'policy-change',
          },
        );
        await Promise.resolve();
        if (policy === 'mode') registry.setMode('client-1', 'ask');
        else setSkillPolicy(registry, 'client-1', []);
        const permId = transport.sent[0].permId as string;
        resolvePending(permId, 'always');
        expect(await resultPromise).toMatchObject({ behavior: 'deny' });
        expect(lifecycle).toHaveBeenLastCalledWith({
          type: 'resolved',
          permId,
          resolution: 'denied',
        });
      } finally {
        unsubscribe();
      }
    },
  );

  it('approves a large inline document using a bounded card and returns exact execution bytes', async () => {
    const transport = fakeTransport();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(),
    });
    const input = {
      itemId: 'task',
      filename: 'spec.md',
      title: 'Spec',
      requestId: 'a',
      content: 'x'.repeat(5 * 1024 * 1024),
    };
    const pending = buildPermissionHandler('client-1', registry)('TelosSaveArtifact', input, {
      signal: new AbortController().signal,
      toolUseID: 'save-a',
      forcePrompt: true,
    });
    await Promise.resolve();
    const card = transport.sent.find((event) => event.type === 'permission_request')!;
    expect((card.toolInput as string).length).toBeLessThan(10000);
    resolvePending(card.permId as string, 'once');
    expect(await pending).toMatchObject({ behavior: 'allow', updatedInput: input });
  });

  it('auto-allows safe tools in agent mode', async () => {
    const transport = fakeTransport();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(),
    });

    const handler = buildPermissionHandler('client-1', registry);
    const result = await handler(
      'Read',
      { file_path: '/foo' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
      },
    );

    expect(result.behavior).toBe('allow');
  });

  it('denies when session not found', async () => {
    const handler = buildPermissionHandler('nonexistent', registry);
    const result = await handler(
      'Read',
      {},
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
      },
    );

    expect(result).toMatchObject({ behavior: 'deny', message: 'Session not found' });
  });

  it('denies tools blocked by skill policy', async () => {
    const transport = fakeTransport();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(),
    });

    setSkillPolicy(registry, 'client-1', ['Read', 'Grep']);

    const handler = buildPermissionHandler('client-1', registry);
    const result = await handler(
      'Bash',
      { command: 'ls' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
      },
    );

    expect(result).toMatchObject({
      behavior: 'deny',
      message: 'Tool not allowed by active skill policy',
    });
  });

  it('uses session allow list for permanent allows', async () => {
    const transport = fakeTransport();
    const allowList = new Set(['mcp__jira__']);
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: allowList,
    });

    const handler = buildPermissionHandler('client-1', registry);
    const result = await handler(
      'mcp__jira__search',
      { query: 'test' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
      },
    );

    expect(result.behavior).toBe('allow');
    expect(result.decisionClassification).toBe('user_permanent');
  });

  it('honors a session allow list when a tool forces its initial prompt', async () => {
    const transport = fakeTransport();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(['GitHubRead']),
    });

    const result = await buildPermissionHandler('client-1', registry)(
      'GitHubRead',
      { endpoint: '/repos/owner/repo/pulls/1' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
        forcePrompt: true,
        allowSessionGrant: true,
      },
    );

    expect(result).toMatchObject({
      behavior: 'allow',
      decisionClassification: 'user_permanent',
    });
    expect(transport.sent).toEqual([]);
  });

  it('retains a forced approval for later calls in the session', async () => {
    const transport = fakeTransport();
    const allowList = new Set<string>();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: allowList,
    });
    const handler = buildPermissionHandler('client-1', registry);
    const first = handler(
      'GitHubRead',
      { endpoint: '/repos/owner/repo/pulls/1' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
        forcePrompt: true,
        allowSessionGrant: true,
      },
    );
    await Promise.resolve();
    resolvePending(transport.sent[0].permId as string, 'always');

    expect(await first).toMatchObject({
      behavior: 'allow',
      decisionClassification: 'user_permanent',
    });
    expect(allowList).toContain('GitHubRead');

    const second = await handler(
      'GitHubRead',
      { endpoint: '/repos/owner/repo/issues/2' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-2',
        forcePrompt: true,
        allowSessionGrant: true,
      },
    );
    expect(second).toMatchObject({
      behavior: 'allow',
      decisionClassification: 'user_permanent',
    });
    expect(transport.sent.filter((event) => event.type === 'permission_request')).toHaveLength(1);
  });

  it('settles already-pending requests only in the approved session service scope', async () => {
    const transport = fakeTransport();
    const abort = new AbortController();
    registry.register('parallel', {
      sessionId: 'parallel-session',
      transport,
      abortController: abort,
      mode: 'agent',
      sessionAllowList: new Set(),
    });
    const handler = buildPermissionHandler('parallel', registry);
    const opts = { signal: abort.signal, toolUseID: 'parallel', forcePrompt: true };
    const first = handler('mcp__gws__gmail_write', { value: 'first' }, opts);
    const second = handler('mcp__gws__drive_write', { value: 'second' }, opts);
    const unrelated = handler('mcp__other__write', { value: 'other' }, opts);
    const question = handler(
      'AskUserQuestion',
      { questions: [{ question: 'Select one?', header: 'Question', options: [{ label: 'One' }] }] },
      opts,
    );
    let secondResult: unknown;
    void second.then((result) => {
      secondResult = result;
    });
    try {
      await Promise.resolve();
      expect(transport.sent.filter((event) => event.type === 'permission_request')).toHaveLength(4);
      resolvePending(transport.sent[0].permId as string, 'always', undefined, 'parallel-session');
      expect(await first).toMatchObject({ behavior: 'allow', updatedInput: { value: 'first' } });
      await vi.waitFor(() =>
        expect(secondResult).toMatchObject({
          behavior: 'allow',
          updatedInput: { value: 'second' },
        }),
      );
      expect(
        getPendingRequestsBySession('parallel-session').map((entry) => entry.toolName),
      ).toEqual(['mcp__other__write', 'AskUserQuestion']);
    } finally {
      abort.abort();
      await Promise.allSettled([first, second, unrelated, question]);
    }
  });

  it.each(['mode', 'skill', 'workspace', 'workspace-race'])(
    'rechecks current %s policy before settling a queued peer from a session grant',
    async (policy) => {
      const transport = fakeTransport();
      const lifecycle = vi.fn();
      const unsubscribe = onPermissionLifecycle(lifecycle);
      const abort = new AbortController();
      registry.register('parallel-policy', {
        sessionId: 'parallel-policy-session',
        transport,
        abortController: abort,
        mode: 'agent',
        sessionAllowList: new Set(),
      });
      const session = registry.get('parallel-policy')!;
      if (policy.startsWith('workspace'))
        session.worktreePaths.set('repo', { path: '/isolated', wtId: 'wt' });
      const handler = buildPermissionHandler('parallel-policy', registry);
      const opts = { signal: abort.signal, toolUseID: 'policy', forcePrompt: true };
      const firstTool = policy.startsWith('workspace') ? 'Write' : 'mcp__gws__first';
      const secondTool = policy.startsWith('workspace') ? 'Write' : 'mcp__gws__second';
      const first = handler(firstTool, { file_path: '/isolated/keep/first' }, opts);
      const second = handler(secondTool, { file_path: '/isolated/blocked/second' }, opts);
      let secondResult: unknown;
      void second.then((result) => {
        secondResult = result;
      });
      try {
        await Promise.resolve();
        if (policy === 'skill') setSkillPolicy(registry, 'parallel-policy', [firstTool]);
        if (policy === 'workspace')
          session.worktreePaths.set('repo', { path: '/isolated/keep', wtId: 'wt' });
        if (policy === 'workspace-race') {
          const originalEntries = session.worktreePaths.entries.bind(session.worktreePaths);
          vi.spyOn(session.worktreePaths, 'entries').mockImplementationOnce(() => {
            queueMicrotask(() =>
              session.worktreePaths.set('repo', { path: '/different', wtId: 'replacement' }),
            );
            return originalEntries();
          });
        }
        resolvePending(
          transport.sent[0].permId as string,
          'always',
          undefined,
          'parallel-policy-session',
        );
        if (policy === 'mode') registry.setMode('parallel-policy', 'ask');
        expect(await first).toMatchObject({ behavior: 'allow' });
        await vi.waitFor(() => expect(secondResult).toMatchObject({ behavior: 'deny' }));
        expect(lifecycle).toHaveBeenCalledWith({
          type: 'resolved',
          permId: transport.sent[1].permId,
          resolution: 'denied',
        });
      } finally {
        abort.abort();
        unsubscribe();
        await Promise.allSettled([first, second]);
      }
    },
  );

  it('rejects approval after its absolute deadline even before the timeout callback runs', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const transport = fakeTransport();
    const allowList = new Set<string>();
    registry.register('client-1', {
      sessionId: 'deadline-session',
      transport,
      abortController: abort,
      mode: 'agent',
      sessionAllowList: allowList,
    });
    try {
      const execution = buildPermissionHandler('client-1', registry)(
        'mcp__gws__gmail_write',
        {},
        { signal: abort.signal, toolUseID: 'deadline' },
      );
      await Promise.resolve();
      const request = transport.sent[0];
      // Move wall time without advancing timers: the timeout callback has not run.
      vi.setSystemTime(request.expiresAt as number);
      expect(
        resolvePending(request.permId as string, 'always', undefined, 'deadline-session'),
      ).toBe(false);
      expect(await execution).toMatchObject({
        behavior: 'deny',
        message: PERMISSION_EXPIRED_MESSAGE,
      });
      expect(allowList.size).toBe(0);
      expect(getPendingRequestsBySession('deadline-session')).toEqual([]);
    } finally {
      abort.abort();
      vi.useRealTimers();
    }
  });

  it.each([
    ['TelosSaveArtifact', 'TelosUpdateItem'],
    ['TelosUpdateItem', 'TelosSaveArtifact'],
    ['mcp__telos__TelosUpdateItem', 'TelosUpdateItem'],
    ['TelosSaveArtifact', 'TelosGetItem'],
  ])('shares the advertised Telos session scope between %s and %s', async (initial, next) => {
    const transport = fakeTransport();
    const allowList = new Set<string>();
    const abort = new AbortController();
    registry.register('client-1', {
      transport,
      abortController: abort,
      mode: 'agent',
      sessionAllowList: allowList,
    });
    const handler = buildPermissionHandler('client-1', registry);
    const options = {
      signal: abort.signal,
      toolUseID: 'telos',
      forcePrompt: true,
      allowSessionGrant: true,
    };
    try {
      const first = handler(initial, { itemId: 'item' }, options);
      await Promise.resolve();
      resolvePending(transport.sent[0].permId as string, 'always');
      expect(await first).toMatchObject({
        behavior: 'allow',
        decisionClassification: 'user_permanent',
      });
      expect(allowList).toContain('mcp__telos__');
      const second = handler(next, { itemId: 'item' }, options);
      await Promise.resolve();
      expect(transport.sent.filter((event) => event.type === 'permission_request')).toHaveLength(1);
      expect(await second).toMatchObject({
        behavior: 'allow',
        decisionClassification: 'user_permanent',
      });
      const unknown = handler('TelosUnregisteredWrite', {}, options);
      await Promise.resolve();
      expect(transport.sent.filter((event) => event.type === 'permission_request')).toHaveLength(2);
      abort.abort();
      expect(await unknown).toMatchObject({ behavior: 'deny' });
    } finally {
      abort.abort();
    }
  });

  it.each(
    [
      'TelosCreateOutcome',
      'mcp__telos__TelosCreateOutcome',
      'TelosAdoptSource',
      'mcp__telos__TelosAdoptSource',
    ].flatMap((toolName) => (['agent', 'auto'] as const).map((mode) => ({ toolName, mode }))),
  )(
    'requires fresh source review for $toolName in $mode despite prior Telos grants',
    async ({ toolName, mode }) => {
      const transport = fakeTransport();
      const allowList = new Set(['mcp__telos__', toolName]);
      const abort = new AbortController();
      registry.register('client-1', {
        transport,
        abortController: abort,
        mode,
        sessionId: 'planning',
        sessionAllowList: allowList,
      });
      const handler = buildPermissionHandler('client-1', registry);
      const input = toolName.endsWith('TelosCreateOutcome')
        ? ({
            summary: 'Retain the reviewed planning outcome',
            intent: 'The original exchange remains available with the outcome.',
            rationale: 'Exact source consent must precede each new capture.',
            acceptanceCriteria: ['The reviewed exchange is retained without a worker turn'],
            milestones: ['Save the operator-approved source'],
            profile: 'work',
          } satisfies TelosOutcomeProposal)
        : { itemId: 'item' };
      try {
        for (let invocation = 0; invocation < 2; invocation++) {
          const result = handler(toolName, input, {
            signal: abort.signal,
            toolUseID: `review-${invocation}`,
            allowSessionGrant: true,
          });
          await Promise.resolve();
          const cards = transport.sent.filter((event) => event.type === 'permission_request');
          expect(cards).toHaveLength(invocation + 1);
          const card = cards.at(-1)!;
          expect(card).toMatchObject({ reviewKind: 'telos_source', approvalScope: 'request' });
          const permId = card.permId as string;
          expect(resolvePending(permId, 'always')).toBe(false);
          expect(resolvePending(permId, 'once')).toBe(false);
          expect(getPendingRequestsBySession('planning')).toEqual([
            expect.objectContaining({ permId }),
          ]);
          expect(resolvePending(permId, 'deny')).toBe(true);
          expect(await result).toMatchObject({ behavior: 'deny' });
          expect(allowList).toEqual(new Set(['mcp__telos__', toolName]));
        }
      } finally {
        abort.abort();
      }
    },
  );

  it.each(['GitCommit', 'Bash', 'mcp__gws__gmail_write'])(
    'honors the user session choice for a forced %s approval',
    async (toolName) => {
      const transport = fakeTransport();
      const allowList = new Set<string>();
      registry.register('client-1', {
        transport,
        abortController: new AbortController(),
        mode: 'agent',
        sessionAllowList: allowList,
      });
      const handler = buildPermissionHandler('client-1', registry);
      for (let invocation = 0; invocation < 2; invocation++) {
        const execution = handler(
          toolName,
          { command: 'echo reviewed' },
          {
            signal: new AbortController().signal,
            toolUseID: String(invocation),
            forcePrompt: true,
          },
        );
        await Promise.resolve();
        if (invocation === 0) {
          const request = transport.sent.find((event) => event.type === 'permission_request')!;
          expect(request.approvalScope).toBe('session');
          expect(resolvePending(request.permId as string, 'always')).toBe(true);
        }
        expect(await execution).toMatchObject({
          behavior: 'allow',
          decisionClassification: 'user_permanent',
        });
        expect(allowList.size).toBe(1);
      }
      expect(transport.sent.filter((event) => event.type === 'permission_request')).toHaveLength(1);
    },
  );

  it('keeps server-owned session grant keys separate for different connection scopes', async () => {
    const transport = fakeTransport();
    const abort = new AbortController();
    const allowList = new Set<string>(['ExecuteProviderCapability']);
    registry.register('client-1', {
      transport,
      abortController: abort,
      mode: 'agent',
      sessionAllowList: allowList,
    });
    const handler = buildPermissionHandler('client-1', registry);
    try {
      for (const [connection, decision] of [
        ['one', 'always'],
        ['two', 'once'],
      ] as const) {
        const execution = handler(
          'ExecuteProviderCapability',
          { operation: connection },
          {
            signal: abort.signal,
            toolUseID: connection,
            forcePrompt: true,
            sessionGrantKey: `capability:write:1:${connection}`,
            sessionGrantDescription:
              'This operation class on this connection until the session ends.',
          },
        );
        await Promise.resolve();
        const request = transport.sent
          .filter((event) => event.type === 'permission_request')
          .at(-1)!;
        expect(request.sessionGrantDescription).toBe(
          'This operation class on this connection until the session ends.',
        );
        expect(resolvePending(request.permId as string, decision)).toBe(true);
        expect(await execution).toMatchObject({ behavior: 'allow' });
      }
      expect(transport.sent.filter((event) => event.type === 'permission_request')).toHaveLength(2);
      expect(allowList.has('capability:write:1:one')).toBe(true);
      expect(allowList.has('capability:write:1:two')).toBe(false);
    } finally {
      abort.abort();
    }
  });

  it('does not reuse a session grant for an exact-action forced prompt', async () => {
    const transport = fakeTransport();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(['GitCommit']),
    });

    const pending = buildPermissionHandler('client-1', registry)(
      'GitCommit',
      { files: ['one.ts'], message: 'first' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
        forcePrompt: true,
        allowSessionGrant: false,
      },
    );
    await Promise.resolve();

    expect(transport.sent).toContainEqual(
      expect.objectContaining({ type: 'permission_request', toolName: 'GitCommit' }),
    );
    resolvePending(transport.sent[0].permId as string, 'deny');
    await pending;
  });

  it('sends permission_request for unknown tools and resolves on response', async () => {
    const transport = fakeTransport();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(),
    });

    const handler = buildPermissionHandler('client-1', registry);
    const promise = handler(
      'mcp__custom__tool',
      { arg: 'val' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
      },
    );

    // Flush microtasks to allow async checkWorktreePolicy to complete
    await Promise.resolve();

    // Should have sent a permission_request
    expect(transport.sent.length).toBe(1);
    expect(transport.sent[0].type).toBe('permission_request');

    const permId = transport.sent[0].permId as string;
    resolvePending(permId, 'once');

    const result = await promise;
    expect(result.behavior).toBe('allow');
    expect(result.decisionClassification).toBe('user_temporary');
  });

  it('delivers a live request to observers exactly once and lets their response allow the tool', async () => {
    const owner = fakeTransport();
    const observer = fakeTransport();
    registry.register('client-1', {
      transport: owner,
      sessionId: 's1',
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(),
    });
    const session = registry.get('client-1')!;
    session.observers.add(owner);
    session.observers.add(observer);
    const pending = buildPermissionHandler('client-1', registry)(
      'mcp__gws__search',
      {},
      {
        signal: new AbortController().signal,
        toolUseID: 'workspace-search',
      },
    );
    await Promise.resolve();
    expect(observer.sent).toEqual(owner.sent);
    expect(observer.sent).toHaveLength(1);
    resolvePending(observer.sent[0].permId as string, 'once', undefined, 's1');
    expect(await pending).toMatchObject({ behavior: 'allow', updatedInput: {} });
  });

  it.each(['once', 'deny'] as const)(
    'shares requests and %s resolutions across a device handoff without duplicate delivery',
    async (decision) => {
      const connections = new ConnectionRegistry();
      registry = new SessionRegistry((sessionId) =>
        connections.getConnectionsWatching(sessionId, true).map(({ transport }) => transport),
      );
      const web = fakeTransport();
      const phone = fakeTransport();
      const unrelated = fakeTransport();
      const closed = { send: vi.fn(), isOpen: () => false };
      connections.register('web', web);
      connections.register('broken', {
        isOpen: () => true,
        send() {
          throw Error('closed during delivery');
        },
      });
      connections.register('phone', phone);
      connections.register('unrelated', unrelated);
      connections.register('closed', closed);
      for (const id of ['web', 'broken', 'phone', 'closed']) connections.watch(id, 'shared');
      connections.watch('unrelated', 'different-chat');
      const abort = new AbortController();
      registry.register('stable-client', {
        transport: { attachmentIdentity: web, isOpen: web.isOpen, send: web.send },
        sessionId: 'shared',
        ownerConnectionId: 'web',
        abortController: abort,
        mode: 'agent',
        sessionAllowList: new Set(),
      });
      // A legacy observer may also be the same physical v2 socket.
      registry.get('stable-client')!.observers.add(web);
      const handler = buildPermissionHandler('stable-client', registry);
      try {
        const first = handler(
          'mcp__custom__operation',
          {},
          { signal: abort.signal, toolUseID: 'first' },
        );
        await Promise.resolve();
        expect(web.sent).toHaveLength(1);
        expect(phone.sent).toEqual(web.sent);
        const permId = web.sent[0].permId as string;
        const joining = fakeTransport();
        connections.register('joining', joining);
        connections.watch('joining', 'shared');
        registry.reattach('stable-client', phone);
        registry.get('stable-client')!.ownerConnectionId = 'phone';
        expect(resolvePending(permId, decision, undefined, 'shared')).toBe(true);
        expect(await first).toMatchObject({ behavior: decision === 'once' ? 'allow' : 'deny' });
        const resolved = { type: 'permission_resolved', sessionId: 'shared', permId };
        expect(web.sent).toEqual([
          expect.objectContaining({ type: 'permission_request', permId }),
          resolved,
        ]);
        expect(phone.sent).toEqual(web.sent);
        expect(joining.sent).toEqual([resolved]);
        connections.unwatch('joining', 'shared');

        const second = handler(
          'mcp__custom__operation',
          { next: true },
          { signal: abort.signal, toolUseID: 'second' },
        );
        await Promise.resolve();
        expect(web.sent).toHaveLength(3);
        expect(phone.sent).toEqual(web.sent);
        const nextId = web.sent[2].permId as string;
        expect(nextId).not.toBe(permId);
        resolvePending(nextId, 'deny', undefined, 'shared');
        await second;
        expect(phone.sent).toEqual(web.sent);
        expect(web.sent).toHaveLength(4);
        expect(joining.sent).toEqual([resolved]);
        expect(unrelated.sent).toEqual([]);
        expect(closed.send).not.toHaveBeenCalled();
      } finally {
        abort.abort();
        connections.dispose();
      }
    },
  );

  it.each(['timeout', 'abort'] as const)(
    'shares %s with both v2 subscribers after handoff',
    async (cause) => {
      vi.useFakeTimers();
      const connections = new ConnectionRegistry();
      registry = new SessionRegistry((sessionId) =>
        connections.getConnectionsWatching(sessionId, true).map(({ transport }) => transport),
      );
      const web = fakeTransport();
      const phone = fakeTransport();
      const abort = new AbortController();
      connections.register('web', web);
      connections.register('phone', phone);
      connections.watch('web', 'shared');
      connections.watch('phone', 'shared');
      registry.register('stable-client', {
        transport: web,
        sessionId: 'shared',
        abortController: abort,
        mode: 'agent',
        sessionAllowList: new Set(),
      });
      try {
        const pending = buildPermissionHandler('stable-client', registry)(
          'mcp__custom__operation',
          {},
          { signal: abort.signal, toolUseID: 'operation' },
        );
        await Promise.resolve();
        registry.reattach('stable-client', phone);
        if (cause === 'abort') abort.abort();
        else await vi.advanceTimersByTimeAsync(120_000);
        expect(await pending).toMatchObject({ behavior: 'deny' });
        expect(web.sent.map(({ type }) => type)).toEqual([
          'permission_request',
          'permission_timeout',
        ]);
        expect(phone.sent).toEqual(web.sent);
      } finally {
        abort.abort();
        connections.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each(['timeout', 'abort'])('does not report %s as a user denial', async (cause) => {
    vi.useFakeTimers();
    const transport = fakeTransport();
    const abort = new AbortController();
    registry.register('client-1', {
      transport,
      sessionId: 's1',
      abortController: abort,
      mode: 'agent',
      sessionAllowList: new Set(),
    });
    const lifecycle = vi.fn();
    const unsubscribe = onPermissionLifecycle(lifecycle);
    try {
      const pending = buildPermissionHandler('client-1', registry)(
        'mcp__telos__save',
        {},
        {
          signal: abort.signal,
          toolUseID: 'telos-save',
        },
      );
      await Promise.resolve();
      const permId = transport.sent[0].permId as string;
      if (cause === 'abort') abort.abort();
      else await vi.advanceTimersByTimeAsync(120_000);
      expect(await pending).toMatchObject({
        behavior: 'deny',
        message:
          cause === 'abort'
            ? 'Tool approval cancelled because the operation was aborted'
            : PERMISSION_EXPIRED_MESSAGE,
      });
      // Both report 'expired'; only an abort is flagged as cancelled, so a
      // stopped turn leaves no unanswered Needs you item behind.
      expect(lifecycle).toHaveBeenLastCalledWith({
        type: 'resolved',
        permId,
        resolution: 'expired',
        ...(cause === 'abort' ? { cancelled: true } : {}),
      });
      expect(resolvePending(permId, 'once')).toBe(false);
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it('denies when aborted', async () => {
    const transport = fakeTransport();
    const abort = new AbortController();
    registry.register('client-1', {
      transport,
      sessionId: 'pre-aborted-session',
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(),
    });

    const handler = buildPermissionHandler('client-1', registry);

    // Abort before calling
    abort.abort();
    const result = await handler(
      'mcp__custom__tool',
      {},
      {
        signal: abort.signal,
        toolUseID: 'tool-1',
      },
    );

    expect(result).toMatchObject({
      behavior: 'deny',
      message: 'Tool approval cancelled because the operation was aborted',
      failure: { code: 'cancelled', phase: 'approval', effectStatus: 'not_started' },
    });
    expect(transport.sent).toEqual([]);
    expect(getPendingRequestsBySession('pre-aborted-session')).toEqual([]);
    expect(registry.get('client-1')?.sessionAllowList).toEqual(new Set());
  });
  it.each([
    'Write',
    'Bash',
    'mcp__custom__tool',
    'TodoWrite',
    'Task',
    'mcp__task-board__TaskSet',
    'mcp__task-board__TaskComplete',
    'mcp__task-board__TaskBlock',
  ])('hard denies %s in Ask even if allowlisted', async (toolName) => {
    const transport = fakeTransport();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'ask',
      sessionAllowList: new Set([toolName]),
    });
    const onDemandCreate = vi.fn().mockResolvedValue(null);
    registry.get('client-1')!.worktreePaths.set('repo', { path: '/isolated', wtId: 'wt' });
    const result = await buildPermissionHandler('client-1', registry, { onDemandCreate })(
      toolName,
      { file_path: '/outside/file', command: 'echo hi' },
      { signal: new AbortController().signal, toolUseID: 'tool-1' },
    );
    expect(result).toMatchObject({
      behavior: 'deny',
      message: expect.stringContaining('Ask mode'),
    });
    expect(onDemandCreate).not.toHaveBeenCalled();
    expect(transport.sent).toEqual([]);
  });

  it.each([
    'Write',
    'Bash',
    'mcp__custom__tool',
    'TodoWrite',
    'Task',
    'mcp__task-board__TaskSet',
    'mcp__task-board__TaskComplete',
    'mcp__task-board__TaskBlock',
  ])('hard denies %s in Ask despite safe tier override and cached grant', async (toolName) => {
    applyTierOverrides({ [toolName]: 'safe' });
    const transport = fakeTransport();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'ask',
      sessionAllowList: new Set([toolName]),
    });
    const onDemandCreate = vi.fn().mockResolvedValue(null);
    registry.get('client-1')!.worktreePaths.set('repo', { path: '/isolated', wtId: 'wt' });
    const result = await buildPermissionHandler('client-1', registry, { onDemandCreate })(
      toolName,
      { file_path: '/outside/file', command: 'echo hi' },
      { signal: new AbortController().signal, toolUseID: 'tool-1' },
    );
    expect(result).toMatchObject({
      behavior: 'deny',
      message: expect.stringContaining('Ask mode'),
    });
    expect(onDemandCreate).not.toHaveBeenCalled();
    expect(transport.sent).toEqual([]);
  });

  it('prompts for shell in Agent and auto-allows it in Auto', async () => {
    const transport = fakeTransport();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(),
    });
    const handler = buildPermissionHandler('client-1', registry);
    const promise = handler(
      'Bash',
      { command: 'echo hi' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
      },
    );
    await Promise.resolve();
    expect(transport.sent[0]).toMatchObject({ type: 'permission_request', tier: 'elevated' });
    resolvePending(transport.sent[0].permId as string, 'once');
    expect((await promise).behavior).toBe('allow');
    registry.setMode('client-1', 'auto');
    expect(
      (
        await handler(
          'Bash',
          { command: 'echo hi' },
          {
            signal: new AbortController().signal,
            toolUseID: 'tool-2',
          },
        )
      ).behavior,
    ).toBe('allow');
    expect(transport.sent.filter((event) => event.type === 'permission_request')).toHaveLength(1);
  });

  it('rejects pending approvals after a downgrade to Ask without saving permission', async () => {
    const transport = fakeTransport();
    const allowList = new Set<string>();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: allowList,
    });
    const promise = buildPermissionHandler('client-1', registry)(
      'mcp__custom__tool',
      {},
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
      },
    );
    await Promise.resolve();
    registry.setMode('client-1', 'ask');
    resolvePending(transport.sent[0].permId as string, 'always');
    expect(await promise).toMatchObject({
      behavior: 'deny',
      message: expect.stringContaining('Ask mode'),
    });
    expect(allowList.size).toBe(0);
  });

  it('rejects pending approvals while a downgrade to Ask is awaiting the provider without saving permission', async () => {
    const transport = fakeTransport();
    const allowList = new Set<string>();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: allowList,
    });
    const promise = buildPermissionHandler('client-1', registry)(
      'mcp__custom__tool',
      {},
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
      },
    );
    await Promise.resolve();
    registry.get('client-1')!.pendingPermissionModes = new Map([[Symbol(), 'ask']]);
    resolvePending(transport.sent[0].permId as string, 'always');
    expect(await promise).toMatchObject({
      behavior: 'deny',
      message: expect.stringContaining('Ask mode'),
    });
    expect(allowList.size).toBe(0);
  });

  it('rejects pending approvals after a safe tier override while Ask is pending without saving permission', async () => {
    const transport = fakeTransport();
    const allowList = new Set<string>();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: allowList,
    });
    const promise = buildPermissionHandler('client-1', registry)(
      'mcp__custom__tool',
      {},
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
      },
    );
    await Promise.resolve();
    registry.get('client-1')!.pendingPermissionModes = new Map([[Symbol(), 'ask']]);
    applyTierOverrides({ mcp__custom__tool: 'safe' });
    resolvePending(transport.sent[0].permId as string, 'always');
    expect(await promise).toMatchObject({
      behavior: 'deny',
      message: expect.stringContaining('Ask mode'),
    });
    expect(allowList.size).toBe(0);
  });

  it('still allows user questions in Ask', async () => {
    const transport = fakeTransport();
    registry.register('client-1', {
      transport,
      abortController: new AbortController(),
      mode: 'ask',
      sessionAllowList: new Set(),
    });
    const promise = buildPermissionHandler('client-1', registry)(
      'AskUserQuestion',
      {
        questions: [{ question: 'Which file?' }],
      },
      { signal: new AbortController().signal, toolUseID: 'tool-1' },
    );
    await Promise.resolve();
    expect(transport.sent[0]).toMatchObject({
      type: 'permission_request',
      questions: expect.any(Array),
    });
    resolvePending(transport.sent[0].permId as string, 'once', { 'Which file?': ['README.md'] });
    expect((await promise).behavior).toBe('allow');
  });
});

it('bounds native and MCP Telos inline approval cards without hiding destination metadata', () => {
  const input = {
    itemId: 'task',
    filename: 'spec.md',
    title: 'Spec',
    requestId: 'save-a',
    content: 'x'.repeat(20000),
  };
  for (const name of ['TelosSaveArtifact', 'mcp__telos__TelosSaveArtifact']) {
    const display = permissionDisplayInput(name, input);
    expect(display).toBeDefined();
    expect(display!.length).toBeLessThan(10000);
    expect(JSON.parse(display!)).toMatchObject({
      itemId: 'task',
      filename: 'spec.md',
      contentBytes: 20000,
    });
  }
  expect(input.content).toHaveLength(20000);
  expect(permissionDisplayInput('Other', input)).toBeUndefined();
});

it.each([false, true, undefined])(
  'projects explicit session-grant policy %s without changing the retained approval owner',
  async (allowSessionGrant) => {
    const registry = new SessionRegistry();
    const transport = fakeTransport();
    registry.register('display-client', {
      sessionId: 'display-session',
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(),
    });
    const pending = buildPermissionHandler('display-client', registry)(
      'mcp__fixture__operation',
      { original: true },
      {
        signal: new AbortController().signal,
        toolUseID: 'original-display-call',
        forcePrompt: true,
        allowSessionGrant,
      },
    );
    await Promise.resolve();
    const card = transport.sent.find((e) => e.type === 'permission_request')!;
    try {
      expect(card.allowSessionGrant).toBe(allowSessionGrant === false ? false : undefined);
      expect(resolvePending(card.permId as string, 'once', undefined, 'display-session')).toBe(
        true,
      );
      expect(await pending).toMatchObject({ behavior: 'allow', updatedInput: { original: true } });
      expect(registry.get('display-client')!.sessionAllowList.size).toBe(0);
    } finally {
      resolvePending(card.permId as string, 'deny', undefined, 'display-session');
      await pending;
      registry.dispose();
    }
  },
);

it.each(['session', 'conversation'] as const)(
  'preserves caller-owned %s consent without granting a generic tool allowance',
  async (approvalScope) => {
    const registry = new SessionRegistry(),
      transport = fakeTransport();
    registry.register('retained-client', {
      sessionId: 'retained-session',
      transport,
      abortController: new AbortController(),
      mode: 'agent',
      sessionAllowList: new Set(),
    });
    const pending = buildPermissionHandler('retained-client', registry)(
      'mcp__fixture__retained',
      {},
      {
        signal: new AbortController().signal,
        toolUseID: 'caller-owned-consent',
        forcePrompt: true,
        allowSessionGrant: false,
        rememberSessionGrant: false,
        approvalScope,
      },
    );
    await Promise.resolve();
    const card = transport.sent.find((e) => e.type === 'permission_request')!;
    try {
      expect(card.approvalScope).toBe(approvalScope);
      expect(card).not.toHaveProperty('allowSessionGrant');
      expect(resolvePending(card.permId as string, 'always', undefined, 'retained-session')).toBe(
        true,
      );
      expect(await pending).toMatchObject({
        behavior: 'allow',
        decisionClassification: 'user_permanent',
      });
      expect(registry.get('retained-client')!.sessionAllowList.size).toBe(0);
    } finally {
      resolvePending(card.permId as string, 'deny', undefined, 'retained-session');
      await pending;
      registry.dispose();
    }
  },
);
