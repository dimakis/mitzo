import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  CodexAppServerClient,
  CodexServerRequestResolvedError,
  CodexTransportError,
  CodexHostToolRequestError,
} from '../codex-app-server-client.js';
import { describe, expect, it, vi } from 'vitest';
import type { CodexLifecycleTransport } from '../codex-app-server-client.js';
import type { FrozenHostCodexBootstrapLease } from '../frozen-host-codex-bootstrap.js';
import { OwnedCodexLifecycleBridge } from '../owned-codex-lifecycle-bridge.js';
import { HostToolAdmissionDeadline } from '../host-tool-admission-deadline.js';
import { createCodexNativeApprovalHandler } from '../codex-native-approvals.js';
import { SessionRegistry } from '../session-registry.js';
import { resolvePending } from '../permissions.js';
import { setSkillPolicy } from '@mitzo/harness';
import { SessionRuntimeError, findSessionRuntimeError } from '../session-runtime-error.js';
import { retainedRuntimeFailure } from '../runtime-failure-diagnostics.js';
import { codexLifecycleDiagnostic } from '../codex-lifecycle-failure.js';
// Records warnings and errors per module while forwarding them unchanged.
const logged = vi.hoisted(() => ({ entries: [] as Array<[string, string, string, unknown]> }));
vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const logger = actual.createLogger(module);
      return {
        ...logger,
        warn: (message: string, ctx?: Record<string, unknown>) => {
          logged.entries.push([module, 'warn', message, ctx]);
          logger.warn(message, ctx);
        },
        error: (message: string, ctx?: Record<string, unknown>) => {
          logged.entries.push([module, 'error', message, ctx]);
          logger.error(message, ctx);
        },
      };
    },
  };
});

it('preserves a failed host callback cause and stage through physical retirement', async () => {
  const f = nativeTransportFixture();
  const cause = Object.assign(new TypeError('SECRET /private/account'), { code: 'EIO' });
  vi.mocked(f.owner.onRequest).mockRejectedValueOnce(cause);
  f.reply({ id: 'failed-callback', method: 'item/tool/call', params: {} });
  await vi.waitFor(() => expect(f.owner.onClose).toHaveBeenCalledOnce());
  const failure = vi.mocked(f.owner.onClose).mock.calls[0][0] as SessionRuntimeError;
  expect(failure).toBeInstanceOf(SessionRuntimeError);
  expect(failure.cause).toBe(cause);
  expect(failure.telemetry()).toMatchObject({
    runtimeFailureStage: 'host_tool_execution',
    causeType: 'TypeError',
    causeCode: 'EIO',
  });
  expect(retainedRuntimeFailure(failure.diagnosticId)?.cause).toBe(cause);
  expect(JSON.stringify(failure.telemetry())).not.toMatch(/SECRET|private\/account/);
  expect(f.sent).toEqual([]);
  expect(f.lease.close).toHaveBeenCalledOnce();
});

it('retains reviewed workspace failure through physical-close reentry', () => {
  const f = fixture();
  f.bridge.attach(f.owner);
  const failure = new SessionRuntimeError('workspace_branch_changed');
  vi.mocked(f.lease.close).mockImplementation(() =>
    f.bridge.lifecycle.onClose(new CodexTransportError('connection')),
  );
  f.bridge.lifecycle.onClose(failure);
  expect(f.owner.onClose).toHaveBeenCalledOnce();
  expect(f.owner.onClose).toHaveBeenCalledWith(failure);
  expect(f.lease.close).toHaveBeenCalledOnce();
});

function fixture() {
  const client = {
    initialize: vi.fn(async () => {}),
    request: vi.fn(async () => ({ result: 'offline' })),
    close: vi.fn(),
  };
  const lease: FrozenHostCodexBootstrapLease = {
    client,
    profile: {
      accountId: 'personal',
      accountLabel: 'Personal',
      model: 'offline',
      credentialRef: '/private/offline-source',
      email: 'fixture@example.test',
      planType: 'plus',
    },
    binding: {
      accountId: 'personal',
      provider: 'openai-codex',
      profileRevision: 'p1',
      accountLabel: 'Personal',
      model: 'offline',
    },
    privateHome: '/private/offline-fixture',
    executableSha256: 'a'.repeat(64),
    assertCurrent: vi.fn(async () => {}),
    assertCurrentSync: vi.fn(),
    close: vi.fn(() => client.close()),
  };
  let current: FrozenHostCodexBootstrapLease | undefined = lease;
  const bridge = new OwnedCodexLifecycleBridge(() => current);
  const owner: CodexLifecycleTransport = {
    onRequest: vi.fn(async () => ({ content: 'owner-result' })),
    onNotification: vi.fn(),
    onClose: vi.fn(),
  };
  return {
    bridge,
    lease,
    owner,
    client,
    setCurrent: (next: FrozenHostCodexBootstrapLease | undefined) => {
      current = next;
    },
  };
}

function nativeTransportFixture() {
  const f = fixture();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  const sent: Record<string, unknown>[] = [];
  child.stdin.on('data', (chunk) => sent.push(JSON.parse(chunk.toString())));
  const reply = (message: unknown) => child.stdout.write(JSON.stringify(message) + '\n');
  const transport = new CodexAppServerClient(child, { lifecycle: f.bridge.lifecycle });
  f.lease.client = transport;
  vi.mocked(f.lease.close).mockImplementation(() => transport.close());
  f.bridge.attach(f.owner);
  return { ...f, child, sent, reply, transport };
}

describe('owned Codex lifecycle bridge', () => {
  it.each(['invalid_tool_request', 'tool_unavailable'] as const)(
    'delivers a proven %s refusal and accepts the next native request',
    async (category) => {
      const f = nativeTransportFixture();
      vi.mocked(f.owner.onRequest).mockImplementationOnce(
        async (_method, _params, _signal, context) => {
          const failure = new CodexHostToolRequestError(category);
          context!.registerPreExecutionRefusal!(failure);
          throw failure;
        },
      );
      f.reply({ id: 'refused', method: 'item/tool/call', params: {} });
      await vi.waitFor(() => expect(f.sent).toHaveLength(1));
      expect(f.sent[0]).toMatchObject({ id: 'refused', result: { success: false } });
      expect(f.child.kill).not.toHaveBeenCalled();
      expect(f.lease.close).not.toHaveBeenCalled();
      f.reply({ id: 'next', method: 'item/tool/call', params: {} });
      await vi.waitFor(() => expect(f.sent).toHaveLength(2));
      expect(f.sent[1]).toEqual({ id: 'next', result: { content: 'owner-result' } });
      f.transport.close();
    },
  );

  it('refuses an unqualified host-tool error even when its class describes a safe refusal', async () => {
    const f = nativeTransportFixture();
    vi.mocked(f.owner.onRequest).mockRejectedValue(
      new CodexHostToolRequestError('tool_unavailable'),
    );
    f.reply({ id: 'unproven', method: 'item/tool/call', params: {} });
    await vi.waitFor(() => expect(f.child.kill).toHaveBeenCalledOnce());
    expect(f.sent).toEqual([]);
    expect(f.lease.close).toHaveBeenCalledOnce();
  });

  it.each([
    'on time',
    'expired input',
    'expired after handler',
    'expired during final fence',
    'replaced owner',
    'revoked authority',
    'cancelled',
    'revoked policy',
  ] as const)('preserves native approval delivery boundaries: %s', async (timing) => {
    const f = nativeTransportFixture();
    const registry = new SessionRegistry();
    const cards: Record<string, unknown>[] = [];
    registry.register('client', {
      transport: { send: (message) => cards.push(message), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      cwd: '/workspace',
      sessionId: 'session',
      sessionAllowList: new Set(),
    });
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const deadline = now + 60_000;
    const cancellation = new AbortController();
    const handler = createCodexNativeApprovalHandler({
      registry,
      clientId: 'client',
      runtimeId: 'owned',
      environmentId: 'local',
      timeoutMs: 60_000,
      deniedRoots: [],
      writeProtectedRoots: [],
    });
    let release!: () => void;
    const delivery = new Promise<void>((resolve) => {
      release = resolve;
    });
    let handled = false;
    let atFinalFence = false;
    vi.mocked(f.owner.onRequest).mockImplementation(async (method, params, signal, context) => {
      const response = await handler(
        method,
        params,
        AbortSignal.any([signal, cancellation.signal]),
        {
          ...context!,
          commandId: 'command',
          threadId: 'thread',
          turnId: 'turn',
          assertCurrentSync() {
            f.lease.assertCurrentSync();
            if (atFinalFence && timing === 'expired during final fence') now = deadline;
          },
        },
      );
      if (timing !== 'expired input')
        expect(response).toEqual({ permissions: { network: { enabled: true } }, scope: 'turn' });
      handled = true;
      await delivery;
      atFinalFence = true;
      return response;
    });
    try {
      if (timing === 'expired input') now = deadline;
      f.reply({
        id: 'approval',
        method: 'item/permissions/requestApproval',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          itemId: 'item',
          startedAtMs: deadline - 60_000,
          environmentId: 'local',
          cwd: '/workspace',
          reason: 'Offline regression',
          permissions: { network: { enabled: true }, fileSystem: null },
        },
      });
      if (timing !== 'expired input') {
        await vi.waitFor(() => expect(cards[0]?.permId).toBeDefined());
        now = deadline - 1;
        expect(resolvePending(cards[0].permId as string, 'once', undefined, 'session')).toBe(true);
      }
      await vi.waitFor(() => expect(handled).toBe(true));
      if (timing === 'expired after handler') now = deadline;
      const authorityChanged = [
        'replaced owner',
        'revoked authority',
        'cancelled',
        'revoked policy',
      ].includes(timing);
      if (authorityChanged) {
        now = deadline;
        if (timing === 'replaced owner') f.setCurrent({ ...f.lease });
        if (timing === 'revoked authority')
          vi.mocked(f.lease.assertCurrentSync).mockImplementation(() => {
            throw Error('revoked');
          });
        if (timing === 'cancelled') cancellation.abort();
        if (timing === 'revoked policy') setSkillPolicy(registry, 'client', []);
      }
      release();
      if (authorityChanged) {
        await vi.waitFor(() => expect(f.child.kill).toHaveBeenCalledOnce());
        expect(f.sent).toEqual([]);
        expect(f.lease.close).toHaveBeenCalledOnce();
        return;
      }
      await vi.waitFor(() => expect(f.sent).toHaveLength(1));
      expect(f.sent[0]).toEqual({
        id: 'approval',
        result:
          timing === 'on time'
            ? { permissions: { network: { enabled: true } }, scope: 'turn' }
            : { permissions: {}, scope: 'turn' },
      });
      expect(f.child.kill).not.toHaveBeenCalled();
      expect(f.lease.close).not.toHaveBeenCalled();
      vi.mocked(f.owner.onRequest).mockResolvedValue({ decision: 'decline' });
      f.reply({ id: 'next', method: 'item/commandExecution/requestApproval', params: {} });
      await vi.waitFor(() => expect(f.sent).toHaveLength(2));
      expect(f.sent[1]).toEqual({ id: 'next', result: { decision: 'decline' } });
    } finally {
      release();
      f.transport.close();
      registry.dispose();
      clock.mockRestore();
    }
  });

  it('retains a bounded reply provenance failure before lease closure reenters transport shutdown', () => {
    const f = nativeTransportFixture();
    vi.mocked(f.owner.onNotification).mockImplementation(() => {
      throw new CodexTransportError('connection', { reason: 'reply_provenance_failed' });
    });
    f.reply({ method: 'item/agentMessage/delta', params: { threadId: 'thread' } });
    expect(f.owner.onClose).toHaveBeenCalledOnce();
    expect(f.owner.onClose).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnostic: { reason: 'reply_provenance_failed' },
      }),
    );
    expect(f.child.kill).toHaveBeenCalledOnce();
  });
  it('dismisses one upstream-resolved RPC without closing the owned lease or the next request', async () => {
    const f = nativeTransportFixture();
    let pendingSignal: AbortSignal | undefined;
    vi.mocked(f.owner.onRequest).mockImplementation(async (_method, _params, signal) => {
      if (!pendingSignal) {
        pendingSignal = signal;
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      }
      return { decision: 'accept' };
    });
    try {
      f.reply({
        id: 'first',
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thread' },
      });
      await vi.waitFor(() => expect(pendingSignal).toBeDefined());
      f.reply({
        method: 'serverRequest/resolved',
        params: { threadId: 'thread', requestId: 'first' },
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(pendingSignal!.aborted).toBe(true);
      expect(pendingSignal!.reason).toBeInstanceOf(CodexServerRequestResolvedError);
      expect(pendingSignal!.reason.requestId).toBe('first');
      expect(f.lease.close).not.toHaveBeenCalled();
      expect(f.sent).toEqual([]);
      f.reply({
        id: 'next',
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thread' },
      });
      await vi.waitFor(() =>
        expect(f.sent).toContainEqual({ id: 'next', result: { decision: 'accept' } }),
      );
      expect(f.lease.close).not.toHaveBeenCalled();
      expect(f.owner.onRequest).toHaveBeenCalledTimes(2);
    } finally {
      f.transport.close();
    }
    expect(f.lease.close).toHaveBeenCalledOnce();
  });

  it.each(['ordinary abort', 'another RPC'] as const)(
    'does not preserve a lease for %s',
    async (reason) => {
      const f = fixture();
      f.bridge.attach(f.owner);
      let entered = false;
      const controller = new AbortController();
      vi.mocked(f.owner.onRequest).mockImplementation(async (_method, _params, signal) => {
        entered = true;
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      });
      const pending = f.bridge.lifecycle.onRequest(
        'item/permissions/requestApproval',
        {},
        controller.signal,
        { requestId: 'current' },
      );
      await vi.waitFor(() => expect(entered).toBe(true));
      const rejected = expect(pending).rejects.toThrow('Owned Codex lifecycle unavailable');
      controller.abort(
        reason === 'another RPC' ? new CodexServerRequestResolvedError('other') : undefined,
      );
      await rejected;
      expect(f.lease.close).toHaveBeenCalledOnce();
    },
  );

  it('still closes a revoked original lease when its pending native RPC resolves', async () => {
    const f = nativeTransportFixture();
    let pendingSignal: AbortSignal | undefined;
    vi.mocked(f.owner.onRequest).mockImplementation(async (_method, _params, signal) => {
      pendingSignal = signal;
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    });
    f.reply({
      id: 'revoked',
      method: 'item/permissions/requestApproval',
      params: { threadId: 'thread' },
    });
    await vi.waitFor(() => expect(pendingSignal).toBeDefined());
    f.setCurrent({ ...f.lease });
    f.reply({
      method: 'serverRequest/resolved',
      params: { threadId: 'thread', requestId: 'revoked' },
    });
    await vi.waitFor(() => expect(f.lease.close).toHaveBeenCalledOnce());
    expect(f.child.kill).toHaveBeenCalledOnce();
    expect(f.sent).toEqual([]);
    f.transport.close();
  });

  it('preserves the immutable native RPC identity through admission', async () => {
    const f = fixture();
    f.bridge.attach(f.owner);
    const context = Object.freeze({ requestId: 'native-approval-1' });
    await f.bridge.lifecycle.onRequest(
      'item/permissions/requestApproval',
      {},
      new AbortController().signal,
      context,
    );
    expect(f.owner.onRequest).toHaveBeenCalledWith(
      'item/permissions/requestApproval',
      {},
      expect.any(AbortSignal),
      context,
    );
  });

  it('registers the original owned lease fence at the RPC write boundary', async () => {
    const f = fixture();
    f.bridge.attach(f.owner);
    const fences: Array<() => void> = [];
    await f.bridge.lifecycle.onRequest(
      'item/permissions/requestApproval',
      {},
      new AbortController().signal,
      {
        requestId: 1,
        registerResponseFence: (assertCurrent) => {
          fences.push(assertCurrent);
        },
      },
    );
    expect(fences).toHaveLength(1);
    f.setCurrent({ ...f.lease });
    expect(fences[0]).toThrow('Owned Codex lifecycle unavailable');
  });

  it('uses the qualified tool fence without repeating bootstrap discovery', async () => {
    const f = fixture();
    f.lease.assertToolCurrent = vi.fn(async () => {});
    f.bridge.attach(f.owner);
    await f.bridge.lifecycle.onRequest('item/tool/call', {}, new AbortController().signal);
    expect(f.lease.assertToolCurrent).toHaveBeenCalledOnce();
    expect(f.lease.assertCurrent).not.toHaveBeenCalled();
    expect(f.owner.onRequest).toHaveBeenCalledOnce();
  });
  it('refuses only the tool call whose admission exceeds its bound and keeps the turn alive', async () => {
    vi.useFakeTimers();
    const f = fixture();
    let release!: () => void;
    f.lease.assertToolCurrent = vi.fn(
      () =>
        new Promise<void>((done) => {
          release = done;
        }),
    );
    const bridge = new OwnedCodexLifecycleBridge(() => f.lease, { admissionTimeoutMs: 100 });
    bridge.attach(f.owner);
    const refused = bridge.lifecycle
      .onRequest('item/tool/call', {}, new AbortController().signal)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    try {
      await vi.advanceTimersByTimeAsync(100);
      const error = await refused;
      // Retryable, agent-visible refusal with a server-generated reference.
      expect(error).toBeInstanceOf(CodexHostToolRequestError);
      expect(error).toMatchObject({
        category: 'tool_admission_timeout',
        diagnosticId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      });
      // The in-flight admission work was cancelled with the deadline reason.
      const admissionSignal = vi.mocked(f.lease.assertToolCurrent!).mock.calls[0][0] as AbortSignal;
      expect(admissionSignal.aborted).toBe(true);
      expect(admissionSignal.reason).toBeInstanceOf(HostToolAdmissionDeadline);
      // Neither the transport nor the lease was closed.
      expect(f.owner.onClose).not.toHaveBeenCalled();
      expect(f.lease.close).not.toHaveBeenCalled();
      release();
      await Promise.resolve();
      expect(f.owner.onRequest).not.toHaveBeenCalled();
      // The same turn's next tool call is admitted and dispatched normally.
      vi.mocked(f.lease.assertToolCurrent!).mockImplementation(async () => {});
      await bridge.lifecycle.onRequest('item/tool/call', {}, new AbortController().signal);
      expect(f.owner.onRequest).toHaveBeenCalledOnce();
      expect(f.owner.onClose).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  // Pins today's behaviour (unchanged from main): an approval or question whose
  // admission overruns closes the transport. The owned conversation then
  // retains the command as ambiguous until the next message reconciles it; the
  // handler never sees the request, so the user never sees the approval.
  it.each([
    'item/commandExecution/requestApproval',
    'item/fileChange/requestApproval',
    'item/permissions/requestApproval',
    'item/tool/requestUserInput',
  ])('keeps the transport closure for %s whose admission exceeds its bound', async (method) => {
    vi.useFakeTimers();
    const f = fixture();
    f.lease.assertToolCurrent = vi.fn(
      (signal: AbortSignal) =>
        new Promise<void>((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    );
    const bridge = new OwnedCodexLifecycleBridge(() => f.lease, { admissionTimeoutMs: 100 });
    bridge.attach(f.owner);
    const request = bridge.lifecycle.onRequest(method, {}, new AbortController().signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await vi.advanceTimersByTimeAsync(100);
      const error = await request;
      expect(error).not.toBeInstanceOf(CodexHostToolRequestError);
      expect(f.owner.onClose).toHaveBeenCalledOnce();
      expect(vi.mocked(f.owner.onClose).mock.calls[0][0]).toMatchObject({
        category: 'timeout',
        diagnostic: { reason: 'host_tool_admission_timeout' },
      });
      expect(f.lease.close).toHaveBeenCalledOnce();
      expect(f.owner.onRequest).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells the agent to stop after consecutive refused admissions, and resets on success', async () => {
    vi.useFakeTimers();
    const f = fixture();
    let slow = true;
    f.lease.assertToolCurrent = vi.fn((signal: AbortSignal) =>
      slow
        ? new Promise<void>((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
          )
        : Promise.resolve(),
    );
    const bridge = new OwnedCodexLifecycleBridge(() => f.lease, { admissionTimeoutMs: 100 });
    bridge.attach(f.owner);
    const refusal = async () => {
      const pending = bridge.lifecycle
        .onRequest('item/tool/call', {}, new AbortController().signal)
        .then(
          () => undefined,
          (error: unknown) => error as CodexHostToolRequestError,
        );
      await vi.advanceTimersByTimeAsync(100);
      return pending;
    };
    try {
      const before = logged.entries.length;
      expect((await refusal())!.category).toBe('tool_admission_timeout');
      expect((await refusal())!.category).toBe('tool_admission_timeout');
      const third = (await refusal())!;
      expect(third.category).toBe('tool_admission_exhausted');
      expect(logged.entries.slice(before)).toContainEqual([
        'owned-codex-lifecycle-bridge',
        'error',
        expect.any(String),
        {
          code: 'host_tool_admission_exhausted',
          diagnosticId: third.diagnosticId,
          consecutiveRefusals: 3,
        },
      ]);
      // Still a refusal of that call only: the turn and transport survive.
      expect(f.owner.onClose).not.toHaveBeenCalled();
      expect(f.lease.close).not.toHaveBeenCalled();
      // A completed admission resets the policy.
      slow = false;
      await bridge.lifecycle.onRequest('item/tool/call', {}, new AbortController().signal);
      expect(f.owner.onRequest).toHaveBeenCalledOnce();
      slow = true;
      expect((await refusal())!.category).toBe('tool_admission_timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps closing the transport when the admission fails for any other reason', async () => {
    const f = fixture();
    f.lease.assertToolCurrent = vi.fn(async () => {
      throw Error('topology changed');
    });
    f.bridge.attach(f.owner);
    await expect(
      f.bridge.lifecycle.onRequest('item/tool/call', {}, new AbortController().signal),
    ).rejects.toThrow('Owned Codex lifecycle unavailable');
    expect(f.lease.close).toHaveBeenCalledOnce();
    expect(f.owner.onRequest).not.toHaveBeenCalled();
  });
  it('hands the existing preflight client to exactly one owner without initializing or launching it', () => {
    const f = fixture();
    expect(f.bridge.attach(f.owner)).toBe(f.client);
    expect(f.client.initialize).not.toHaveBeenCalled();
    expect(f.client.request).not.toHaveBeenCalled();
    expect(f.lease.assertCurrentSync).toHaveBeenCalledOnce();
    expect(() => f.bridge.attach(f.owner)).toThrow('Owned Codex lifecycle unavailable');
  });

  it('rejects bootstrap host requests before owner attachment and never revives that transport', async () => {
    const f = fixture();
    await expect(
      f.bridge.lifecycle.onRequest(
        'item/tool/call',
        { secret: 'provider-secret' },
        new AbortController().signal,
      ),
    ).rejects.toThrow('Owned Codex lifecycle unavailable');
    expect(f.owner.onRequest).not.toHaveBeenCalled();
    expect(f.lease.close).toHaveBeenCalledOnce();
    expect(() => f.bridge.attach(f.owner)).toThrow('Owned Codex lifecycle unavailable');
  });

  it.each(['thread/started', 'turn/started', 'item/started'])(
    'rejects unexpected pre-attachment execution notification %s',
    (method) => {
      const f = fixture();
      expect(() =>
        f.bridge.lifecycle.onNotification(method, { secret: 'provider-secret' }),
      ).toThrow('Owned Codex lifecycle unavailable');
      expect(f.owner.onNotification).not.toHaveBeenCalled();
      expect(f.lease.close).toHaveBeenCalledOnce();
      expect(() => f.bridge.attach(f.owner)).toThrow('Owned Codex lifecycle unavailable');
    },
  );

  it('allows bootstrap account observations without inventing a conversation owner', () => {
    const f = fixture();
    f.bridge.lifecycle.onNotification('account/updated', { identity: 'private' });
    f.bridge.lifecycle.onNotification('account/rateLimits/updated', {});
    expect(f.owner.onNotification).not.toHaveBeenCalled();
    expect(f.lease.close).not.toHaveBeenCalled();
    expect(f.bridge.attach(f.owner)).toBe(f.client);
  });

  it('accepts the pinned runtime’s disabled remote-control and completed API login observations before attachment', () => {
    const f = fixture();
    f.setCurrent(undefined);
    f.bridge.lifecycle.onNotification('remoteControl/status/changed', {
      status: 'disabled',
      serverName: 'offline-host',
      installationId: 'offline-installation',
      environmentId: null,
    });
    f.bridge.lifecycle.onNotification('account/login/completed', {
      loginId: null,
      success: true,
      error: null,
      onboardingEntrypoint: null,
    });
    f.bridge.lifecycle.onNotification('account/updated', { authMode: 'apikey', planType: null });
    expect(f.owner.onNotification).not.toHaveBeenCalled();
    expect(f.lease.close).not.toHaveBeenCalled();
    f.setCurrent(f.lease);
    expect(f.bridge.attach(f.owner)).toBe(f.client);
  });

  it.each([
    ['remoteControl/status/changed', { status: 'connected', environmentId: 'other-host' }],
    ['remoteControl/status/changed', { status: 'disabled', environmentId: 'other-host' }],
    ['account/login/completed', { loginId: null, success: false, error: 'private failure' }],
    ['account/login/completed', { loginId: 'other-login', success: true, error: null }],
  ])('refuses an unexpected bootstrap observation: %s %j', (method, params) => {
    const f = fixture();
    expect(() => f.bridge.lifecycle.onNotification(method, params)).toThrow(
      'Owned Codex lifecycle unavailable',
    );
    expect(f.owner.onNotification).not.toHaveBeenCalled();
    expect(f.lease.close).toHaveBeenCalledOnce();
    expect(() => f.bridge.attach(f.owner)).toThrow('Owned Codex lifecycle unavailable');
  });

  it('retains transport closure received before a lease exists, closes a delayed lease and refuses binding', () => {
    const f = fixture();
    f.setCurrent(undefined);
    f.bridge.lifecycle.onClose(new Error('provider-secret'));
    f.setCurrent(f.lease);
    expect(() => f.bridge.attach(f.owner)).toThrow('Owned Codex lifecycle unavailable');
    expect(f.lease.close).toHaveBeenCalledOnce();
    expect(f.owner.onClose).not.toHaveBeenCalled();
  });

  it('does not bind if the synchronous authority fence closes the transport reentrantly', () => {
    const f = fixture();
    vi.mocked(f.lease.assertCurrentSync).mockImplementation(() => {
      f.bridge.lifecycle.onClose(new Error('private close evidence'));
    });
    expect(() => f.bridge.attach(f.owner)).toThrow('Owned Codex lifecycle unavailable');
    expect(f.lease.close).toHaveBeenCalledOnce();
    expect(f.owner.onClose).not.toHaveBeenCalled();
  });

  it('rejects a reentrant second owner while attachment is still qualifying', () => {
    const f = fixture();
    let entered = false;
    vi.mocked(f.lease.assertCurrentSync).mockImplementation(() => {
      if (entered) return;
      entered = true;
      expect(() => f.bridge.attach(f.owner)).toThrow('Owned Codex lifecycle unavailable');
    });
    expect(f.bridge.attach(f.owner)).toBe(f.client);
  });

  it('checks async and final synchronous authority before forwarding a host tool request', async () => {
    const f = fixture();
    f.bridge.attach(f.owner);
    vi.mocked(f.lease.assertCurrentSync).mockClear();
    const signal = new AbortController().signal;
    await expect(
      f.bridge.lifecycle.onRequest('item/tool/call', { callId: 'owned-call' }, signal),
    ).resolves.toEqual({ content: 'owner-result' });
    expect(f.lease.assertCurrent).toHaveBeenCalledOnce();
    expect(f.lease.assertCurrentSync).toHaveBeenCalledTimes(3);
    expect(f.owner.onRequest).toHaveBeenCalledWith(
      'item/tool/call',
      { callId: 'owned-call' },
      expect.any(AbortSignal),
    );
    expect(vi.mocked(f.lease.assertCurrent).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(f.owner.onRequest).mock.invocationCallOrder[0],
    );
  });

  it('refuses a revoked lease after async qualification before any host tool is invoked', async () => {
    const f = fixture();
    f.bridge.attach(f.owner);
    vi.mocked(f.lease.assertCurrent).mockImplementation(async () => {
      vi.mocked(f.lease.assertCurrentSync).mockImplementation(() => {
        throw Error('private revocation evidence');
      });
    });
    await expect(
      f.bridge.lifecycle.onRequest('item/tool/call', {}, new AbortController().signal),
    ).rejects.toThrow('Owned Codex lifecycle unavailable');
    expect(f.owner.onRequest).not.toHaveBeenCalled();
    expect(f.lease.close).toHaveBeenCalledOnce();
    expect(f.owner.onClose).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'runtime_unavailable', stage: 'host_tool_admission' }),
    );
  });

  it('uses a synchronous notification fence and rejects changing the owned lease', () => {
    const f = fixture();
    f.bridge.attach(f.owner);
    f.bridge.lifecycle.onNotification('turn/started', { turn: { id: 'turn-1' } });
    expect(f.owner.onNotification).toHaveBeenCalledOnce();
    f.setCurrent({ ...f.lease });
    expect(() => f.bridge.lifecycle.onNotification('turn/completed', {})).toThrow(
      'Owned Codex lifecycle unavailable',
    );
    expect(f.owner.onNotification).toHaveBeenCalledOnce();
    expect(f.lease.close).toHaveBeenCalledOnce();
  });

  it('aborts in-flight host callbacks when the native transport closes and sanitizes its error', async () => {
    const f = fixture();
    f.bridge.attach(f.owner);
    let observed: AbortSignal | undefined;
    let resolve!: (value: Record<string, unknown>) => void;
    vi.mocked(f.owner.onRequest).mockImplementation(async (_method, _params, signal) => {
      observed = signal;
      return new Promise((done) => {
        resolve = done;
      });
    });
    const operation = f.bridge.lifecycle.onRequest(
      'item/tool/call',
      {},
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(observed).toBeDefined());
    f.bridge.lifecycle.onClose(new Error('provider-secret'));
    expect(observed!.aborted).toBe(true);
    resolve({ content: 'retained actual tool result' });
    await expect(operation).rejects.toThrow('Owned Codex lifecycle unavailable');
    expect(f.owner.onClose).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'runtime_unavailable', stage: 'transport' }),
    );
    expect(f.lease.close).toHaveBeenCalledOnce();
    expect(() => f.bridge.attach(f.owner)).toThrow('Owned Codex lifecycle unavailable');
  });

  it('keeps a closed bridge closed after a callback throws and does not expose raw provider data', async () => {
    const f = fixture();
    f.bridge.attach(f.owner);
    vi.mocked(f.owner.onRequest).mockRejectedValue(new Error('provider-secret'));
    await expect(
      f.bridge.lifecycle.onRequest(
        'item/tool/call',
        { secret: 'provider-secret' },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'runtime_unavailable',
      stage: 'host_tool_execution',
      message: expect.not.stringContaining('provider-secret'),
    });
    expect(f.lease.close).toHaveBeenCalledOnce();
    expect(() => f.bridge.attach(f.owner)).toThrow('Owned Codex lifecycle unavailable');
  });
});

it.each(['current', 'closed', 'replaced'] as const)(
  'qualifies a new issuer key before ordered notifications and tool admission (%s)',
  async (change) => {
    const f = fixture();
    f.bridge.attach(f.owner);
    let required = true;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.lease.qualifyCredentialRefresh = vi.fn(() =>
      required
        ? pending.then(() => {
            required = false;
          })
        : undefined,
    );
    vi.mocked(f.lease.assertCurrentSync).mockImplementation(() => {
      if (required) throw Error('unqualified issuer key');
    });
    const order: string[] = [];
    vi.mocked(f.owner.onNotification).mockImplementation((method) => {
      order.push(method);
    });
    vi.mocked(f.owner.onRequest).mockImplementation(async () => {
      order.push('tool');
      return {};
    });
    expect(() => f.bridge.lifecycle.onNotification('first', {})).not.toThrow();
    f.bridge.lifecycle.onNotification('second', {});
    const request = f.bridge.lifecycle.onRequest(
      'item/tool/call',
      {},
      new AbortController().signal,
    );
    const observed =
      change === 'current'
        ? expect(request).resolves.toEqual({})
        : expect(request).rejects.toThrow();
    expect(order).toEqual([]);
    if (change === 'closed') f.bridge.lifecycle.onClose(new CodexTransportError('connection'));
    if (change === 'replaced') f.setCurrent({ ...f.lease });
    release();
    await observed;
    if (change === 'current') {
      expect(order).toEqual(['first', 'second', 'tool']);
      expect(f.lease.close).not.toHaveBeenCalled();
    } else expect(order).toEqual([]);
    f.bridge.lifecycle.onClose(new CodexTransportError('connection'));
  },
);

it('qualifies a rotated issuer after a callback before the real native response fences run', async () => {
  const f = nativeTransportFixture();
  let required = false;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.lease.qualifyCredentialRefresh = vi.fn(() =>
    required
      ? pending.then(() => {
          required = false;
        })
      : undefined,
  );
  vi.mocked(f.lease.assertCurrentSync).mockImplementation(() => {
    if (required) throw Error('unqualified issuer key');
  });
  vi.mocked(f.owner.onRequest).mockImplementationOnce(async () => {
    required = true;
    return { content: 'settled-tool' };
  });
  f.reply({ id: 'rotated', method: 'item/tool/call', params: {} });
  await vi.waitFor(() => expect(f.owner.onRequest).toHaveBeenCalledOnce());
  expect(f.sent).toEqual([]);
  release();
  await vi.waitFor(() =>
    expect(f.sent).toEqual([{ id: 'rotated', result: { content: 'settled-tool' } }]),
  );
  expect(f.lease.close).not.toHaveBeenCalled();
  f.transport.close();
});

it('owns a failed shared key lookup for every queued notification and closes only its affected lease', async () => {
  const f = fixture();
  f.bridge.attach(f.owner);
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((_resolve, fail) => {
    reject = fail;
  });
  f.lease.qualifyCredentialRefresh = vi.fn(() => pending);
  f.bridge.lifecycle.onNotification('first', {});
  f.bridge.lifecycle.onNotification('second', {});
  const failure = new SessionRuntimeError('login_verification_unavailable');
  reject(failure);
  await new Promise((resolve) => setImmediate(resolve));
  expect(f.owner.onNotification).not.toHaveBeenCalled();
  expect(f.owner.onClose).toHaveBeenCalledExactlyOnceWith(failure);
  expect(f.lease.qualifyCredentialRefresh).toHaveBeenCalledOnce();
  expect(f.lease.close).toHaveBeenCalledOnce();
});

it.each(['params', 'method'])(
  'owns pending key lookup rejection when its notification queue overflows (%s)',
  async (overflow) => {
    const f = fixture();
    const bridge = new OwnedCodexLifecycleBridge(() => f.lease, {
      maxPendingNotificationBytes: 16,
    });
    bridge.attach(f.owner);
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, fail) => {
      reject = fail;
    });
    f.lease.qualifyCredentialRefresh = vi.fn(() => pending);
    bridge.lifecycle.onNotification('first', {});
    expect(() =>
      bridge.lifecycle.onNotification(
        overflow === 'method' ? '界'.repeat(6) : 'overflow',
        overflow === 'method' ? {} : { data: 'larger than the selected queue bound' },
      ),
    ).toThrow();
    reject(Error('lookup cancelled'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.owner.onNotification).not.toHaveBeenCalled();
    expect(f.owner.onClose).toHaveBeenCalledOnce();
    expect(f.lease.close).toHaveBeenCalledOnce();
  },
);

function expectNotificationHandlerFailure(reason: unknown, cause: unknown) {
  // The reviewed transport classification and its user message survive;
  // the lifecycle reference rides beside it rather than replacing it.
  expect(reason).toBeInstanceOf(CodexTransportError);
  expect(reason).toMatchObject({
    category: 'connection',
    diagnostic: { reason: 'notification_handler_failed' },
  });
  expect(findSessionRuntimeError(reason)).toBeUndefined();
  const lifecycle = codexLifecycleDiagnostic(reason);
  expect(lifecycle).toMatchObject({ stage: 'notification', causeType: 'TypeError' });
  expect(retainedRuntimeFailure(lifecycle!.diagnosticId)?.cause).toBe(cause);
}

it('keeps a failed synchronous notification handler classified as notification_handler_failed', () => {
  const f = fixture();
  f.bridge.attach(f.owner);
  const cause = new TypeError('SECRET handler failure');
  vi.mocked(f.owner.onNotification).mockImplementationOnce(() => {
    throw cause;
  });
  expect(() => f.bridge.lifecycle.onNotification('turn/started', {})).toThrow(
    'Owned Codex lifecycle unavailable',
  );
  expect(f.owner.onClose).toHaveBeenCalledOnce();
  expectNotificationHandlerFailure(vi.mocked(f.owner.onClose).mock.calls[0][0], cause);
  expect(f.lease.close).toHaveBeenCalledOnce();
});

it('keeps a failed queued notification classified as notification_handler_failed', async () => {
  const f = fixture();
  f.bridge.attach(f.owner);
  let reject!: (error: Error) => void;
  f.lease.qualifyCredentialRefresh = vi.fn(
    () =>
      new Promise<void>((_resolve, fail) => {
        reject = fail;
      }),
  );
  f.bridge.lifecycle.onNotification('turn/started', {});
  const cause = new TypeError('SECRET lookup failure');
  reject(cause);
  await new Promise((resolve) => setImmediate(resolve));
  expect(f.owner.onClose).toHaveBeenCalledOnce();
  expectNotificationHandlerFailure(vi.mocked(f.owner.onClose).mock.calls[0][0], cause);
});

it('retains only the first close cause however many queued rejections follow', async () => {
  const f = fixture();
  f.bridge.attach(f.owner);
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((_resolve, fail) => {
    reject = fail;
  });
  f.lease.qualifyCredentialRefresh = vi.fn(() => pending);
  // More queued rejections than the 32-entry host retention bound.
  for (let index = 0; index < 40; index++) f.bridge.lifecycle.onNotification(`n${index}`, {});
  const cause = new TypeError('shared lookup failure');
  reject(cause);
  await new Promise((resolve) => setImmediate(resolve));
  // A host request rejecting after closure also adds no retained failure.
  vi.mocked(f.owner.onRequest).mockRejectedValue(new TypeError('late callback failure'));
  await expect(
    f.bridge.lifecycle.onRequest('item/tool/call', {}, new AbortController().signal),
  ).rejects.toThrow();
  expect(f.owner.onClose).toHaveBeenCalledOnce();
  const lifecycle = codexLifecycleDiagnostic(vi.mocked(f.owner.onClose).mock.calls[0][0]);
  expect(retainedRuntimeFailure(lifecycle!.diagnosticId)?.cause).toBe(cause);
});
