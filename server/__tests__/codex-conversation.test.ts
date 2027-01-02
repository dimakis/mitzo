import { retainCallbackOutcome } from '../turn-callbacks.js';
import { withToolGuardPhase } from '@mitzo/harness';
import { toolFailure } from '@mitzo/protocol';
import { createIntegrationToolDiscovery } from '../integration-tool-discovery.js';
import { webAccessDefinition } from '../request-web-access.js';
import { summarizeToolInput } from '@mitzo/protocol';
import { assembleSourceSnapshots } from '../source-snapshot-context.js';
import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { EventStore } from '../event-store.js';
import { runtimeFailureDiagnostics } from '../runtime-failure-diagnostics.js';
import express from 'express';
import request from 'supertest';
import { SessionRegistry } from '../session-registry.js';
import { createRuntimeContextSnapshots } from '../context-snapshot-runtime.js';
import { createContextSnapshotRouter } from '../context-snapshot-router.js';
import { createCodexContextSnapshotAdapter } from '../codex-context-snapshot.js';
import { revokeAuthSession } from '../auth.js';
import { reportRetainedRuntimeFailure } from '../retained-runtime-failure.js';
import { SessionRuntimeError } from '../session-runtime-error.js';
import * as runtimeDiagnostics from '../codex-runtime-diagnostics.js';
import * as turnUsageTelemetry from '../turn-usage-telemetry.js';
import { codexRuntimeDiagnostic } from '../codex-runtime-diagnostics.js';
import { codexRolloverHistory, codexRolloverSources } from '../codex-rollover-context.js';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CodexConversation,
  codexTurnFailureDiagnostic,
  type CodexConversationOptions,
  type NativeBaseReadScope,
} from '../codex-conversation.js';
import {
  CodexConversationStore,
  CodexNativeTurnTargetSchema,
} from '../codex-conversation-store.js';
import {
  migrateRetainedRuntime,
  type RuntimeMigrationAdapters,
} from '../openshell-runtime-migration.js';
import type { CodexLifecycleTransport } from '../codex-app-server-client.js';
import { AccountBindingSchema, type AccountBinding } from '@mitzo/protocol';
import {
  CodexHostToolRequestError,
  CodexRequestError,
  CodexTransportError,
} from '../codex-app-server-client.js';
import { tracer } from '../tracing.js';
import { codexNativeExecutionPolicy } from '../codex-native-execution-policy.js';
import {
  context,
  ROOT_CONTEXT,
  createContextKey,
  type Context,
  type Span,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorage } from 'node:async_hooks';
import { OwnedCodexLifecycleBridge } from '../owned-codex-lifecycle-bridge.js';
import { OwnedLocalCodexChatAdmission } from '../owned-local-codex-chat-admission.js';
import type { FrozenHostCodexBootstrapLease } from '../frozen-host-codex-bootstrap.js';
import { CHAT_GH_CONFIG_DIRECTORY } from '../home-credential-stores.js';
const cleanup: (() => void)[] = [];
const binding = {
  accountId: 'personal',
  accountLabel: 'ChatGPT',
  provider: 'openai' as const,
  model: 'test-model',
  profileRevision: 'chatgpt:test@example.com:test',
};

it('delivers exact acknowledged native usage through the shared snapshot store and authenticated replay', async () => {
  const f = await setup();
  const events = new EventStore(':memory:');
  const registry = new SessionRegistry();
  cleanup.push(() => {
    registry.dispose();
    events.close();
  });
  events.upsertSession({ sessionId: 'app', cwd: '/offline' });
  registry.register('snapshot-client', {
    sessionId: 'app',
    transport: { isOpen: () => true, send() {} },
    abortController: new AbortController(),
    mode: 'agent',
    sessionAllowList: new Set(),
  });
  const session = registry.get('snapshot-client')!;
  const lifecycle = createRuntimeContextSnapshots(events, registry);
  f.conversationOptions.contextSnapshots = createCodexContextSnapshotAdapter({
    session,
    lifecycle,
    current: () => f.c.getContextSnapshotScope(),
    assertCurrent() {},
  });
  const auth = { id: randomUUID(), expiresAt: Date.now() + 60000 };
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.authSession = auth;
    next();
  });
  app.use('/sessions/:id/context-snapshot', createContextSnapshotRouter(events, lifecycle));
  const notify = (total = 10, overrides = {}) =>
    f.callbacks.onNotification('thread/tokenUsage/updated', {
      threadId: f.getProviderThread(),
      turnId: 'turn-1',
      tokenUsage: {
        total: {
          inputTokens: total,
          cachedInputTokens: 2,
          outputTokens: 2,
          reasoningOutputTokens: 1,
          totalTokens: total + 2,
        },
        last: {
          inputTokens: 5,
          cachedInputTokens: 2,
          outputTokens: 2,
          reasoningOutputTokens: 1,
          totalTokens: 7,
        },
        modelContextWindow: 100,
      },
      ...overrides,
    });
  notify();
  expect(session.contextSnapshotOwner).toBeUndefined();
  await f.c.send({ id: 'snapshot-turn', prompt: 'Offline fixture' });
  expect(session.contextSnapshotOwner?.scope).toMatchObject({
    identity: { sessionId: 'app', threadId: 'provider-thread', turnId: 'turn-1' },
    binding: { accountRef: 'personal', model: 'test-model', placement: 'local' },
  });
  notify(10, { threadId: 'child-thread' });
  notify(10, { turnId: 'old-turn' });
  expect(events.contextSnapshots.read('app').snapshot).toBeUndefined();
  notify();
  const saved = events.contextSnapshots.read('app');
  expect(saved.snapshot).toMatchObject({
    measurement: { basis: 'latest-request' },
    requestUsage: { totalTokens: 7 },
  });
  expect(saved.snapshot?.usedTokens).toBeUndefined();
  expect(f.events).toContainEqual(
    expect.objectContaining({ type: 'provider_usage', agentContext: 7, sessionTotal: 12 }),
  );
  const calls = f.rpc.request.mock.calls.length;
  const response = await request(app).get('/sessions/app/context-snapshot');
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body.snapshot.requestUsage.totalTokens).toBe(7);
  expect((await request(app).get('/sessions/app/context-snapshot')).body).toEqual(response.body);
  expect(
    (
      await request(app)
        .post('/sessions/app/context-snapshot/refresh')
        .set('X-Mitzo-Context-Intent', 'refresh-summary')
        .send({ requestId: randomUUID() })
    ).body.reason,
  ).toBe('refresh_unsupported');
  expect(f.rpc.request).toHaveBeenCalledTimes(calls);
  notify();
  notify(9);
  expect(events.contextSnapshots.read('app')).toEqual(saved);
  f.callbacks.onNotification('thread/compacted', {
    threadId: f.getProviderThread(),
    turnId: 'old-turn',
  });
  expect(events.contextSnapshots.read('app')).toEqual(saved);
  f.callbacks.onNotification('thread/compacted', {
    threadId: f.getProviderThread(),
    turnId: 'turn-1',
  });
  expect(lifecycle.read('app').reason).toBe('compacted');
  const compacted = events.contextSnapshots.read('app');
  f.callbacks.onNotification('thread/compacted', {
    threadId: f.getProviderThread(),
    turnId: 'turn-1',
  });
  expect(events.contextSnapshots.read('app')).toEqual(compacted);
  notify();
  expect(lifecycle.read('app').reason).toBe('compacted');
  notify(11);
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(lifecycle.read('app').reason).toBe('turn_completed');
  const completed = events.contextSnapshots.read('app');
  notify(12);
  expect(events.contextSnapshots.read('app')).toEqual(completed);
  await f.c.send({ id: 'replacement', prompt: 'Next', model: 'other-model' });
  expect(session.contextSnapshotOwner?.scope.binding.model).toBe('other-model');
  expect(lifecycle.read('app').snapshot).toBeUndefined();
  revokeAuthSession(auth);
  expect((await request(app).get('/sessions/app/context-snapshot')).status).toBe(401);
  f.c.close();
  expect(f.c.getContextSnapshotScope()).toBeUndefined();
});

it('fences snapshot observations before native ACK and across actual transport generations', async () => {
  const f = await setup();
  const port = { turnStarted: vi.fn(), usage: vi.fn(), invalidate: vi.fn() };
  f.conversationOptions.contextSnapshots = port;
  const usage = {
    threadId: f.getProviderThread(),
    turnId: 'turn-1',
    tokenUsage: {
      total: {
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 2,
        reasoningOutputTokens: 1,
        totalTokens: 12,
      },
      last: {
        inputTokens: 5,
        cachedInputTokens: 2,
        outputTokens: 2,
        reasoningOutputTokens: 1,
        totalTokens: 7,
      },
    },
  };
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    const result = await request(method, params);
    if (method === 'turn/start') {
      f.callbacks.onNotification('thread/tokenUsage/updated', usage);
      expect(f.c.getContextSnapshotScope()).toBeUndefined();
    }
    return result;
  });
  await f.c.send({ id: 'first-snapshot', prompt: 'First' });
  expect(port.usage).not.toHaveBeenCalled();
  expect(port.turnStarted).toHaveBeenCalledOnce();
  const first = f.c.getContextSnapshotScope()!;
  const requests = f.requests.length;
  expect(f.c.getContextSnapshotScope()).toEqual(first);
  expect(f.requests).toHaveLength(requests);
  f.callbacks.onNotification('thread/tokenUsage/updated', usage);
  expect(port.usage).toHaveBeenCalledExactlyOnceWith(usage);
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  const old = f.getCallbacks();
  f.callbacks.onClose(new Error('Offline transport replacement'));
  await f.c.send({ id: 'second-snapshot', prompt: 'Second' });
  const second = f.c.getContextSnapshotScope()!;
  expect(second.identity.ownerGeneration).not.toBe(first.identity.ownerGeneration);
  expect(second.identity.turnId).toBe('turn-2');
  port.usage.mockClear();
  old.onNotification('thread/tokenUsage/updated', { ...usage, turnId: 'turn-2' });
  expect(port.usage).not.toHaveBeenCalled();
  f.callbacks.onNotification('thread/tokenUsage/updated', { ...usage, turnId: 'turn-2' });
  expect(port.usage).toHaveBeenCalledOnce();
  f.callbacks.onClose(new Error('Offline active transport loss'));
  expect(port.invalidate).toHaveBeenLastCalledWith('query_retired');
  expect(f.c.getContextSnapshotScope()).toBeUndefined();
});

it('retires only an idle exact owner and awaits its transport drain', async () => {
  const f = await setup();
  let release!: () => void;
  const drained = new Promise<void>((resolve) => {
    release = resolve;
  });
  const drain = vi.fn(() => drained);
  Object.assign(f.rpc, { drain });
  const assertCurrent = vi.fn();
  let complete = false;
  const pending = f.c.retireIdle(assertCurrent).then(() => {
    complete = true;
  });
  await Promise.resolve();
  expect(complete).toBe(false);
  expect(f.rpc.close).toHaveBeenCalledOnce();
  release();
  await pending;
  await f.c.retireIdle(assertCurrent);
  expect(drain).toHaveBeenCalledOnce();
  expect(f.requests.filter((request) => request.method === 'turn/interrupt')).toEqual([]);
});

it('refuses active or unqualified idle retirement without closing the owner', async () => {
  const f = await setup();
  await expect(f.c.retireIdle(() => undefined)).rejects.toThrow(/drain/i);
  expect(f.rpc.close).not.toHaveBeenCalled();
  Object.assign(f.rpc, { drain: vi.fn(async () => {}) });
  await f.c.send({ id: 'active-retirement', prompt: 'Keep working' });
  await expect(f.c.retireIdle(() => undefined)).rejects.toThrow(/idle/i);
  expect(f.rpc.close).not.toHaveBeenCalled();
});

it('keeps the original retirement failure and rechecks authority on replay', async () => {
  const f = await setup();
  const failure = new Error('private cleanup diagnostic');
  Object.assign(f.rpc, {
    drain: vi.fn(async () => {
      throw failure;
    }),
  });
  await expect(f.c.retireIdle(() => undefined)).rejects.toBe(failure);
  await expect(f.c.retireIdle(() => undefined)).rejects.toBe(failure);
  await expect(
    f.c.retireIdle(() => {
      throw Error('revoked');
    }),
  ).rejects.toThrow('revoked');
});

it('bounds a noncooperative host tool, fences its late callback and retains unknown effects', async () => {
  const f = await setup();
  f.conversationOptions.toolGuardPolicy = { executionMs: 20, approvalMs: 100, cleanupMs: 20 };
  let release!: () => void;
  let lateError: unknown;
  f.execute.mockImplementationOnce(async (_name, _input, _signal, invocation) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      invocation.assertCurrentSync?.();
    } catch (error) {
      lateError = error;
    }
    return { content: 'late result', isError: false };
  });
  await f.c.send({ id: 'guarded-command', prompt: 'Inspect the existing work' });
  const result = await f.callbacks.onRequest(
    'item/tool/call',
    {
      threadId: f.getProviderThread(),
      turnId: 'turn-1',
      callId: 'guarded-call',
      tool: 'Read',
      arguments: {},
    },
    new AbortController().signal,
  );
  expect(result.success).toBe(false);
  expect(JSON.parse((result.contentItems as { text: string }[])[0].text)).toMatchObject({
    diagnostic: { reason: 'deadline', effectStatus: 'unknown' },
  });
  await expect(
    f.callbacks.onRequest(
      'item/tool/call',
      {
        threadId: f.getProviderThread(),
        turnId: 'turn-1',
        callId: 'second-call',
        tool: 'Read',
        arguments: {},
      },
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(Error);
  expect(f.execute).toHaveBeenCalledOnce();
  expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(lateError).toBeInstanceOf(Error);
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(f.store.read('app', f.getBinding()).recovery).toBe(1));
});

it('bounds ordinary cancellation cleanup without accepting a late unqualified outcome', async () => {
  const f = await setup();
  f.conversationOptions.toolGuardPolicy = { executionMs: 1000, approvalMs: 1000, cleanupMs: 20 };
  let release!: () => void;
  f.execute.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ content: 'late success', isError: false });
      }),
  );
  await f.c.send({ id: 'cancel-command', prompt: 'Inspect existing work' });
  const abort = new AbortController();
  const work = f.callbacks.onRequest(
    'item/tool/call',
    {
      threadId: f.getProviderThread(),
      turnId: 'turn-1',
      callId: 'cancel-call',
      tool: 'Read',
      arguments: {},
    },
    abort.signal,
  );
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledOnce());
  abort.abort(Error('User cancelled'));
  const result = await work;
  expect(result.success).toBe(false);
  expect(JSON.parse((result.contentItems as { text: string }[])[0].text)).toMatchObject({
    diagnostic: { effectStatus: 'unknown' },
  });
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(f.execute).toHaveBeenCalledOnce();
});

it('excludes an actual adapter approval phase from its host execution deadline', async () => {
  const f = await setup();
  f.conversationOptions.toolGuardPolicy = { executionMs: 30, approvalMs: 200, cleanupMs: 20 };
  f.execute.mockImplementationOnce(async () => {
    await withToolGuardPhase(
      'approval',
      () => new Promise<void>((resolve) => setTimeout(resolve, 60)),
    );
    return { content: 'approved read', isError: false };
  });
  await f.c.send({ id: 'approval-command', prompt: 'Inspect the existing work' });
  const result = await f.callbacks.onRequest(
    'item/tool/call',
    {
      threadId: f.getProviderThread(),
      turnId: 'turn-1',
      callId: 'approval-call',
      tool: 'Read',
      arguments: {},
    },
    new AbortController().signal,
  );
  expect(result.success).toBe(true);
});

it.each([
  'clear',
  'unfinished',
  'failed-earlier',
  'suppressed-during-prepare',
  'context-held',
  'context-held-diagnostic-failure',
  'context-held-delivery-failure',
] as const)(
  'continues once after authoritative approval expiry only with safe command-wide native outcomes (%s)',
  async (nativeOutcome) => {
    const f = await setup();
    let approvalRequests = 0;
    f.conversationOptions.requestNativeApproval = async (_method, _params, _signal, context) => {
      approvalRequests++;
      context.observeFailure?.(toolFailure('approval_expired', 'approval', 'not_started'));
      return { decision: 'decline' };
    };
    await f.c.send({
      id: 'expired-source',
      prompt: 'Original request',
      intent: 'Original request',
    });
    if (nativeOutcome === 'suppressed-during-prepare')
      f.conversationOptions.prepareTurn = async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        f.store.recordToolFailureRecoverySuppression(
          'app',
          f.getBinding(),
          'expired-source',
          'turn-1',
        );
      };
    const fail = async (turnId: string, itemId: string) => {
      if (nativeOutcome === 'failed-earlier') {
        f.callbacks.onNotification('item/started', {
          threadId: f.getProviderThread(),
          turnId,
          item: { type: 'commandExecution', id: 'earlier', command: 'unknown operation' },
        });
        f.callbacks.onNotification('item/completed', {
          threadId: f.getProviderThread(),
          turnId,
          item: { type: 'commandExecution', id: 'earlier', status: 'completed', exitCode: 1 },
        });
      }
      f.callbacks.onNotification('item/started', {
        threadId: f.getProviderThread(),
        turnId,
        item: { type: 'commandExecution', id: itemId, command: 'offline-test' },
      });
      await f.callbacks.onRequest(
        'item/commandExecution/requestApproval',
        {
          threadId: f.getProviderThread(),
          turnId,
          itemId,
          kind: 'command',
          startedAtMs: Date.now(),
          environmentId: 'local',
          cwd: '/workspace',
          command: 'offline-test',
        },
        new AbortController().signal,
        { requestId: itemId },
      );
      f.callbacks.onNotification('item/completed', {
        threadId: f.getProviderThread(),
        turnId,
        item: { type: 'commandExecution', id: itemId, status: 'declined' },
      });
      if (nativeOutcome === 'unfinished')
        f.callbacks.onNotification('item/started', {
          threadId: f.getProviderThread(),
          turnId,
          item: { type: 'commandExecution', id: 'unfinished', command: 'unknown operation' },
        });
      if (nativeOutcome.startsWith('context-held')) {
        if (nativeOutcome === 'context-held-diagnostic-failure') {
          const telemetry = runtimeDiagnostics.codexRuntimeErrorTelemetry;
          vi.spyOn(runtimeDiagnostics, 'codexRuntimeErrorTelemetry').mockImplementation((error) => {
            if (error.message === 'Context transition held') throw Error('Diagnostic sink failed');
            return telemetry(error);
          });
        }
        if (nativeOutcome === 'context-held-delivery-failure') {
          f.onError.mockImplementation(() => {
            throw Error('Viewer failed');
          });
        }
        f.conversationOptions.assertQueueCommandCurrent = (id) => {
          expect(id).toBe('expired-source');
          throw Error('Context transition held');
        };
      }
      f.callbacks.onNotification('turn/completed', {
        threadId: f.getProviderThread(),
        turn: { id: turnId, status: 'completed' },
      });
    };
    if (nativeOutcome === 'context-held-delivery-failure') {
      await expect(fail('turn-1', 'approval-1')).rejects.toThrow('Viewer failed');
    } else await fail('turn-1', 'approval-1');
    if (nativeOutcome !== 'clear') {
      if (nativeOutcome === 'suppressed-during-prepare')
        await vi.waitFor(() => expect(f.c.isPaused()).toBe(true));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.rpc.request.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(
        1,
      );
      expect(
        f.c
          .queue()
          .some(
            (command) =>
              command.toolFailureContinuation && ['queued', 'running'].includes(command.status),
          ),
      ).toBe(false);
      if (nativeOutcome.startsWith('context-held')) {
        expect(f.c.queue().filter((command) => command.toolFailureContinuation)).toEqual([]);
        expect(f.c.queue()[0].status).toBe('completed');
        expect(f.onClosed).toHaveBeenCalledOnce();
        expect(f.onError).toHaveBeenCalledWith(
          expect.objectContaining({
            cause: expect.objectContaining({ message: 'Context transition held' }),
          }),
        );
      }
      return;
    }
    await vi.waitFor(() =>
      expect(f.rpc.request.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(
        2,
      ),
    );
    const child = f.c.queue().find((command) => command.toolFailureContinuation)!;
    expect(child.intent).toBe('Original request');
    expect(child.prompt).toContain('Do not replay');
    expect(f.execute).not.toHaveBeenCalled();
    await fail('turn-2', 'approval-2');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.rpc.request.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(2);
    expect(f.c.queue().filter((command) => command.toolFailureContinuation)).toHaveLength(1);
    expect(approvalRequests).toBe(1);
  },
);

it.each([false, true])(
  'routes native children through the original executor without completing or steering the parent command (owned=%s)',
  async (owned) => {
    const wrapped = owned ? await setupOwnedRefusal() : undefined;
    const f =
      wrapped ?? (await setup(undefined, undefined, undefined, undefined, async () => binding));
    const policy = codexNativeExecutionPolicy({
      bindingRevision: 'owner',
      mode: 'agent',
      cwd: '/workspace',
      readableRoots: ['/'],
      writableRoots: ['/workspace'],
      deniedRoots: ['/private/auth'],
    });
    Object.assign(f.conversationOptions, {
      enableNativeSubagents: true,
      nativeExecution: policy,
      assertNativeExecutionCurrent: () => {},
      requestNativeApproval: async () => ({ decision: 'decline' }),
    });
    await f.c.send({ id: 'root-command', prompt: 'Review edge cases' });
    const original = f.rpc.request.getMockImplementation()!;
    const child = {
      id: 'child',
      parentThreadId: f.getProviderThread(),
      sessionId: 'native-tree',
      cwd: policy.cwd,
      model: 'test-model',
      modelProvider: 'openai',
      agentNickname: 'Edge cases',
      preview: 'Check empty queries',
    };
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'thread/read') return { thread: { ...child, id: params.threadId } };
      if (params.threadId === 'child') {
        if (method === 'thread/resume')
          return { thread: child, model: 'test-model', modelProvider: 'openai' };
        if (method === 'thread/turns/list') return { data: [], nextCursor: null };
        if (method === 'turn/steer') return { turnId: params.expectedTurnId };
      }
      return original(method, params);
    });
    if (owned)
      f.callbacks.onNotification('item/completed', {
        threadId: f.getProviderThread(),
        turnId: 'turn-1',
        item: {
          type: 'subAgentActivity',
          id: 'spawn',
          kind: 'started',
          agentThreadId: 'child',
          agentPath: '/root/reviewer',
        },
      });
    else f.callbacks.onNotification('thread/started', { thread: child });
    f.callbacks.onNotification('turn/started', { threadId: 'child', turn: { id: 'child-turn' } });
    await f.c.getSubagents()!.settled();
    if (wrapped) {
      for (const [category, input] of [
        ['invalid_tool_request', { tool: 'Read', arguments: 'invalid' }],
        ['tool_unavailable', { tool: 'Unknown', arguments: {} }],
      ] as const) {
        await expect(
          f.callbacks.onRequest(
            'item/tool/call',
            {
              threadId: 'child',
              turnId: 'child-turn',
              callId: category,
              ...input,
            },
            new AbortController().signal,
            { requestId: category },
          ),
        ).rejects.toMatchObject({ category });
        expect(wrapped.close).not.toHaveBeenCalled();
        expect(f.execute).not.toHaveBeenCalled();
      }
    }
    await f.callbacks.onRequest(
      'item/tool/call',
      {
        threadId: 'child',
        turnId: 'child-turn',
        callId: 'child-call',
        tool: 'Read',
        arguments: {},
      },
      new AbortController().signal,
    );
    expect(f.execute).toHaveBeenCalledOnce();
    f.callbacks.onNotification('turn/completed', {
      threadId: 'child',
      turn: { id: 'child-turn', status: 'completed' },
    });
    expect(f.c.queue()[0].status).toBe('running');
    expect(f.c.getSubagents()!.list()[0].state).toBe('completed');
    let releasePreparation!: () => void;
    f.conversationOptions.prepareAgentContext = async () =>
      new Promise<void>((resolve) => {
        releasePreparation = resolve;
      });
    let authorized = true;
    const directed = f.c.getSubagents()!.control(
      {
        requestId: 'revoke-during-prepare',
        action: 'message',
        threadId: 'child',
        text: 'Next check',
      },
      () => {
        if (!authorized) throw Error('Operator revoked');
      },
    );
    await vi.waitFor(() => expect(releasePreparation).toBeTypeOf('function'));
    authorized = false;
    releasePreparation();
    expect(await directed).toBe('rejected');
    expect(
      f.rpc.request.mock.calls.filter(
        ([method, params]) => method === 'turn/start' && params.threadId === 'child',
      ),
    ).toHaveLength(0);
    expect(f.c.getSubagents()!.list()[0].state).toBe('completed');
    f.conversationOptions.prepareAgentContext = undefined;
    expect(
      f.events.some((event) => JSON.stringify(event).includes('nativeSubagentCommandId')),
    ).toBe(true);
    f.callbacks.onNotification('turn/completed', {
      threadId: f.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    await vi.waitFor(() => expect(f.c.queue()[0].status).toBe('completed'));
  },
);

function enableSubagentFixture(f: Awaited<ReturnType<typeof setup>>) {
  Object.assign(f.conversationOptions, {
    enableNativeSubagents: true,
    nativeExecution: codexNativeExecutionPolicy({
      bindingRevision: 'owner',
      mode: 'agent',
      cwd: '/workspace',
      readableRoots: ['/'],
      writableRoots: ['/workspace'],
      deniedRoots: ['/private/auth'],
    }),
    assertNativeExecutionCurrent: () => {},
    requestNativeApproval: async () => ({ decision: 'decline' }),
  });
}

it.each(['validator', 'owned admission'])(
  'validates subagents with their originating thinking selection through %s',
  async (validation) => {
    const f = await setup();
    enableSubagentFixture(f);
    const validateModel = vi.fn((model: string, effort?: string) => {
      if (model !== 'test-model' || !['high', 'low'].includes(effort ?? ''))
        throw Error('Selection unavailable');
    });
    if (validation === 'owned admission') {
      const events = new EventStore(':memory:');
      cleanup.push(() => events.close());
      const account = AccountBindingSchema.parse(f.getBinding());
      const runtime = {
        version: 2 as const,
        account: {
          accountId: account.accountId,
          provider: account.provider,
          profileRevision: account.profileRevision,
        },
        harness: { implementation: 'codex' as const },
        execution: { location: 'local' as const, targetId: 'mac', targetRevision: 'target' },
      };
      const selection = {
        version: 1 as const,
        agent: { profileId: 'agent', revision: 1 },
        context: { source: 'none' as const, revision: null },
        permission: { mode: 'agent' as const, revision: 0 },
        model: account.model,
        thinking: 'high',
      };
      const expected = {
        binding: runtime,
        hostId: 'host',
        runtimeContractRevision: 'runtime',
        capabilityRevision: 'cap',
        workspace: { workspaceId: 'workspace', cwd: '/workspace' },
        selection,
      };
      events.admitOrdinaryLocalCommand(
        {
          sessionId: 'app',
          accountBinding: account,
          cwd: '/workspace',
          repositoryWorkspaceId: 'workspace',
          selectedModel: account.model,
          reasoningEffort: 'high',
          mode: 'agent',
        },
        runtime,
        {
          clientMsgId: 'thinking-parent',
          requestFingerprint: 'thinking-parent',
          selection,
          payload: { text: 'Review edge cases', systemPrompt: 'context' },
        },
      );
      events.claimOrdinaryLocalCommandDispatch('thinking-parent');
      const lease = {
        binding: account,
        profile: f.conversationOptions.profile,
        client: f.rpc,
        assertCurrentSync: vi.fn(),
      } as unknown as FrozenHostCodexBootstrapLease;
      const owner = OwnedLocalCodexChatAdmission.capture({
        eventStore: events,
        sessionId: 'app',
        commandId: 'thinking-parent',
        expected,
        lease,
        bridge: new OwnedCodexLifecycleBridge(() => lease),
      });
      events.completeOrdinaryLocalCommand('thinking-parent');
      expect(() => owner.assertModelSelection(account.model)).toThrow();
      validateModel.mockImplementation((model, effort) =>
        owner.assertModelSelection(model, effort),
      );
    }
    f.conversationOptions.validateModel = validateModel;
    await f.c.send({ id: 'thinking-parent', prompt: 'Review edge cases', reasoningEffort: 'high' });
    if (validation === 'validator')
      f.c.enqueue({ id: 'future-command', prompt: 'Later work', reasoningEffort: 'low' });
    const original = f.rpc.request.getMockImplementation()!;
    const child = {
      id: 'thinking-child',
      parentThreadId: f.getProviderThread(),
      sessionId: 'native-tree',
      cwd: '/workspace',
      model: 'test-model',
      modelProvider: 'openai',
    };
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'thread/read') return { thread: { ...child, id: params.threadId } };
      if (params.threadId === child.id) {
        if (method === 'thread/resume')
          return { thread: child, model: child.model, modelProvider: 'openai' };
        if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      }
      return original(method, params);
    });
    f.callbacks.onNotification('thread/started', { thread: child });
    f.callbacks.onNotification('turn/started', { threadId: child.id, turn: { id: 'child-turn' } });
    await f.c.getSubagents()!.settled();
    expect(f.c.getSubagents()!.list()[0]).toMatchObject({
      threadId: child.id,
      available: true,
      state: 'working',
    });
    expect(validateModel.mock.calls.at(-1)).toEqual(['test-model', 'high']);
    await f.callbacks.onRequest(
      'item/tool/call',
      {
        threadId: child.id,
        turnId: 'child-turn',
        callId: 'child-call',
        tool: 'Read',
        arguments: {},
      },
      new AbortController().signal,
    );
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.c.queue()[0].status).toBe('running');
  },
);

it.each(['missing command', 'rejected selection'])(
  'keeps subagent inspection unavailable after a %s',
  async (failure) => {
    const f = await setup();
    enableSubagentFixture(f);
    await f.c.send({ id: 'original-command', prompt: 'Review edge cases' });
    const validateModel = vi.fn(() => {
      if (failure === 'rejected selection') throw Error('Selection unavailable');
    });
    f.conversationOptions.validateModel = validateModel;
    const commands =
      failure === 'missing command' ? vi.spyOn(f.store, 'commands').mockReturnValue([]) : undefined;
    const original = f.rpc.request.getMockImplementation()!;
    const child = {
      id: 'unavailable-child',
      parentThreadId: f.getProviderThread(),
      sessionId: 'native-tree',
      cwd: '/workspace',
      model: 'test-model',
      modelProvider: 'openai',
    };
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'thread/read') return { thread: { ...child, id: params.threadId } };
      return original(method, params);
    });
    f.callbacks.onNotification('thread/started', { thread: child });
    await f.c.getSubagents()!.settled();
    commands?.mockRestore();
    expect(f.c.getSubagents()!.list()[0]).toMatchObject({
      available: false,
      inspectionFailure: { stage: 'validate_identity' },
    });
    expect(
      f.rpc.request.mock.calls.some(
        ([method, params]) => method === 'thread/resume' && params.threadId === child.id,
      ),
    ).toBe(false);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.c.queue()[0].status).toBe('running');
    if (failure === 'missing command') expect(validateModel).not.toHaveBeenCalled();
  },
);

async function admittedContextChild() {
  const f = await setup(undefined, undefined, undefined, undefined, async () => binding);
  enableSubagentFixture(f);
  await f.c.send({ id: 'root-command', prompt: 'Review' });
  const rpc = f.rpc.request.getMockImplementation()!;
  const child = {
    id: 'child',
    parentThreadId: f.getProviderThread(),
    sessionId: 'native-tree',
    cwd: '/workspace',
    model: 'test-model',
    modelProvider: 'openai',
  };
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/read') return { thread: { ...child, id: params.threadId } };
    if (params.threadId === child.id) {
      if (method === 'thread/resume')
        return { thread: child, model: child.model, modelProvider: child.modelProvider };
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'turn/steer') return { turnId: params.expectedTurnId };
      if (method === 'turn/start') return { turn: { id: 'child-next' } };
      if (method === 'turn/interrupt') return {};
    }
    return rpc(method, params);
  });
  f.callbacks.onNotification('thread/started', { thread: child });
  f.callbacks.onNotification('turn/started', { threadId: 'child', turn: { id: 'child-turn' } });
  const owner = f.c.getSubagents()!;
  await owner.settled();
  return { ...f, owner };
}

it.each(
  ['before-claim', 'during-preparation', 'final-callback', 'new-parent'].flatMap((phase) =>
    ['working', 'completed'].map((state) => ({ phase, state })),
  ),
)(
  'refuses child messages against their original source context at $phase with $state child, preserving observation and stop',
  async ({ phase, state }) => {
    const f = await admittedContextChild();
    const owner = f.owner;
    if (state === 'completed')
      f.callbacks.onNotification('turn/completed', {
        threadId: 'child',
        turn: { id: 'child-turn', status: 'completed' },
      });
    if (phase === 'new-parent') {
      f.callbacks.onNotification('turn/completed', {
        threadId: f.getProviderThread(),
        turn: { id: 'turn-1', status: 'completed' },
      });
      await vi.waitFor(() => expect(f.c.queue()[0].status).toBe('completed'));
      await f.c.send({ id: 'new-parent', prompt: 'Next parent turn' });
    }
    let held = phase === 'before-claim' || phase === 'new-parent';
    const checked: string[] = [];
    f.conversationOptions.assertQueueCommandCurrent = (id) => {
      checked.push(id);
      if (held && id === 'root-command') throw Error('Original source context held');
    };
    if (phase === 'during-preparation')
      f.conversationOptions.prepareAgentContext = async () => {
        held = true;
      };
    const input = {
      requestId: 'held-child',
      threadId: 'child',
      action: 'message' as const,
      text: 'Do not run',
    };
    let checks = 0;
    const result = await owner.control(input, () => {
      checks++;
      if (phase === 'final-callback' && checks >= 3) held = true;
    });
    expect(result).toBe('rejected');
    expect(checked).toContain('root-command');
    expect(
      f.rpc.request.mock.calls.filter(
        ([method, params]) =>
          params.threadId === 'child' && ['turn/start', 'turn/steer'].includes(method),
      ),
    ).toHaveLength(0);
    expect(owner.list()[0]).toMatchObject({ threadId: 'child', state, available: true });
    expect(await owner.inspect('child', () => {})).toMatchObject({
      threadId: 'child',
      state,
      available: true,
    });
    expect(await owner.control(input)).toBe('rejected');
    expect(await owner.control({ requestId: 'held-stop', threadId: 'child', action: 'stop' })).toBe(
      state === 'working' ? 'accepted' : 'rejected',
    );
    expect(
      f.rpc.request.mock.calls.filter(
        ([method, params]) => params.threadId === 'child' && method === 'turn/interrupt',
      ),
    ).toHaveLength(state === 'working' ? 1 : 0);
  },
);

it.each(
  ['ack', 'sync-failure'].flatMap((outcome) =>
    ['working', 'completed'].map((state) => ({ outcome, state })),
  ),
)(
  'serializes child control for $state child through invocation and releases before $outcome',
  async ({ outcome, state }) => {
    const f = await admittedContextChild();
    if (state === 'completed')
      f.callbacks.onNotification('turn/completed', {
        threadId: 'child',
        turn: { id: 'child-turn', status: 'completed' },
      });
    const controlMethod = state === 'completed' ? 'turn/start' : 'turn/steer';
    const eventsPath = join(dirname(f.storePath!), 'child-events.db');
    const events = new EventStore(eventsPath);
    const writer = new Database(eventsPath, { timeout: 0 });
    const rpc = f.rpc.request.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const input = {
      requestId: 'serialized-child',
      threadId: 'child',
      action: 'message' as const,
      text: 'Check',
    };
    f.conversationOptions.withQueueMutation = (operation) =>
      events.contextTransitions.withAdmissionLock(operation);
    const claim = f.store.subagents.claimControl.bind(f.store.subagents);
    vi.spyOn(f.store.subagents, 'claimControl').mockImplementation((...args) => {
      expect(() => writer.exec('BEGIN IMMEDIATE')).toThrow(/locked/i);
      return claim(...args);
    });
    f.conversationOptions.assertQueueCommandCurrent = (id) => {
      expect(id).toBe('root-command');
      expect(() => writer.exec('BEGIN IMMEDIATE')).toThrow(/locked/i);
    };
    f.rpc.request.mockImplementation((method, params) => {
      if (method !== controlMethod || params.threadId !== 'child') return rpc(method, params);
      expect(() => writer.exec('BEGIN IMMEDIATE')).toThrow(/locked/i);
      if (outcome === 'sync-failure') throw Error('Lost child control ACK');
      return pending.then(() =>
        state === 'completed' ? { turn: { id: 'child-next' } } : { turnId: params.expectedTurnId },
      );
    });
    try {
      const control = f.owner.control(input);
      await vi.waitFor(() =>
        expect(
          f.rpc.request.mock.calls.some(
            ([method, params]) => method === controlMethod && params.threadId === 'child',
          ),
        ).toBe(true),
      );
      writer.exec('BEGIN IMMEDIATE; ROLLBACK');
      release();
      const expected = outcome === 'ack' ? 'accepted' : 'uncertain';
      expect(await control).toBe(expected);
      f.conversationOptions.assertQueueCommandCurrent = () => {
        throw Error('Context now held');
      };
      expect(await f.owner.control(input)).toBe(expected);
      expect(
        f.rpc.request.mock.calls.filter(
          ([method, params]) => method === controlMethod && params.threadId === 'child',
        ),
      ).toHaveLength(1);
    } finally {
      release();
      f.conversationOptions.withQueueMutation = undefined;
      writer.close();
      events.close();
    }
  },
);

it('contains anchor reconciliation storage failures without closing the parent transport', async () => {
  const f = await setup(undefined, undefined, undefined, undefined, async () => binding);
  enableSubagentFixture(f);
  await f.c.send({ id: 'anchor-failure-command', prompt: 'Review' });
  vi.spyOn(f.store.subagents, 'list').mockImplementationOnce(() => {
    throw Error('private reconciliation failure');
  });
  const requests = f.rpc.request.mock.calls.length;
  expect(() =>
    f.callbacks.onNotification('thread/started', {
      thread: { id: 'unanchored-child', parentThreadId: f.getProviderThread() },
    }),
  ).not.toThrow();
  await f.c.getSubagents()!.settled();
  expect(f.c.queue()[0].status).toBe('running');
  expect(f.c.getSubagents()!.list()[0]).toMatchObject({
    available: false,
    inspectionFailure: { stage: 'events' },
  });
  expect(f.rpc.request.mock.calls).toHaveLength(requests);
  expect(f.onTransportClosed).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});

it('emits a durable child activity marker before native inspection can fail', async () => {
  const f = await setup(undefined, undefined, undefined, undefined, async () => binding);
  enableSubagentFixture(f);
  await f.c.send({ id: 'visible-child-command', prompt: 'Review' });
  const original = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/read' && params.threadId === 'uninspectable-child')
      throw Error('private upstream details');
    return original(method, params);
  });
  f.callbacks.onNotification('thread/started', {
    thread: { id: 'uninspectable-child', parentThreadId: f.getProviderThread() },
  });
  expect(f.events.some((event) => JSON.stringify(event).includes('nativeSubagentCommandId'))).toBe(
    true,
  );
  await f.c.getSubagents()!.settled();
  expect(f.c.getSubagents()!.list()[0]).toMatchObject({
    threadId: 'uninspectable-child',
    available: false,
    state: 'unknown',
    blocks: [],
    inspectionFailure: { stage: 'inspect_child' },
  });
  expect(f.c.queue()[0].status).toBe('running');
  expect(f.execute).not.toHaveBeenCalled();
  const markerCount = () =>
    f.events.filter(
      (event) =>
        event.type === 'assistant' && JSON.stringify(event).includes('nativeSubagentCommandId'),
    ).length;
  expect(markerCount()).toBe(1);
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(f.c.queue()[0].status).toBe('completed'));
  f.c.close();
  const restored = new CodexConversation({
    ...f.conversationOptions,
    storedBinding: f.getBinding(),
    verifyBinding: async () => f.getBinding(),
  });
  cleanup.push(() => restored.close());
  await restored.initialize();
  expect(markerCount()).toBe(1);
  f.callbacks.onNotification('thread/started', {
    thread: { id: 'new-descendant', parentThreadId: 'uninspectable-child' },
  });
  await restored.getSubagents()!.settled();
  expect(
    restored
      .getSubagents()!
      .list()
      .find((child) => child.threadId === 'new-descendant'),
  ).toMatchObject({ commandId: 'visible-child-command' });
  expect(markerCount()).toBe(1);
  await restored.send({ id: 'second-visible-command', prompt: 'Next task' });
  f.callbacks.onNotification('thread/started', {
    thread: { id: 'second-command-child', parentThreadId: f.getProviderThread() },
  });
  await restored.getSubagents()!.settled();
  expect(markerCount()).toBe(2);
});

it('pauses and interrupts the original parent before waiting for slow child cancellation', async () => {
  const f = await setup();
  Object.assign(f.conversationOptions, {
    enableNativeSubagents: true,
    nativeExecution: codexNativeExecutionPolicy({
      bindingRevision: 'owner',
      mode: 'agent',
      cwd: '/workspace',
      readableRoots: ['/'],
      writableRoots: ['/workspace'],
      deniedRoots: ['/private/auth'],
    }),
    assertNativeExecutionCurrent: () => {},
    requestNativeApproval: async () => ({ decision: 'decline' }),
  });
  await f.c.send({ id: 'original', prompt: 'Work' });
  await f.c.send({ id: 'queued', prompt: 'Later' });
  let release!: () => void;
  vi.spyOn(f.c.getSubagents()!, 'interruptAll').mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const stopped = f.c.interrupt();
  expect(
    f.rpc.request.mock.calls
      .filter(([method]) => method === 'turn/interrupt')
      .map(([, params]) => params),
  ).toContainEqual({ threadId: f.getProviderThread(), turnId: 'turn-1' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'interrupted' },
  });
  await vi.waitFor(() => expect(f.c.queue()[0].status).toBe('interrupted'));
  expect(f.c.queue()[1].status).toBe('queued');
  release();
  await stopped;
});

it.each(['pending', 'after'] as const)(
  'cancels a %s child admission through the real parent recovery fence',
  async (arrival) => {
    const f = await setup();
    const policy = codexNativeExecutionPolicy({
      bindingRevision: 'owner',
      mode: 'agent',
      cwd: '/workspace',
      readableRoots: ['/'],
      writableRoots: ['/workspace'],
      deniedRoots: ['/private/auth'],
    });
    Object.assign(f.conversationOptions, {
      enableNativeSubagents: true,
      nativeExecution: policy,
      assertNativeExecutionCurrent: () => {},
      requestNativeApproval: async () => ({ decision: 'decline' }),
    });
    await f.c.send({ id: 'recovery-root', prompt: 'Work' });
    const owner = f.c.getSubagents()!;
    const original = f.rpc.request.getMockImplementation()!;
    let release!: () => void;
    const child = {
      id: 'recovery-child',
      parentThreadId: f.getProviderThread(),
      sessionId: 'tree',
      cwd: policy.cwd,
      model: 'test-model',
      modelProvider: 'openai',
    };
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'thread/read') {
        if (params.threadId === child.id && arrival === 'pending')
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return { thread: { ...child, id: params.threadId } };
      }
      if (params.threadId === child.id) {
        if (method === 'thread/resume')
          return { thread: child, model: child.model, modelProvider: child.modelProvider };
        if (method === 'thread/turns/list') return { data: [] };
        if (method === 'turn/interrupt') return {};
      }
      return original(method, params);
    });
    const announce = () => {
      f.callbacks.onNotification('thread/started', { thread: child });
      f.callbacks.onNotification('turn/started', {
        threadId: child.id,
        turn: { id: 'recovery-child-turn' },
      });
    };
    if (arrival === 'pending') {
      announce();
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    }
    const stopping = f.c.interrupt();
    expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
    if (arrival === 'pending') release();
    else {
      await stopping;
      announce();
    }
    await stopping;
    await owner.settled();
    await vi.waitFor(() =>
      expect(
        f.rpc.request.mock.calls.some(
          ([method, params]) =>
            method === 'turn/interrupt' &&
            params.threadId === child.id &&
            params.turnId === 'recovery-child-turn',
        ),
      ).toBe(true),
    );
    expect(owner.list()[0]).toMatchObject({ available: false, state: 'stopping' });
    await expect(
      owner.request(
        'item/tool/call',
        {
          threadId: child.id,
          turnId: 'recovery-child-turn',
          callId: 'blocked-recovery-tool',
          tool: 'Read',
          arguments: {},
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(f.execute).not.toHaveBeenCalled();
    // The fixture acknowledges the parent interrupt separately from the child.
    expect(f.c.queue()[0].status).toBe('interrupted');
  },
);

it('retains unknown late tool effects independently of its durable error result', async () => {
  const f = await setup();
  Object.assign(f.conversationOptions, { transportClosure: 'terminal' });
  await f.c.send({ id: 'original', prompt: 'work' });
  await f.c.send({ id: 'saved', prompt: 'later' });
  let finish!: () => void;
  f.execute.mockImplementationOnce(async (_name, _input, _signal, invocation) => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    invocation.assertCurrentSync!();
    return { content: 'must not grant another effect', isError: false };
  });
  const pending = f.callbacks.onRequest(
    'item/tool/call',
    {
      threadId: f.getProviderThread(),
      turnId: 'turn-1',
      callId: 'unknown',
      tool: 'Read',
      arguments: {},
    },
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(finish).toBeDefined());
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  finish();
  await pending;
  await vi.waitFor(() => expect(f.onClosed).toHaveBeenCalledOnce());
  expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
  expect(f.c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
  expect(f.store.commandLifecycle('app', f.getBinding(), 'original').effectStatus).toBe('unknown');
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
});

it.each(['terminal', 'exact-turn', 'shared'] as const)(
  'settles the original host callback before completing a %s turn or releasing its FIFO',
  async (route) => {
    const f = await setup();
    if (route === 'terminal')
      Object.assign(f.conversationOptions, { transportClosure: 'terminal' });
    if (route === 'exact-turn')
      Object.assign(f.conversationOptions, { recoveryReconciliation: 'exact-turn' });
    await f.c.send({ id: 'completed-once', prompt: 'Original work' });
    await f.c.send({ id: 'queued-once', prompt: 'Next work' });
    let finish!: () => void;
    f.execute.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { content: 'Original tool outcome', isError: false };
    });
    const tool = f.callbacks.onRequest(
      'item/tool/call',
      {
        threadId: f.getProviderThread(),
        turnId: 'turn-1',
        callId: 'late-tool',
        tool: 'Read',
        arguments: {},
      },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(finish).toBeDefined());
    f.callbacks.onNotification('turn/completed', {
      threadId: f.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    expect(f.c.queue().map(({ status }) => status)).toEqual(['running', 'queued']);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    finish();
    await tool;
    await vi.waitFor(() =>
      expect(f.c.queue().map(({ status }) => status)).toEqual(['completed', 'running']),
    );
    expect(f.store.read('app', f.getBinding()).recovery).toBe(0);
    expect(f.store.commandLifecycle('app', f.getBinding(), 'completed-once').effectStatus).toBe(
      'completed',
    );
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(2);
    expect(f.onClosed).not.toHaveBeenCalled();
  },
);

it.each(['question', 'approval'] as const)(
  'waits for an original %s callback at provider completion',
  async (kind) => {
    const f = await setup();
    await f.c.send({ id: 'original', prompt: 'work' });
    let finish!: () => void;
    const wait = async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    };
    f.conversationOptions.requestNativeApproval = async () => {
      await wait();
      return { decision: 'decline' };
    };
    f.conversationOptions.requestUserInput = async () => {
      await wait();
      return { answers: {} };
    };
    const params = {
      threadId: f.getProviderThread(),
      turnId: 'turn-1',
      itemId: 'pending',
      questions: [
        {
          id: 'q',
          header: 'Choice',
          question: 'Continue?',
          isSecret: false,
          isOther: false,
          options: null,
        },
      ],
    };
    const pending = f
      .getCallbacks()
      .onRequest(
        kind === 'question'
          ? 'item/tool/requestUserInput'
          : 'item/commandExecution/requestApproval',
        params,
        new AbortController().signal,
        { requestId: 'pending' },
      );
    await vi.waitFor(() => expect(finish).toBeDefined());
    f.callbacks.onNotification('turn/completed', {
      threadId: f.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    expect(f.c.queue()[0].status).toBe('running');
    await expect(
      f.callbacks.onRequest(
        'item/tool/call',
        { ...params, callId: 'late', tool: 'Read', arguments: {} },
        new AbortController().signal,
      ),
    ).rejects.toThrow('already finished');
    finish();
    if (kind === 'approval') await expect(pending).rejects.toThrow('approval identity');
    else await pending;
    await vi.waitFor(() => expect(f.c.queue()[0].status).toBe('completed'));
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  },
);

it.each(['timeout', 'stop', 'close', 'conflict'] as const)(
  'retains original pending effects on callback settlement %s without replay',
  async (reason) => {
    const f = await setup();
    Object.assign(f.conversationOptions, { transportClosure: 'terminal' });
    f.conversationOptions.callbackSettlementTimeoutMs = 5;
    await f.c.send({ id: 'original', prompt: 'work' });
    await f.c.send({ id: 'saved', prompt: 'later' });
    let finish!: () => void;
    f.execute.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { content: 'late result', isError: false };
    });
    const pending = f.callbacks.onRequest(
      'item/tool/call',
      {
        threadId: f.getProviderThread(),
        turnId: 'turn-1',
        callId: 'pending',
        tool: 'Read',
        arguments: {},
      },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(finish).toBeDefined());
    f.callbacks.onNotification('turn/completed', {
      threadId: f.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    if (reason === 'stop') await f.c.interrupt();
    if (reason === 'close') f.c.close();
    if (reason === 'conflict')
      f.callbacks.onNotification('turn/completed', {
        threadId: f.getProviderThread(),
        turn: { id: 'turn-1', status: 'failed' },
      });
    if (reason === 'timeout' || reason === 'conflict')
      await vi.waitFor(() => expect(f.onClosed).toHaveBeenCalledOnce());
    finish();
    await pending;
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
    expect(f.c.queue().find(({ id }) => id === 'saved')?.status).toBe('queued');
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    expect(f.execute).toHaveBeenCalledOnce();
    if (reason === 'timeout')
      expect(f.onError).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'callbacks_pending' }),
      );
  },
);

it.each(
  (['question', 'approval'] as const).flatMap((kind) =>
    (['failure', 'timeout', 'close'] as const).map((reason) => ({ kind, reason })),
  ),
)(
  'retains $kind callback uncertainty after $reason through cold recovery without tool rows',
  async ({ kind, reason }) => {
    const f = await setup();
    Object.assign(f.conversationOptions, {
      transportClosure: 'terminal',
      callbackSettlementTimeoutMs: 10,
    });
    await f.c.send({ id: 'original', prompt: 'work' });
    await f.c.send({ id: 'saved', prompt: 'later' });
    let finish!: () => void;
    let reject!: (error: Error) => void;
    const wait = () =>
      new Promise<void>((yes, no) => {
        finish = yes;
        reject = no;
      });
    f.conversationOptions.requestUserInput = async () => {
      await wait();
      return { answers: {} };
    };
    f.conversationOptions.requestNativeApproval = async () => {
      await wait();
      return { decision: 'decline' };
    };
    const pending = f
      .getCallbacks()
      .onRequest(
        kind === 'question'
          ? 'item/tool/requestUserInput'
          : 'item/commandExecution/requestApproval',
        {
          threadId: f.getProviderThread(),
          turnId: 'turn-1',
          itemId: 'pending',
          questions: [
            {
              id: 'q',
              header: 'Choice',
              question: 'Continue?',
              isSecret: false,
              isOther: false,
              options: null,
            },
          ],
        },
        new AbortController().signal,
        { requestId: 'pending' },
      )
      .catch(() => {});
    await vi.waitFor(() => expect(finish).toBeDefined());
    f.callbacks.onNotification('turn/completed', {
      threadId: f.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    if (reason === 'failure') reject(Error('Original callback outcome unavailable'));
    if (reason === 'close') f.c.close();
    await vi.waitFor(() => expect(f.onClosed).toHaveBeenCalledOnce());
    finish();
    await pending;
    expect(f.c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
    expect(f.store.continuationBlocker('app', f.getBinding())).toMatchObject({
      commandId: 'original',
    });
    expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
    f.store.recoverAtStartup();
    const resumed = await setup(f.store);
    await expect(resumed.c.acknowledgeRecovery()).rejects.toThrow(/phase|effect/);
    expect(resumed.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(f.execute).not.toHaveBeenCalled();
  },
);

it('refuses native startup from a configured DTO without the current owner and native approval adapter', async () => {
  const nativeExecution = codexNativeExecutionPolicy({
    bindingRevision: 'owner-v1',
    mode: 'agent',
    cwd: '/workspace',
    readableRoots: ['/'],
    writableRoots: ['/workspace'],
    deniedRoots: ['/private/auth'],
  });
  const f = startupFixture(() => {}, undefined, { nativeExecution });
  await expect(f.c.initialize()).rejects.toThrow('Native execution owner unavailable');
  expect(f.requests).not.toContain('thread/start');
});

it('refreshes native cwd and workspace policy for the exact command on the same thread', async () => {
  const f = await setup(undefined, undefined, undefined, undefined, async () => binding);
  const initial = codexNativeExecutionPolicy({
    bindingRevision: 'owner-v1',
    mode: 'agent',
    cwd: '/workspace/one',
    readableRoots: ['/'],
    writableRoots: ['/workspace/one'],
    deniedRoots: ['/private/auth'],
  });
  const next = codexNativeExecutionPolicy({
    bindingRevision: 'owner-v1',
    mode: 'agent',
    cwd: '/workspace/two',
    readableRoots: ['/'],
    writableRoots: ['/workspace/two'],
    deniedRoots: ['/private/auth'],
  });
  f.conversationOptions.nativeExecution = initial;
  f.conversationOptions.assertNativeExecutionCurrent = () => {};
  f.conversationOptions.requestNativeApproval = async () => ({ decision: 'decline' });
  const resolvePolicy = vi.fn(async () => next);
  f.conversationOptions.resolveNativeExecutionPolicy = resolvePolicy;
  await f.c.send({ id: 'frozen-command', prompt: 'Use the admitted workspace' });
  expect(
    f.store.readNativeExecution('app', binding, { id: 'frozen-command', attempt: 1 }),
  ).toMatchObject({
    phase: 'accepted',
    threadId: f.getProviderThread(),
    turnId: 'turn-1',
    policy: next,
  });
  expect(resolvePolicy).toHaveBeenCalledExactlyOnceWith({
    commandId: 'frozen-command',
    signal: expect.any(AbortSignal),
  });
  expect(f.requests.find(({ method }) => method === 'turn/start')?.params).toMatchObject({
    threadId: f.getProviderThread(),
    cwd: '/workspace/two',
    runtimeWorkspaceRoots: ['/workspace/two'],
    permissions: 'mitzo-native-agent',
    approvalPolicy: 'on-request',
  });
  expect(f.requests.filter(({ method }) => method === 'thread/start')).toHaveLength(1);
});

describe('host GitHub login for native commands', () => {
  const policy = () =>
    codexNativeExecutionPolicy({
      bindingRevision: 'owner-v1',
      mode: 'auto',
      cwd: '/workspace',
      readableRoots: ['/'],
      writableRoots: ['/workspace'],
      deniedRoots: ['/private/auth'],
    });
  // Construct without the eager setup() initialize, so the first thread/start
  // frame is the one built from these options.
  const start = async (overrides: Partial<CodexConversationOptions>) => {
    const frames: Array<{ method: string; params: Record<string, unknown> }> = [];
    const f = startupFixture(() => {}, undefined, {
      ...overrides,
      createClient: () => ({
        initialize: async () => {},
        close: () => {},
        request: async (method: string, params: Record<string, unknown>) => {
          frames.push({ method, params });
          if (method === 'config/read') return { config: {} };
          return { thread: { id: 'gh-thread' }, model: 'test-model', modelProvider: 'openai' };
        },
      }),
    } as Partial<CodexConversationOptions>);
    await f.c.initialize();
    const thread = frames.find(({ method }) => method === 'thread/start')!.params;
    return { c: f.c, frames, thread, config: thread.config as Record<string, unknown> };
  };
  const nativeOwner = () => ({
    nativeExecution: policy(),
    assertNativeExecutionCurrent: () => {},
    requestNativeApproval: async () => ({ decision: 'decline' as const }),
  });

  it('sets the operator login only on the native command environment of the private thread frame', async () => {
    const resolve = vi.fn(() => ({ token: 'gho_fixtureLogin', gh: '/fixture/gh' }));
    const { frames, thread, config } = await start({
      ...nativeOwner(),
      hostGithubCredential: resolve,
    } as Partial<CodexConversationOptions>);
    expect(resolve).toHaveBeenCalledOnce();
    expect(config['shell_environment_policy.set']).toEqual({
      GH_TOKEN: 'gho_fixtureLogin',
      GH_CONFIG_DIR: CHAT_GH_CONFIG_DIRECTORY,
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
      GIT_CONFIG_VALUE_1: '!/fixture/gh auth git-credential',
      GIT_CONFIG_KEY_2: 'commit.gpgsign',
      GIT_CONFIG_VALUE_2: 'false',
      GIT_CONFIG_KEY_3: 'tag.gpgsign',
      GIT_CONFIG_VALUE_3: 'false',
    });
    // The named filesystem/network profiles are unchanged by the transfer.
    expect(config.default_permissions).toBe('mitzo-native-auto');
    expect(String(thread.developerInstructions)).not.toContain('gho_fixtureLogin');
    const elsewhere = frames.filter(({ method }) => method !== 'thread/start');
    expect(JSON.stringify(elsewhere)).not.toContain('gho_fixtureLogin');
  });

  it('starts native threads without a GitHub variable when the host login is unavailable', async () => {
    const { config } = await start({
      ...nativeOwner(),
      hostGithubCredential: () => undefined,
    } as Partial<CodexConversationOptions>);
    expect(Object.keys(config)).not.toContain('shell_environment_policy.set');
    expect(config.default_permissions).toBe('mitzo-native-auto');
  });

  it('keeps the gws broker variables alongside the operator login', async () => {
    const { config } = await start({
      ...nativeOwner(),
      nativeShellEnvironment: { MITZO_GWS_SOCKET: '/fixture/gws.sock' },
      hostGithubCredential: () => ({ token: 'gho_fixtureLogin', gh: '/fixture/gh' }),
    } as Partial<CodexConversationOptions>);
    expect(config['shell_environment_policy.set']).toMatchObject({
      MITZO_GWS_SOCKET: '/fixture/gws.sock',
      GH_TOKEN: 'gho_fixtureLogin',
    });
  });

  it('gives native commands the workspace build caches, with or without the host login', async () => {
    vi.stubEnv('PATH', '/usr/bin:/bin');
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'mitzo-codex-caches-')));
    try {
      const devtools = join(workspace, '.mitzo-devtools');
      const toolchain = join(devtools, 'rust-toolchains', 'k'.repeat(64));
      for (const path of [join(devtools, 'cargo-home'), join(devtools, 'npm-cache')])
        mkdirSync(path, { recursive: true });
      mkdirSync(join(toolchain, 'bin'), { recursive: true });
      writeFileSync(
        join(devtools, 'rust-toolchains', 'selection.json'),
        JSON.stringify({ schema: 1, pin: '1.96.0', key: 'k'.repeat(64) }),
      );
      // A nested task checkout uses the caches of the workspace that holds it.
      const nested = join(workspace, '.repository-tasks', 'mitzo-core');
      mkdirSync(nested, { recursive: true });
      const owner = {
        ...nativeOwner(),
        nativeExecution: codexNativeExecutionPolicy({
          bindingRevision: 'owner-v1',
          mode: 'auto',
          cwd: nested,
          readableRoots: ['/'],
          writableRoots: [workspace],
          deniedRoots: ['/private/auth'],
        }),
      };
      const caches = {
        CARGO_HOME: join(devtools, 'cargo-home'),
        npm_config_cache: join(devtools, 'npm-cache'),
        RUSTUP_TOOLCHAIN: toolchain,
        PATH: `/usr/bin:/bin:${join(toolchain, 'bin')}`,
      };
      const without = await start({ ...owner, hostGithubCredential: () => undefined });
      expect(without.config['shell_environment_policy.set']).toEqual(caches);
      const withLogin = await start({
        ...owner,
        hostGithubCredential: () => ({ token: 'gho_fixtureLogin', gh: '/fixture/gh' }),
      });
      expect(withLogin.config['shell_environment_policy.set']).toMatchObject({
        ...caches,
        GH_TOKEN: 'gho_fixtureLogin',
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('never resolves the host login for non-native threads', async () => {
    const resolve = vi.fn(() => ({ token: 'gho_fixtureLogin', gh: '/fixture/gh' }));
    const { frames } = await start({ hostGithubCredential: resolve });
    expect(resolve).not.toHaveBeenCalled();
    expect(JSON.stringify(frames)).not.toContain('gho_fixtureLogin');
  });

  it.each(['chatgpt-subscription', 'openai-api'] as const)(
    'uses the operator GitHub identity independently of the %s inference account',
    async (route) => {
      const resolve = vi.fn(() => ({ token: 'gho_operator', gh: '/fixture/gh' }));
      const { config, thread } = await start({
        ...nativeOwner(),
        route,
        hostGithubCredential: resolve,
      });
      expect(resolve).toHaveBeenCalledOnce();
      expect(config['shell_environment_policy.set']).toMatchObject({ GH_TOKEN: 'gho_operator' });
      expect(thread).toMatchObject({ model: 'test-model', modelProvider: 'openai' });
    },
  );

  it('refreshes the login on resume and drops it when the resolver later returns unavailable', async () => {
    const resolve = vi
      .fn<NonNullable<CodexConversationOptions['hostGithubCredential']>>()
      .mockReturnValueOnce({ token: 'gho_first', gh: '/fixture/gh' })
      .mockReturnValueOnce({ token: 'gho_rotated', gh: '/fixture/gh' })
      .mockReturnValueOnce(undefined);
    const { c, frames } = await start({ ...nativeOwner(), hostGithubCredential: resolve });
    await c.setWebSearchGrant(c.getWebSearchGrant().revision, 'denied');
    await c.setWebSearchGrant(c.getWebSearchGrant().revision, 'denied');
    const resumes = frames.filter(({ method }) => method === 'thread/resume');
    expect(resumes).toHaveLength(2);
    expect(resumes[0]!.params.config).toMatchObject({
      'shell_environment_policy.set': { GH_TOKEN: 'gho_rotated' },
    });
    expect(resumes[1]!.params.config).not.toHaveProperty('shell_environment_policy.set');
    expect(JSON.stringify(resumes)).not.toContain('gho_first');
    expect(resolve).toHaveBeenCalledTimes(3);
  });
});

it.each(['tool-surface', 'provider-recovery'] as const)(
  'requires qualified evidence before frozen native policy replacement after %s',
  async (replacement) => {
    const args: Parameters<typeof setup> = [];
    args[4] = async () => binding;
    if (replacement === 'tool-surface') {
      const dir = mkdtempSync(join(tmpdir(), 'mitzo-native-replacement-'));
      const store = new CodexConversationStore(join(dir, 'private.db'));
      cleanup.push(() => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      });
      store.create('app', binding, '/workspace');
      store.bindThread('app', binding, 'durable-parent');
      args[0] = store;
      args[17] = true;
    }
    const f = await setup(...args);
    const policy = codexNativeExecutionPolicy({
      bindingRevision: 'owner-v1',
      mode: 'agent',
      cwd: '/workspace',
      readableRoots: ['/'],
      writableRoots: ['/workspace'],
      deniedRoots: ['/private/auth'],
    });
    f.conversationOptions.nativeExecution = policy;
    f.conversationOptions.assertNativeExecutionCurrent = () => {};
    f.conversationOptions.requestNativeApproval = async () => ({ decision: 'decline' });
    if (replacement === 'provider-recovery') {
      await f.c.send({ id: 'first', prompt: 'First' });
      f.callbacks.onNotification('turn/completed', {
        threadId: f.getProviderThread(),
        turn: {
          id: 'turn-1',
          status: 'failed',
          error: { message: 'stream disconnected before completion' },
        },
      });
    }
    if (replacement === 'provider-recovery') {
      await expect(
        f.c.send({ id: 'replacement', prompt: 'Continue on the original workspace' }),
      ).rejects.toThrow(/phase|effect/);
      expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
      expect(
        f.store.readNativeExecution('app', binding, { id: 'replacement', attempt: 1 }),
      ).toBeUndefined();
      expect(f.c.queue().map(({ status }) => status)).toEqual(['failed', 'queued']);
      return;
    }
    await f.c.send({ id: 'replacement', prompt: 'Continue on the original workspace' });
    const threadId = f.getProviderThread();
    const turnId = 'turn-1';
    expect(
      f.store.readNativeExecution('app', binding, { id: 'replacement', attempt: 1 }),
    ).toMatchObject({ phase: 'accepted', threadId, turnId, generation: 1, policy });
    expect(f.store.read('app', binding)).toMatchObject({ threadId, threadGeneration: 1 });
    expect(() => f.store.assertNoPendingThreadDispatch('app', binding)).not.toThrow();
    expect(f.requests.filter(({ method }) => method === 'turn/start').at(-1)?.params).toMatchObject(
      {
        threadId,
        cwd: '/workspace',
        runtimeWorkspaceRoots: ['/workspace'],
        permissions: 'mitzo-native-agent',
      },
    );
  },
);

it.each(['lost-ack', 'pre-rpc-failure'] as const)(
  'preserves the frozen native policy without granting replay after %s',
  async (failure) => {
    const f = await setup(undefined, undefined, undefined, undefined, async () => binding);
    const policy = codexNativeExecutionPolicy({
      bindingRevision: 'owner-v1',
      mode: 'agent',
      cwd: '/workspace',
      readableRoots: ['/'],
      writableRoots: ['/workspace'],
      deniedRoots: ['/private/auth'],
    });
    f.conversationOptions.nativeExecution = policy;
    f.conversationOptions.assertNativeExecutionCurrent = () => {};
    f.conversationOptions.requestNativeApproval = async () => ({ decision: 'decline' });
    const prepare = f.store.prepareNativeExecution.bind(f.store);
    vi.spyOn(f.store, 'prepareNativeExecution').mockImplementation((...args) => {
      prepare(...args);
      if (failure === 'pre-rpc-failure') throw Error('Prepared persistence observer failed');
    });
    const original = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'turn/start') {
        expect(
          f.store.readNativeExecution('app', binding, { id: 'frozen-command', attempt: 1 }),
        ).toMatchObject({ phase: 'prepared', policy });
        throw new CodexTransportError('connection');
      }
      return original(method, params);
    });
    await expect(f.c.send({ id: 'frozen-command', prompt: 'Run' })).rejects.toThrow();
    expect(
      f.store.readNativeExecution('app', binding, { id: 'frozen-command', attempt: 1 }),
    ).toMatchObject({ phase: 'prepared', policy });
    expect(
      f.store.readNativeExecution('app', binding, { id: 'frozen-command', attempt: 1 }),
    ).not.toHaveProperty('turnId');
    expect(f.rpc.request.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(
      failure === 'pre-rpc-failure' ? 0 : 1,
    );
  },
);

it('rejects a changed native credential fence before provider dispatch', async () => {
  const f = await setup();
  const make = (deniedRoots: string[]) =>
    codexNativeExecutionPolicy({
      bindingRevision: 'owner-v1',
      mode: 'agent',
      cwd: '/workspace',
      readableRoots: ['/'],
      writableRoots: ['/workspace'],
      deniedRoots,
    });
  f.conversationOptions.nativeExecution = make(['/private/auth']);
  f.conversationOptions.assertNativeExecutionCurrent = () => {};
  f.conversationOptions.requestNativeApproval = async () => ({ decision: 'decline' });
  f.conversationOptions.resolveNativeExecutionPolicy = async () => make(['/private/new-auth']);
  await expect(f.c.send({ id: 'frozen-command', prompt: 'Use workspace' })).rejects.toThrow(
    'Native execution policy changed',
  );
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
  expect(f.c.queue()).toContainEqual(
    expect.objectContaining({ id: 'frozen-command', status: 'failed' }),
  );
});

it('fences native grants against the frozen active policy at the final transport write', async () => {
  const f = await setup();
  const initial = codexNativeExecutionPolicy({
    bindingRevision: 'owner-v1',
    mode: 'agent',
    cwd: '/workspace',
    readableRoots: ['/'],
    writableRoots: ['/workspace'],
    deniedRoots: ['/private/auth'],
  });
  f.conversationOptions.nativeExecution = initial;
  let current = true;
  f.conversationOptions.assertNativeExecutionCurrent = (policy, commandId) => {
    expect(policy).toBe(initial);
    expect(commandId).toBe('frozen-command');
    if (!current) throw Error('Native owner revoked');
  };
  f.conversationOptions.requestNativeApproval = async () => ({ decision: 'accept' });
  await f.c.send({ id: 'frozen-command', prompt: 'Run' });
  let fence!: () => void;
  const request = f.getCallbacks().onRequest as (...args: unknown[]) => Promise<unknown>;
  await expect(
    request(
      'item/commandExecution/requestApproval',
      { threadId: f.getProviderThread(), turnId: 'turn-1', itemId: 'cmd' },
      new AbortController().signal,
      {
        requestId: 20,
        registerResponseFence: (fn: () => void) => {
          fence = fn;
        },
      },
    ),
  ).resolves.toEqual({ decision: 'accept' });
  expect(fence).toBeTypeOf('function');
  current = false;
  expect(fence).toThrow('Native owner revoked');
});

it('routes an exact native approval to its owner without executing a host tool or replaying a turn', async () => {
  const f = await setup();
  const approve = vi.fn<NonNullable<CodexConversationOptions['requestNativeApproval']>>(
    async () => ({ decision: 'decline' }),
  );
  f.conversationOptions.requestNativeApproval = approve;
  await f.c.send({ id: 'native-request', prompt: 'Run the permitted action' });
  const params = {
    threadId: f.getProviderThread(),
    turnId: 'turn-1',
    itemId: 'command-1',
    command: 'pwd',
  };
  const request = f.getCallbacks().onRequest as (...args: unknown[]) => Promise<unknown>;
  await expect(
    request('item/commandExecution/requestApproval', params, new AbortController().signal, {
      requestId: 17,
      commandId: 'untrusted-context-command',
    }),
  ).resolves.toEqual({ decision: 'decline' });
  expect(approve).toHaveBeenCalledExactlyOnceWith(
    'item/commandExecution/requestApproval',
    params,
    expect.any(AbortSignal),
    expect.objectContaining({
      requestId: 17,
      commandId: 'native-request',
      threadId: f.getProviderThread(),
      turnId: 'turn-1',
      assertCurrentSync: expect.any(Function),
    }),
  );
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
});

it('includes both source and move destination in the exact native file approval fence', async () => {
  const f = await setup();
  const approve = vi.fn<NonNullable<CodexConversationOptions['requestNativeApproval']>>(
    async () => ({ decision: 'decline' }),
  );
  f.conversationOptions.requestNativeApproval = approve;
  await f.c.send({ id: 'native-move', prompt: 'Move file' });
  f.callbacks.onNotification('item/started', {
    threadId: f.getProviderThread(),
    turnId: 'turn-1',
    item: {
      type: 'fileChange',
      id: 'patch-1',
      status: 'inProgress',
      changes: [
        {
          path: '/workspace/allowed',
          kind: { type: 'update', move_path: '/private/auth/secret' },
          diff: '@@',
        },
      ],
    },
  });
  const request = f.getCallbacks().onRequest as (...args: unknown[]) => Promise<unknown>;
  await request(
    'item/fileChange/requestApproval',
    { threadId: f.getProviderThread(), turnId: 'turn-1', itemId: 'patch-1' },
    new AbortController().signal,
    { requestId: 21 },
  );
  expect(approve).toHaveBeenCalledWith(
    'item/fileChange/requestApproval',
    expect.any(Object),
    expect.any(AbortSignal),
    expect.objectContaining({ fileChangePaths: ['/workspace/allowed', '/private/auth/secret'] }),
  );
});

it.each(['path', 'diff'] as const)(
  'rejects a native file grant when the exact pending file list changes during review (%s)',
  async (change) => {
    const f = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reviewed = false;
    f.conversationOptions.requestNativeApproval = async () => {
      reviewed = true;
      await held;
      return { decision: 'accept' };
    };
    await f.c.send({ id: 'native-file', prompt: 'Edit file' });
    const start = (path: string, diff = '+new') =>
      f.callbacks.onNotification('item/started', {
        threadId: f.getProviderThread(),
        turnId: 'turn-1',
        item: {
          type: 'fileChange',
          id: 'patch',
          changes: [{ path, kind: { type: 'add' }, diff }],
        },
      });
    start('/workspace/allowed');
    const request = f.getCallbacks().onRequest as (...args: unknown[]) => Promise<unknown>;
    const pending = request(
      'item/fileChange/requestApproval',
      { threadId: f.getProviderThread(), turnId: 'turn-1', itemId: 'patch' },
      new AbortController().signal,
      { requestId: 23 },
    );
    await vi.waitFor(() => expect(reviewed).toBe(true));
    start(
      change === 'path' ? '/private/auth/secret' : '/workspace/allowed',
      change === 'diff' ? '+different' : '+new',
    );
    release();
    await expect(pending).rejects.toThrow('Codex native file approval changed');
  },
);

it.each([{ type: 'unknown' }, { type: 'update', move_path: 7 }])(
  'does not grant authoritative paths for malformed native file-change kind %j',
  async (kind) => {
    const f = await setup();
    const approve = vi.fn<NonNullable<CodexConversationOptions['requestNativeApproval']>>(
      async () => ({ decision: 'decline' }),
    );
    f.conversationOptions.requestNativeApproval = approve;
    await f.c.send({ id: 'native-move', prompt: 'Move file' });
    f.callbacks.onNotification('item/started', {
      threadId: f.getProviderThread(),
      turnId: 'turn-1',
      item: {
        type: 'fileChange',
        id: 'patch-1',
        changes: [{ path: '/workspace/allowed', kind, diff: '@@' }],
      },
    });
    const request = f.getCallbacks().onRequest as (...args: unknown[]) => Promise<unknown>;
    await request(
      'item/fileChange/requestApproval',
      { threadId: f.getProviderThread(), turnId: 'turn-1', itemId: 'patch-1' },
      new AbortController().signal,
      { requestId: 22 },
    );
    expect(approve.mock.calls[0][3].fileChangePaths).toBeUndefined();
  },
);

it.each(['thread', 'turn', 'request-id'])(
  'rejects a native approval with stale or missing %s identity',
  async (mismatch) => {
    const f = await setup();
    const approve = vi.fn(async () => ({ decision: 'accept' }));
    f.conversationOptions.requestNativeApproval = approve;
    await f.c.send({ id: 'native-request', prompt: 'Run' });
    const request = f.getCallbacks().onRequest as (...args: unknown[]) => Promise<unknown>;
    await expect(
      request(
        'item/fileChange/requestApproval',
        {
          threadId: mismatch === 'thread' ? 'other' : f.getProviderThread(),
          turnId: mismatch === 'turn' ? 'other' : 'turn-1',
          itemId: 'file-1',
        },
        new AbortController().signal,
        mismatch === 'request-id' ? undefined : { requestId: 18 },
      ),
    ).rejects.toThrow();
    expect(approve).not.toHaveBeenCalled();
  },
);

it('retains the exact failed native approval check after the handler without private error text', async () => {
  const f = await setup();
  const policy = codexNativeExecutionPolicy({
    bindingRevision: 'owner-v1',
    mode: 'agent',
    cwd: '/workspace',
    readableRoots: ['/'],
    writableRoots: ['/workspace'],
    deniedRoots: ['/private/auth'],
  });
  f.conversationOptions.nativeExecution = policy;
  f.conversationOptions.assertNativeExecutionCurrent = () => {};
  f.conversationOptions.requestNativeApproval = async () => ({ decision: 'accept' });
  await f.c.send({ id: 'native-request', prompt: 'Run' });
  const failure = new Error('private owner detail');
  f.conversationOptions.requestNativeApproval = async () => {
    f.conversationOptions.assertNativeExecutionCurrent = () => {
      throw failure;
    };
    return { decision: 'accept' };
  };
  const addEvent = vi.fn();
  const spy = vi.spyOn(trace, 'getActiveSpan').mockReturnValue({ addEvent } as unknown as Span);
  try {
    const request = f.getCallbacks().onRequest as (...args: unknown[]) => Promise<unknown>;
    await expect(
      request(
        'item/commandExecution/requestApproval',
        {
          threadId: f.getProviderThread(),
          turnId: 'turn-1',
          itemId: 'command-1',
        },
        new AbortController().signal,
        { requestId: 19 },
      ),
    ).rejects.toBe(failure);
    expect(addEvent).toHaveBeenCalledExactlyOnceWith('native_approval.check_failed', {
      stage: 'after_handler',
      check: 'execution_policy',
    });
    expect(JSON.stringify(addEvent.mock.calls)).not.toContain(failure.message);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
});

it('rejects a native grant if Stop arrives while the permission owner is waiting', async () => {
  const f = await setup();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let permissionSignal!: AbortSignal;
  f.conversationOptions.requestNativeApproval = async (_method, _params, signal) => {
    permissionSignal = signal;
    await held;
    return { decision: 'accept' };
  };
  await f.c.send({ id: 'native-request', prompt: 'Run' });
  const request = f.getCallbacks().onRequest as (...args: unknown[]) => Promise<unknown>;
  const result = request(
    'item/commandExecution/requestApproval',
    { threadId: f.getProviderThread(), turnId: 'turn-1', itemId: 'command-1' },
    new AbortController().signal,
    { requestId: 19 },
  );
  await vi.waitFor(() => expect(permissionSignal).toBeDefined());
  await f.c.interrupt();
  expect(permissionSignal.aborted).toBe(true);
  release();
  await expect(result).rejects.toThrow();
  expect(f.execute).not.toHaveBeenCalled();
});

it.each(['commit', 'cancel'] as const)(
  'keeps a guarded uncertain FIFO entry undispatched until %s',
  async (outcome) => {
    const f = await setup();
    let consumed = false;
    f.conversationOptions.canClaimCommand = (id) => id === 'first' || consumed;
    await f.c.send({ id: 'first', prompt: 'First authorized turn' });
    await f.c.admitExplicitSend({ id: 'future', prompt: 'Frozen pending admission' });
    f.callbacks.onNotification('turn/completed', {
      threadId: f.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    await vi.waitFor(() => expect(f.c.queue()[0].status).toBe('completed'));
    await f.c.startQueued();
    expect(f.c.queue().find((command) => command.id === 'future')?.status).toBe('queued');
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    if (outcome === 'cancel') {
      expect(f.c.cancelQueued('future')).toBe('cancelled');
      await f.c.startQueued();
      expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    } else {
      consumed = true;
      await f.c.resumeAfterExplicitSend();
      expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(2);
      expect(f.c.queue().find((command) => command.id === 'future')?.prompt).toBe(
        'Frozen pending admission',
      );
    }
  },
);

it('passes the exact claimed command identity to knowledge preparation before dispatch', async () => {
  const f = await setup();
  const prepare = vi.fn().mockResolvedValue('Verified context');
  f.conversationOptions.prepareSystemPrompt = prepare;
  await f.c.send({ id: 'first-command', prompt: 'First request' });
  expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), {
    commandId: 'first-command',
  });
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
});

it('holds the owning mutation fence across enqueue and exact FIFO claim, outside notifications', async () => {
  const f = await setup();
  const eventsPath = join(dirname(f.storePath!), 'events.db');
  const events = new EventStore(eventsPath);
  const concurrentWriter = new Database(eventsPath, { timeout: 0 });
  try {
    let locked = false;
    let claims = 0;
    f.conversationOptions.withQueueMutation = (operation) => {
      expect(locked).toBe(false);
      locked = true;
      try {
        return events.contextTransitions.withAdmissionLock(operation);
      } finally {
        locked = false;
      }
    };
    f.conversationOptions.assertQueueCommandCurrent = (id) => {
      expect(locked).toBe(true);
      expect(id).toBe('guarded');
    };
    const enqueue = f.store.enqueue.bind(f.store);
    vi.spyOn(f.store, 'enqueue').mockImplementation((...args) => {
      expect(locked).toBe(true);
      expect(() => concurrentWriter.exec('BEGIN IMMEDIATE')).toThrow(/locked/i);
      return enqueue(...args);
    });
    const claim = f.store.claimNext.bind(f.store);
    vi.spyOn(f.store, 'claimNext').mockImplementation((...args) => {
      expect(locked).toBe(true);
      expect(() => concurrentWriter.exec('BEGIN IMMEDIATE')).toThrow(/locked/i);
      claims++;
      return claim(...args);
    });
    f.conversationOptions.onCommandQueued = () => {
      expect(locked).toBe(false);
      concurrentWriter.exec('BEGIN IMMEDIATE; ROLLBACK');
    };
    f.conversationOptions.onQueueChange = () => {
      expect(locked).toBe(false);
    };
    await f.c.send({ id: 'guarded', prompt: 'Frozen command' });
    expect(claims).toBe(1);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  } finally {
    f.conversationOptions.onCommandQueued = undefined;
    f.conversationOptions.onQueueChange = undefined;
    f.conversationOptions.withQueueMutation = undefined;
    concurrentWriter.close();
    events.close();
  }
});

it('refuses a context change in the last provider callback before turn submission', async () => {
  const f = await setup();
  let held = false;
  f.conversationOptions.assertQueueCommandCurrent = () => {
    if (held) throw Error('Context held');
  };
  f.conversationOptions.onProviderDispatch = () => {
    held = true;
  };
  await expect(f.c.send({ id: 'stale-dispatch', prompt: 'Do not dispatch' })).rejects.toThrow(
    'Context held',
  );
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
});

it.each(['ack', 'sync-failure', 'falsy-failure', 'sync-close'] as const)(
  'serializes provider submission and commits its marker before awaiting %s',
  async (outcome) => {
    const f = await setup();
    const eventsPath = join(dirname(f.storePath!), 'dispatch-events.db');
    const events = new EventStore(eventsPath);
    const concurrentWriter = new Database(eventsPath, { timeout: 0 });
    let pending!: () => void;
    const ack = new Promise<void>((resolve) => {
      pending = resolve;
    });
    const rpc = f.rpc.request.getMockImplementation()!;
    f.conversationOptions.withQueueMutation = (operation) =>
      events.contextTransitions.withAdmissionLock(operation);
    f.conversationOptions.onProviderDispatch = () => {
      expect(() => concurrentWriter.exec('BEGIN IMMEDIATE')).toThrow(/locked/i);
      events.append('app', 'ordinary_provider_dispatch_started', { messageId: 'dispatch' });
    };
    f.rpc.request.mockImplementation((method, params) => {
      if (method !== 'turn/start') return rpc(method, params);
      expect(() => concurrentWriter.exec('BEGIN IMMEDIATE')).toThrow(/locked/i);
      if (outcome === 'sync-failure') throw Error('Synchronous transport close');
      if (outcome === 'falsy-failure') throw null;
      if (outcome === 'sync-close') f.c.close();
      return ack.then(() => rpc(method, params));
    });
    try {
      const sending = f.c.send({ id: 'dispatch', prompt: 'Original request' }).then(
        () => ({ error: undefined }),
        (error: unknown) => ({ error }),
      );
      await vi.waitFor(() =>
        expect(f.rpc.request.mock.calls.some(([method]) => method === 'turn/start')).toBe(true),
      );
      // No writer is held across provider acknowledgement, including a failed invocation.
      concurrentWriter.exec('BEGIN IMMEDIATE; ROLLBACK');
      expect(
        concurrentWriter
          .prepare(
            "SELECT count(*) AS count FROM events WHERE session_id='app' AND type='ordinary_provider_dispatch_started'",
          )
          .get(),
      ).toEqual({ count: 1 });
      pending();
      const result = await sending;
      if (outcome === 'sync-failure')
        expect(result.error).toEqual(Error('Synchronous transport close'));
      else if (outcome === 'falsy-failure') expect(result.error).toBeNull();
      else expect(result.error).toBeUndefined();
    } finally {
      pending();
      f.conversationOptions.withQueueMutation = undefined;
      concurrentWriter.close();
      events.close();
    }
  },
);

it.each(['dispatch', 'steering'] as const)(
  'does not submit %s when its final native-policy callback closes the original owner',
  async (kind) => {
    const f = await setup(undefined, undefined, undefined, undefined, async () => binding);
    let closeOnCheck = false;
    Object.assign(f.conversationOptions, {
      nativeExecution: codexNativeExecutionPolicy({
        bindingRevision: 'owner',
        mode: 'agent',
        cwd: '/workspace',
        readableRoots: ['/'],
        writableRoots: ['/workspace'],
        deniedRoots: ['/private/auth'],
      }),
      assertNativeExecutionCurrent: () => {
        if (closeOnCheck) f.c.close();
      },
      requestNativeApproval: async () => ({ decision: 'decline' }),
    });
    if (kind === 'dispatch')
      f.conversationOptions.onProviderDispatch = () => {
        closeOnCheck = true;
      };
    await f.c.send({ id: 'a', prompt: 'Original' });
    if (kind === 'steering') {
      f.conversationOptions.onSteeringUpdate = (_input, status) => {
        if (status === 'steering') closeOnCheck = true;
      };
      expect(
        await f.c.steer(
          { requestId: 'closed-correction', targetCommandId: 'a', text: 'Correction' },
          () => {},
        ),
      ).toEqual({ status: 'rejected' });
    }
    expect(
      f.requests.filter(
        ({ method }) => method === (kind === 'dispatch' ? 'turn/start' : 'turn/steer'),
      ),
    ).toHaveLength(0);
  },
);

it('refuses a context change during enqueue validation before persisting native input', async () => {
  const f = await setup();
  let held = false;
  f.conversationOptions.beforeEnqueue = () => {
    expect(held).toBe(false);
  };
  f.conversationOptions.validateModel = () => {
    held = true;
  };
  f.conversationOptions.assertQueueCommandCurrent = () => {
    if (held) throw Error('Context held');
  };
  expect(() => f.c.enqueue({ id: 'stale', prompt: 'Do not queue' })).toThrow('Context held');
  expect(f.c.queue()).toEqual([]);
});

it('runs the owning enqueue fence before direct or serialized command persistence', async () => {
  const f = await setup();
  const beforeRequests = f.requests.length;
  f.conversationOptions.beforeEnqueue = vi.fn(() => {
    throw new Error('Owned command unavailable');
  });
  expect(() => f.c.enqueue({ id: 'unadmitted-direct', prompt: 'Do not queue' })).toThrow(
    'Owned command unavailable',
  );
  await expect(f.c.send({ id: 'unadmitted-send', prompt: 'Do not dispatch' })).rejects.toThrow(
    'Owned command unavailable',
  );
  expect(f.c.queue()).toEqual([]);
  expect(f.requests).toHaveLength(beforeRequests);
  expect(f.conversationOptions.beforeEnqueue).toHaveBeenCalledTimes(2);
});

it('lets the owning enqueue fence admit one frozen first command and reject replay/future commands', async () => {
  const f = await setup();
  let admitted = false;
  f.conversationOptions.beforeEnqueue = (input) => {
    if (admitted || input.id !== 'first' || input.prompt !== 'Frozen prompt')
      throw new Error('Owned command unavailable');
    admitted = true;
  };
  await f.c.send({ id: 'first', prompt: 'Frozen prompt' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  const queue = f.c.queue();
  await expect(f.c.send({ id: 'first', prompt: 'Frozen prompt' })).rejects.toThrow(
    'Owned command unavailable',
  );
  await expect(f.c.send({ id: 'future', prompt: 'New prompt' })).rejects.toThrow(
    'Owned command unavailable',
  );
  expect(f.c.queue()).toEqual(queue);
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
});

it('delivers accepted application context only between turns and preserves the provider thread', async () => {
  let knowledge = 'context A';
  const prepare = vi.fn(async () => knowledge);
  const args: Parameters<typeof setup> = [];
  args[13] = prepare;
  const { c, callbacks, requests } = await setup(...args);
  await c.send({ id: 'knowledge-a', prompt: 'first task' });
  const first = requests.find((r) => r.method === 'turn/start');
  expect(first?.params.additionalContext).toEqual({
    'mitzo.published-project-context': { kind: 'application', value: 'context A' },
  });
  knowledge = 'context B';
  await c.send({ id: 'knowledge-b', prompt: 'continue' });
  expect(prepare).toHaveBeenCalledTimes(1);
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(2));
  expect(requests.filter((r) => r.method === 'thread/resume')).toHaveLength(0);
  const turns = requests.filter((r) => r.method === 'turn/start');
  expect(turns.map((r) => r.params.additionalContext)).toEqual([
    { 'mitzo.published-project-context': { kind: 'application', value: 'context A' } },
    { 'mitzo.published-project-context': { kind: 'application', value: 'context B' } },
  ]);
  expect(turns.every((r) => r.params.threadId === 'provider-thread')).toBe(true);
  expect(requests.filter((r) => r.method === 'thread/start')).toHaveLength(1);
  expect(requests.filter((r) => r.method === 'turn/start').map((r) => r.params.input)).toEqual([
    [{ type: 'text', text: 'first task' }],
    [{ type: 'text', text: 'continue' }],
  ]);
});
it('delivers complete long application context in ordered fragments below the pinned provider truncation limit', async () => {
  let context =
    '# Required rules\n' +
    '完整上下文 '.repeat(1400) +
    '\nMIDDLE RECALL FACT\n' +
    'architecture '.repeat(1800) +
    '\nFINAL REQUIRED RULE';
  const args: Parameters<typeof setup> = [];
  args[13] = async () => context;
  const { c, callbacks, requests } = await setup(...args);
  await c.send({ id: 'long-context', prompt: 'user request unchanged' });
  const first = requests.find((r) => r.method === 'turn/start')!;
  const fragments = first.params.additionalContext as Record<
    string,
    { kind: string; value: string }
  >;
  const keys = Object.keys(fragments).sort();
  expect(keys.length).toBeGreaterThan(1);
  expect(keys.map((key) => fragments[key].value).join('')).toBe(context);
  expect(
    Object.values(fragments).every(
      (fragment) => fragment.kind === 'application' && Buffer.byteLength(fragment.value) <= 800,
    ),
  ).toBe(true);
  expect(first.params.input).toEqual([{ type: 'text', text: 'user request unchanged' }]);
  context = context.replace('MIDDLE RECALL FACT', 'UPDATED REQUIRED INSTRUCTION');
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await c.send({ id: 'changed-context', prompt: 'continue' });
  await vi.waitFor(() => expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(2));
  const next = requests.filter((r) => r.method === 'turn/start')[1].params
    .additionalContext as typeof fragments;
  expect(Object.keys(next).some((key) => keys.includes(key))).toBe(false); // provider merge must receive the whole changed generation
  expect(
    Object.keys(next)
      .sort()
      .map((key) => next[key].value)
      .join(''),
  ).toBe(context);
  c.close();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup.splice(0).forEach((f) => f());
});

it('acknowledges exact application context only after provider turn acceptance', async () => {
  const accepted = vi.fn();
  const args: Parameters<typeof setup> = [];
  args[13] = async () => 'verified knowledge';
  args[14] = accepted;
  const { c } = await setup(...args);
  await c.send({ id: 'knowledge-command', prompt: 'continue' });
  expect(accepted).toHaveBeenCalledOnce();
  expect(accepted).toHaveBeenCalledWith(
    'knowledge-command',
    'provider-thread',
    'turn-1',
    'verified knowledge',
  );
  c.close();
});
it.each([
  ['completed', 'completed', 'none'],
  ['interrupted', 'interrupted', 'none'],
  ['failed', 'failed', 'provider'],
] as const)(
  'traces a subscription turn through %s exactly once',
  async (_case, status, failure) => {
    const span = {
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      end: vi.fn(),
      spanContext: () => ({
        traceId: '12345678901234567890123456789012',
        spanId: '1234567890123456',
        traceFlags: 1,
      }),
    };
    const original = tracer.startSpan.bind(tracer);
    const start = vi
      .spyOn(tracer, 'startSpan')
      .mockImplementation((name, options, ctx) =>
        name === 'codex.turn' ? (span as unknown as Span) : original(name, options, ctx),
      );
    const { c, callbacks } = await setup();
    await c.send({ id: 'traced', prompt: 'private text must stay out of spans' });
    expect(start.mock.calls.filter(([name]) => name === 'codex.turn')).toHaveLength(1);
    expect(span.end).not.toHaveBeenCalled();
    const notification = {
      threadId: 'provider-thread',
      turn: {
        id: 'turn-1',
        status,
        ...(status === 'failed' ? { error: { message: 'secret diagnostic' } } : {}),
      },
    };
    callbacks.onNotification('turn/completed', notification);
    callbacks.onNotification('turn/completed', notification);
    expect(span.end).toHaveBeenCalledOnce();
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.route', 'chatgpt-subscription');
    expect(span.setAttribute).toHaveBeenCalledWith('gen_ai.request.model', 'test-model');
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.turn.status', status);
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.failure.category', failure);
    expect(JSON.stringify(span.setAttribute.mock.calls)).not.toContain('secret diagnostic');
    c.close();
    expect(span.end).toHaveBeenCalledOnce();
  },
);

it('sums per-response usage on the codex turn span and drops replays', async () => {
  const attributes: Record<string, unknown> = {};
  const span = {
    attributes,
    setAttribute: vi.fn((k: string, v: unknown) => {
      attributes[k] = v;
    }),
    setStatus: vi.fn(),
    end: vi.fn(),
    spanContext: () => ({
      traceId: '12345678901234567890123456789012',
      spanId: '1234567890123456',
      traceFlags: 1,
    }),
  };
  const original = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, ctx) =>
    name === 'codex.turn' ? (span as unknown as Span) : original(name, options, ctx),
  );
  const { c, callbacks, conversationOptions } = await setup();
  const turnTriggerKind = vi.fn(() => 'timer' as const);
  conversationOptions.turnTriggerKind = turnTriggerKind;
  await c.send({ id: 'usage-turn', prompt: 'private prompt' });
  expect(span.attributes['session.id']).toBe('app');
  const usage = (last: Record<string, number>, totalTokens: number) => ({
    threadId: 'provider-thread',
    turnId: 'turn-1',
    tokenUsage: {
      total: {
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 30,
        reasoningOutputTokens: 5,
        totalTokens,
      },
      last,
    },
  });
  callbacks.onNotification(
    'thread/tokenUsage/updated',
    usage({ inputTokens: 40, cachedInputTokens: 15, outputTokens: 12, totalTokens: 52 }, 130),
  );
  expect(span.attributes['mitzo.usage.status']).toBe('observed');
  expect(turnTriggerKind).toHaveBeenCalledWith('usage-turn');
  expect(span.attributes['gen_ai.usage.input_tokens']).toBe(40);
  expect(span.attributes['gen_ai.usage.output_tokens']).toBe(12);
  callbacks.onNotification(
    'thread/tokenUsage/updated',
    usage({ inputTokens: 60, cachedInputTokens: 10, outputTokens: 20, totalTokens: 80 }, 210),
  );
  // The span carries the running turn sum; the log line stays per response.
  expect(span.attributes['gen_ai.usage.input_tokens']).toBe(100);
  expect(span.attributes['gen_ai.usage.output_tokens']).toBe(32);
  expect(span.attributes['gen_ai.usage.cache_read_tokens']).toBe(25);
  // A reconnect replay of the same cumulative total is never counted twice.
  span.setAttribute.mockClear();
  callbacks.onNotification(
    'thread/tokenUsage/updated',
    usage({ inputTokens: 60, cachedInputTokens: 10, outputTokens: 20, totalTokens: 80 }, 210),
  );
  expect(span.setAttribute).not.toHaveBeenCalled();
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(span.end).toHaveBeenCalledOnce();
  expect(span.attributes['mitzo.usage.status']).toBe('observed');
  // A late update after the span ended stays a log-only observation, and it
  // cannot be attributed to a command: no trigger classification happens.
  const classifiedCalls = turnTriggerKind.mock.calls.length;
  span.setAttribute.mockClear();
  callbacks.onNotification(
    'thread/tokenUsage/updated',
    usage({ inputTokens: 5, cachedInputTokens: 0, outputTokens: 1, totalTokens: 6 }, 216),
  );
  expect(span.end).toHaveBeenCalledOnce();
  expect(span.setAttribute).not.toHaveBeenCalled();
  expect(turnTriggerKind).toHaveBeenCalledTimes(classifiedCalls);
  c.close();
  expect(span.end).toHaveBeenCalledOnce();
});

it('records absent usage on a codex turn without any provider update', async () => {
  const attributes: Record<string, unknown> = {};
  const span = {
    attributes,
    setAttribute: vi.fn((k: string, v: unknown) => {
      attributes[k] = v;
    }),
    setStatus: vi.fn(),
    end: vi.fn(),
    spanContext: () => ({
      traceId: '12345678901234567890123456789012',
      spanId: '1234567890123456',
      traceFlags: 1,
    }),
  };
  const original = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, ctx) =>
    name === 'codex.turn' ? (span as unknown as Span) : original(name, options, ctx),
  );
  const { c, callbacks, conversationOptions } = await setup();
  const turnTriggerKind = vi.fn(() => 'user_message' as const);
  conversationOptions.turnTriggerKind = turnTriggerKind;
  await c.send({ id: 'absent-turn', prompt: 'private prompt' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(span.end).toHaveBeenCalledOnce();
  expect(span.attributes['mitzo.usage.status']).toBe('absent');
  expect(span.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
  expect(turnTriggerKind).toHaveBeenCalledWith('absent-turn');
  c.close();
  expect(span.end).toHaveBeenCalledOnce();
});

it('records no usage line when dispatch failed before reaching the provider', async () => {
  const attributes: Record<string, unknown> = {};
  const span = {
    attributes,
    setAttribute: vi.fn((k: string, v: unknown) => {
      attributes[k] = v;
    }),
    setStatus: vi.fn(),
    end: vi.fn(),
    spanContext: () => ({
      traceId: '12345678901234567890123456789012',
      spanId: '1234567890123456',
      traceFlags: 1,
    }),
  };
  const original = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, ctx) =>
    name === 'codex.turn' ? (span as unknown as Span) : original(name, options, ctx),
  );
  const { c, rpc, callbacks } = await setup();
  const request = rpc.request.getMockImplementation()!;
  rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/start') throw new Error('lost native ACK');
    return request(method, params);
  });
  await expect(c.send({ id: 'dispatch-failed', prompt: 'private prompt' })).rejects.toThrow(
    'lost native ACK',
  );
  expect(span.end).toHaveBeenCalledOnce();
  expect(span.attributes['mitzo.failure.category']).toBe('dispatch');
  // Dispatch never reached the provider: no usage, so no absent line either.
  expect(span.attributes['mitzo.usage.status']).toBeUndefined();
  // The late observation stays log-only; the ended dispatch span is untouched.
  span.setAttribute.mockClear();
  callbacks.onNotification('thread/tokenUsage/updated', {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    tokenUsage: {
      total: {
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 2,
        reasoningOutputTokens: 0,
        totalTokens: 12,
      },
      last: {
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 2,
        reasoningOutputTokens: 0,
        totalTokens: 12,
      },
    },
  });
  expect(span.setAttribute).not.toHaveBeenCalled();
  c.close();
  expect(span.end).toHaveBeenCalledOnce();
});

it('labels codex usage lines with the model the turn actually ran with', async () => {
  const attributes: Record<string, unknown> = {};
  const span = {
    attributes,
    setAttribute: vi.fn((k: string, v: unknown) => {
      attributes[k] = v;
    }),
    setStatus: vi.fn(),
    end: vi.fn(),
    spanContext: () => ({
      traceId: '12345678901234567890123456789012',
      spanId: '1234567890123456',
      traceFlags: 1,
    }),
  };
  const original = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, ctx) =>
    name === 'codex.turn' ? (span as unknown as Span) : original(name, options, ctx),
  );
  const { c, callbacks } = await setup();
  const record = turnUsageTelemetry.recordTurnUsage;
  const metas: Record<string, unknown>[] = [];
  const spy = vi
    .spyOn(turnUsageTelemetry, 'recordTurnUsage')
    .mockImplementation((...args: Parameters<typeof record>) => {
      metas.push(args[2] as Record<string, unknown>);
      return record(...args);
    });
  try {
    await c.send({ id: 'override-turn', prompt: 'private prompt', model: 'other-model' });
    callbacks.onNotification('thread/tokenUsage/updated', {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      tokenUsage: {
        total: {
          inputTokens: 10,
          cachedInputTokens: 0,
          outputTokens: 2,
          reasoningOutputTokens: 0,
          totalTokens: 12,
        },
        last: {
          inputTokens: 10,
          cachedInputTokens: 0,
          outputTokens: 2,
          reasoningOutputTokens: 0,
          totalTokens: 12,
        },
      },
    });
    // The usage line names the command's override, not the binding model.
    expect(metas[0]).toMatchObject({ runtime: 'codex', model: 'other-model' });
    expect(metas[0]).not.toMatchObject({ model: 'test-model' });
    callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status: 'completed' },
    });
    // Without any provider update, the absent line keeps the same override,
    // which persists to the next command without restating it.
    await c.send({ id: 'override-absent', prompt: 'private prompt' });
    callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-2', status: 'completed' },
    });
    expect(metas.at(-1)).toMatchObject({ runtime: 'codex', model: 'other-model' });
  } finally {
    spy.mockRestore();
  }
  c.close();
  expect(span.end).toHaveBeenCalledTimes(2);
});

it('records native child-thread usage as a late observation without touching the turn span', async () => {
  const attributes: Record<string, unknown> = {};
  const span = {
    attributes,
    setAttribute: vi.fn((k: string, v: unknown) => {
      attributes[k] = v;
    }),
    setStatus: vi.fn(),
    end: vi.fn(),
    spanContext: () => ({
      traceId: '12345678901234567890123456789012',
      spanId: '1234567890123456',
      traceFlags: 1,
    }),
  };
  const original = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, ctx) =>
    name === 'codex.turn' ? (span as unknown as Span) : original(name, options, ctx),
  );
  const { c, callbacks } = await setup();
  const record = turnUsageTelemetry.recordTurnUsage;
  const metas: Record<string, unknown>[] = [];
  const spy = vi
    .spyOn(turnUsageTelemetry, 'recordTurnUsage')
    .mockImplementation((...args: Parameters<typeof record>) => {
      metas.push(args[2] as Record<string, unknown>);
      return record(...args);
    });
  try {
    await c.send({ id: 'child-usage-turn', prompt: 'private prompt' });
    span.setAttribute.mockClear();
    callbacks.onNotification('thread/tokenUsage/updated', {
      threadId: 'child-thread',
      turnId: 'child-turn',
      tokenUsage: {
        total: {
          inputTokens: 10,
          cachedInputTokens: 0,
          outputTokens: 2,
          reasoningOutputTokens: 0,
          totalTokens: 12,
        },
        last: {
          inputTokens: 10,
          cachedInputTokens: 0,
          outputTokens: 2,
          reasoningOutputTokens: 0,
          totalTokens: 12,
        },
      },
    });
    // Child-thread usage is accounting evidence: late, marked, and never
    // attributed to a command or merged into this turn's span counts.
    expect(metas.at(-1)).toMatchObject({
      runtime: 'codex',
      late: true,
      nativeChildThread: true,
      turnId: 'child-turn',
    });
    expect(metas.at(-1)).not.toHaveProperty('commandId');
    expect(span.setAttribute).not.toHaveBeenCalled();
    expect(span.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
    // The child thread keeps its own dedupe key: this turn's responses are
    // unaffected by the child's high-water mark.
    callbacks.onNotification('thread/tokenUsage/updated', {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      tokenUsage: {
        total: {
          inputTokens: 5,
          cachedInputTokens: 0,
          outputTokens: 1,
          reasoningOutputTokens: 0,
          totalTokens: 6,
        },
        last: {
          inputTokens: 5,
          cachedInputTokens: 0,
          outputTokens: 1,
          reasoningOutputTokens: 0,
          totalTokens: 6,
        },
      },
    });
    expect(span.attributes['gen_ai.usage.input_tokens']).toBe(5);
  } finally {
    spy.mockRestore();
  }
  c.close();
  expect(span.end).toHaveBeenCalledOnce();
});

it('ends dispatch, acknowledgment and first-output spans and labels the selected route', async () => {
  const spans = new Map<
    string,
    {
      setAttribute: ReturnType<typeof vi.fn>;
      setStatus: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    }
  >();
  vi.spyOn(tracer, 'startSpan').mockImplementation((name) => {
    const span = {
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      end: vi.fn(),
      spanContext: () => ({
        traceId: '12345678901234567890123456789012',
        spanId: '1234567890123456',
        traceFlags: 1,
      }),
    };
    spans.set(name, span);
    return span as unknown as Span;
  });
  const f = await setup();
  f.conversationOptions.route = 'openai-api';
  await f.c.send({ id: 'finite-spans', prompt: 'private prompt' });
  expect(spans.get('codex.turn')?.setAttribute).toHaveBeenCalledWith('mitzo.route', 'openai-api');
  expect(spans.get('codex.turn.dispatch')?.end).toHaveBeenCalledOnce();
  expect(spans.get('codex.turn.acknowledgment')?.end).toHaveBeenCalledOnce();
  expect(spans.get('codex.turn.first_output')?.end).not.toHaveBeenCalled();
  f.callbacks.onNotification('item/agentMessage/delta', {
    threadId: 'provider-thread',
    turnId: 'stale-turn',
    itemId: 'old',
    delta: 'stale',
  });
  expect(spans.get('codex.turn.first_output')?.end).not.toHaveBeenCalled();
  f.callbacks.onNotification('item/agentMessage/delta', {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    itemId: 'output',
    delta: 'hello',
  });
  expect(spans.get('codex.turn.first_output')?.end).toHaveBeenCalledOnce();
  f.c.close();
  expect(spans.get('codex.turn.first_output')?.end).toHaveBeenCalledOnce();
  expect(
    JSON.stringify([...spans.values()].map((span) => span.setAttribute.mock.calls)),
  ).not.toContain('private prompt');
});

it('distinguishes tool activity, reasoning and assistant text without closing completion early', async () => {
  const spans = new Map<
    string,
    {
      setAttribute: ReturnType<typeof vi.fn>;
      setStatus: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    }
  >();
  const original = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, ctx) => {
    const span = original(name, options, ctx);
    const tracked = { setAttribute: vi.fn(), setStatus: vi.fn(), end: vi.fn() };
    spans.set(name, tracked);
    return { ...tracked, spanContext: () => span.spanContext() } as unknown as Span;
  });
  const f = await setup();
  await f.c.send({ id: 'session-prompt:timing', prompt: 'private prompt' });
  expect(spans.has('codex.turn.first_activity')).toBe(true);
  expect(spans.has('codex.turn.first_text')).toBe(true);
  f.callbacks.onNotification('item/started', {
    threadId: 'provider-thread',
    turnId: 'stale-turn',
    item: { id: 'old', type: 'commandExecution', command: 'pwd' },
  });
  expect(spans.get('codex.turn.first_activity')!.end).not.toHaveBeenCalled();
  f.callbacks.onNotification('item/started', {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    item: { id: 'cmd', type: 'commandExecution', command: 'pwd' },
  });
  expect(spans.get('codex.turn.first_activity')!.end).toHaveBeenCalledOnce();
  expect(spans.get('codex.turn.first_text')!.end).not.toHaveBeenCalled();
  f.callbacks.onNotification('item/reasoning/textDelta', {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    itemId: 'reason',
    delta: 'private reasoning',
  });
  expect(spans.get('codex.turn.first_output')!.end).toHaveBeenCalledOnce();
  expect(spans.get('codex.turn.first_text')!.end).not.toHaveBeenCalled();
  f.callbacks.onNotification('item/agentMessage/delta', {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    itemId: 'answer',
    delta: 'hello',
  });
  expect(spans.get('codex.turn.first_text')!.end).toHaveBeenCalledOnce();
  expect(spans.get('codex.turn')!.end).not.toHaveBeenCalled();
  f.c.close();
  expect(spans.get('codex.turn.first_activity')!.end).toHaveBeenCalledOnce();
  expect(spans.get('codex.turn.first_text')!.end).toHaveBeenCalledOnce();
  expect(JSON.stringify([...spans.values()].map((s) => s.setAttribute.mock.calls))).not.toContain(
    'private',
  );
});

it('records queue gates without changing FIFO dispatch', async () => {
  const reasons: string[] = [];
  const original = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, ctx) => {
    const span = original(name, options, ctx);
    if (name !== 'codex.command.queue_wait') return span;
    return {
      ...span,
      addEvent: vi.fn(),
      setAttribute: (key: string, value: string) => {
        if (key === 'mitzo.queue.reason') reasons.push(value);
        return span;
      },
      end: vi.fn(),
    } as unknown as Span;
  });
  const f = await setup();
  f.conversationOptions.canStartCommand = () => false;
  f.c.enqueue({ id: 'queued-gates', prompt: 'hello' });
  await f.c.startQueued();
  expect(reasons).toContain('deployment');
  f.conversationOptions.canStartCommand = () => true;
  f.conversationOptions.canClaimCommand = () => false;
  await f.c.startQueued();
  expect(reasons).toContain('admission');
  f.conversationOptions.canClaimCommand = () => true;
  await f.c.startQueued();
  f.c.enqueue({ id: 'second-gates', prompt: 'next' });
  expect(reasons).toContain('active_turn');
  expect(f.rpc.request.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1);
  f.c.close();
});

it('records matching first output before the turn/start acknowledgment', async () => {
  const firstOutput = { setAttribute: vi.fn(), end: vi.fn() };
  const original = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, ctx) =>
    name === 'codex.turn.first_output'
      ? (firstOutput as unknown as Span)
      : original(name, options, ctx),
  );
  const f = await setup();
  const request = f.rpc.request.getMockImplementation()!;
  let release!: () => void;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/start') {
      f.callbacks.onNotification('turn/started', {
        threadId: 'provider-thread',
        turn: { id: 'turn-1' },
      });
      f.callbacks.onNotification('item/agentMessage/delta', {
        threadId: 'provider-thread',
        turnId: 'turn-1',
        itemId: 'output',
        delta: 'early',
      });
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return request(method, params);
  });
  const send = f.c.send({ id: 'early-output', prompt: 'continue' });
  await vi.waitFor(() => expect(firstOutput.end).toHaveBeenCalledOnce());
  expect(firstOutput.setAttribute).toHaveBeenCalledWith('mitzo.first_output.result', 'output');
  release();
  await send;
  expect(firstOutput.end).toHaveBeenCalledOnce();
});

it('parents a queued FIFO turn to its own send context after the previous turn completes', async () => {
  const contexts = new AsyncLocalStorage<Context>();
  vi.spyOn(context, 'active').mockImplementation(() => contexts.getStore() ?? ROOT_CONTEXT);
  vi.spyOn(context, 'with').mockImplementation((ctx, fn, thisArg, ...args) =>
    contexts.run(ctx, () => fn.call(thisArg, ...args)),
  );
  const original = tracer.startSpan.bind(tracer);
  const start = vi
    .spyOn(tracer, 'startSpan')
    .mockImplementation((name, options, ctx) => original(name, options, ctx));
  const key = createContextKey('test-command');
  const first = ROOT_CONTEXT.setValue(key, 'first');
  const second = ROOT_CONTEXT.setValue(key, 'second');
  const f = await setup();
  await context.with(first, () => f.c.send({ id: 'trace-first', prompt: 'first' }));
  await context.with(second, () => f.c.send({ id: 'trace-second', prompt: 'second' }));
  f.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() =>
    expect(start.mock.calls.filter(([name]) => name === 'codex.turn')).toHaveLength(2),
  );
  expect(
    start.mock.calls
      .filter(([name]) => name === 'codex.turn')
      .map(([, , ctx]) => ctx?.getValue(key)),
  ).toEqual(['first', 'second']);
  f.c.close();
  contexts.disable();
});

it('distinguishes a terminal turn before any first output', async () => {
  const spans = new Map<
    string,
    {
      setAttribute: ReturnType<typeof vi.fn>;
      setStatus: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    }
  >();
  vi.spyOn(tracer, 'startSpan').mockImplementation((name) => {
    const span = {
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      end: vi.fn(),
      spanContext: () => ({
        traceId: '12345678901234567890123456789012',
        spanId: '1234567890123456',
        traceFlags: 1,
      }),
    };
    spans.set(name, span);
    return span as unknown as Span;
  });
  const f = await setup();
  await f.c.send({ id: 'silent-turn', prompt: 'private prompt' });
  f.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(spans.get('codex.turn.first_output')?.setAttribute).toHaveBeenCalledWith(
    'mitzo.first_output.result',
    'terminal_before_output',
  );
  expect(spans.get('codex.turn.first_output')?.end).toHaveBeenCalledOnce();
});

it.each(['transport', 'close'] as const)('ends a subscription span on %s loss', async (loss) => {
  const span = {
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    end: vi.fn(),
    spanContext: () => ({
      traceId: '12345678901234567890123456789012',
      spanId: '1234567890123456',
      traceFlags: 1,
    }),
  };
  const original = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, ctx) =>
    name === 'codex.turn' ? (span as unknown as Span) : original(name, options, ctx),
  );
  const { c, callbacks } = await setup();
  await c.send({ id: 'traced', prompt: 'hello' });
  if (loss === 'transport') callbacks.onClose(new Error('private transport detail'));
  else c.close();
  expect(span.end).toHaveBeenCalledOnce();
  expect(span.setAttribute).toHaveBeenCalledWith('mitzo.failure.category', loss);
});

it('reports a provider-accepted turn only after the exact turn/start response', async () => {
  const onProviderAccepted = vi.fn();
  const { c, requests } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    onProviderAccepted,
  );
  await c.send({ id: 'symposium-attempt', prompt: 'Approved seat excerpt only.' });
  expect(requests.some(({ method }) => method === 'turn/start')).toBe(true);
  expect(onProviderAccepted).toHaveBeenCalledOnce();
  expect(onProviderAccepted).toHaveBeenCalledWith('symposium-attempt', 'provider-thread', 'turn-1');
  c.close();
});
async function setup(
  existingStore?: CodexConversationStore,
  displayToolCall?: CodexConversationOptions['displayToolCall'],
  beforeComplete?: (signal: AbortSignal) => Promise<void>,
  completionHookTimeoutMs?: number,
  verifyBinding?: () => Promise<AccountBinding>,
  beforeReconnect?: () => Promise<void>,
  onActivity?: () => boolean,
  prepareTurn?: (
    turn: { providerPrompt: string; userIntent?: string; turnId: string },
    signal: AbortSignal,
  ) => Promise<string | void>,
  onProviderDispatch?: (commandId: string) => void,
  onProviderComplete?: (commandId: string, status: 'completed' | 'interrupted' | 'failed') => void,
  onProviderAccepted?: (commandId: string, threadId: string, turnId: string) => void,
  onProviderTerminal?: (
    commandId: string,
    turnId: string,
    status: 'completed' | 'interrupted' | 'failed',
  ) => void,
  onProviderTerminalConflict?: (
    commandId: string,
    threadId: string,
    turnId: string,
    status: 'completed' | 'interrupted' | 'failed',
  ) => void,
  prepareSystemPrompt?: (signal: AbortSignal) => Promise<string | undefined>,
  onApplicationContextAccepted?: (
    commandId: string,
    threadId: string,
    turnId: string,
    context: string,
  ) => void,
  beforeRuntimeAdmission?: (close: () => Promise<void>) => Promise<boolean>,
  reconnectGuard?: (work: () => Promise<void>) => Promise<void>,
  deferToolSurfaceReplacement = false,
  onThreadChanged?: (threadId: string) => void | Promise<void>,
  nativeTool?: {
    ownerKind: 'symposium';
    onToolResultDurable?: (
      name: string,
      input: Record<string, unknown>,
      result: { content: string; isError: boolean },
      context: { turnId: string; callId: string },
    ) => void;
  },
  enableCapacityRecovery = false,
  runtimeConfig?: Record<string, unknown>,
  inheritedConfig: Record<string, unknown> = {},
  savedHistory?: EventStore,
  recordProviderRequest?: (method: string) => void,
  prepareAgentContext?: (signal: AbortSignal) => Promise<void>,
  disableProjectDocuments = false,
  shouldContinueAfterToolResult?: CodexConversationOptions['shouldContinueAfterToolResult'],
  canClaimCommand?: CodexConversationOptions['canClaimCommand'],
  transportClosure?: CodexConversationOptions['transportClosure'],
  hostPolicy?: {
    disableWebSearch: boolean;
    workspaceId?: string;
    approvedSearchOnCurrentTransport?: boolean;
  },
  initialProviderThread = 'provider-thread',
  lifecycleWrapper?: (
    owner: CodexLifecycleTransport,
    client: ReturnType<CodexConversationOptions['createClient']>,
  ) => CodexLifecycleTransport,
) {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-codex-'));
  const store = existingStore ?? new CodexConversationStore(join(dir, 'private.db'));
  let callbacks!: CodexLifecycleTransport;
  let turn = 0;
  let threadStarts = 0;
  let threadGeneration = 0;
  let providerThread = initialProviderThread;
  const providerTurns = new Map<string, string>();
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const events: Record<string, unknown>[] = [];
  const onClosed = vi.fn();
  const onError = vi.fn();
  const onTransportClosed = vi.fn();
  const requestUserInput = vi.fn<NonNullable<CodexConversationOptions['requestUserInput']>>(
    async (_params: Record<string, unknown>, _signal: AbortSignal) => ({
      answers: { q1: { answers: ['Work'] } },
    }),
  );
  const execute = vi.fn<CodexConversationOptions['executeTool']>(
    async (_name: string, _input: Record<string, unknown>, _signal: AbortSignal) => ({
      content: 'ok',
      isError: false,
    }),
  );
  const rpc = {
    initialize: vi.fn(async () => {}),
    close: vi.fn(),
    request: vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      recordProviderRequest?.(method);
      requests.push({ method, params });
      if (method === 'config/read') return { config: inheritedConfig };
      if (method === 'account/read')
        return { account: { type: 'chatgpt', email: 'test@example.com', planType: 'test' } };
      if (method === 'thread/turns/list')
        return {
          data: [...providerTurns].reverse().map(([id, status]) => ({ id, status, items: [] })),
          nextCursor: null,
        };
      if (method === 'thread/fork') {
        providerThread = `provider-thread-fork-${++threadGeneration}`;
        return { thread: { id: providerThread }, model: 'test-model', modelProvider: 'openai' };
      }
      if (method === 'thread/start') {
        if (threadStarts++) providerThread = `provider-thread-reset-${++threadGeneration}`;
        return { thread: { id: providerThread }, model: 'test-model', modelProvider: 'openai' };
      }
      if (method === 'thread/resume')
        return { thread: { id: providerThread }, model: 'test-model', modelProvider: 'openai' };
      if (method === 'turn/start') {
        const id = `turn-${++turn}`;
        callbacks.onNotification('turn/started', { threadId: providerThread, turn: { id } });
        return { turn: { id } };
      }
      if (method === 'turn/interrupt') {
        callbacks.onNotification('turn/completed', {
          threadId: providerThread,
          turn: { id: `turn-${turn}`, status: 'interrupted' },
        });
        return {};
      }
      return {};
    }),
  };
  const conversationOptions: CodexConversationOptions = {
    assertRecoveryCurrent: () => {},
    assertSteeringCurrent: () => {},
    ownerKind: nativeTool?.ownerKind,
    conversationId: 'app',
    cwd: '/workspace',
    profile: {
      accountId: 'personal',
      accountLabel: 'ChatGPT',
      credentialRef: '/login',
      email: 'test@example.com',
      planType: 'test',
      model: 'test-model',
      workspaceId: hostPolicy?.workspaceId,
    },
    store,
    getMode: () => 'agent',
    webSearchDeploymentRevision: hostPolicy?.approvedSearchOnCurrentTransport
      ? undefined
      : 'test-deployment-1',
    approvedSearchOnCurrentTransport: hostPolicy?.approvedSearchOnCurrentTransport,
    systemPrompt: 'context',
    displayToolCall,
    beforeComplete,
    completionHookTimeoutMs,
    beforeReconnect,
    prepareTurn,
    prepareSystemPrompt,
    prepareAgentContext,
    disableProjectDocuments,
    shouldContinueAfterToolResult,
    canClaimCommand,
    transportClosure,
    onApplicationContextAccepted,
    beforeRuntimeAdmission,
    reconnectGuard,
    deferToolSurfaceReplacement,
    enableCapacityRecovery,
    runtimeConfig,
    disableWebSearch: hostPolicy?.disableWebSearch,
    onThreadChanged,
    onProviderDispatch,
    onProviderComplete,
    onProviderAccepted,
    onProviderTerminal,
    onProviderTerminalConflict,
    loadSourceSnapshots: savedHistory ? () => codexRolloverSources(savedHistory, 'app') : undefined,
    loadConversationHistory: () =>
      savedHistory
        ? codexRolloverHistory(savedHistory, 'app')
        : [
            { role: 'user', text: 'Keep the existing workstream.' },
            { role: 'assistant', text: 'The workstream is active.' },
          ],
    onActivity,
    verifyBinding,
    tools: [{ name: 'Read', description: 'Read', input_schema: { type: 'object' } }],
    createClient: (cb) => {
      callbacks = {
        ...cb,
        onNotification: (method, params) => {
          if (method === 'turn/completed') {
            const completed = params.turn as { id?: unknown; status?: unknown } | undefined;
            if (typeof completed?.id === 'string' && typeof completed.status === 'string')
              providerTurns.set(completed.id, completed.status);
          }
          cb.onNotification(method, params);
        },
      };
      if (lifecycleWrapper) callbacks = lifecycleWrapper(callbacks, rpc);
      return rpc;
    },
    emit: (e) => events.push(e),
    onClosed,
    onError,
    onTransportClosed,
    validateModel: (model: string) => {
      // gpt-5 is the image-capable fixture model; unknown ids resolve text-only.
      if (!['test-model', 'other-model', 'gpt-5'].includes(model))
        throw new Error('Model unavailable');
    },
    executeTool: execute,
    onToolResultDurable: nativeTool?.onToolResultDurable,
    requestUserInput,
  };
  const c = new CodexConversation(conversationOptions);
  cleanup.push(() => {
    c.close();
    if (!existingStore) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await c.initialize();
  return {
    c,
    store,
    storePath: existingStore ? undefined : join(dir, 'private.db'),
    callbacks: {
      onNotification: (method: string, params: Record<string, unknown>) =>
        callbacks.onNotification(method, params),
      onRequest: (...args: Parameters<CodexLifecycleTransport['onRequest']>) =>
        callbacks.onRequest(...args),
      onClose: (error: Error) => callbacks.onClose(error),
    },
    getCallbacks: () => callbacks,
    rpc,
    requests,
    events,
    execute,
    onClosed,
    onError,
    onTransportClosed,
    requestUserInput,
    getBinding: () => (c as unknown as { binding: AccountBinding }).binding,
    getProviderThread: () => providerThread,
    conversationOptions,
  };
}

it('resumes a large retained conversation without hydrating history or replaying completed commands', async () => {
  const f = await setup();
  await f.c.send({ id: 'completed-command', prompt: 'Original task' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(f.c.queue()[0].status).toBe('completed'));
  f.c.close();
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    // The pinned native runtime returns the entire retained tool history unless
    // excluded. A single completed turn can exceed the transport's frame bound.
    if (method === 'thread/resume' && params.excludeTurns !== true)
      throw new Error('Full-history resume exceeds the bounded transport');
    return request(method, params);
  });
  const resumed = new CodexConversation(f.conversationOptions);
  try {
    await resumed.initialize();
    expect(f.store.read('app', f.getBinding()).threadId).toBe(f.getProviderThread());
    expect(resumed.queue().map(({ id, status }) => ({ id, status }))).toEqual([
      { id: 'completed-command', status: 'completed' },
    ]);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    await resumed.send({ id: 'follow-up', prompt: 'Continue the same task' });
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(2);
    expect(f.requests.at(-1)?.params.threadId).toBe(f.getProviderThread());
  } finally {
    resumed.close();
  }
});

it('uses metadata-only resume for idle reconnect and web-search policy changes', async () => {
  const f = await setup();
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/resume' && params.excludeTurns !== true)
      throw new Error('Full-history resume exceeds the bounded transport');
    return request(method, params);
  });
  await f.c.setWebSearchGrant(0, 'denied');
  f.callbacks.onClose(new Error('Idle transport lost'));
  await f.c.send({ id: 'after-idle-loss', prompt: 'Continue' });
  const resumes = f.requests.filter(({ method }) => method === 'thread/resume');
  expect(resumes).toHaveLength(2);
  expect(resumes.every(({ params }) => params.excludeTurns === true)).toBe(true);
});

it('retains framing diagnostics without making an accepted turn eligible for replay', async () => {
  const f = await setup();
  await f.c.send({ id: 'accepted', prompt: 'Perform the authorized task' });
  f.callbacks.onClose(
    new CodexTransportError('protocol', {
      reason: 'frame_too_large',
      frameBytes: 4_194_305,
      limitBytes: 4_194_304,
    }),
  );
  expect(f.onTransportClosed).toHaveBeenCalledWith(
    expect.objectContaining({
      activeTurn: true,
      reason: 'protocol',
      failure: {
        transportErrorCategory: 'protocol',
        transportFailureReason: 'frame_too_large',
        transportFrameBytes: 4_194_305,
        transportFrameLimitBytes: 4_194_304,
      },
    }),
  );
  expect(f.c.queue()).toContainEqual(
    expect.objectContaining({ id: 'accepted', status: 'interrupted' }),
  );
  await expect(f.c.retryLatestFailed()).resolves.toBe('not_found');
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
});

it('refreshes unchanged tools for committed provider context only at the acknowledged replacement boundary', async () => {
  const f = await setup();
  await f.c.send({ id: 'before-role', prompt: 'Discuss the feature' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(f.c.queue()[0].status).toBe('completed'));
  const before = f.store.read('app', f.getBinding());
  f.c.close();
  const options: CodexConversationOptions = {
    ...f.conversationOptions,
    storedBinding: f.getBinding(),
    deferToolSurfaceReplacement: true,
    providerContextRevision: 'a'.repeat(64),
  };
  const next = new CodexConversation(options);
  cleanup.push(() => next.close());
  options.deferToolSurfaceReplacement = false;
  options.providerThreadLifecycle = 'attempt';
  await next.initialize();
  // Constructing the next authorized owner starts no model turn and cannot
  // pretend that the old provider thread already carries the new role context.
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(f.requests.filter(({ method }) => method === 'thread/start')).toHaveLength(2);
  expect(f.store.read('app', f.getBinding())).toMatchObject({
    threadId: before.threadId,
    toolSurfaceRevision: before.toolSurfaceRevision,
  });
  const replacement = f.getProviderThread();
  expect(replacement).not.toBe(before.threadId);
  // Caller mutation cannot change a constructed owner's selected context.
  options.providerContextRevision = 'b'.repeat(64);
  await next.send({ id: 'after-role', prompt: 'Delegate the selected slice' });
  const accepted = f.store.read('app', f.getBinding());
  expect(accepted).toMatchObject({
    threadId: replacement,
    threadGeneration: before.threadGeneration + 1,
  });
  expect(accepted.toolSurfaceRevision).not.toBe(before.toolSurfaceRevision);
  expect(f.requests.at(-1)?.params.additionalContext).toMatchObject({
    'mitzo.tool-surface-rollover': {
      kind: 'untrusted',
      value: expect.stringContaining('Keep the existing workstream.'),
    },
  });
  f.callbacks.onNotification('turn/completed', {
    threadId: replacement,
    turn: { id: 'turn-2', status: 'completed' },
  });
  await vi.waitFor(() => expect(next.queue().at(-1)?.status).toBe('completed'));
  next.close();
  const restarted = new CodexConversation({
    ...options,
    providerContextRevision: 'a'.repeat(64),
    deferToolSurfaceReplacement: true,
    providerThreadLifecycle: undefined,
  });
  cleanup.push(() => restarted.close());
  await restarted.initialize();
  expect(f.requests.filter(({ method }) => method === 'thread/start')).toHaveLength(2);
  expect(f.store.read('app', f.getBinding()).toolSurfaceRevision).toBe(
    accepted.toolSurfaceRevision,
  );
});

it('preserves context-refresh dispatch uncertainty across owner reconstruction without another thread or turn', async () => {
  const f = await setup();
  const before = f.store.read('app', f.getBinding());
  f.c.close();
  const options = {
    ...f.conversationOptions,
    storedBinding: f.getBinding(),
    deferToolSurfaceReplacement: true,
    providerContextRevision: 'a'.repeat(64),
  };
  const next = new CodexConversation(options);
  cleanup.push(() => next.close());
  await next.initialize();
  const rpc = f.rpc.request.getMockImplementation()!;
  const lost = new CodexTransportError('connection', { reason: 'stream_error' });
  f.rpc.request.mockImplementation((method, params) => {
    if (method === 'turn/start') throw lost;
    return rpc(method, params);
  });
  await expect(
    next.send({ id: 'refresh-uncertain', prompt: 'Use the committed role' }),
  ).rejects.toBe(lost);
  expect(f.store.read('app', f.getBinding())).toMatchObject({
    threadId: before.threadId,
    toolSurfaceRevision: before.toolSurfaceRevision,
  });
  expect(() => f.store.assertNoPendingThreadDispatch('app', f.getBinding())).toThrow();
  next.close();
  const starts = f.rpc.request.mock.calls.filter(([method]) =>
    ['thread/start', 'turn/start'].includes(method),
  ).length;
  const restarted = new CodexConversation(options);
  cleanup.push(() => restarted.close());
  await expect(restarted.initialize()).rejects.toThrow();
  expect(
    f.rpc.request.mock.calls.filter(([method]) => ['thread/start', 'turn/start'].includes(method)),
  ).toHaveLength(starts);
  expect(
    f.store.commands('app', f.getBinding()).filter((command) => command.id === 'refresh-uncertain'),
  ).toHaveLength(1);
});

it.each(['', 'not-a-context-revision', 'A'.repeat(64)])(
  'rejects malformed host context revision before constructing transport: %s',
  async (providerContextRevision) => {
    const f = await setup();
    const createClient = vi.fn(f.conversationOptions.createClient);
    expect(
      () =>
        new CodexConversation({ ...f.conversationOptions, createClient, providerContextRevision }),
    ).toThrow();
    expect(createClient).not.toHaveBeenCalled();
  },
);

it.each(['immediate', 'attempt'] as const)(
  'refuses context refresh with %s thread ownership before transport construction',
  async (mode) => {
    const f = await setup();
    const createClient = vi.fn(f.conversationOptions.createClient);
    expect(
      () =>
        new CodexConversation({
          ...f.conversationOptions,
          createClient,
          providerContextRevision: 'a'.repeat(64),
          deferToolSurfaceReplacement: mode !== 'immediate',
          ...(mode === 'attempt' ? { providerThreadLifecycle: 'attempt' as const } : {}),
        }),
    ).toThrow('Committed provider context requires deferred durable thread ownership');
    expect(createClient).not.toHaveBeenCalled();
  },
);

it('preserves prior conversation text once when refreshing a stale tool surface', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-codex-stale-tools-'));
  const store = new CodexConversationStore(join(dir, 'private.db'));
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'legacy-provider-thread');
  store.setWebSearchGrant('app', binding, 0, 'denied', 123);

  const first = await setup(store, undefined, undefined, undefined, async () => binding);

  expect(first.requests.filter(({ method }) => method === 'thread/resume')).toHaveLength(0);
  expect(first.requests.filter(({ method }) => method === 'thread/start')).toHaveLength(1);
  expect(first.requests.find(({ method }) => method === 'thread/start')?.params).toMatchObject({
    dynamicTools: [expect.objectContaining({ name: 'Read' })],
    config: { web_search: 'disabled' },
  });
  expect(store.read('app', binding)).toMatchObject({
    threadId: 'provider-thread',
    threadGeneration: 1,
    toolSurfaceRevision: expect.any(String),
    rolloverContext: expect.stringContaining('Keep the existing workstream.'),
  });

  // The handoff is durable across a server restart before the next user turn.
  first.c.close();
  const resumed = await setup(store, undefined, undefined, undefined, async () => binding);
  await resumed.c.send({ id: 'after-rollover', prompt: 'Continue.' });
  const firstTurn = resumed.requests.find(({ method }) => method === 'turn/start');
  expect(firstTurn?.params.additionalContext).toEqual({
    'mitzo.tool-surface-rollover': {
      kind: 'untrusted',
      value: expect.stringContaining('The workstream is active.'),
    },
  });
  expect(
    first.requests.some(
      ({ method, params }) => method === 'thread/turns/list' && params.itemsView === 'full',
    ),
  ).toBe(false);
  expect(store.read('app', binding).rolloverContext).toContain('Keep the existing workstream.');

  resumed.callbacks.onNotification('turn/completed', {
    threadId: resumed.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(store.read('app', binding).rolloverContext).toBeNull();
  await resumed.c.send({ id: 'second-after-rollover', prompt: 'Again.' });
  const turns = resumed.requests.filter(({ method }) => method === 'turn/start');
  expect(turns).toHaveLength(2);
  expect(turns[1].params).not.toHaveProperty('additionalContext');
});

it.each([false, true])(
  'replays the exact saved briefing into a replacement provider thread after a cold restart (current source: %s)',
  async (currentSource) => {
    const dir = mkdtempSync(join(tmpdir(), 'mitzo-codex-saved-source-'));
    const sourcePath = join(dir, 'events.db');
    let history = new EventStore(sourcePath);
    const content =
      '\uFEFF# Saved morning briefing\n' +
      'Calendar and meeting source detail.\n'.repeat(5000) +
      'Exact final source line.';
    const source = {
      kind: 'briefing' as const,
      date: '2026-10-09',
      revision: createHash('sha256').update(content).digest('hex'),
      content,
    };
    history.upsertSession({ sessionId: 'app', initialPrompt: 'Explain this briefing.' });
    history.append('app', 'user_message', {
      messageId: 'u0',
      text: 'Explain this briefing.',
      sourceSnapshots: [source],
    });
    history.append('app', 'block_delta', {
      messageId: 'a0',
      blockType: 'text',
      delta: 'Captured report understood.',
    });
    history.append('app', 'message_end', { messageId: 'a0' });
    // Move the original source beyond the recent text projection and rollover transcript bounds.
    const fixtureDb = new Database(sourcePath);
    const insert = fixtureDb.prepare('INSERT INTO events (session_id,type,payload) VALUES (?,?,?)');
    fixtureDb.transaction(() => {
      for (let i = 1; i <= 2800; i++) {
        insert.run(
          'app',
          'user_message',
          JSON.stringify({ messageId: `u${i}`, text: `Follow up ${i}` }),
        );
        insert.run(
          'app',
          'block_delta',
          JSON.stringify({ messageId: `a${i}`, blockType: 'text', delta: `Answer ${i}` }),
        );
        insert.run('app', 'message_end', JSON.stringify({ messageId: `a${i}` }));
      }
    })();
    fixtureDb.close();
    history.close();
    history = new EventStore(sourcePath);
    const store = new CodexConversationStore(join(dir, 'private.db'));
    cleanup.push(() => {
      history.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    store.create('app', binding, '/workspace');
    store.bindThread('app', binding, 'legacy-provider-thread');
    const args: Parameters<typeof setup> = [];
    args[0] = store;
    args[4] = async () => binding;
    args[23] = history;
    const first = await setup(...args);
    first.c.close();
    const resumed = await setup(...args);
    const currentPrompt = currentSource
      ? assembleSourceSnapshots('What changed in that calendar?', [source])
      : 'What changed in that calendar?';
    await resumed.c.send({ id: 'replacement', prompt: currentPrompt });
    const turn = resumed.requests.find(({ method }) => method === 'turn/start');
    const input = turn?.params.input as Array<{ type: string; text?: string }>;
    const providerText = input.map((item) => item.text ?? '').join('\n');
    expect(providerText).toContain(content);
    expect(providerText).toContain(`date="${source.date}" revision="${source.revision}"`);
    expect(input.at(-1)).toEqual({ type: 'text', text: currentPrompt });
    expect(providerText.split(content)).toHaveLength(2);
    expect(history.getSession('app')?.initialPrompt).toBe('Explain this briefing.');
    expect(codexRolloverHistory(history, 'app').some((entry) => entry.text.includes(content))).toBe(
      false,
    );
    expect(JSON.stringify(turn?.params.additionalContext ?? {})).not.toContain(content);
  },
);

it('rejects a corrupt retained briefing before replacement thread creation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-codex-corrupt-source-'));
  const history = new EventStore(join(dir, 'events.db'));
  const store = new CodexConversationStore(join(dir, 'private.db'));
  cleanup.push(() => {
    history.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  history.append('app', 'user_message', {
    messageId: 'source',
    text: 'Short intent',
    sourceSnapshots: [
      {
        kind: 'briefing',
        date: '2026-10-09',
        revision: 'a'.repeat(64),
        content: 'Modified saved content',
      },
    ],
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'legacy-thread');
  const args: Parameters<typeof setup> = [];
  args[0] = store;
  args[4] = async () => binding;
  args[23] = history;
  args[24] = vi.fn();
  await expect(setup(...args)).rejects.toThrow(
    'Source snapshot revision does not match its content',
  );
  expect(args[24]).not.toHaveBeenCalledWith('thread/start');
  expect(args[24]).not.toHaveBeenCalledWith('turn/start');
});

it('retains sources without dispatching a replacement while provider effects remain unknown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-codex-clean-source-'));
  const history = new EventStore(join(dir, 'events.db'));
  cleanup.push(() => {
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const content = 'Saved exact report.\n'.repeat(6000);
  const source = {
    kind: 'briefing' as const,
    date: '2026-10-09',
    revision: createHash('sha256').update(content).digest('hex'),
    content,
  };
  history.upsertSession({ sessionId: 'app', initialPrompt: 'Explain the saved report.' });
  history.append('app', 'user_message', {
    messageId: 'source',
    text: 'Explain the saved report.',
    sourceSnapshots: [source],
  });
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  args[23] = history;
  const { c, callbacks, requests, getProviderThread } = await setup(...args);
  const initialPrompt = assembleSourceSnapshots('Explain the saved report.', [source]);
  await c.send({ id: 'initial', prompt: initialPrompt });
  const first = requests.find((request) => request.method === 'turn/start');
  const firstInput = first?.params.input as Array<{ text: string }>;
  expect(firstInput).toHaveLength(1);
  expect(firstInput[0].text).toBe(initialPrompt);
  callbacks.onNotification('turn/completed', {
    threadId: getProviderThread(),
    turn: {
      id: 'turn-1',
      status: 'failed',
      error: { message: 'stream disconnected before completion' },
    },
  });
  await expect(c.send({ id: 'new-request', prompt: 'What about the meetings?' })).rejects.toThrow(
    /phase|effect/,
  );
  expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  expect(c.queue().find(({ id }) => id === 'new-request')?.prompt).toBe('What about the meetings?');
  expect(firstInput[0].text).toContain(content);
  expect(firstInput[0].text).toContain(source.revision);
});

it.each(['cold', 'hot'] as const)(
  'restores a saved source on %s replacement before the first provider acknowledgement',
  async (restart) => {
    const dir = mkdtempSync(join(tmpdir(), 'mitzo-codex-unbound-source-'));
    const history = new EventStore(join(dir, 'events.db'));
    const store = new CodexConversationStore(join(dir, 'private.db'));
    cleanup.push(() => {
      history.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const content = 'Exact retained calendar.';
    const source = {
      kind: 'briefing',
      date: '2026-10-09',
      revision: createHash('sha256').update(content).digest('hex'),
      content,
    };
    history.upsertSession({ sessionId: 'app', initialPrompt: 'Explain this briefing.' });
    history.append('app', 'user_message', {
      messageId: 'source',
      text: 'Explain this briefing.',
      sourceSnapshots: [source],
    });
    const args: Parameters<typeof setup> = [];
    args[0] = store;
    args[4] = async () => binding;
    args[17] = true;
    args[23] = history;
    const initial = await setup(...args);
    expect(store.read('app', binding).threadId).toBeNull();
    let replacement = initial;
    if (restart === 'cold') {
      initial.c.close();
      replacement = await setup(...args);
    } else initial.callbacks.onClose(new Error('before first acknowledgement'));
    await replacement.c.send({ id: 'new-intent', prompt: 'Discuss the calendar.' });
    const turn = replacement.requests.filter((request) => request.method === 'turn/start').at(-1);
    const input = turn?.params.input as Array<{ text: string }>;
    expect(input.some((item) => item.text.includes(content))).toBe(true);
    expect(input.some((item) => item.text.includes(source.revision))).toBe(true);
    expect(input.at(-1)?.text).toBe('Discuss the calendar.');
  },
);

it('retains rollover context when the first replacement-thread turn fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-codex-rollover-failure-'));
  const store = new CodexConversationStore(join(dir, 'private.db'));
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'legacy-provider-thread');
  const first = await setup(store, undefined, undefined, undefined, async () => binding);
  first.c.close();
  const resumed = await setup(store, undefined, undefined, undefined, async () => binding);

  await resumed.c.send({ id: 'first-after-rollover', prompt: 'Continue.' });
  expect(resumed.requests.find(({ method }) => method === 'turn/start')?.params).toHaveProperty(
    'additionalContext',
  );
  resumed.callbacks.onNotification('turn/completed', {
    threadId: resumed.getProviderThread(),
    turn: { id: 'turn-1', status: 'failed', error: { message: 'provider stream failed' } },
  });

  expect(store.read('app', binding).rolloverContext).toContain('Keep the existing workstream.');
  resumed.c.close();
});

it('reports the durable command boundary around provider dispatch', async () => {
  const onProviderDispatch = vi.fn();
  const onProviderComplete = vi.fn();
  const { c, callbacks } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    onProviderDispatch,
    onProviderComplete,
  );

  await c.send({ id: 'closeout-command', prompt: 'close safely' });
  expect(onProviderDispatch).toHaveBeenCalledWith('closeout-command');
  expect(onProviderComplete).not.toHaveBeenCalled();

  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(onProviderComplete).toHaveBeenCalledWith('closeout-command', 'completed');
});

it('reports exact native terminal proof only for a matching turn completion', async () => {
  const terminal = vi.fn();
  const { c, callbacks } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    terminal,
  );
  await c.send({ id: 'exact-command', prompt: 'check terminal' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'other-turn', status: 'completed' },
  });
  expect(terminal).not.toHaveBeenCalled();
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'interrupted' },
  });
  expect(terminal).toHaveBeenCalledExactlyOnceWith('exact-command', 'turn-1', 'interrupted');
});

it('interrupts the exact late-acknowledged turn after Stop and preserves its thread on reload', async () => {
  const accepted = vi.fn();
  const terminal = vi.fn();
  const args: Parameters<typeof setup> = [];
  args[10] = accepted;
  args[11] = terminal;
  const first = await setup(...args);
  const { c, callbacks, rpc, requests, events, onClosed, store } = first;
  accepted.mockImplementation(() => {
    expect((c as unknown as { active?: { turnId?: string } }).active?.turnId).toBe('delayed-turn');
  });
  const request = rpc.request.getMockImplementation()!;
  let releaseAcceptance!: (value: { turn: { id: string } }) => void;
  const acceptance = new Promise<{ turn: { id: string } }>((resolve) => {
    releaseAcceptance = resolve;
  });
  rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/start') {
      requests.push({ method, params });
      // No turn/started notification: the response is the first raw turn identity.
      return acceptance;
    }
    if (method === 'turn/interrupt') {
      requests.push({ method, params });
      return {};
    }
    return request(method, params);
  });

  const sending = c.send({
    id: 'late-ack-command',
    prompt: 'Contribute to the selected artifact.',
  });
  await vi.waitFor(() => expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1));
  await c.interrupt();
  expect(accepted).not.toHaveBeenCalled();
  expect(terminal).not.toHaveBeenCalled();
  expect(requests.filter((r) => r.method === 'turn/interrupt')).toHaveLength(0);

  releaseAcceptance({ turn: { id: 'delayed-turn' } });
  await sending;
  expect(accepted).toHaveBeenCalledExactlyOnceWith(
    'late-ack-command',
    'provider-thread',
    'delayed-turn',
  );
  expect(requests.filter((r) => r.method === 'turn/interrupt')).toEqual([
    { method: 'turn/interrupt', params: { threadId: 'provider-thread', turnId: 'delayed-turn' } },
  ]);
  expect(terminal).not.toHaveBeenCalled();
  expect(events.filter((event) => event.type === 'result')).toHaveLength(0);

  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'unrelated-turn', status: 'interrupted' },
  });
  expect(terminal).not.toHaveBeenCalled();
  const completion = {
    threadId: 'provider-thread',
    turn: { id: 'delayed-turn', status: 'interrupted' },
  };
  callbacks.onNotification('turn/completed', completion);
  callbacks.onNotification('turn/completed', completion);
  expect(terminal).toHaveBeenCalledExactlyOnceWith(
    'late-ack-command',
    'delayed-turn',
    'interrupted',
  );
  expect(events.filter((event) => event.type === 'result')).toHaveLength(1);
  expect(c.queue()).toMatchObject([{ id: 'late-ack-command', status: 'interrupted' }]);
  expect(onClosed).not.toHaveBeenCalled();

  const savedBinding = first.getBinding();
  c.close();
  expect(onClosed).toHaveBeenCalledOnce();
  expect(terminal).toHaveBeenCalledOnce();
  expect(first.onError).not.toHaveBeenCalled();
  const resumed = await setup(store, undefined, undefined, undefined, async () => savedBinding);
  await resumed.c.send({ id: 'next-command', prompt: 'Continue the contribution.' });
  expect(resumed.requests.filter((r) => r.method === 'thread/resume')).toHaveLength(1);
  expect(resumed.requests.find((r) => r.method === 'turn/start')?.params.threadId).toBe(
    'provider-thread',
  );
  expect(
    resumed.requests.filter((r) => ['thread/start', 'thread/fork'].includes(r.method)),
  ).toEqual([]);
  expect(resumed.c.queue().filter((command) => command.id === 'late-ack-command')).toMatchObject([
    { status: 'interrupted' },
  ]);
});

it('marks a dispatched command ambiguous when its transport is lost', async () => {
  const onProviderDispatch = vi.fn();
  const onProviderComplete = vi.fn();
  const onProviderTerminal = vi.fn();
  const { c, callbacks } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    onProviderDispatch,
    onProviderComplete,
    undefined,
    onProviderTerminal,
  );

  await c.send({ id: 'closeout-command', prompt: 'close safely' });
  callbacks.onClose(new Error('transport lost'));

  expect(onProviderDispatch).toHaveBeenCalledWith('closeout-command');
  expect(onProviderComplete).toHaveBeenCalledWith('closeout-command', 'interrupted');
  expect(onProviderTerminal).not.toHaveBeenCalled();
  expect(c.queue()).toMatchObject([{ id: 'closeout-command', status: 'interrupted' }]);
  await expect(c.retryLatestFailed()).resolves.toBe('not_found');
});

it('keeps an explicit interrupt ambiguous when transport loss occurs before completion', async () => {
  const onProviderComplete = vi.fn();
  const { c, callbacks, rpc } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    onProviderComplete,
  );
  const request = rpc.request.getMockImplementation()!;
  rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/interrupt') {
      callbacks.onClose(new Error('transport lost after explicit interrupt'));
      return {};
    }
    return request(method, params);
  });

  await c.send({ id: 'closeout-command', prompt: 'close safely' });
  await c.interrupt();

  expect(onProviderComplete).toHaveBeenCalledWith('closeout-command', 'interrupted');
  expect(c.queue()).toMatchObject([{ id: 'closeout-command', status: 'interrupted' }]);
  await expect(c.retryLatestFailed()).resolves.toBe('not_found');
});

it('marks active work ambiguous when forced shutdown closes the runtime', async () => {
  const onProviderComplete = vi.fn();
  const { c, store, getBinding } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    onProviderComplete,
  );

  await c.send({ id: 'closeout-command', prompt: 'close safely' });
  c.close();

  expect(onProviderComplete).toHaveBeenCalledWith('closeout-command', 'failed');
  expect(c.queue()).toMatchObject([{ id: 'closeout-command', status: 'failed' }]);
  expect(store.retryLatestFailed('app', getBinding())).toBe('confirmation_required');
});
it('does not persist queued work when lifecycle admission is fenced', async () => {
  const onActivity = vi.fn(() => false);
  const { c } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    onActivity,
  );
  expect(() => c.enqueue({ id: 'fenced', prompt: 'wait' })).toThrow('lifecycle mutation');
  expect(onActivity).toHaveBeenCalledOnce();
  expect(c.queue()).toEqual([]);
});
it('runs queued turns sequentially, rechecks account and never uses SDK/provider IDs as application IDs', async () => {
  const { c, callbacks, requests, events } = await setup();
  await c.send({ id: 'a', prompt: 'hello' });
  await c.send({ id: 'b', prompt: 'next' });
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(2));
  expect(requests.filter((r) => r.method === 'account/read')).toHaveLength(3);
  expect(events.find((e) => e.type === 'system')).toMatchObject({ session_id: 'app' });
  await c.send({ id: 'b', prompt: 'next' });
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
});
it('renews the process after approved provider attachment before dispatching the original turn', async () => {
  const state = await setup();
  const oldCallbacks = state.getCallbacks();
  let needsRefresh = false;
  state.conversationOptions.prepareTurn = async () => {
    needsRefresh = true;
  };
  (
    state.conversationOptions as CodexConversationOptions & {
      refreshTransportBeforeTurn?: () => boolean;
    }
  ).refreshTransportBeforeTurn = () => needsRefresh;
  await state.c.send({
    id: 'gmail-access',
    prompt: 'Read the Gmail evidence',
    intent: 'Read Gmail',
  });
  const methods = state.requests.map(({ method }) => method);
  expect(state.rpc.close).toHaveBeenCalledOnce();
  expect(methods.indexOf('thread/resume')).toBeGreaterThan(0);
  expect(methods.indexOf('thread/resume')).toBeLessThan(methods.indexOf('turn/start'));
  expect(state.requests.find(({ method }) => method === 'thread/resume')!.params.threadId).toBe(
    'provider-thread',
  );
  expect(state.requests.find(({ method }) => method === 'turn/start')!.params.input).toEqual([
    { type: 'text', text: 'Read the Gmail evidence' },
  ]);
  const eventCount = state.events.length;
  oldCallbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(state.events).toHaveLength(eventCount);
  await expect(
    oldCallbacks.onRequest(
      'item/tool/call',
      {
        threadId: 'provider-thread',
        turnId: 'turn-1',
        callId: 'stale-call',
        namespace: null,
        tool: 'Read',
        arguments: { file_path: 'note' },
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow('Codex connection closed');
  expect(state.execute).not.toHaveBeenCalled();
  oldCallbacks.onClose(new Error('old SSH closed'));
  expect(state.onTransportClosed).not.toHaveBeenCalled();
  expect(state.onError).not.toHaveBeenCalled();
});

it('does not renew the process when provider attachment failed', async () => {
  const state = await setup();
  state.conversationOptions.prepareTurn = async () => 'Google access could not be approved';
  (
    state.conversationOptions as CodexConversationOptions & {
      refreshTransportBeforeTurn?: () => boolean;
    }
  ).refreshTransportBeforeTurn = () => false;
  await state.c.send({ id: 'gmail-denied', prompt: 'Read Gmail' });
  expect(state.rpc.close).not.toHaveBeenCalled();
  expect(state.requests.filter(({ method }) => method === 'thread/resume')).toHaveLength(0);
});

it('prepares a turn from its raw user intent before sending its provider prompt', async () => {
  const prepareTurn = vi.fn(
    async (turn: { providerPrompt: string }) => `prepared: ${turn.providerPrompt}`,
  );
  const { c, requests } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    prepareTurn,
  );
  await c.send({ id: 'a', prompt: 'context\nsearch Gmail', intent: 'write a summary' });
  expect(prepareTurn).toHaveBeenCalledWith(
    { providerPrompt: 'context\nsearch Gmail', userIntent: 'write a summary', turnId: 'a' },
    expect.any(AbortSignal),
  );
  expect(requests.find((request) => request.method === 'turn/start')?.params.input).toEqual([
    { type: 'text', text: 'prepared: context\nsearch Gmail' },
  ]);
});
it('uses the injected binding verifier both at startup and before each turn', async () => {
  const verifyBinding = vi.fn(async () => ({
    accountId: 'api',
    accountLabel: 'API',
    provider: 'openai' as const,
    model: 'test-model',
    profileRevision: 'revision',
  }));
  const { c, requests } = await setup(undefined, undefined, undefined, undefined, verifyBinding);
  await c.send({ id: 'a', prompt: 'hello' });
  expect(verifyBinding).toHaveBeenCalledTimes(2);
  expect(requests.filter((r) => r.method === 'account/read')).toHaveLength(0);
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
});
it('does not send an empty environments override that disables built-in Codex tools', async () => {
  const { c, requests } = await setup();
  await c.send({ id: 'a', prompt: 'use the shell' });
  const thread = requests.find((request) => request.method === 'thread/start');
  const turn = requests.find((request) => request.method === 'turn/start');
  expect(thread?.params).not.toHaveProperty('environments');
  expect(turn?.params).not.toHaveProperty('environments');
  expect(thread?.params).toMatchObject({ config: { web_search: 'disabled' } });
});
it('applies explicit web-search consent by reopening the idle thread', async () => {
  const { c, requests, rpc } = await setup();
  await expect(c.setWebSearchGrant(0, 'allowed')).resolves.toMatchObject({
    grant: 'allowed',
    revision: 1,
  });
  expect(rpc.close).toHaveBeenCalledTimes(1);
  expect(requests.filter(({ method }) => method === 'thread/resume').at(-1)?.params).toMatchObject({
    threadId: 'provider-thread',
    config: { web_search: 'live' },
  });
  expect(() => c.assertPermissionModeChange('agent')).not.toThrow();
  expect(() => c.assertPermissionModeChange('ask')).toThrow('start a new conversation');
  await expect(c.setWebSearchGrant(1, 'denied')).resolves.toMatchObject({
    grant: 'denied',
    revision: 2,
  });
  expect(requests.filter(({ method }) => method === 'thread/resume').at(-1)?.params).toMatchObject({
    config: { web_search: 'disabled' },
  });
});
it('rejects stale or mid-turn web-search consent without reopening the thread', async () => {
  const { c, rpc } = await setup();
  await expect(c.setWebSearchGrant(1, 'allowed')).rejects.toThrow('concurrently');
  expect(rpc.close).not.toHaveBeenCalled();
  await c.send({ id: 'active', prompt: 'keep working' });
  await expect(c.setWebSearchGrant(0, 'allowed')).rejects.toThrow('between turns');
  expect(rpc.close).not.toHaveBeenCalled();
});
it('recovers after consent persistence fails following transport retirement', async () => {
  const { c, store, rpc, requests, getBinding } = await setup();
  vi.spyOn(store, 'setWebSearchGrant').mockImplementationOnce(() => {
    throw new Error('persistence failed');
  });
  await expect(c.setWebSearchGrant(0, 'allowed')).rejects.toThrow('persistence failed');
  expect(c.isPaused()).toBe(true);
  expect(store.readWebSearchGrant('app', getBinding()).grant).toBe('unresolved');
  await c.send({ id: 'after-failure', prompt: 'continue' });
  expect(c.isPaused()).toBe(false);
  expect(requests.filter(({ method }) => method === 'thread/resume').at(-1)?.params).toMatchObject({
    config: { web_search: 'disabled' },
  });
  expect(rpc.initialize).toHaveBeenCalledTimes(2);
});
it.each(['initialize', 'resume'] as const)(
  'recovers after consent %s fails with a persisted denial',
  async (failure) => {
    const { c, rpc, requests, store, getBinding } = await setup();
    await c.setWebSearchGrant(0, 'allowed');
    if (failure === 'initialize') {
      rpc.initialize.mockRejectedValueOnce(new Error('reopen failed'));
    } else {
      const originalRequest = rpc.request.getMockImplementation()!;
      let failed = false;
      rpc.request.mockImplementation(async (method, params) => {
        if (method === 'thread/resume' && !failed) {
          failed = true;
          throw new Error('reopen failed');
        }
        return originalRequest(method, params);
      });
    }
    await expect(c.setWebSearchGrant(1, 'denied')).rejects.toThrow('reopen failed');
    expect(c.isPaused()).toBe(true);
    expect(store.readWebSearchGrant('app', getBinding())).toMatchObject({
      grant: 'denied',
      revision: 2,
    });
    await c.send({ id: `after-${failure}`, prompt: 'continue' });
    expect(c.isPaused()).toBe(false);
    expect(
      requests.filter(({ method }) => method === 'thread/resume').at(-1)?.params,
    ).toMatchObject({
      config: { web_search: 'disabled' },
    });
  },
);
it('rejects account changes and unsupported skill ceilings before model execution', async () => {
  const { c, rpc, requests } = await setup();
  await expect(
    c.send({ id: 'skill', prompt: 'restricted', allowedTools: ['Read'] }),
  ).rejects.toThrow('skill');
  rpc.request.mockImplementation(async () => ({
    account: { type: 'chatgpt', email: 'other@example.com', planType: 'test' },
  }));
  await expect(c.send({ id: 'a', prompt: 'hello' })).rejects.toThrow('account');
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
});
it('checks thread and turn identity, rejects unknown tools, and executes a duplicate call at most once', async () => {
  const { c, callbacks, execute } = await setup();
  await c.send({ id: 'a', prompt: 'read' });
  const input = {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    callId: 'call',
    namespace: null,
    tool: 'Read',
    arguments: { file_path: 'note' },
  };
  const signal = new AbortController().signal;
  await expect(
    callbacks.onRequest('item/tool/call', { ...input, threadId: 'other' }, signal),
  ).rejects.toThrow('identity');
  await expect(
    callbacks.onRequest('item/tool/call', { ...input, tool: 'Unknown' }, signal),
  ).rejects.toThrow('tool');
  expect(await callbacks.onRequest('item/tool/call', input, signal)).toMatchObject({
    success: true,
  });
  expect(await callbacks.onRequest('item/tool/call', input, signal)).toMatchObject({
    success: false,
  });
  expect(execute).toHaveBeenCalledOnce();
});
it.each(['success', 'error', 'throw'] as const)(
  'closes ordinary native call custody after the actual %s callback while its turn remains live',
  async (outcome) => {
    const f = await setup();
    await f.c.send({ id: 'a', prompt: 'read' });
    const input = {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'actual-ordinary-callback',
      tool: 'Read',
      arguments: { file_path: 'note' },
    };
    const identity = {
      turnId: input.turnId,
      toolName: input.tool,
      requestHash: createHash('sha256').update(JSON.stringify(input.arguments)).digest('hex'),
    };
    let entered!: () => void;
    let release!: () => void;
    const executing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.execute.mockImplementation(async () => {
      entered();
      await held;
      if (outcome === 'throw') throw Error('Synthetic host failure');
      return { content: 'Actual ordinary result', isError: outcome === 'error' };
    });
    const callback = f.callbacks.onRequest('item/tool/call', input, new AbortController().signal);
    await executing;
    expect(
      f.store.pendingNativeHostTool('app', f.getBinding(), input.callId, identity),
    ).toMatchObject({
      commandId: 'a',
      turnId: 'turn-1',
      callId: input.callId,
    });
    release();
    expect(await callback).toMatchObject({ success: outcome === 'success' });
    expect
      .soft(f.store.pendingNativeHostTool('app', f.getBinding(), input.callId, identity))
      .toBeUndefined();
    expect(f.c.queue()[0].status).toBe('running');
    expect(
      await f.callbacks.onRequest('item/tool/call', input, new AbortController().signal),
    ).toMatchObject({ success: false });
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  },
);

it.each([
  'success',
  'error',
  'throw',
  'result-write-failure',
  'aborted',
  'turn-completed',
  'closed',
  'mutated-input',
] as const)(
  'bounds the actual native callback currentness fence through %s without another claim or turn',
  async (outcome) => {
    const f = await setup();
    await f.c.send({ id: 'a', prompt: 'read' });
    const input = {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'scoped-call',
      tool: 'Read',
      arguments: { file_path: 'note' },
    };
    let invocation: Parameters<CodexConversationOptions['executeTool']>[3] | undefined;
    let entered!: () => void;
    let release!: () => void;
    const executing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let executions = 0;
    let actualInput: Parameters<CodexConversationOptions['executeTool']>[1] | undefined;
    f.conversationOptions.executeTool = async (_name, _input, _signal, context) => {
      executions++;
      actualInput = _input;
      invocation = context;
      entered();
      await held;
      if (outcome === 'throw') throw Error('Synthetic host failure');
      return { content: 'Original result', isError: outcome === 'error' };
    };
    const controller = new AbortController();
    const callback = f.callbacks.onRequest('item/tool/call', input, controller.signal);
    await executing;
    expect.soft(Object.isFrozen(invocation)).toBe(true);
    expect(typeof invocation!.assertCurrentSync).toBe('function');
    expect(Object.keys(invocation!)).toEqual(['turnId', 'callId']);
    expect(structuredClone(invocation)).toEqual({ turnId: input.turnId, callId: input.callId });
    expect(() => invocation!.assertCurrentSync!()).not.toThrow();
    if (outcome === 'aborted') controller.abort();
    if (outcome === 'closed') f.c.close();
    if (outcome === 'turn-completed')
      f.callbacks.onNotification('turn/completed', {
        threadId: input.threadId,
        turn: { id: input.turnId, status: 'completed' },
      });
    if (outcome === 'mutated-input') actualInput!.file_path = 'substituted';
    if (['aborted', 'closed', 'turn-completed', 'mutated-input'].includes(outcome)) {
      expect(() => invocation!.assertCurrentSync!()).toThrow();
    }
    if (outcome === 'result-write-failure')
      vi.spyOn(f.store, 'recordToolResult').mockImplementationOnce(() => {
        throw Error('Synthetic result write failure');
      });
    release();
    if (outcome === 'result-write-failure')
      await expect(callback).rejects.toThrow('Synthetic result write failure');
    else await callback;
    expect(() => invocation!.assertCurrentSync!()).toThrow();
    expect(executions).toBe(1);
    expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
    if (['success', 'error', 'throw', 'result-write-failure'].includes(outcome))
      expect(f.c.queue()[0].status).toBe('running');
  },
);

it('pins original native call authority across a queued future command', async () => {
  const f = await setup();
  await f.c.send({
    id: 'current',
    prompt: 'publish',
    model: 'other-model',
    reasoningEffort: 'high',
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const executing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let invocation: Parameters<CodexConversationOptions['executeTool']>[3] | undefined;
  f.conversationOptions.executeTool = async (_name, _input, _signal, context) => {
    invocation = context;
    entered();
    await held;
    return { content: 'published', isError: false };
  };
  const callback = f.callbacks.onRequest(
    'item/tool/call',
    {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'publish',
      tool: 'Read',
      arguments: {},
    },
    new AbortController().signal,
  );
  await Promise.race([
    executing,
    callback.then(() => {
      throw Error('Native call authority capture did not enter');
    }),
  ]);
  expect(Object.keys(invocation!)).toEqual(['turnId', 'callId']);
  await f.c.send({ id: 'future', prompt: 'later', model: 'test-model', reasoningEffort: 'low' });
  expect(() => invocation!.assertCurrentSync!()).not.toThrow();
  release();
  await callback;
  expect(() => invocation!.assertCurrentSync!()).toThrow();
});

it.each(['native', 'no-policy'] as const)(
  'exposes a private base-read capture only on the original %s tool invocation',
  async (mode) => {
    const f = await setup(undefined, undefined, undefined, undefined, async () => binding);
    const policy = codexNativeExecutionPolicy({
      bindingRevision: 'selected-owner',
      mode: 'agent',
      cwd: '/workspace',
      readableRoots: ['/workspace', '/usr'],
      writableRoots: ['/workspace'],
      deniedRoots: ['/private/auth'],
    });
    if (mode === 'native') {
      f.conversationOptions.nativeExecution = policy;
      f.conversationOptions.assertNativeExecutionCurrent = function (
        this: CodexConversationOptions,
        current,
        commandId,
      ) {
        expect(this).toBe(f.conversationOptions);
        expect(current).toBe(policy);
        expect(commandId).toBe('read-command');
      };
      f.conversationOptions.requestNativeApproval = async () => ({ decision: 'decline' });
    }
    await f.c.send({ id: 'read-command', prompt: 'Read selected local files' });
    const call = {
      threadId: f.getProviderThread(),
      turnId: 'turn-1',
      callId: 'base-read',
      tool: 'Read',
      arguments: {
        file_path: '/workspace/note',
        captureNativeBaseReadScope: { readableRoots: ['/'] },
      },
    };
    let retained: Parameters<CodexConversationOptions['executeTool']>[3] | undefined;
    let scope: NativeBaseReadScope | undefined;
    const registerResponseFence = vi.fn();
    const responseFence = vi.fn();
    f.conversationOptions.executeTool = async (_name, _args, _signal, invocation) => {
      retained = invocation;
      expect(Object.isFrozen(invocation)).toBe(true);
      expect(Object.keys(invocation)).toEqual(['turnId', 'callId']);
      expect(Object.getOwnPropertyDescriptor(invocation, 'registerResponseFence')).toMatchObject({
        enumerable: false,
      });
      invocation.registerResponseFence!(responseFence);
      expect(structuredClone(invocation)).not.toHaveProperty('captureNativeBaseReadScope');
      expect(JSON.parse(JSON.stringify(invocation))).not.toHaveProperty(
        'captureNativeBaseReadScope',
      );
      if (mode === 'no-policy') {
        expect(retained).not.toHaveProperty('captureNativeBaseReadScope');
        return { content: 'original', isError: false };
      }
      expect(retained!.captureNativeBaseReadScope).toBeTypeOf('function');
      expect(Object.isFrozen(retained!.captureNativeBaseReadScope)).toBe(true);
      expect(
        Object.getOwnPropertyDescriptor(invocation, 'captureNativeBaseReadScope'),
      ).toMatchObject({ enumerable: false, writable: false, configurable: false });
      scope = retained!.captureNativeBaseReadScope!();
      const hash = createHash('sha256').update(JSON.stringify(call.arguments)).digest('hex');
      expect(scope).toMatchObject({
        nativeTarget: f.store.nativeTurnTarget('app', binding, 'read-command', 1),
        callId: 'base-read',
        toolName: 'Read',
        requestHash: hash,
        bindingRevision: policy.bindingRevision,
        profileRevision: policy.profileRevision,
        policyRevision: policy.policyRevision,
        readableRoots: policy.readableRoots,
        workspaceRoots: policy.workspaceRoots,
        deniedRoots: policy.deniedRoots,
      });
      for (const frozen of [
        scope,
        scope.nativeTarget,
        scope.readableRoots,
        scope.workspaceRoots,
        scope.deniedRoots,
      ])
        expect(Object.isFrozen(frozen)).toBe(true);
      expect(scope.readableRoots).not.toBe(policy.readableRoots);
      expect(JSON.parse(JSON.stringify(scope))).not.toHaveProperty('assertCurrentSync');
      expect(Object.isFrozen(scope.assertCurrentSync)).toBe(true);
      expect(() => scope!.assertCurrentSync()).not.toThrow();
      return { content: 'original', isError: false };
    };
    await expect(
      f.callbacks.onRequest('item/tool/call', call, new AbortController().signal, {
        requestId: 'read-rpc',
        registerResponseFence,
      }),
    ).resolves.toMatchObject({ success: true });
    expect(registerResponseFence).toHaveBeenCalledWith(responseFence);
    expect(() => retained!.registerResponseFence!(responseFence)).toThrow(
      'Original native tool callback is no longer current',
    );
    if (mode === 'native') {
      expect(() => retained!.captureNativeBaseReadScope!()).toThrow(
        'Original native tool callback is no longer current',
      );
      expect(() => scope!.assertCurrentSync()).toThrow(
        'Original native tool callback is no longer current',
      );
    }
  },
);

it.each([
  'abort',
  'result',
  'owner',
  'async-owner',
  'value-owner',
  'policy-object',
  'owner-replaced',
  'tuple',
  'hash',
] as const)(
  'invalidates captured base-read authority on %s before the original tool returns',
  async (change) => {
    const f = await setup(undefined, undefined, undefined, undefined, async () => binding);
    const policy = codexNativeExecutionPolicy({
      bindingRevision: 'selected-owner',
      mode: 'agent',
      cwd: '/workspace',
      readableRoots: ['/workspace'],
      writableRoots: ['/workspace'],
      deniedRoots: ['/private/auth'],
    });
    let ownerCurrent = true;
    let ownerResult: unknown;
    f.conversationOptions.nativeExecution = policy;
    f.conversationOptions.assertNativeExecutionCurrent = () => {
      if (!ownerCurrent) throw Error('Native policy owner revoked');
      return ownerResult;
    };
    f.conversationOptions.requestNativeApproval = async () => ({ decision: 'decline' });
    await f.c.send({ id: 'read-command', prompt: 'Read' });
    const call = {
      threadId: f.getProviderThread(),
      turnId: 'turn-1',
      callId: 'base-read',
      tool: 'Read',
      arguments: { file_path: '/workspace/note' },
    };
    let entered!: () => void, release!: () => void;
    const executing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let capture!: () => NativeBaseReadScope;
    let scope!: ReturnType<typeof capture>;
    f.conversationOptions.executeTool = async (_name, _args, _signal, invocation) => {
      capture = invocation.captureNativeBaseReadScope!;
      scope = capture();
      entered();
      await held;
      return { content: 'original', isError: false };
    };
    const controller = new AbortController();
    const callback = f.callbacks.onRequest('item/tool/call', call, controller.signal);
    const outcome = callback.catch((error) => error);
    // Fail promptly if a missing facet prevents the executor entering its hold.
    await Promise.race([
      executing,
      callback.then(() => {
        throw Error('Original scope capture unavailable');
      }),
    ]);
    if (change === 'abort') controller.abort();
    if (change === 'owner') ownerCurrent = false;
    if (change === 'async-owner') ownerResult = Promise.resolve();
    if (change === 'value-owner') ownerResult = 1;
    if (change === 'owner-replaced') f.conversationOptions.assertNativeExecutionCurrent = () => {};
    if (change === 'result')
      f.store.recordToolResult(
        'app',
        binding,
        'read-command',
        call.callId,
        {
          turnId: call.turnId,
          toolName: call.tool,
          requestHash: createHash('sha256').update(JSON.stringify(call.arguments)).digest('hex'),
        },
        { content: 'original', isError: false },
      );
    if (change === 'policy-object')
      (f.c as unknown as { active: { nativeExecution: typeof policy } }).active.nativeExecution =
        Object.freeze({ ...policy });
    if (change === 'tuple' || change === 'hash') {
      const pending = f.store.pendingNativeHostTool.bind(f.store);
      vi.spyOn(f.store, 'pendingNativeHostTool').mockImplementation((...args) => {
        const original = pending(...args);
        if (!original) return original;
        return {
          ...original,
          ...(change === 'tuple'
            ? { generation: original.generation + 1 }
            : { requestHash: 'f'.repeat(64) }),
        };
      });
    }
    expect(() => capture()).toThrow();
    expect(() => scope.assertCurrentSync()).toThrow();
    release();
    await outcome;
  },
);

it.each(['object', 'roots'] as const)(
  'refuses base-read authority from an unfrozen policy %s',
  async (mutable) => {
    const f = await setup(undefined, undefined, undefined, undefined, async () => binding);
    const selected = codexNativeExecutionPolicy({
      bindingRevision: 'selected-owner',
      mode: 'agent',
      cwd: '/workspace',
      readableRoots: ['/workspace'],
      writableRoots: ['/workspace'],
      deniedRoots: ['/private/auth'],
    });
    const policy =
      mutable === 'object'
        ? { ...selected }
        : Object.freeze({ ...selected, readableRoots: [...selected.readableRoots] });
    f.conversationOptions.nativeExecution = policy;
    f.conversationOptions.assertNativeExecutionCurrent = () => {};
    f.conversationOptions.requestNativeApproval = async () => ({ decision: 'decline' });
    await f.c.send({ id: 'read-command', prompt: 'Read' });
    let entered = false;
    f.conversationOptions.executeTool = async (_name, _args, _signal, invocation) => {
      entered = true;
      expect(() => invocation.captureNativeBaseReadScope!()).toThrow(
        'Native base read policy must be frozen',
      );
      return { content: 'refused mutable scope', isError: false };
    };
    await expect(
      f.callbacks.onRequest(
        'item/tool/call',
        {
          threadId: f.getProviderThread(),
          turnId: 'turn-1',
          callId: 'base-read',
          tool: 'Read',
          arguments: {},
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ success: true });
    expect(entered).toBe(true);
  },
);

it('replays the exact durable symposium tool result for a duplicate provider call', async () => {
  const delivered = vi.fn();
  const { c, callbacks, execute } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { ownerKind: 'symposium', onToolResultDurable: delivered },
  );
  await c.send({ id: 'review-claim', prompt: 'review' });
  const call = {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    callId: 'page-1',
    namespace: null,
    tool: 'Read',
    arguments: { pageIndex: 1 },
  };
  const signal = new AbortController().signal;
  const first = await callbacks.onRequest('item/tool/call', call, signal);
  const replay = await callbacks.onRequest('item/tool/call', call, signal);
  expect(replay).toEqual(first);
  expect(execute).toHaveBeenCalledOnce();
  expect(delivered).toHaveBeenCalledTimes(2);
  await expect(
    callbacks.onRequest('item/tool/call', { ...call, arguments: { pageIndex: 2 } }, signal),
  ).rejects.toThrow(/identity/);
});

it.each(['ordinary', 'symposium'] as const)(
  'delivers durable image bytes and preserves %s duplicate policy',
  async (kind) => {
    const delivered = vi.fn();
    const { c, callbacks, execute, store } = await setup(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      kind === 'symposium' ? { ownerKind: 'symposium', onToolResultDurable: delivered } : undefined,
    );
    await c.send({ id: 'image-command', prompt: 'inspect' });
    const data =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
    const result = {
      content: 'screen',
      isError: false,
      contentItems: [
        { type: 'inputText' as const, text: 'screen' },
        { type: 'inputImage' as const, imageUrl: `data:image/png;base64,${data}` },
      ],
    };
    execute.mockResolvedValue(result);
    const record = vi.spyOn(store, 'recordToolResult');
    const call = {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'image-call',
      namespace: null,
      tool: 'Read',
      arguments: {},
    };
    const first = await callbacks.onRequest('item/tool/call', call, new AbortController().signal);
    expect(record).toHaveBeenCalledWith(
      'app',
      expect.anything(),
      'image-command',
      'image-call',
      expect.anything(),
      result,
    );
    expect(first).toEqual({ success: true, contentItems: result.contentItems });
    const replay = await callbacks.onRequest('item/tool/call', call, new AbortController().signal);
    if (kind === 'symposium') {
      expect(replay).toEqual(first);
      expect(delivered).toHaveBeenCalledTimes(2);
    } else expect(replay).toMatchObject({ success: false });
    expect(execute).toHaveBeenCalledOnce();
  },
);

it.each(['functions', '', null, undefined])(
  'dispatches declared host tools with protocol namespace %s',
  async (namespace) => {
    const { c, callbacks, execute } = await setup();
    await c.send({ id: 'namespace', prompt: 'read' });
    const result = await callbacks.onRequest(
      'item/tool/call',
      {
        threadId: 'provider-thread',
        turnId: 'turn-1',
        callId: 'namespaced-call',
        namespace,
        tool: 'Read',
        arguments: { file_path: 'note' },
      },
      new AbortController().signal,
    );
    expect(result).toMatchObject({ success: true });
    expect(execute).toHaveBeenCalledWith('Read', { file_path: 'note' }, expect.any(AbortSignal), {
      callId: 'namespaced-call',
      turnId: 'turn-1',
    });
    await expect(
      callbacks.onRequest(
        'item/tool/call',
        {
          threadId: 'provider-thread',
          turnId: 'turn-1',
          callId: 'unknown-call',
          namespace,
          tool: 'Unknown',
          arguments: {},
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('tool');
    expect(execute).toHaveBeenCalledOnce();
  },
);

async function setupOwnedRefusal(
  authorize?: (signal: AbortSignal) => Promise<void>,
  transportClosure?: CodexConversationOptions['transportClosure'],
) {
  const args: Parameters<typeof setup> = [];
  const close = vi.fn();
  args[25] = authorize;
  args[29] = transportClosure;
  args[32] = (owner, client) => {
    const lease: FrozenHostCodexBootstrapLease = {
      client,
      binding,
      profile: {
        accountId: 'personal',
        accountLabel: 'Offline',
        model: 'test-model',
        credentialRef: '/offline',
        email: 'test@example.com',
        planType: 'test',
      },
      privateHome: '/offline',
      executableSha256: 'a'.repeat(64),
      assertCurrent: async () => {},
      assertCurrentSync: () => {},
      close,
    };
    const bridge = new OwnedCodexLifecycleBridge(() => lease);
    bridge.attach(owner);
    return bridge.lifecycle;
  };
  return { ...(await setup(...args)), close };
}

it.each(['invalid_tool_request', 'tool_unavailable'] as const)(
  'keeps the owned Mac bridge usable after a proven %s refusal',
  async (category) => {
    const f = await setupOwnedRefusal(async () => {});
    await f.c.send({ id: 'refused', prompt: 'read' });
    await f.c.send({ id: 'next', prompt: 'continue' });
    const input = {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'refused',
      tool: 'Read',
      arguments: {},
    };
    await expect(
      f.callbacks.onRequest(
        'item/tool/call',
        {
          ...input,
          ...(category === 'invalid_tool_request' ? { arguments: 'invalid' } : { tool: 'Unknown' }),
        },
        new AbortController().signal,
        { requestId: 'refused' },
      ),
    ).rejects.toMatchObject({ category });
    expect(f.close).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    await expect(
      f.callbacks.onRequest(
        'item/tool/call',
        { ...input, callId: 'valid' },
        new AbortController().signal,
        { requestId: 'valid' },
      ),
    ).resolves.toMatchObject({ success: true });
    f.callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await vi.waitFor(() =>
      expect(f.c.queue().map(({ status }) => status)).toEqual(['completed', 'running']),
    );
    expect(f.onClosed).not.toHaveBeenCalled();
    expect(f.close).not.toHaveBeenCalled();
  },
);

it('keeps owned Mac refusal proof scoped to its original request', async () => {
  const authorize = vi.fn(async () => {});
  const f = await setupOwnedRefusal(authorize);
  await f.c.send({ id: 'refused', prompt: 'read' });
  const input = {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    callId: 'refused',
    tool: 'Unknown',
    arguments: {},
  };
  const signal = new AbortController().signal;
  const failure = await f.callbacks
    .onRequest('item/tool/call', input, signal, { requestId: 'refused' })
    .catch((error: unknown) => error);
  expect(f.close).not.toHaveBeenCalled();
  vi.spyOn(f.store, 'recordToolResult').mockImplementation(() => {
    throw failure;
  });
  await expect(
    f.callbacks.onRequest(
      'item/tool/call',
      { ...input, callId: 'executed', tool: 'Read' },
      signal,
      { requestId: 'executed' },
    ),
  ).rejects.toThrow();
  expect(f.execute).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
});

it('closes the owned Mac bridge when final authority changes after a proven refusal', async () => {
  const authorize = vi.fn(async () => {});
  const f = await setupOwnedRefusal(authorize);
  await f.c.send({ id: 'refused', prompt: 'read' });
  const revoked = Error('private revocation');
  authorize.mockResolvedValueOnce(undefined).mockRejectedValueOnce(revoked);
  await expect(
    f.callbacks.onRequest(
      'item/tool/call',
      {
        threadId: 'provider-thread',
        turnId: 'turn-1',
        callId: 'refused',
        tool: 'Unknown',
        arguments: {},
      },
      new AbortController().signal,
      { requestId: 'refused' },
    ),
  ).rejects.toThrow();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.close).toHaveBeenCalledOnce();
});

it.each(
  [false, true].flatMap((authorize) =>
    [false, true].map((ledgerFailure) => ({ authorize, ledgerFailure })),
  ),
)(
  'settles pre-execution refusals while retaining ledger uncertainty (authorization=$authorize, ledgerFailure=$ledgerFailure)',
  async ({ authorize, ledgerFailure }) => {
    const args: Parameters<typeof setup> = [];
    if (authorize) args[25] = async () => {};
    const { c, callbacks, execute, store, requests, onClosed, getBinding } = await setup(...args);
    await c.send({ id: 'rejections', prompt: 'read' });
    await c.send({ id: 'after-rejections', prompt: 'continue' });
    const signal = new AbortController().signal;
    const input = {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'failed',
      tool: 'Read',
      arguments: {},
    };
    if (ledgerFailure) {
      const claim = vi.spyOn(store, 'claimTool').mockImplementation(() => {
        throw new Error('SECRET');
      });
      await expect(callbacks.onRequest('item/tool/call', input, signal)).rejects.toMatchObject({
        category: 'tool_ledger_unavailable',
      });
      claim.mockRestore();
    }
    for (const [params, category] of [
      [{ ...input, arguments: 'SECRET' }, 'invalid_tool_request'],
      [{ ...input, turnId: 'stale' }, 'tool_identity_mismatch'],
      [{ ...input, tool: 'Unknown' }, 'tool_unavailable'],
    ] as const) {
      await expect(callbacks.onRequest('item/tool/call', params, signal)).rejects.toMatchObject({
        category,
      });
    }
    expect(execute).not.toHaveBeenCalled();
    expect(await callbacks.onRequest('item/tool/call', input, signal)).toMatchObject({
      success: true,
    });
    expect(execute).toHaveBeenCalledOnce();
    callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await vi.waitFor(() =>
      expect(c.queue().map(({ status }) => status)).toEqual([
        'completed',
        ledgerFailure ? 'queued' : 'running',
      ]),
    );
    expect(requests.filter(({ method }) => method === 'turn/start')).toHaveLength(
      ledgerFailure ? 1 : 2,
    );
    expect(store.read('app', getBinding()).recovery).toBe(ledgerFailure ? 1 : 0);
    expect(store.commandLifecycle('app', getBinding(), 'rejections').effectStatus).toBe(
      ledgerFailure ? 'unknown' : 'completed',
    );
    expect(onClosed).toHaveBeenCalledTimes(ledgerFailure ? 1 : 0);
  },
);

it.each([false, true])(
  'retains uncertainty when a host-tool request error occurs after execution (reused=%s)',
  async (reuse) => {
    const { c, callbacks, execute, store, requests, onClosed, getBinding } = await setup();
    await c.send({ id: 'executed', prompt: 'read' });
    await c.send({ id: 'after-execution', prompt: 'continue' });
    let failure: unknown = new CodexHostToolRequestError('tool_ledger_unavailable');
    if (reuse) {
      failure = await callbacks
        .onRequest(
          'item/tool/call',
          {
            threadId: 'provider-thread',
            turnId: 'turn-1',
            callId: 'refused',
            tool: 'Unknown',
            arguments: {},
          },
          new AbortController().signal,
        )
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CodexHostToolRequestError);
    }
    vi.spyOn(store, 'recordToolResult').mockImplementation(() => {
      throw failure;
    });
    await expect(
      callbacks.onRequest(
        'item/tool/call',
        {
          threadId: 'provider-thread',
          turnId: 'turn-1',
          callId: 'executed',
          tool: 'Read',
          arguments: {},
        },
        new AbortController().signal,
      ),
    ).rejects.toBe(failure);
    callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledOnce());
    expect(c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
    expect(requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    expect(store.read('app', getBinding()).recovery).toBe(1);
    expect(execute).toHaveBeenCalledOnce();
  },
);

it('keeps authority revocation fenced after a proven pre-execution refusal', async () => {
  const authorize = vi.fn(async () => {});
  const args: Parameters<typeof setup> = [];
  args[25] = authorize;
  const { c, callbacks, execute, requests, onClosed } = await setup(...args);
  await c.send({ id: 'refused', prompt: 'read' });
  await c.send({ id: 'after-revocation', prompt: 'continue' });
  const revoked = new Error('Retained authorization revoked');
  authorize.mockResolvedValueOnce(undefined).mockRejectedValueOnce(revoked);
  await expect(
    callbacks.onRequest(
      'item/tool/call',
      {
        threadId: 'provider-thread',
        turnId: 'turn-1',
        callId: 'refused',
        tool: 'Unknown',
        arguments: {},
      },
      new AbortController().signal,
    ),
  ).rejects.toBe(revoked);
  expect(onClosed).toHaveBeenCalledOnce();
  expect(c.queue().find(({ id }) => id === 'after-revocation')?.status).toBe('queued');
  expect(requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(execute).not.toHaveBeenCalled();
});

it('interrupts the current turn, keeps queued follow-ups paused, and cancels a pending host tool', async () => {
  const { c, callbacks, execute, requests } = await setup();
  await c.send({ id: 'a', prompt: 'read' });
  await c.send({ id: 'b', prompt: 'next' });
  let toolSignal!: AbortSignal;
  execute.mockImplementation((_name, _input, signal) => {
    toolSignal = signal;
    return new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve({ content: 'cancelled', isError: true })),
    );
  });
  const tool = callbacks.onRequest(
    'item/tool/call',
    {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'call',
      namespace: null,
      tool: 'Read',
      arguments: {},
    },
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(toolSignal).toBeDefined());
  await c.interrupt();
  await tool;
  expect(toolSignal.aborted).toBe(true);
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  expect(c.queue().map((q) => q.status)).toEqual(['interrupted', 'queued']);
});

it('reconnects settled idle work on a new send and preserves saved FIFO ordering', async () => {
  const { c, callbacks, requests } = await setup();
  await c.send({ id: 'a', prompt: 'hello' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  c.enqueue({ id: 'b', prompt: 'already sent' });
  callbacks.onClose(new Error('process lost'));
  expect(c.isPaused()).toBe(true);
  await c.send({ id: 'c', prompt: 'send now' });

  expect(requests.filter((request) => request.method === 'thread/resume')).toHaveLength(1);
  expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(2);
  expect(requests.filter((request) => request.method === 'turn/start')[1].params.input).toEqual([
    { type: 'text', text: 'already sent' },
  ]);
  expect(c.queue().map((q) => q.status)).toEqual(['completed', 'running', 'queued']);
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-2', status: 'completed' },
  });
  await vi.waitFor(() =>
    expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(3),
  );
  expect(requests.filter((request) => request.method === 'turn/start')[2].params.input).toEqual([
    { type: 'text', text: 'send now' },
  ]);
});

it('retains the event mapper across same-thread reconnect so replayed reasoning is not duplicated', async () => {
  const { c, callbacks, rpc, events } = await setup();
  await c.send({ id: 'a', prompt: 'hello' });
  const started = {
    threadId: 'provider-thread',
    item: { type: 'reasoning', id: 'reasoning-1' },
  };
  callbacks.onNotification('item/started', started);
  callbacks.onNotification('item/reasoning/summaryTextDelta', {
    threadId: 'provider-thread',
    itemId: 'reasoning-1',
    summaryIndex: 0,
    delta: 'Checked ',
  });

  const request = rpc.request.getMockImplementation()!;
  rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/resume') {
      callbacks.onNotification('item/started', started);
      callbacks.onNotification('item/reasoning/summaryTextDelta', {
        threadId: 'provider-thread',
        itemId: 'reasoning-1',
        summaryIndex: 0,
        delta: 'Checked ',
      });
      callbacks.onNotification('item/completed', {
        threadId: 'provider-thread',
        item: { type: 'reasoning', id: 'reasoning-1', summary: ['Checked the file'] },
      });
    }
    return request(method, params);
  });

  callbacks.onNotification('item/completed', {
    threadId: 'provider-thread',
    item: { type: 'reasoning', id: 'reasoning-1', summary: ['Checked the file'] },
  });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  callbacks.onClose(new Error('process lost'));
  await c.send({ id: 'b', prompt: 'continue' });

  expect(events.filter((event) => event.type === 'assistant')).toEqual([
    expect.objectContaining({
      message: { content: [{ type: 'thinking', thinking: 'Checked the file' }] },
    }),
  ]);
  expect(
    events
      .filter((event) => event.type === 'stream_event')
      .map((event) => event.event as { type: string; delta?: { thinking?: string } })
      .filter((event) => event.type === 'content_block_delta')
      .map((event) => event.delta?.thinking),
  ).toEqual(['Checked ', 'the file']);
});

it('recovers an idle dead transport before persisting the explicit send', async () => {
  const beforeReconnect = vi.fn(async () => {});
  const { c, callbacks, rpc, requests, onError, onTransportClosed } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    async () => binding,
    beforeReconnect,
  );
  const request = rpc.request.getMockImplementation()!;
  let failProbe = true;
  rpc.request.mockImplementation(async (method, params) => {
    if (method === 'config/read' && failProbe) {
      failProbe = false;
      callbacks.onClose(new Error('idle relay broke on first write'));
      throw new Error('connection closed');
    }
    return request(method, params);
  });

  const onEnqueued = vi.fn(() => {
    expect(c.queue().map((command) => command.status)).toEqual(['queued']);
    expect(beforeReconnect).not.toHaveBeenCalled();
  });
  await c.send({ id: 'after-idle', prompt: 'continue' }, onEnqueued);

  expect(onEnqueued).toHaveBeenCalledOnce();
  expect(requests.filter((request) => request.method === 'thread/resume')).toHaveLength(1);
  expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  expect(beforeReconnect).toHaveBeenCalledOnce();
  expect(c.queue().map((command) => command.status)).toEqual(['running']);
  expect(c.isPaused()).toBe(false);
  expect(onError).not.toHaveBeenCalled();
  expect(onTransportClosed).toHaveBeenCalledWith({ activeTurn: false, reason: 'closed' });
});

it.each(['timeout', 'cancel'] as const)(
  'settles an idle probe %s and closes its generation when a recovery observer throws',
  async (phase) => {
    const beforeReconnect = vi.fn(async () => {});
    const f = await setup(undefined, undefined, undefined, undefined, undefined, beforeReconnect);
    vi.useFakeTimers();
    f.conversationOptions.onTransportClosed = () => {
      throw new Error('private observer failure');
    };
    f.rpc.request.mockImplementation(async () => new Promise(() => {}));
    const controller = new AbortController();
    const admission = f.c.admitExplicitSend(
      { id: 'observer-failed', prompt: 'must not dispatch' },
      controller.signal,
    );
    const check =
      phase === 'cancel'
        ? expect(admission).rejects.toMatchObject({ name: 'AbortError' })
        : expect(admission).rejects.toThrow('Codex idle transport recovery failed');
    await vi.advanceTimersByTimeAsync(0);
    if (phase === 'cancel') controller.abort();
    else await vi.advanceTimersByTimeAsync(2000);
    await check;
    expect(f.rpc.close).toHaveBeenCalledOnce();
    expect(f.c.queue()).toEqual([]);
    expect(beforeReconnect).not.toHaveBeenCalled();
    f.callbacks.onNotification('turn/started', {
      threadId: 'provider-thread',
      turn: { id: 'late-old' },
    });
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30000);
    expect(f.rpc.close).toHaveBeenCalledOnce();
  },
);

it('rejects idle admission when recovery persistence fails even if the error observer returns', async () => {
  const f = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    vi.fn(async () => {}),
  );
  vi.useFakeTimers();
  vi.spyOn(f.conversationOptions.store, 'pauseForRecovery').mockImplementation(() => {
    throw new Error('private persistence failure');
  });
  f.rpc.request.mockImplementation(async () => new Promise(() => {}));
  const admission = f.c.admitExplicitSend({ id: 'persistence-failed', prompt: 'must not enqueue' });
  const check = expect(admission).rejects.toThrow('Codex idle transport recovery failed');
  await vi.advanceTimersByTimeAsync(2000);
  await check;
  expect(f.rpc.close).toHaveBeenCalledOnce();
  expect(f.c.queue()).toEqual([]);
});

it.each(['host', 'openshell'] as const)(
  'bounds a silent %s idle probe, retires it before reconnect, and ignores its late reply',
  async (route) => {
    const beforeReconnect = vi.fn(async () => {});
    const f = await setup(
      undefined,
      undefined,
      undefined,
      undefined,
      async () => binding,
      route === 'openshell' ? beforeReconnect : undefined,
    );
    f.conversationOptions.idleProbeTimeoutMs = 2000;
    vi.useFakeTimers();
    const request = f.rpc.request.getMockImplementation()!;
    let release!: () => void;
    let held = true;
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'config/read' && held) {
        held = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return request(method, params);
    });
    beforeReconnect.mockImplementation(async () => {
      expect(f.rpc.close).toHaveBeenCalledOnce();
      expect(f.c.isPaused()).toBe(true);
    });
    const send = f.c.send({ id: 'bounded-idle', prompt: 'continue' });
    await vi.advanceTimersByTimeAsync(1999);
    expect(f.c.queue()).toEqual([]);
    expect(f.rpc.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(beforeReconnect).toHaveBeenCalledTimes(route === 'openshell' ? 1 : 0);
    expect(f.rpc.close).toHaveBeenCalledOnce();
    await send;
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    expect(f.c.queue().map(({ status }) => status)).toEqual(['running']);
    release();
    await vi.advanceTimersByTimeAsync(30000);
    expect(f.rpc.close).toHaveBeenCalledOnce();
    expect(f.c.isPaused()).toBe(false);
    expect(f.onError).not.toHaveBeenCalled();
    vi.useRealTimers();
  },
);

it('does not admit a new command after an owned terminal idle transport expires', async () => {
  const args: Parameters<typeof setup> = [];
  args[29] = 'terminal';
  const f = await setup(...args);
  vi.useFakeTimers();
  f.rpc.request.mockImplementation(async () => new Promise(() => {}));
  const admission = f.c.admitExplicitSend({ id: 'terminal-expired', prompt: 'must not enqueue' });
  const check = expect(admission).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(2000);
  await check;
  expect(f.c.queue()).toEqual([]);
  expect(f.rpc.close).toHaveBeenCalledOnce();
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
});

it('queues an explicit follow-up without applying the idle deadline to a busy turn', async () => {
  const f = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    vi.fn(async () => {}),
  );
  await f.c.send({ id: 'busy', prompt: 'working' });
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockClear();
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'config/read') return new Promise(() => {});
    return request(method, params);
  });
  const send = f.c.send({ id: 'follow-up', prompt: 'next' });
  await Promise.resolve();
  await Promise.resolve();
  expect(f.rpc.request.mock.calls.some(([method]) => method === 'config/read')).toBe(false);
  await send;
  expect(f.c.queue().map(({ status }) => status)).toEqual(['running', 'queued']);
  expect(f.rpc.close).not.toHaveBeenCalled();
});

it('records which commands were queued behind another one', async () => {
  const f = await setup();
  const queued: Array<[string, boolean | undefined]> = [];
  f.conversationOptions.onCommandQueued = (id, behindTurn) => queued.push([id, behindTurn]);
  await f.c.send({ id: 'idle', prompt: 'Starts at once' });
  await f.c.send({ id: 'next', prompt: 'Waits' });
  await f.c.send({ id: 'last', prompt: 'Waits too' });
  expect(queued).toEqual([
    ['idle', false],
    ['next', true],
    ['last', true],
  ]);
});

it('reports transport loss during an active turn and preserves its unknown outcome', async () => {
  const { c, callbacks, onError } = await setup();
  await c.send({ id: 'active-loss', prompt: 'hello' });
  callbacks.onClose(new Error('connection closed'));
  expect(onError).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'Codex transport disconnected; recovery is available' }),
  );
  expect(c.isPaused()).toBe(true);
  expect(c.queue()[0]).toMatchObject({ status: 'interrupted' });
});

it('reports the reviewed workspace failure through the owned terminal conversation and durable reporter', async () => {
  const f = await setupOwnedRefusal(undefined, 'terminal');
  const history = new EventStore(':memory:');
  try {
    history.upsertSession({ sessionId: 'app', cwd: '/workspace' });
    history.insertSendCommand('branch-loss', 'app', { text: 'work' });
    const saved = history.getSendCommand('branch-loss');
    f.onError.mockImplementation((error) =>
      reportRetainedRuntimeFailure({
        store: history,
        sessionId: 'app',
        commandId: 'branch-loss',
        error,
      }),
    );
    await f.c.send({ id: 'branch-loss', prompt: 'work' });
    await f.c.send({ id: 'saved-next', prompt: 'next' });
    const failure = new SessionRuntimeError('workspace_branch_changed', {
      cause: Error('SECRET /private/checkout'),
    });
    f.callbacks.onClose(failure);
    f.callbacks.onClose(new CodexTransportError('connection'));
    expect(f.onError).toHaveBeenCalledOnce();
    expect(f.onError).toHaveBeenCalledWith(failure);
    const errors = history.getSessionEvents('app').filter((event) => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].payload).toMatchObject({
      error: expect.stringContaining('assigned task branch'),
      runtimeFailure: {
        runtimeFailureCode: 'workspace_branch_changed',
        diagnosticId: failure.diagnosticId,
      },
    });
    expect(JSON.stringify(errors)).not.toMatch(/SECRET|private/);
    expect(history.getSendCommand('branch-loss')).toEqual(saved);
    expect(f.c.queue().map(({ status }) => status)).toEqual(['interrupted', 'queued']);
    expect(f.store.commandLifecycle('app', f.getBinding(), 'branch-loss')).toMatchObject({
      state: 'ambiguous_effect',
    });
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  } finally {
    history.close();
  }
});

it.each(['typed', 'unclassified', 'observer-failure'] as const)(
  'reports an owned terminal transport interruption once before a subsequent send (%s)',
  async (kind) => {
    const f = await setupTerminalTransport();
    await f.c.send({ id: 'active-loss', prompt: 'work' });
    await f.c.send({ id: 'saved-follow-up', prompt: 'next' });
    const failure =
      kind === 'typed'
        ? new CodexTransportError('connection', { reason: 'stream_error', stream: 'stdout' })
        : new Error('SECRET /private/provider-frame');
    if (kind === 'observer-failure')
      f.onTransportClosed.mockImplementationOnce(() => {
        throw new Error('observer unavailable');
      });
    const close = () => f.callbacks.onClose(failure);
    if (kind === 'observer-failure') expect(close).toThrow('observer unavailable');
    else close();
    f.callbacks.onClose(failure);
    expect(f.onError).toHaveBeenCalledOnce();
    const reported = f.onError.mock.calls[0][0];
    expect(reported).toBeInstanceOf(CodexTransportError);
    expect(reported.message).not.toMatch(/SECRET|private/);
    if (kind === 'typed') expect(reported).toBe(failure);
    expect(f.onClosed).toHaveBeenCalledOnce();
    expect(f.rpc.close).toHaveBeenCalledOnce();
    expect(f.c.queue().map(({ status }) => status)).toEqual(['interrupted', 'queued']);
    expect(f.store.commandLifecycle('app', f.getBinding(), 'active-loss')).toMatchObject({
      state: 'ambiguous_effect',
      nextAction: 'reconcile_native_outcome',
    });
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  },
);

it.each(['idle', 'explicit-stop', 'completed'] as const)(
  'does not report an owned terminal %s as a transport interruption',
  async (kind) => {
    const f = await setupTerminalTransport();
    if (kind !== 'idle') await f.c.send({ id: 'work', prompt: 'work' });
    if (kind === 'completed') {
      f.callbacks.onNotification('turn/completed', {
        threadId: f.getProviderThread(),
        turn: { id: 'turn-1', status: 'completed' },
      });
    }
    if (kind === 'explicit-stop') f.c.close();
    f.callbacks.onClose(new CodexTransportError('connection'));
    expect(f.onClosed).toHaveBeenCalledOnce();
    expect(f.onError).not.toHaveBeenCalled();
  },
);

it('retains an owned active disconnect for both live viewers and reopened history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-terminal-disconnect-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'events.db');
  let history = new EventStore(file);
  cleanup.push(() => history.close());
  history.upsertSession({ sessionId: 'app', cwd: dir });
  const driver = { isOpen: () => true, send: vi.fn() };
  const watcher = { isOpen: () => true, send: vi.fn() };
  const f = await setupTerminalTransport();
  f.onError.mockImplementation((error) =>
    reportRetainedRuntimeFailure({
      store: history,
      sessionId: 'app',
      session: { transport: driver, observers: new Set([watcher]) },
      error,
      describe: (value) => codexRuntimeDiagnostic(value)!,
    }),
  );
  await f.c.send({ id: 'active-loss', prompt: 'work' });
  f.callbacks.onClose(new Error('SECRET upstream frame'));
  expect(driver.send).toHaveBeenCalledOnce();
  expect(watcher.send).toHaveBeenCalledWith(driver.send.mock.calls[0][0]);
  history.close();
  history = new EventStore(file);
  const errors = history.getSessionEvents('app').filter(({ type }) => type === 'error');
  expect(errors).toHaveLength(1);
  expect(errors[0].payload.error).toContain('Inspect conversation recovery');
  expect(JSON.stringify(errors)).not.toContain('SECRET');
});

it('retires a cancelled silent idle probe so its old RPC timer cannot interrupt a later turn', async () => {
  const f = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    vi.fn(async () => {}),
  );
  vi.useFakeTimers();
  const request = f.rpc.request.getMockImplementation()!;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let held = true;
  f.rpc.close.mockImplementation(() => clearTimeout(timer));
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'config/read' && held) {
      held = false;
      return new Promise((_, reject) => {
        timer = setTimeout(() => {
          f.callbacks.onClose(new Error('old RPC timed out'));
          reject(new Error('timeout'));
        }, 30000);
      });
    }
    return request(method, params);
  });
  const controller = new AbortController();
  const admission = f.c.admitExplicitSend(
    { id: 'cancelled-silent', prompt: 'do not send' },
    controller.signal,
  );
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await expect(admission).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.rpc.close).toHaveBeenCalledOnce();
  await f.c.send({ id: 'later', prompt: 'continue' });
  await vi.advanceTimersByTimeAsync(30000);
  expect(f.c.queue().map(({ id, status }) => ({ id, status }))).toEqual([
    { id: 'later', status: 'running' },
  ]);
  expect(f.c.isPaused()).toBe(false);
  vi.useRealTimers();
});

it('does not persist an explicit send cancelled during its transport probe', async () => {
  const beforeReconnect = vi.fn(async () => {});
  const { c, rpc } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    beforeReconnect,
  );
  const request = rpc.request.getMockImplementation()!;
  let releaseProbe!: () => void;
  const probeBlocked = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  let blockNextProbe = true;
  rpc.request.mockImplementation(async (method, params) => {
    if (method === 'config/read' && blockNextProbe) {
      blockNextProbe = false;
      await probeBlocked;
    }
    return request(method, params);
  });

  const controller = new AbortController();
  const admission = c.admitExplicitSend(
    { id: 'cancelled', prompt: 'do not persist this' },
    controller.signal,
  );
  await vi.waitFor(() =>
    expect(rpc.request.mock.calls.some(([method]) => method === 'config/read')).toBe(true),
  );

  controller.abort();
  await expect(admission).rejects.toMatchObject({ name: 'AbortError' });
  await expect(c.admitExplicitSend({ id: 'next', prompt: 'admit immediately' })).resolves.toEqual({
    model: 'test-model',
    reasoningEffort: undefined,
  });
  expect(c.queue().map((command) => command.id)).toEqual(['next']);
  releaseProbe();
});

it('fences uncorroborated plain transport effects through automatic, manual and cold recovery', async () => {
  const old = await setup();
  vi.useFakeTimers();
  await old.c.send({ id: 'legacy-unknown', prompt: 'work' });
  await old.c.send({ id: 'legacy-saved', prompt: 'later' });
  old.callbacks.onClose(new CodexTransportError('connection'));
  await vi.advanceTimersByTimeAsync(20000);
  await expect(old.c.acknowledgeRecovery()).rejects.toThrow(/phase|effect/);
  expect(old.store.read('app', old.getBinding()).recovery).toBe(1);
  expect(old.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  old.c.close();
  old.store.recoverAtStartup();
  const restored = await setup(old.store);
  await expect(restored.c.send({ id: 'legacy-new-intent', prompt: 'new' })).rejects.toThrow(
    /phase|effect/,
  );
  expect(restored.c.queue().map(({ status }) => status)).toEqual([
    'interrupted',
    'queued',
    'queued',
  ]);
  expect(restored.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
  vi.useRealTimers();
});

it('retains interrupted unknown effects after manual reconnect even without later queued work', async () => {
  const { c, callbacks, requests } = await setup();
  await c.send({ id: 'a', prompt: 'hello' });
  callbacks.onClose(new Error('process lost'));

  expect(c.queue().map((command) => command.status)).toEqual(['interrupted']);
  await expect(c.acknowledgeRecovery()).rejects.toThrow(/phase|effect/);

  expect(requests.filter((request) => request.method === 'thread/resume')).toHaveLength(1);
  expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  expect(c.isPaused()).toBe(true);
});

it('reports workspace startup only until reconnect completes, not through the new turn', async () => {
  let release!: () => void;
  const beforeReconnect = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const { c, callbacks } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    beforeReconnect,
  );
  await c.send({ id: 'first', prompt: 'first' });
  callbacks.onClose(new Error('process lost'));
  const send = c.send({ id: 'next', prompt: 'next' });
  await vi.waitFor(() => expect(c.getRecoveryPhase()).toBe('starting_workspace'));
  expect(c.isRecovering()).toBe(true);
  release();
  await expect(send).rejects.toThrow(/phase|effect/);
  expect(c.isRecovering()).toBe(false);
  expect(c.getRecoveryPhase()).toBeUndefined();
});

it('treats transport loss during turn startup as paused recovery instead of a fatal send', async () => {
  const { c, callbacks, onClosed, rpc, requests } = await setup();
  const request = rpc.request.getMockImplementation()!;
  let rejectPending!: (error: Error) => void;
  let first = true;
  rpc.request.mockImplementation(async (method, params) => {
    if (method !== 'turn/start' || !first) return request(method, params);
    first = false;
    requests.push({ method, params });
    return new Promise((_, reject) => {
      rejectPending = reject;
    });
  });

  const send = c.send({ id: 'pending-start', prompt: 'hello' });
  await vi.waitFor(() => expect(requests.some((r) => r.method === 'turn/start')).toBe(true));
  c.enqueue({ id: 'after-recovery', prompt: 'continue safely' });
  callbacks.onClose(new Error('transport lost during turn/start'));
  rejectPending(new Error('old transport request failed'));

  await expect(send).resolves.toBeUndefined();
  expect(c.isPaused()).toBe(true);
  expect(onClosed).not.toHaveBeenCalled();
  expect(c.queue().map((command) => command.status)).toEqual(['failed', 'queued']);

  await expect(c.acknowledgeRecovery()).rejects.toThrow(/phase|effect/);
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  expect(c.queue().map((command) => command.status)).toEqual(['failed', 'queued']);
});

it('re-establishes the external sandbox before recreating a recovery transport', async () => {
  const beforeReconnect = vi.fn(async () => {});
  const { c, callbacks } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    beforeReconnect,
  );
  callbacks.onClose(new Error('sandbox stopped'));
  await c.acknowledgeRecovery();
  expect(beforeReconnect).toHaveBeenCalledOnce();
});

it('shares one reconnect across concurrent recovery acknowledgements', async () => {
  let release!: () => void;
  const beforeReconnect = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const { c, callbacks, requests } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    beforeReconnect,
  );
  callbacks.onClose(new Error('sandbox stopped'));

  const first = c.acknowledgeRecovery();
  const second = c.acknowledgeRecovery();
  await vi.waitFor(() => expect(beforeReconnect).toHaveBeenCalledOnce());
  release();
  await Promise.all([first, second]);

  expect(requests.filter((request) => request.method === 'thread/resume')).toHaveLength(1);
});

it('pins an allowed model to each queued command while retaining the subscription binding', async () => {
  const { c, callbacks, requests } = await setup();
  await c.send({ id: 'first', prompt: 'one', model: 'test-model' });
  await c.send({ id: 'second', prompt: 'two', model: 'other-model' });
  expect(c.queue().map((q) => q.model)).toEqual(['test-model', 'other-model']);
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(2));
  expect(requests.filter((r) => r.method === 'turn/start').map((r) => r.params.model)).toEqual([
    'test-model',
    'other-model',
  ]);
  await expect(c.send({ id: 'bad', prompt: 'no', model: 'unavailable' })).rejects.toThrow(
    'unavailable',
  );
  expect(c.queue()).toHaveLength(2);
});

it('keeps the last selected model for follow-ups that omit a model and deduplicates older retries', async () => {
  const { c } = await setup();
  await c.send({ id: 'first', prompt: 'one' });
  await c.send({ id: 'second', prompt: 'two', model: 'other-model' });
  await c.send({ id: 'third', prompt: 'three' });
  expect(c.queue().map((q) => q.model)).toEqual(['test-model', 'other-model', 'other-model']);
  await c.send({ id: 'first', prompt: 'one' });
  expect(c.queue()).toHaveLength(3);
});

it('serializes rapid model-selection admission against the durable queue', async () => {
  const { c, rpc } = await setup();
  const request = rpc.request.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let firstProbe = true;
  rpc.request.mockImplementation(async (method, params) => {
    if (method === 'config/read' && firstProbe) {
      firstProbe = false;
      await gate;
    }
    return request(method, params);
  });

  const first = c.admitExplicitSend({
    id: 'model-switch',
    prompt: 'switch',
    model: 'other-model',
    reasoningEffort: 'high',
  });
  const second = c.admitExplicitSend({
    id: 'model-follow-up',
    prompt: 'continue',
    model: 'other-model',
  });
  release();

  await Promise.all([first, second]);
  expect(c.queue().map(({ model, reasoningEffort }) => ({ model, reasoningEffort }))).toEqual([
    { model: 'other-model', reasoningEffort: 'high' },
    { model: 'other-model', reasoningEffort: undefined },
  ]);
});

it('retains early completion until the start response confirms its turn identity', async () => {
  const { c, rpc, callbacks } = await setup();
  const request = rpc.request.getMockImplementation()!;
  rpc.request.mockImplementation(async (method, params) => {
    if (method !== 'turn/start') return request(method, params);
    callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'early', status: 'completed' },
    });
    return { turn: { id: 'early' } };
  });
  await c.send({ id: 'early-command', prompt: 'hello' });
  expect(c.queue()[0].status).toBe('completed');
});

it('ignores unrelated buffered completion when accepting the current turn', async () => {
  const { c, rpc, callbacks } = await setup();
  const request = rpc.request.getMockImplementation()!;
  rpc.request.mockImplementation(async (method, params) => {
    if (method !== 'turn/start') return request(method, params);
    callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'stale', status: 'completed' },
    });
    callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'stale', status: 'failed' },
    });
    return { turn: { id: 'current' } };
  });
  await c.send({ id: 'current-command', prompt: 'mock' });
  expect(c.queue()[0].status).toBe('running');
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'current', status: 'completed' },
  });
  expect(c.queue()[0].status).toBe('completed');
});

it('keeps interrupted effects fenced when a new send explicitly requests recovery', async () => {
  const { c, callbacks, requests } = await setup();
  await c.send({ id: 'first', prompt: 'first' });
  callbacks.onClose(new Error('process lost'));
  expect(c.isPaused()).toBe(true);
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  expect(requests.filter((r) => r.method === 'thread/resume')).toHaveLength(0);
  await expect(c.send({ id: 'second', prompt: 'second' })).rejects.toThrow(/phase|effect/);
  expect(c.isPaused()).toBe(true);
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  expect(c.queue().map((q) => q.status)).toEqual(['interrupted', 'queued']);
});

it('reconnects a failed provider while keeping an uncorroborated queued follow-up held', async () => {
  const beforeReconnect = vi.fn(async () => {});
  const { c, callbacks, requests, rpc } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    beforeReconnect,
  );
  await c.send({ id: 'failed-turn', prompt: 'first' });
  await c.send({ id: 'saved-follow-up', prompt: 'second' });

  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-1',
      status: 'failed',
      error: { message: 'stream disconnected before completion' },
    },
  });

  await vi.waitFor(() => expect(beforeReconnect).toHaveBeenCalledOnce());
  await expect(c.acknowledgeRecovery()).rejects.toThrow(/phase|effect/);
  expect(rpc.close).toHaveBeenCalledOnce();
  expect(c.isPaused()).toBe(true);
  expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  expect(c.queue().map(({ id, status }) => ({ id, status }))).toEqual([
    { id: 'failed-turn', status: 'failed' },
    { id: 'saved-follow-up', status: 'queued' },
  ]);
});

it('retains the saved checkpoint and new input when old provider effects are uncorroborated', async () => {
  const beforeReconnect = vi.fn(async () => {});
  const { c, callbacks, requests, rpc, store, getProviderThread } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    async () => binding,
    beforeReconnect,
  );
  store.setWebSearchGrant('app', binding, 0, 'denied', 123);
  await c.send({ id: 'good', prompt: 'establish context' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await c.send({ id: 'poisoned', prompt: 'partly execute tools' });
  callbacks.onNotification('turn/completed', {
    threadId: getProviderThread(),
    turn: {
      id: 'turn-2',
      status: 'failed',
      error: { message: 'stream disconnected before completion' },
    },
  });

  expect(store.read('app', binding)).toMatchObject({
    threadId: 'provider-thread',
    threadGeneration: 0,
    lastCompletedTurnId: 'turn-1',
    recoveryStrategy: 'fork',
  });

  await expect(c.send({ id: 'after-rollover', prompt: 'continue safely' })).rejects.toThrow(
    /phase|effect/,
  );
  expect(beforeReconnect).toHaveBeenCalledOnce();
  expect(rpc.close).toHaveBeenCalledOnce();
  expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(2);
  expect(c.queue().map(({ id, status }) => ({ id, status }))).toEqual([
    { id: 'good', status: 'completed' },
    { id: 'poisoned', status: 'failed' },
    { id: 'after-rollover', status: 'queued' },
  ]);
});

it('observes the provider latest checkpoint without releasing unknown prior effects', async () => {
  const { c, callbacks, rpc, requests, store } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    async () => binding,
    async () => {},
  );
  await c.send({ id: 'persisted', prompt: 'persist this completion' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await c.send({ id: 'failed', prompt: 'trigger recovery' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-2',
      status: 'failed',
      error: { message: 'stream disconnected before completion' },
    },
  });
  const request = rpc.request.getMockImplementation()!;
  rpc.request.mockImplementation(async (method, params) => {
    const result = await request(method, params);
    if (method !== 'thread/turns/list') return result;
    if (!params.cursor)
      return {
        data: [
          { id: 'turn-2', status: 'failed' },
          { id: 'newer-incomplete-turn', status: 'interrupted' },
        ],
        nextCursor: 'older-page',
      };
    return {
      data: [
        { id: 'provider-only-completion', status: 'completed' },
        { id: 'turn-1', status: 'completed' },
      ],
      nextCursor: null,
    };
  });

  await expect(
    c.send({ id: 'after-rollover', prompt: 'continue from provider truth' }),
  ).rejects.toThrow(/phase|effect/);

  expect(requests.find(({ method }) => method === 'thread/fork')?.params).toMatchObject({
    threadId: 'provider-thread',
    lastTurnId: 'provider-only-completion',
    excludeTurns: true,
  });
  expect(requests.filter(({ method }) => method === 'thread/turns/list')).toEqual([
    {
      method: 'thread/turns/list',
      params: {
        threadId: 'provider-thread',
        limit: 64,
        sortDirection: 'desc',
        itemsView: 'notLoaded',
      },
    },
    {
      method: 'thread/turns/list',
      params: {
        threadId: 'provider-thread',
        limit: 64,
        sortDirection: 'desc',
        itemsView: 'notLoaded',
        cursor: 'older-page',
      },
    },
  ]);
  expect(requests.some(({ method }) => method === 'thread/read')).toBe(false);
  expect(store.read('app', binding)).toMatchObject({
    threadId: 'provider-thread-fork-1',
    lastCompletedTurnId: 'provider-only-completion',
  });
});

it('keeps rejected turn admission effects fenced without an accepted negative-effect receipt', async () => {
  const beforeReconnect = vi.fn(async () => {});
  const { c, rpc, requests, store } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    async () => binding,
    beforeReconnect,
  );
  const request = rpc.request.getMockImplementation()!;
  let rejectTurn = true;
  rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/start' && rejectTurn) {
      rejectTurn = false;
      throw new CodexRequestError('turn/start', 'thread_state', -32000);
    }
    return request(method, params);
  });

  await expect(c.send({ id: 'rejected', prompt: 'first' })).rejects.toBeInstanceOf(
    CodexRequestError,
  );
  expect(store.read('app', binding).recoveryStrategy).toBe('fork');

  await expect(c.send({ id: 'after-rejection', prompt: 'continue' })).rejects.toThrow(
    /phase|effect/,
  );
  expect(beforeReconnect).toHaveBeenCalledOnce();
  expect(requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
  expect(c.queue().map(({ id, status }) => ({ id, status }))).toEqual([
    { id: 'rejected', status: 'failed' },
    { id: 'after-rejection', status: 'queued' },
  ]);
});

it('never probes saved follow-ups while failed provider effects remain uncorroborated', async () => {
  const beforeReconnect = vi.fn(async () => {});
  const { c, callbacks, requests, rpc, getProviderThread } = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    beforeReconnect,
  );
  await c.send({ id: 'first', prompt: 'first' });
  await c.send({ id: 'probe', prompt: 'second' });
  await c.send({ id: 'preserved', prompt: 'third' });

  callbacks.onNotification('turn/completed', {
    threadId: getProviderThread(),
    turn: {
      id: 'turn-1',
      status: 'failed',
      error: { message: 'stream disconnected before completion' },
    },
  });
  await vi.waitFor(() => expect(beforeReconnect).toHaveBeenCalledOnce());
  await expect(c.acknowledgeRecovery()).rejects.toThrow(/phase|effect/);
  expect(rpc.close).toHaveBeenCalledOnce();
  expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  expect(c.isPaused()).toBe(true);
  expect(c.queue().map(({ id, status }) => ({ id, status }))).toEqual([
    { id: 'first', status: 'failed' },
    { id: 'probe', status: 'queued' },
    { id: 'preserved', status: 'queued' },
  ]);
});

it('keeps non-transport provider failures paused for explicit review', async () => {
  const { c, callbacks, requests, rpc } = await setup();
  await c.send({ id: 'failed-turn', prompt: 'first' });
  await c.send({ id: 'saved-follow-up', prompt: 'second' });

  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-1',
      status: 'failed',
      error: { message: 'context_length_exceeded' },
    },
  });
  await Promise.resolve();

  expect(rpc.close).not.toHaveBeenCalled();
  expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  expect(c.isPaused()).toBe(true);
  expect(c.queue().map((command) => command.status)).toEqual(['failed', 'queued']);
});

it('tolerates the transport closing while interrupt is in flight', async () => {
  const { c, rpc } = await setup();
  await c.send({ id: 'first', prompt: 'hello' });
  rpc.request.mockImplementation(async () => {
    c.close();
    throw new Error('connection closed');
  });
  await expect(c.interrupt()).resolves.toBeUndefined();
});

it('restores durable queued work and grants without releasing unknown retired effects', async () => {
  const old = await setup();
  old.store.setWebSearchGrant('app', old.getBinding(), 0, 'allowed', 123);
  await old.c.send({ id: 'first', prompt: 'first' });
  await old.c.send({ id: 'next', prompt: 'next' });
  old.c.close();
  const resumed = await setup(old.store);
  expect(resumed.requests.some((r) => r.method === 'thread/resume')).toBe(true);
  expect(resumed.requests.find((r) => r.method === 'thread/resume')?.params).toMatchObject({
    config: { web_search: 'live' },
  });
  expect(resumed.requests.find((r) => r.method === 'thread/resume')?.params).not.toHaveProperty(
    'dynamicTools',
  );
  expect(resumed.requests.some((r) => r.method === 'turn/start')).toBe(false);
  expect(resumed.c.isPaused()).toBe(true);
  await expect(resumed.c.acknowledgeRecovery()).rejects.toThrow(/phase|effect/);
  expect(resumed.requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
  expect(resumed.c.queue().map((q) => q.status)).toEqual(['failed', 'queued']);
  resumed.c.close();
});

it('interrupts a turn that is created while turn/start is still in flight', async () => {
  const { c, callbacks, rpc, requests } = await setup();
  const request = rpc.request.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/interrupt') {
      requests.push({ method, params });
      callbacks.onNotification('turn/completed', {
        threadId: 'provider-thread',
        turn: { id: 'late-turn', status: 'interrupted' },
      });
      return {};
    }
    if (method !== 'turn/start') return request(method, params);
    requests.push({ method, params });
    await gate;
    return { turn: { id: 'late-turn' } };
  });
  const send = c.send({ id: 'late', prompt: 'hello' });
  await vi.waitFor(() => expect(requests.some((r) => r.method === 'turn/start')).toBe(true));
  await c.interrupt();
  release();
  await send;
  expect(requests).toContainEqual({
    method: 'turn/interrupt',
    params: { threadId: 'provider-thread', turnId: 'late-turn' },
  });
  expect(c.queue()[0].status).toBe('interrupted');
});

it('drains an early completion when interrupt races with the turn/start response', async () => {
  const { c, rpc, callbacks, requests } = await setup();
  const request = rpc.request.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  rpc.request.mockImplementation(async (method, params) => {
    if (method !== 'turn/start' || !first) return request(method, params);
    first = false;
    requests.push({ method, params });
    callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'early-interrupted', status: 'completed' },
    });
    await gate;
    return { turn: { id: 'early-interrupted' } };
  });
  const send = c.send({ id: 'first', prompt: 'hello' });
  await vi.waitFor(() =>
    expect(requests.some((entry) => entry.method === 'turn/start')).toBe(true),
  );
  c.enqueue({ id: 'second', prompt: 'continue later' });
  await c.interrupt();
  release();
  await send;
  await c.acknowledgeRecovery();
  expect(requests.filter((entry) => entry.method === 'turn/start')).toHaveLength(2);
  expect(c.queue().map((command) => command.status)).toEqual(['completed', 'running']);
});

it('does not throw from a transport close callback when recovery persistence fails', async () => {
  const { c, callbacks, store, onClosed, onError } = await setup();
  await c.send({ id: 'active', prompt: 'hello' });
  vi.spyOn(store, 'pauseForRecovery').mockImplementation(() => {
    throw new Error('disk unavailable');
  });
  expect(() => callbacks.onClose(new Error('transport lost'))).not.toThrow();
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'disk unavailable' }));
  expect(onClosed).not.toHaveBeenCalled();
});

it('marks failed provider turns as errors without exposing provider diagnostics', async () => {
  const { c, callbacks, events, onError } = await setup();
  await c.send({ id: 'failed', prompt: 'hello' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-1',
      status: 'failed',
      error: { message: 'request failed for /private/credentials.json?token=secret' },
    },
  });
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'result', session_id: 'app', is_error: true }),
  );
  expect(onError).toHaveBeenCalledWith(
    expect.objectContaining({
      message: 'The provider rejected the configured account credentials or permissions.',
    }),
  );
  expect(c.isPaused()).toBe(true);
});

it('attaches a sanitized typed failure to a failed provider result', async () => {
  const { c, callbacks, events, onError } = await setup();
  await c.send({ id: 'overloaded', prompt: 'hello' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-1',
      status: 'failed',
      error: {
        message: 'We are experiencing high demand. Bearer sk-secret https://private.example',
        type: 'service_unavailable_error',
        code: 'server_is_overloaded',
        retry_after: 9,
      },
    },
  });

  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'result',
      session_id: 'app',
      is_error: true,
      provider_failure: {
        category: 'overloaded',
        code: 'server_is_overloaded',
        retryable: true,
        ambiguous: true,
        attempt: 1,
        correlationId: 'turn-1',
        retryAfterMs: 9_000,
        message:
          'The provider is temporarily unavailable or busy. Wait before trying a new turn. Inspect saved work before retrying.',
      },
    }),
  );
  expect(onError.mock.calls[0]?.[0]).toMatchObject({
    failure: expect.objectContaining({ category: 'overloaded', correlationId: 'turn-1' }),
  });
  expect(await c.retryLatestFailed()).toBe('too_early');
  expect(JSON.stringify(events)).not.toContain('sk-secret');
  expect(JSON.stringify(events)).not.toContain('private.example');
});

it('retries the saved failed command only after an explicit request', async () => {
  const { c, callbacks, requests, events } = await setup();
  await c.send({ id: 'retry-me', prompt: 'hello' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-1',
      status: 'failed',
      error: { message: 'high demand', code: 'server_is_overloaded' },
    },
  });
  expect(requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);

  expect(await c.retryLatestFailed(true)).toBe('queued');

  expect(requests.filter(({ method }) => method === 'turn/start')).toHaveLength(2);
  expect(c.queue().find(({ id }) => id === 'retry-me')?.status).toBe('running');
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-2',
      status: 'failed',
      error: { message: 'high demand', code: 'server_is_overloaded' },
    },
  });
  expect(events.at(-1)).toMatchObject({ provider_failure: { attempt: 2 } });
});

it('maps known failed-turn provider diagnostics without exposing provider payloads', () => {
  expect(
    codexTurnFailureDiagnostic({
      message: 'POST request body credential traffic denied for api.openai.com:443',
    }),
  ).toBe(
    'OpenShell denied the provider request because its credential-bearing body could not be inspected.',
  );
  expect(codexTurnFailureDiagnostic({ message: 'stream disconnected before completion' })).toBe(
    'The provider stream disconnected before completion.',
  );
  expect(
    codexTurnFailureDiagnostic({ message: 'Bearer sk-secret at https://private.example' }),
  ).toBe('The provider did not complete the turn.');
});

it('uses canonical display names while executing the original wire tool', async () => {
  const { c, callbacks, events, execute } = await setup(undefined, (name, input) => ({
    name: 'mcp__work__read',
    input,
  }));
  await c.send({ id: 'read', prompt: 'read' });
  await callbacks.onRequest(
    'item/tool/call',
    { threadId: 'provider-thread', turnId: 'turn-1', callId: 'tool', tool: 'Read', arguments: {} },
    new AbortController().signal,
  );
  expect(execute).toHaveBeenCalledWith(
    'Read',
    {},
    expect.anything(),
    expect.objectContaining({ turnId: 'turn-1', callId: 'tool' }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'stream_event',
      event: expect.objectContaining({
        content_block: expect.objectContaining({ name: 'mcp__work__read' }),
      }),
    }),
  );
});

it.each([
  ['mcp__task-board__TaskComplete', { summary: 'review complete' }, 'review complete'],
  ['mcp__task-board__TaskBlock', { reason: 'needs source access' }, 'needs source access'],
  [
    'mcp__telos__TelosUpdateItem',
    { itemId: 'item-42', status: 'done' },
    'Update Telos item-42: done',
  ],
] as const)(
  'projects integration activity arguments for %s without changing execution or replay identity',
  async (name, input, summary) => {
    const discovery = createIntegrationToolDiscovery({
      tools: [
        { name: 'wire_tool', description: 'Selected tool', input_schema: { type: 'object' } },
      ],
      displayName: () => name,
      assertCurrent: () => {},
      execute: async () => ({ content: 'ok', isError: false }),
    });
    const f = await setup(undefined, discovery.displayCall);
    f.conversationOptions.tools = discovery.definitions;
    const claim = vi.spyOn(f.store, 'claimTool');
    await f.c.send({ id: 'activity', prompt: 'update progress' });
    const detail = JSON.parse(
      (
        await discovery.execute(
          'DescribeIntegrationTool',
          { toolId: 'wire_tool' },
          new AbortController().signal,
        )
      ).content,
    );
    const envelope = {
      toolId: detail.toolId,
      catalogRevision: detail.catalogRevision,
      arguments: input,
    };
    await f.callbacks.onRequest(
      'item/tool/call',
      {
        threadId: 'provider-thread',
        turnId: 'turn-1',
        callId: 'tool',
        tool: 'InvokeIntegrationTool',
        arguments: envelope,
      },
      new AbortController().signal,
    );
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: 'stream_event',
        event: expect.objectContaining({
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
        }),
      }),
    );
    const activity = f.events.find(
      (event) =>
        event.type === 'assistant' &&
        (event.message as { content?: { name: string }[] })?.content?.[0]?.name === name,
    );
    const block = (
      activity?.message as { content: { name: string; input: Record<string, unknown> }[] }
    ).content[0];
    expect(block).toMatchObject({ name, input });
    expect(summarizeToolInput(block.name, block.input)).toBe(summary);
    expect(f.execute).toHaveBeenCalledWith(
      'InvokeIntegrationTool',
      envelope,
      expect.anything(),
      expect.objectContaining({ callId: 'tool' }),
    );
    expect(claim).toHaveBeenCalledWith('app', expect.anything(), 'activity', 'tool', {
      turnId: 'turn-1',
      toolName: 'InvokeIntegrationTool',
      requestHash: createHash('sha256').update(JSON.stringify(envelope)).digest('hex'),
    });
    f.c.close();
  },
);

it.each([undefined, '/sandbox/workspaces/task'])(
  'queries native skills only for the admitted cwd (%s) and rejects a revoked or cancelled metadata response',
  async (runtimeCwd) => {
    const f = await setup();
    f.conversationOptions.runtimeCwd = runtimeCwd;
    const skillCwd = runtimeCwd ?? '/workspace';
    await f.c.send({ id: 'skills', prompt: 'Use a relevant skill' });
    const response = {
      data: [
        {
          cwd: skillCwd,
          skills: [
            {
              name: 'jira',
              description: 'Search Jira',
              path: '/skills/jira/SKILL.md',
              enabled: true,
            },
          ],
          errors: [],
        },
      ],
    };
    const original = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation(async (method, params) =>
      method === 'skills/list' ? response : original(method, params),
    );
    let current = true;
    const assertCurrent = () => {
      if (!current) throw Error('revoked');
    };
    expect(
      await f.c.searchSkills(
        { query: 'jira', offset: 0, limit: 5 },
        new AbortController().signal,
        assertCurrent,
      ),
    ).toMatchObject({ total: 1, skills: [{ name: 'jira' }] });
    expect(f.rpc.request).toHaveBeenLastCalledWith('skills/list', {
      cwds: [skillCwd],
      forceReload: false,
    });
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'skills/list') {
        current = false;
        return response;
      }
      return original(method, params);
    });
    await expect(
      f.c.searchSkills(
        { query: '', offset: 0, limit: 5 },
        new AbortController().signal,
        assertCurrent,
      ),
    ).rejects.toThrow('revoked');
    current = true;
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'skills/list') {
        f.conversationOptions.runtimeCwd = '/sandbox/replaced-workspace';
        return response;
      }
      return original(method, params);
    });
    await expect(
      f.c.searchSkills(
        { query: '', offset: 0, limit: 5 },
        new AbortController().signal,
        assertCurrent,
      ),
    ).rejects.toThrow('Current native skill owner unavailable');
    f.conversationOptions.runtimeCwd = runtimeCwd;
    const abort = new AbortController();
    abort.abort();
    await expect(
      f.c.searchSkills({ query: '', offset: 0, limit: 5 }, abort.signal, assertCurrent),
    ).rejects.toThrow();
    f.c.close();
  },
);

it('routes native user input with active thread/turn identity and abort lifetime', async () => {
  const { c, callbacks, requestUserInput, store, getBinding } = await setup();
  const recordFailure = vi.spyOn(store, 'recordToolFailure');
  await c.send({ id: 'question', prompt: 'ask' });
  const params = {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    itemId: 'question-1',
    isBlocking: true,
    autoResolutionMs: null,
    questions: [
      {
        id: 'q1',
        header: 'Account',
        question: 'Which account?',
        isSecret: false,
        isOther: false,
        options: [{ label: 'Work', description: 'Work account' }],
      },
    ],
  };
  const response = await callbacks.onRequest(
    'item/tool/requestUserInput',
    params,
    new AbortController().signal,
  );
  expect(response).toEqual({ answers: { q1: { answers: ['Work'] } } });
  expect(requestUserInput).toHaveBeenCalledWith(params, expect.any(AbortSignal), {
    observeFailure: expect.any(Function),
  });
  const observer = requestUserInput.mock.calls[0][2]!;
  const failure = toolFailure('approval_expired', 'approval', 'not_started');
  observer.observeFailure(failure);
  expect(recordFailure).toHaveBeenCalledExactlyOnceWith(
    'app',
    getBinding(),
    'question',
    'turn-1',
    'question-1',
    failure,
    'native_approval',
  );
  await expect(
    callbacks.onRequest(
      'item/tool/requestUserInput',
      { ...params, turnId: 'other' },
      new AbortController().signal,
    ),
  ).rejects.toThrow('identity');
  expect(requestUserInput).toHaveBeenCalledTimes(1);
  c.close();
  expect(() => observer.observeFailure(failure)).toThrow();
  expect(recordFailure).toHaveBeenCalledTimes(1);
});

it('waits for completion hooks before releasing queued turns', async () => {
  let release!: () => void;
  const hook = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { c, callbacks, requests } = await setup(undefined, undefined, () => hook);
  await c.send({ id: 'first', prompt: 'first' });
  await c.send({ id: 'second', prompt: 'second' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  release();
  await vi.waitFor(() => expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(2));
});

it('closes and reports a completion hook that exceeds its deadline', async () => {
  let hookSignal!: AbortSignal;
  const { c, callbacks, onClosed, onError } = await setup(
    undefined,
    undefined,
    (signal) => {
      hookSignal = signal;
      return new Promise(() => {});
    },
    5,
  );
  await c.send({ id: 'first', prompt: 'first' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(onClosed).toHaveBeenCalledTimes(1));
  expect(hookSignal.aborted).toBe(true);
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.any(String) }));
  expect(c.queue()[0].status).toBe('completed');
});

it('does not report a late turn-start failure after close owns recovery', async () => {
  const { c, rpc, requests, onClosed, onError } = await setup();
  const request = rpc.request.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  rpc.request.mockImplementation(async (method, params) => {
    if (method !== 'turn/start') return request(method, params);
    requests.push({ method, params });
    await gate;
    throw new Error('late start failure');
  });
  const send = c.send({ id: 'first', prompt: 'first' });
  await vi.waitFor(() =>
    expect(requests.some((entry) => entry.method === 'turn/start')).toBe(true),
  );
  c.close();
  release();
  await expect(send).resolves.toBeUndefined();
  expect(onClosed).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
  expect(c.queue()[0].status).toBe('failed');
});

it('persists the selected reasoning effort and sends it to Codex', async () => {
  const { c, requests } = await setup();
  await c.send({ id: 'effort', prompt: 'Think carefully', reasoningEffort: 'high' });
  expect(c.queue()[0].reasoningEffort).toBe('high');
  expect(requests.find((r) => r.method === 'turn/start')?.params.effort).toBe('high');
});
it('persists an explicit model-default reset and omits the Codex effort override', async () => {
  const { c, requests } = await setup();
  await c.send({ id: 'default', prompt: 'Use the model default', reasoningEffort: null });
  expect(c.queue().at(-1)?.reasoningEffort).toBeNull();
  expect(requests.find((r) => r.method === 'turn/start')?.params).not.toHaveProperty('effort');
});
it('clears a stale thinking override when switching to a model without an effort selection', async () => {
  const { c } = await setup();
  await c.send({ id: 'effort', prompt: 'Think carefully', reasoningEffort: 'high' });
  await c.send({ id: 'other-model', prompt: 'Switch models', model: 'other-model' });

  expect(c.queue().at(-1)?.model).toBe('other-model');
  expect(c.queue().at(-1)?.reasoningEffort).toBeNull();
});
it('sends attached images as native image input and retains them for recovery', async () => {
  const { c, requests } = await setup();
  const images = [{ data: 'aGVsbG8=', mediaType: 'image/png' }];
  // An image-capable model: unknown fixture ids resolve text-only and drop images.
  await c.send({ id: 'image', prompt: 'Describe this', images, model: 'gpt-5' });
  expect(c.queue()[0].images).toEqual(images);
  expect(requests.find((r) => r.method === 'turn/start')?.params.input).toEqual([
    { type: 'text', text: 'Describe this' },
    { type: 'image', url: 'data:image/png;base64,aGVsbG8=' },
  ]);
});
it('does not force low thinking when the client leaves it at the model default', async () => {
  const { c, requests } = await setup();
  await c.send({ id: 'default-effort', prompt: 'Hello' });
  expect(requests.find((r) => r.method === 'turn/start')?.params).not.toHaveProperty('effort');
});
it('rejects unsupported image types before persisting or starting work', async () => {
  const { c, requests } = await setup();
  expect(() =>
    c.enqueue({
      id: 'invalid-image',
      prompt: 'Describe',
      images: [{ data: 'aGVsbG8=', mediaType: 'image/svg+xml' }],
    }),
  ).toThrow();
  expect(c.queue()).toEqual([]);
  expect(requests.some((r) => r.method === 'turn/start')).toBe(false);
});

it.each([undefined, 'unrecognized'])(
  'does not attest an unspecified native terminal status %s',
  async (status) => {
    const terminal = vi.fn();
    const { c, callbacks } = await setup(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      terminal,
    );
    await c.send({ id: 'unknown-status', prompt: 'mock' });
    callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status },
    });
    expect(terminal).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'fails closed on conflicting terminal replay after completion (next turn active: %s)',
  async (nextActive) => {
    const terminal = vi.fn();
    const conflict = vi.fn();
    const { c, callbacks, onError, rpc } = await setup(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      terminal,
      conflict,
    );
    await c.send({ id: 'first-command', prompt: 'mock' });
    const completed = { threadId: 'provider-thread', turn: { id: 'turn-1', status: 'completed' } };
    callbacks.onNotification('turn/completed', completed);
    callbacks.onNotification('turn/completed', completed);
    expect(terminal).toHaveBeenCalledExactlyOnceWith('first-command', 'turn-1', 'completed');
    expect(onError).not.toHaveBeenCalled();
    if (nextActive) await c.send({ id: 'next-command', prompt: 'mock follow-up' });
    callbacks.onNotification('turn/completed', {
      threadId: 'unrelated-thread',
      turn: { id: 'turn-1', status: 'failed' },
    });
    expect(onError).not.toHaveBeenCalled();
    callbacks.onNotification('turn/completed', {
      ...completed,
      turn: { id: 'turn-1', status: 'failed' },
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Conflicting provider terminal status' }),
    );
    expect(conflict).toHaveBeenCalledExactlyOnceWith(
      'first-command',
      'provider-thread',
      'turn-1',
      'failed',
      'completed',
    );
    expect(rpc.close).toHaveBeenCalled();
    expect(terminal).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  'waits for acceptance and reconciles buffered terminal duplicates (started notification: %s)',
  async (started) => {
    for (const conflicting of [false, true]) {
      const terminal = vi.fn();
      const accepted = vi.fn();
      const conflict = vi.fn();
      const { c, rpc, callbacks, onError } = await setup(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        accepted,
        terminal,
        conflict,
      );
      const request = rpc.request.getMockImplementation()!;
      rpc.request.mockImplementation(async (method, params) => {
        if (method !== 'turn/start') return request(method, params);
        if (started)
          callbacks.onNotification('turn/started', {
            threadId: 'provider-thread',
            turn: { id: 'early' },
          });
        callbacks.onNotification('turn/completed', {
          threadId: 'provider-thread',
          turn: { id: 'early', status: 'completed' },
        });
        callbacks.onNotification('turn/completed', {
          threadId: 'provider-thread',
          turn: { id: 'early', status: conflicting ? 'failed' : 'completed' },
        });
        expect(accepted).not.toHaveBeenCalled();
        expect(terminal).not.toHaveBeenCalled();
        expect(conflict).not.toHaveBeenCalled();
        return { turn: { id: 'early' } };
      });
      await c.send({ id: 'early-command', prompt: 'mock' });
      expect(accepted).toHaveBeenCalledExactlyOnceWith('early-command', 'provider-thread', 'early');
      expect(terminal).toHaveBeenCalledExactlyOnceWith('early-command', 'early', 'completed');
      if (conflicting) {
        expect(conflict).toHaveBeenCalledExactlyOnceWith(
          'early-command',
          'provider-thread',
          'early',
          'failed',
          'completed',
        );
        expect(onError).toHaveBeenCalledWith(
          expect.objectContaining({ message: 'Conflicting provider terminal status' }),
        );
      } else expect(conflict).not.toHaveBeenCalled();
      c.close();
    }
  },
);

it('fails closed on a conflicting terminal while the completion hook is pending', async () => {
  let finish!: () => void;
  const terminal = vi.fn();
  const conflict = vi.fn();
  const { c, callbacks, onError } = await setup(
    undefined,
    undefined,
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    terminal,
    conflict,
  );
  await c.send({ id: 'hook-command', prompt: 'mock' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'failed' },
  });
  expect(conflict).toHaveBeenCalledExactlyOnceWith(
    'hook-command',
    'provider-thread',
    'turn-1',
    'failed',
    'completed',
  );
  expect(terminal).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'Conflicting provider terminal status' }),
  );
  finish();
  await Promise.resolve();
  expect(terminal).not.toHaveBeenCalled();
});

function startupFixture(
  observeStartupConfig: (event: unknown, signal?: AbortSignal) => Promise<void> | void,
  startupSignal?: AbortSignal,
  overrides?: Partial<CodexConversationOptions>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-startup-observer-'));
  const store = new CodexConversationStore(join(dir, 'private.db'));
  const config = { config: { nested: { marker: 'private-config' } } };
  const requests: string[] = [];
  let lifecycle!: CodexLifecycleTransport;
  const c = new CodexConversation({
    ownerKind: 'symposium',
    conversationId: 'startup',
    cwd: '/workspace',
    runtimeCwd: '/sandbox/workspaces/mgmt',
    profile: {
      accountId: 'personal',
      accountLabel: 'ChatGPT',
      credentialRef: '/synthetic',
      email: 'test@example.com',
      planType: 'test',
      model: 'test-model',
    },
    storedBinding: binding,
    verifyBinding: async () => binding,
    store,
    systemPrompt: '',
    tools: [],
    emit: () => {},
    executeTool: async () => ({ content: '', isError: false }),
    createClient: (callbacks: CodexLifecycleTransport) => {
      lifecycle = callbacks;
      return {
        initialize: async () => {},
        close: () => {},
        request: async (method: string) => {
          requests.push(method);
          if (method === 'config/read') return config;
          return { thread: { id: 'startup-thread' }, model: 'test-model', modelProvider: 'openai' };
        },
      };
    },
    observeStartupConfig,
    startupSignal,
    ...overrides,
  } as ConstructorParameters<typeof CodexConversation>[0]);
  cleanup.push(() => {
    c.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    c,
    requests,
    config,
    transportClose: () => lifecycle.onClose(new Error('synthetic loss')),
  };
}

it('awaits the same-client startup config observer before creating a provider thread', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const observe = vi.fn(async () => held);
  const { c, requests } = startupFixture(observe);
  const init = c.initialize();
  await vi.waitFor(() => expect(requests).toContain('config/read'));
  expect(observe).toHaveBeenCalledOnce();
  expect(requests).not.toContain('thread/start');
  release();
  await init;
  expect(requests).toEqual(['config/read', 'thread/start']);
});

it('permanently rejects startup after an observer veto without creating a thread', async () => {
  const { c, requests } = startupFixture(() => {
    throw new Error('startup veto');
  });
  await expect(c.initialize()).rejects.toThrow('startup veto');
  await expect(c.initialize()).rejects.toThrow('Startup observer permanently vetoed');
  expect(requests).toEqual(['config/read']);
});

it('captures private startup config immutably without changing the transport response', async () => {
  let observed: unknown;
  const { c, config } = startupFixture((event) => {
    observed = event;
  });
  await c.initialize();
  const event = observed as { cwd: string; config: { nested: { marker: string } } };
  expect(event.cwd).toBe('/sandbox/workspaces/mgmt');
  expect(Object.isFrozen(event)).toBe(true);
  expect(Object.isFrozen(event.config.nested)).toBe(true);
  config.config.nested.marker = 'changed';
  expect(event.config.nested.marker).toBe('private-config');
});

it('rejects transport close while startup observation is pending without creating a thread', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const observer = vi.fn(async () => held);
  const { c, requests } = startupFixture(observer);
  const init = c.initialize();
  await vi.waitFor(() => expect(observer).toHaveBeenCalledOnce());
  await expect(c.initialize()).rejects.toThrow('already initializing');
  c.close();
  release();
  await expect(init).rejects.toThrow('closed or replaced');
  expect(requests).not.toContain('thread/start');
});

it('rejects oversized private startup response without exposing it to the observer', async () => {
  const observer = vi.fn();
  const { c, config, requests } = startupFixture(observer);
  config.config.nested.marker = 'x'.repeat(256 * 1024);
  await expect(c.initialize()).rejects.toThrow('private capture bound');
  expect(observer).not.toHaveBeenCalled();
  expect(requests).not.toContain('thread/start');
});

it('vetoes startup of a replacement transport before resuming a provider thread', async () => {
  let observations = 0;
  const { c, requests, transportClose } = startupFixture(() => {
    if (++observations > 1) throw new Error('Replacement startup denied');
  });
  await c.initialize();
  transportClose();
  await expect(c.acknowledgeRecovery()).rejects.toThrow('Replacement startup denied');
  expect(requests).toEqual(['config/read', 'thread/start', 'config/read']);
  await expect(c.acknowledgeRecovery()).rejects.toThrow('Startup observer permanently vetoed');
  expect(requests).not.toContain('thread/resume');
});

it.each(['close', 'abort', 'timeout'] as const)(
  'cancels held startup observer immediately on %s without a late thread',
  async (kind) => {
    vi.useFakeTimers();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    let deliveredSignal: AbortSignal | undefined;
    const observe = vi.fn((_event, signal) => {
      deliveredSignal = signal;
      return held;
    });
    const { c, requests } = startupFixture(observe, controller.signal);
    let rejected = false;
    const init = c.initialize().catch(() => {
      rejected = true;
    });
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(observe).toHaveBeenCalledOnce();
      if (kind === 'close') c.close();
      if (kind === 'abort') controller.abort();
      await vi.advanceTimersByTimeAsync(kind === 'timeout' ? 30_000 : 1);
      expect(rejected).toBe(true);
      expect(deliveredSignal?.aborted).toBe(true);
      expect(requests).not.toContain('thread/start');
      release();
      await init;
      await vi.advanceTimersByTimeAsync(1);
      expect(requests).not.toContain('thread/start');
      await expect(c.initialize()).rejects.toThrow('permanently vetoed');
    } finally {
      release();
      await init;
      vi.useRealTimers();
    }
  },
);

it('keeps an undefined startup rejection fail-closed', async () => {
  const { c, requests } = startupFixture(() => Promise.reject(undefined));
  await expect(c.initialize()).rejects.toBeUndefined();
  expect(requests).not.toContain('thread/start');
  await expect(c.initialize()).rejects.toThrow('permanently vetoed');
});

it('recovers queued work after a tool refresh by inspecting the last dispatched thread, not the empty replacement', async () => {
  const firstArgs: Parameters<typeof setup> = [];
  firstArgs[4] = async () => binding;
  const first = await setup(...firstArgs);
  await first.c.send({ id: 'completed-before-upgrade', prompt: 'Original task' });
  first.callbacks.onNotification('turn/completed', {
    threadId: first.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  first.store.enqueue('app', binding, {
    id: 'retained-followup',
    prompt: 'Continue the task',
    model: 'test-model',
  });
  first.c.close();
  // The replacement has no first-turn ACK yet; querying its history is invalid.
  first.store.replaceThread(
    'app',
    binding,
    'provider-thread',
    'empty-replacement',
    'tool_surface_change',
    undefined,
    'old-tools',
    'Retained conversation',
  );
  const args: Parameters<typeof setup> = [];
  args[0] = first.store;
  args[4] = async () => binding;
  args[17] = true;
  args[31] = 'replacement-provider-thread';
  args[29] = 'terminal';
  const resumed = await setup(...args);
  const originalRpc = resumed.rpc.request.getMockImplementation()!;
  resumed.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/turns/list') {
      expect(params.threadId).toBe('provider-thread');
      return { data: [{ id: 'turn-1', status: 'completed' }], nextCursor: null };
    }
    return originalRpc(method, params);
  });
  await expect(resumed.c.resumeAfterExplicitSend()).resolves.toBeUndefined();
  expect(resumed.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  expect(first.store.commands('app', binding)).toMatchObject([
    { id: 'completed-before-upgrade', status: 'completed', attempt: 1 },
    { id: 'retained-followup', status: 'running', attempt: 1 },
  ]);
});

it('waits for explicit admission consumption before prepared repository boundary effects', async () => {
  const f = await setup();
  let consumed = false;
  const admit = vi.fn(async () => {});
  f.conversationOptions.canClaimCommand = () => consumed;
  f.conversationOptions.beforeRuntimeAdmission = { kind: 'prepared-repository-primary', admit };
  await f.c.send({ id: 'pending-cold-resume', prompt: 'Fresh explicit resume' });
  expect(admit).not.toHaveBeenCalled();
  expect(f.c.queue()).toMatchObject([{ id: 'pending-cold-resume', status: 'queued' }]);
  expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
  consumed = true;
  await f.c.startQueued();
  expect(admit).toHaveBeenCalledOnce();
  expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
});

it('runs retained-primary admission only after completed cleanup and before claiming its automatic child', async () => {
  const f = await setup();
  await f.c.send({ id: 'original-workspace', prompt: 'Original task' });
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const guard = vi.fn(async () => {
    throw Error('Owned transport reconnect forbidden');
  });
  f.conversationOptions.reconnectGuard = guard;
  const admit = vi.fn(async () => {
    expect(f.c.queue()).toMatchObject([{ id: 'original-workspace', status: 'completed' }]);
    await waiting;
    f.c.enqueue({ id: 'owned-child', prompt: 'Continue original task' });
  });
  f.conversationOptions.beforeRuntimeAdmission = { kind: 'prepared-repository-primary', admit };
  f.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
  expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  release();
  await vi.waitFor(() =>
    expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(2),
  );
  expect(guard).not.toHaveBeenCalled();
  expect(f.rpc.close).not.toHaveBeenCalled();
  expect(f.requests.filter((request) => request.method === 'thread/start')).toHaveLength(1);
});

it('pauses a failed retained-primary boundary before claiming queued old-workspace work', async () => {
  const f = await setup();
  f.conversationOptions.beforeRuntimeAdmission = {
    kind: 'prepared-repository-primary',
    admit: async () => {
      throw Error('Transition requires reconciliation');
    },
  };
  await expect(f.c.send({ id: 'queued-old', prompt: 'Original task' })).rejects.toThrow(
    'reconciliation',
  );
  expect(f.c.queue()).toMatchObject([{ id: 'queued-old', status: 'queued' }]);
  expect(f.c.isPaused()).toBe(true);
  expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
});

it('invalidates the original retained boundary while admission awaits transport closure', async () => {
  const f = await setup();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  let fence!: () => void;
  const admit = vi.fn(async (assertCurrentSync: () => void) => {
    fence = assertCurrentSync;
    await waiting;
  });
  f.conversationOptions.beforeRuntimeAdmission = { kind: 'prepared-repository-primary', admit };
  const sent = f.c
    .send({ id: 'closed-before-claim', prompt: 'Original task' })
    .catch((error: unknown) => error);
  await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
  expect(typeof fence).toBe('function');
  expect(() => fence()).not.toThrow();
  f.c.close();
  expect(() => fence()).toThrow();
  release();
  expect(await sent).toBeInstanceOf(Error);
  expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
});

it.each(['initial verification', 'admission', 'final verification'] as const)(
  'retains the original startup cancellation through %s, including signal replacement',
  async (phase) => {
    const f = await setup();
    const controller = new AbortController();
    f.conversationOptions.startupSignal = controller.signal;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let atGate = false;
    let verified = 0;
    f.conversationOptions.verifyBinding = async () => {
      verified++;
      if (
        (phase === 'initial verification' && verified === 1) ||
        (phase === 'final verification' && verified === 2)
      ) {
        atGate = true;
        await waiting;
      }
      return f.getBinding();
    };
    const admit = vi.fn(async () => {
      if (phase === 'admission') {
        atGate = true;
        await waiting;
      }
    });
    f.conversationOptions.beforeRuntimeAdmission = { kind: 'prepared-repository-primary', admit };
    const sent = f.c
      .send({ id: 'cancelled-at-boundary', prompt: 'Original task' })
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(atGate).toBe(true));
    controller.abort(Error('Original startup revoked'));
    f.conversationOptions.startupSignal = new AbortController().signal;
    release();
    expect(await sent).toBeInstanceOf(Error);
    expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
  },
);

it('pauses admission failure before claim and resumes the preserved FIFO on explicit send', async () => {
  let blocked = true;
  const admission = vi.fn(async (close: () => Promise<void>) => {
    if (blocked) {
      await close();
      throw new Error('writer is still open');
    }
    return false;
  });
  const args: Parameters<typeof setup> = [];
  args[15] = admission;
  const { c, callbacks, requests } = await setup(...args);
  await expect(c.send({ id: 'preserved', prompt: 'first' })).rejects.toThrow('writer');
  expect(c.isPaused()).toBe(true);
  expect(c.queue().map(({ id, status }) => ({ id, status }))).toEqual([
    { id: 'preserved', status: 'queued' },
  ]);
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
  blocked = false;
  await c.send({ id: 'new', prompt: 'second' });
  expect(c.isPaused()).toBe(false);
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(2));
  expect(requests.filter((r) => r.method === 'turn/start').map((r) => r.params.input)).toEqual([
    [{ type: 'text', text: 'first' }],
    [{ type: 'text', text: 'second' }],
  ]);
});

it('validates current runtime migration admission while unknown provider effects keep work held', async () => {
  const source = {
    runtime: {
      sandboxName: 'current',
      sandboxId: 'current-id',
      workdir: '/sandbox/workspaces/mgmt',
      appServerCommand: '/sandbox/run-mitzo-app-server' as const,
      cli: 'openshell',
      workspace: 'default',
      gateway: 'g',
      gatewayInsecure: false,
    },
    route: { kind: 'api' as const, provider: 'bound-provider', model: binding.model },
  };
  const forbidden = vi.fn(async () => {
    throw new Error('a current runtime must not migrate');
  });
  const adapters: RuntimeMigrationAdapters = {
    observe: vi.fn(async () => ({ image: 'target', policy: 'policy', resourceVersion: 'r1' })),
    quiescent: forbidden,
    capture: forbidden,
    create: forbidden,
    attest: forbidden,
    restore: forbidden,
    verifyRestored: forbidden,
  };
  const beforeReconnect = vi.fn(async () => {
    expect(store.read('app', binding).recoveryStrategy).toBe('fork');
    expect(
      await migrateRetainedRuntime({
        conversationId: 'app',
        binding,
        store,
        source,
        targetImage: 'target',
        targetPolicy: 'policy',
        supportedSourceImages: ['legacy'],
        adapters,
      }),
    ).toEqual(source);
  });
  const fixture = await setup(
    undefined,
    undefined,
    undefined,
    undefined,
    async () => binding,
    beforeReconnect,
  );
  const store = fixture.store;
  store.setArtifactRuntime('app', binding, source);
  await fixture.c.send({ id: 'good', prompt: 'establish context' });
  fixture.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await fixture.c.send({ id: 'failed', prompt: 'provider failure' });
  fixture.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-2',
      status: 'failed',
      error: { message: 'stream disconnected before completion' },
    },
  });
  await expect(fixture.c.send({ id: 'resumed', prompt: 'continue safely' })).rejects.toThrow(
    /phase|effect/,
  );
  expect(beforeReconnect).toHaveBeenCalledOnce();
  expect(adapters.observe).toHaveBeenCalledOnce();
  expect(forbidden).not.toHaveBeenCalled();
  expect(fixture.requests.find((r) => r.method === 'thread/fork')?.params).toMatchObject({
    threadId: 'provider-thread',
    lastTurnId: 'turn-1',
  });
  expect(fixture.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
  expect(fixture.c.queue().map(({ id, status }) => ({ id, status }))).toEqual([
    { id: 'good', status: 'completed' },
    { id: 'failed', status: 'failed' },
    { id: 'resumed', status: 'queued' },
  ]);
});

it('checks current grants before migration admission and keeps revoked work queued', async () => {
  let allowed = true;
  const order: string[] = [];
  const admission = vi.fn(async () => {
    order.push('migration');
    return true;
  });
  const guard = vi.fn(async (work: () => Promise<void>) => {
    order.push('grant');
    if (!allowed) throw new Error('Connection permissions changed');
    await work();
  });
  const args: Parameters<typeof setup> = [];
  args[15] = admission;
  args[16] = guard;
  const { c, requests } = await setup(...args);
  allowed = false;
  await expect(c.send({ id: 'revoked', prompt: 'retained' })).rejects.toThrow('permissions');
  expect(admission).not.toHaveBeenCalled();
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
  expect(c.queue()).toMatchObject([{ id: 'revoked', status: 'queued' }]);
  allowed = true;
  await c.send({ id: 'later', prompt: 'next' });
  expect(order.indexOf('grant')).toBeLessThan(order.indexOf('migration'));
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
});

it('keeps the durable parent through an idle OpenShell tool refresh and shutdown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-idle-rollover-'));
  const store = new CodexConversationStore(join(dir, 'private.db'));
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'durable-parent');
  const args: Parameters<typeof setup> = [];
  args[0] = store;
  args[4] = async () => binding;
  args[17] = true;
  const first = await setup(...args);
  expect(store.read('app', binding)).toMatchObject({
    threadId: 'durable-parent',
    threadGeneration: 0,
  });
  expect(first.c.getDurableThreadId()).toBe('durable-parent');
  first.c.close(); // Native thread/start child has no rollout until its first turn.
  const next = await setup(...args);
  expect(next.requests.filter((r) => r.method === 'thread/resume')).toHaveLength(0);
  expect(store.read('app', binding).threadId).toBe('durable-parent');
  await next.c.send({ id: 'new-turn', prompt: 'Continue.' });
  expect(store.read('app', binding)).toMatchObject({
    threadId: 'provider-thread',
    threadGeneration: 1,
  });
  expect(
    next.requests.find((r) => r.method === 'turn/start')?.params.additionalContext,
  ).toMatchObject({
    'mitzo.tool-surface-rollover': {
      kind: 'untrusted',
      value: expect.stringContaining('Keep the existing workstream.'),
    },
  });
});

it('retains the parent when published knowledge fails before replacement dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-pre-dispatch-rollover-'));
  const store = new CodexConversationStore(join(dir, 'private.db'));
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'durable-parent');
  const args: Parameters<typeof setup> = [];
  args[0] = store;
  args[4] = async () => binding;
  args[17] = true;
  args[13] = async () => {
    throw new Error('publication unavailable');
  };
  const first = await setup(...args);
  await expect(first.c.send({ id: 'failed-preparation', prompt: 'Continue.' })).rejects.toThrow(
    'publication unavailable',
  );
  expect(first.requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
  expect(store.read('app', binding)).toMatchObject({
    threadId: 'durable-parent',
    threadGeneration: 0,
  });
  first.c.close();
  args[13] = undefined;
  const next = await setup(...args);
  expect(next.requests.filter((r) => r.method === 'thread/resume')).toHaveLength(0);
  expect(next.c.queue()).toMatchObject([{ id: 'failed-preparation', status: 'failed' }]);
});

it('fences a replacement whose turn dispatch acknowledgment was lost across reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-lost-ack-rollover-'));
  const path = join(dir, 'private.db');
  let store = new CodexConversationStore(path);
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'durable-parent');
  const args: Parameters<typeof setup> = [];
  args[0] = store;
  args[4] = async () => binding;
  args[17] = true;
  const first = await setup(...args);
  const request = first.rpc.request.getMockImplementation()!;
  first.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/start') throw new Error('transport lost after write');
    return request(method, params);
  });
  await expect(first.c.send({ id: 'ambiguous', prompt: 'Continue.' })).rejects.toThrow(
    'transport lost',
  );
  expect(store.read('app', binding)).toMatchObject({
    threadId: 'durable-parent',
    threadGeneration: 0,
  });
  await expect(first.c.send({ id: 'queued-after-ambiguity', prompt: 'New task.' })).rejects.toThrow(
    'explicit recovery',
  );
  expect(first.c.queue()).toMatchObject([
    { id: 'ambiguous', status: 'failed' },
    { id: 'queued-after-ambiguity', status: 'queued' },
  ]);
  first.c.close();
  store.close();
  store = new CodexConversationStore(path);
  args[0] = store;
  await expect(setup(...args)).rejects.toThrow(
    'pending provider thread dispatch requires explicit recovery',
  );
  expect(store.commands('app', binding)).toMatchObject([
    { id: 'ambiguous', status: 'failed' },
    { id: 'queued-after-ambiguity', status: 'queued' },
  ]);
});

it('promotes a replacement before exact adoption callbacks and suppresses them if promotion fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-ack-rollover-'));
  const store = new CodexConversationStore(join(dir, 'private.db'));
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'durable-parent');
  const args: Parameters<typeof setup> = [];
  args[0] = store;
  args[4] = async () => binding;
  args[17] = true;
  args[13] = async () => 'verified context';
  const accepted = vi.fn(() => expect(store.read('app', binding).threadId).toBe('provider-thread'));
  args[14] = accepted;
  const first = await setup(...args);
  vi.spyOn(store, 'acceptThreadReplacement').mockImplementationOnce(() => {
    throw new Error('promotion failed');
  });
  await expect(
    first.c.send({ id: 'accepted-but-uncommitted', prompt: 'Continue.' }),
  ).rejects.toThrow('promotion failed');
  expect(accepted).not.toHaveBeenCalled();
  expect(store.read('app', binding).threadId).toBe('durable-parent');
  expect(() => store.assertNoPendingThreadDispatch('app', binding)).toThrow('explicit recovery');
});

it('recreates an idle initial native thread after shutdown without resuming a missing rollout', async () => {
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  args[17] = true;
  const first = await setup(...args);
  const store = first.store;
  expect(store.read('app', binding).threadId).toBeNull();
  expect(first.c.getDurableThreadId()).toBeUndefined();
  first.c.close();
  args[0] = store;
  const next = await setup(...args);
  expect(next.requests.filter((r) => r.method === 'thread/resume')).toHaveLength(0);
  expect(next.requests.filter((r) => r.method === 'thread/start')).toHaveLength(1);
  await next.c.send({ id: 'initial-after-restart', prompt: 'Continue.' });
  expect(store.read('app', binding)).toMatchObject({
    threadId: 'provider-thread',
    threadGeneration: 0,
  });
  expect(() => store.assertNoPendingThreadDispatch('app', binding)).not.toThrow();
});

it('keeps the replacement dispatch fence and durable parent until the exact turn response', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-response-rollover-'));
  const store = new CodexConversationStore(join(dir, 'private.db'));
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'durable-parent');
  const args: Parameters<typeof setup> = [];
  args[0] = store;
  args[4] = async () => binding;
  args[17] = true;
  const accepted = vi.fn((_command: string, thread: string) =>
    expect(store.read('app', binding).threadId).toBe(thread),
  );
  args[10] = accepted;
  const f = await setup(...args);
  const request = f.rpc.request.getMockImplementation()!;
  let ack!: () => void;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/start')
      await new Promise<void>((resolve) => {
        ack = resolve;
      });
    return request(method, params);
  });
  const sending = f.c.send({ id: 'awaiting-ack', prompt: 'Continue.' });
  await vi.waitFor(() => expect(ack).toBeTypeOf('function'));
  expect(store.read('app', binding).threadId).toBe('durable-parent');
  expect(accepted).not.toHaveBeenCalled();
  f.callbacks.onNotification('turn/started', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1' },
  });
  f.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(store.read('app', binding).threadId).toBe('durable-parent');
  expect(() => store.assertNoPendingThreadDispatch('app', binding)).toThrow('explicit recovery');
  ack();
  await sending;
  expect(accepted).toHaveBeenCalledExactlyOnceWith('awaiting-ack', 'provider-thread', 'turn-1');
  expect(() => store.assertNoPendingThreadDispatch('app', binding)).not.toThrow();
});

it.each([
  [-32602, 'invalid_request'],
  [-32600, 'invalid_request'],
  [-32601, 'invalid_request'],
  [-32000, 'invalid_request'],
  [-32000, 'authentication'],
  [-32000, 'rate_limit'],
  [-32000, 'context_limit'],
] as const)(
  'distinguishes pre-execution rejection %s/%s from ambiguous server rejection',
  async (code, category) => {
    const dir = mkdtempSync(join(tmpdir(), 'mitzo-rejected-rollover-'));
    const store = new CodexConversationStore(join(dir, 'private.db'));
    cleanup.push(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    store.create('app', binding, '/workspace');
    store.bindThread('app', binding, 'durable-parent');
    const args: Parameters<typeof setup> = [];
    args[0] = store;
    args[4] = async () => binding;
    args[17] = true;
    const f = await setup(...args);
    const request = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'turn/start') throw new CodexRequestError('turn/start', category, code);
      return request(method, params);
    });
    await expect(f.c.send({ id: 'rejected', prompt: 'Continue.' })).rejects.toBeInstanceOf(
      CodexRequestError,
    );
    expect(store.read('app', binding).threadId).toBe('durable-parent');
    if (code === -32000) {
      expect(() => store.assertNoPendingThreadDispatch('app', binding)).toThrow(
        'explicit recovery',
      );
      f.c.close();
      await expect(setup(...args)).rejects.toThrow('explicit recovery');
      return;
    }
    expect(() => store.assertNoPendingThreadDispatch('app', binding)).not.toThrow();
    f.c.close();
    const next = await setup(...args);
    expect(next.requests.filter((r) => r.method === 'thread/resume')).toHaveLength(0);
    expect(next.c.queue()).toMatchObject([{ id: 'rejected', status: 'failed' }]);
  },
);

it('keeps a no-completed-turn recovery start pending while retaining its recovery reason', async () => {
  const initial = await setup(undefined, undefined, undefined, undefined, async () => binding);
  const revision = initial.store.read('app', binding).toolSurfaceRevision!;
  initial.c.close();
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-empty-recovery-'));
  const store = new CodexConversationStore(join(dir, 'private.db'));
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'durable-uncompleted-parent', revision);
  store.enqueue('app', binding, { id: 'old-failed', prompt: 'Old attempt.' });
  store.claimNext('app', binding);
  store.pauseForRecovery('app', binding, 'old-failed', 'failed', 'fork');
  const args: Parameters<typeof setup> = [];
  args[0] = store;
  args[4] = async () => binding;
  args[17] = true;
  const first = await setup(...args);
  expect(store.read('app', binding)).toMatchObject({
    threadId: 'durable-uncompleted-parent',
    threadGeneration: 0,
  });
  first.c.close();
  const next = await setup(...args);
  const promoted = vi.spyOn(store, 'replaceThread');
  await next.c.send({ id: 'explicit-recovery', prompt: 'New work.' });
  expect(promoted).toHaveBeenCalledWith(
    'app',
    binding,
    'durable-uncompleted-parent',
    'provider-thread',
    'provider_transport_failure',
    undefined,
    revision,
    undefined,
  );
  expect(store.read('app', binding)).toMatchObject({
    threadId: 'provider-thread',
    threadGeneration: 1,
  });
});

it('rejects an empty first-turn ACK without promoting the replacement or issuing receipts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-empty-turn-ack-'));
  const store = new CodexConversationStore(join(dir, 'private.db'));
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'durable-parent');
  const args: Parameters<typeof setup> = [];
  args[0] = store;
  args[4] = async () => binding;
  args[17] = true;
  args[13] = async () => 'verified context';
  const accepted = vi.fn();
  const adoption = vi.fn();
  args[10] = accepted;
  args[14] = adoption;
  const f = await setup(...args);
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) =>
    method === 'turn/start' ? { turn: { id: '' } } : request(method, params),
  );
  await expect(f.c.send({ id: 'malformed-ack', prompt: 'Continue.' })).rejects.toThrow();
  expect(store.read('app', binding)).toMatchObject({
    threadId: 'durable-parent',
    threadGeneration: 0,
  });
  expect(() => store.assertNoPendingThreadDispatch('app', binding)).toThrow('explicit recovery');
  expect(accepted).not.toHaveBeenCalled();
  expect(adoption).not.toHaveBeenCalled();
});

it('retains a durable accepted turn and recovery fence when lifecycle ownership persistence fails', async () => {
  const makeSpan = () => ({
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    end: vi.fn(),
    spanContext: () => ({
      traceId: '12345678901234567890123456789012',
      spanId: '1234567890123456',
      traceFlags: 1,
    }),
  });
  const turnSpan = makeSpan();
  const firstOutputSpan = makeSpan();
  const original = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, ctx) =>
    name === 'codex.turn'
      ? (turnSpan as unknown as Span)
      : name === 'codex.turn.first_output'
        ? (firstOutputSpan as unknown as Span)
        : original(name, options, ctx),
  );
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-accepted-owner-failure-'));
  const path = join(dir, 'private.db');
  let store = new CodexConversationStore(path);
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'durable-parent');
  const args: Parameters<typeof setup> = [];
  args[0] = store;
  args[4] = async () => binding;
  args[17] = true;
  const accepted = vi.fn();
  const adoption = vi.fn();
  args[10] = accepted;
  args[13] = async () => 'verified context';
  args[14] = adoption;
  args[18] = async () => {
    throw new Error('lifecycle persistence unavailable');
  };
  const first = await setup(...args);
  await first.c.send({ id: 'accepted-before-owner-error', prompt: 'Continue.' }).catch(() => {});
  expect(store.commands('app', binding)).toMatchObject([
    { id: 'accepted-before-owner-error', status: 'interrupted' },
  ]);
  expect(accepted).toHaveBeenCalledExactlyOnceWith(
    'accepted-before-owner-error',
    'provider-thread',
    'turn-1',
  );
  expect(adoption).toHaveBeenCalledExactlyOnceWith(
    'accepted-before-owner-error',
    'provider-thread',
    'turn-1',
    'verified context',
  );
  expect(first.c.isPaused()).toBe(true);
  expect(turnSpan.end).toHaveBeenCalledOnce();
  expect(turnSpan.setAttribute).toHaveBeenCalledWith('mitzo.turn.status', 'interrupted');
  expect(turnSpan.setAttribute).toHaveBeenCalledWith('mitzo.failure.category', 'acknowledgment');
  expect(firstOutputSpan.end).toHaveBeenCalledOnce();
  expect(firstOutputSpan.setAttribute).toHaveBeenCalledWith(
    'mitzo.first_output.result',
    'failed_before_output',
  );
  expect(
    JSON.stringify([
      ...turnSpan.setAttribute.mock.calls,
      ...firstOutputSpan.setAttribute.mock.calls,
    ]),
  ).not.toContain('lifecycle persistence unavailable');
  expect(store.readThreadAcceptances('app', binding)).toMatchObject([
    {
      commandId: 'accepted-before-owner-error',
      attempt: 1,
      threadId: 'provider-thread',
      turnId: 'turn-1',
      ownershipPending: true,
    },
  ]);
  first.c.close();
  expect(turnSpan.end).toHaveBeenCalledOnce();
  expect(firstOutputSpan.end).toHaveBeenCalledOnce();
  store.close();
  store = new CodexConversationStore(path);
  args[0] = store;
  args[18] = vi.fn(async () => {
    throw new Error('ownership retry unavailable');
  });
  await expect(setup(...args)).rejects.toThrow('ownership retry unavailable');
  expect(store.readThreadAcceptances('app', binding)).toMatchObject([
    { ownershipPending: true, turnId: 'turn-1' },
  ]);
  args[18] = vi.fn(async () => {});
  const reopened = await setup(...args);
  expect(args[18]).toHaveBeenCalledExactlyOnceWith('provider-thread');
  expect(reopened.requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
  expect(store.readThreadAcceptances('app', binding)).toMatchObject([
    { turnId: 'turn-1', ownershipPending: false },
  ]);
  expect(reopened.c.isPaused()).toBe(true);
  expect(store.commands('app', binding)).toMatchObject([
    { id: 'accepted-before-owner-error', status: 'interrupted' },
  ]);
});

it('retains the native ACK if the ownership observer closes its own transport asynchronously', async () => {
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  args[17] = true;
  args[18] = async () => {
    await Promise.resolve();
    f.c.close();
  };
  const f = await setup(...args);
  await f.c.send({ id: 'accepted-close', prompt: 'Continue.' });
  expect(f.store.commands('app', binding)).toMatchObject([
    { id: 'accepted-close', status: 'interrupted' },
  ]);
  expect(f.store.readThreadAcceptances('app', binding)).toMatchObject([
    { commandId: 'accepted-close', turnId: 'turn-1', ownershipPending: true },
  ]);
});

it('keeps a buffered native completion truthful when ownership persistence fails after ACK', async () => {
  const args: Parameters<typeof setup> = [];
  args[2] = async () => {}; // Even a trusted asynchronous completion hook must retain its outcome.
  args[4] = async () => binding;
  args[17] = true;
  args[18] = async () => {
    throw new Error('ownership unavailable');
  };
  const f = await setup(...args);
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/start')
      f.callbacks.onNotification('turn/completed', {
        threadId: 'provider-thread',
        turn: { id: 'turn-1', status: 'completed' },
      });
    return request(method, params);
  });
  await f.c.send({ id: 'completed-before-ownership', prompt: 'Continue.' });
  expect(f.store.commands('app', binding)).toMatchObject([
    { id: 'completed-before-ownership', status: 'completed' },
  ]);
  expect(f.store.readThreadAcceptances('app', binding)).toMatchObject([
    { turnId: 'turn-1', ownershipPending: true },
  ]);
  expect(f.c.isPaused()).toBe(true);
  expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
});

it('reports conflicting buffered native terminals even if ownership observer fails after ACK', async () => {
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  args[17] = true;
  args[18] = async () => {
    throw new Error('ownership unavailable');
  };
  const conflict = vi.fn();
  args[12] = conflict;
  const f = await setup(...args);
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/start') {
      for (const status of ['completed', 'failed'])
        f.callbacks.onNotification('turn/completed', {
          threadId: 'provider-thread',
          turn: { id: 'turn-1', status },
        });
    }
    return request(method, params);
  });
  await f.c.send({ id: 'conflicting-owner-error', prompt: 'Continue.' });
  expect(conflict).toHaveBeenCalledExactlyOnceWith(
    'conflicting-owner-error',
    'provider-thread',
    'turn-1',
    'failed',
    'completed',
  );
  expect(f.store.commands('app', binding)).toMatchObject([
    { id: 'conflicting-owner-error', status: 'interrupted' },
  ]);
  expect(() => f.store.pendingThreadOwnership('app', binding)).toThrow(
    'conflicting terminal outcomes',
  );
  expect(f.store.readThreadAcceptances('app', binding)).toMatchObject([
    { turnId: 'turn-1', ownershipPending: true },
  ]);
  expect(f.rpc.close).toHaveBeenCalled();
});

it('retains native acceptance when adoption receipt persistence fails without claiming delivery', async () => {
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  args[17] = true;
  args[13] = async () => 'verified context';
  args[14] = () => {
    throw new Error('receipt persistence unavailable');
  };
  const owned = vi.fn(async () => {});
  args[18] = owned;
  const f = await setup(...args);
  await expect(f.c.send({ id: 'receipt-write-error', prompt: 'Continue.' })).rejects.toThrow(
    'receipt persistence unavailable',
  );
  expect(f.store.commands('app', binding)).toMatchObject([
    { id: 'receipt-write-error', status: 'interrupted' },
  ]);
  expect(f.store.readThreadAcceptances('app', binding)).toMatchObject([
    { commandId: 'receipt-write-error', turnId: 'turn-1', ownershipPending: true },
  ]);
  expect(owned).not.toHaveBeenCalled();
  expect(f.c.isPaused()).toBe(true);
  expect(f.rpc.close).toHaveBeenCalled();
});

it('retains a live terminal conflict while an asynchronous ownership observer later resolves', async () => {
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  args[17] = true;
  let release!: () => void;
  args[18] = async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  const f = await setup(...args);
  const sending = f.c.send({ id: 'live-owner-conflict', prompt: 'Continue.' });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  for (const status of ['completed', 'failed'])
    f.callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status },
    });
  release();
  await sending;
  expect(f.store.readThreadAcceptances('app', binding)).toMatchObject([
    { ownershipPending: true, terminalConflict: true },
  ]);
  expect(f.store.commands('app', binding)).toMatchObject([
    { id: 'live-owner-conflict', status: 'interrupted' },
  ]);
  expect(() => f.store.pendingThreadOwnership('app', binding)).toThrow(
    'conflicting terminal outcomes',
  );
});

it('durably fences a late contradictory terminal after completed acceptance and ownership', async () => {
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  args[17] = true;
  const f = await setup(...args);
  await f.c.send({ id: 'late-owner-conflict', prompt: 'Continue.' });
  for (const status of ['completed', 'failed'])
    f.callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status },
    });
  expect(f.store.readThreadAcceptances('app', binding)).toMatchObject([
    { ownershipPending: true, terminalConflict: true },
  ]);
  expect(f.store.commands('app', binding)).toMatchObject([
    { id: 'late-owner-conflict', status: 'interrupted' },
  ]);
  expect(() => f.store.pendingThreadOwnership('app', binding)).toThrow(
    'conflicting terminal outcomes',
  );
});

it('does not invoke ownership repair after transport closes during native resume', async () => {
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  args[17] = true;
  const observer = vi.fn(async (): Promise<void> => {
    throw new Error('initial ownership persistence failed');
  });
  args[18] = observer;
  const f = await setup(...args);
  await f.c.send({ id: 'accepted-before-close-race', prompt: 'Continue.' });
  observer.mockImplementation(async () => {});
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/resume') {
      await Promise.resolve();
      f.c.close();
    }
    return request(method, params);
  });
  await expect(f.c.send({ id: 'queued-during-owner-repair', prompt: 'New work.' })).rejects.toThrow(
    'ownership transport changed',
  );
  expect(observer).toHaveBeenCalledTimes(1);
  expect(f.store.readThreadAcceptances('app', binding)).toMatchObject([
    { turnId: 'turn-1', ownershipPending: true },
  ]);
  expect(f.store.commands('app', binding)).toMatchObject([
    { id: 'accepted-before-close-race', status: 'interrupted' },
    { id: 'queued-during-owner-repair', status: 'queued' },
  ]);
  expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
});

it('never retries an accepted turn after transport loss during ownership registration and reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mitzo-accepted-disconnect-'));
  const path = join(dir, 'private.db');
  let store = new CodexConversationStore(path);
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create('app', binding, '/workspace');
  store.bindThread('app', binding, 'durable-parent');
  const args: Parameters<typeof setup> = [];
  args[0] = store;
  args[4] = async () => binding;
  args[17] = true;
  let release!: () => void;
  args[18] = async () =>
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  const first = await setup(...args);
  const sending = first.c.send({ id: 'accepted-disconnect', prompt: 'Continue.' });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  first.callbacks.onClose(new Error('transport disconnected while ownership pending'));
  release();
  await sending;
  expect(store.commands('app', binding)).toMatchObject([
    { id: 'accepted-disconnect', status: 'interrupted', attempt: 1 },
  ]);
  const raw = new Database(path);
  expect(
    raw
      .prepare('SELECT ambiguous,recovery_acknowledged FROM codex_commands WHERE id=?')
      .get('accepted-disconnect'),
  ).toEqual({ ambiguous: 1, recovery_acknowledged: 0 });
  raw.close();
  first.c.close();
  store.close();
  store = new CodexConversationStore(path);
  args[0] = store;
  args[18] = vi.fn(async () => {});
  const reopened = await setup(...args);
  expect(args[18]).toHaveBeenCalledExactlyOnceWith('provider-thread');
  expect(store.readThreadAcceptances('app', binding)).toMatchObject([
    { commandId: 'accepted-disconnect', turnId: 'turn-1', ownershipPending: false },
  ]);
  const before = store.commands('app', binding);
  expect(await reopened.c.retryLatestFailed(true)).toBe('not_found');
  expect(store.commands('app', binding)).toEqual(before);
  expect(reopened.requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
});

it('delivers actionable native model capacity errors while retaining explicit retry confirmation', async () => {
  const { c, callbacks, events, onError, requests } = await setup();
  await c.send({ id: 'native-capacity', prompt: 'hello' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-1',
      status: 'failed',
      error: {
        message: 'Selected model is at capacity. Please try a different model.',
        codex_error_info: 'server_overloaded',
      },
    },
  });
  const message =
    'The selected model is at capacity. Wait for capacity or choose another available model. Your progress is saved.';
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'result',
      is_error: true,
      provider_failure: expect.objectContaining({
        category: 'overloaded',
        code: 'server_overloaded',
        message,
        retryable: true,
        ambiguous: true,
      }),
    }),
  );
  expect(onError).toHaveBeenCalledWith(
    expect.objectContaining({ message, failure: expect.objectContaining({ message }) }),
  );
  expect(codexTurnFailureDiagnostic({ codex_error_info: 'server_overloaded' })).toBe(message);
  expect(c.isPaused()).toBe(true);
  expect(await c.retryLatestFailed()).toBe('confirmation_required');
  expect(requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(c.queue()).toMatchObject([{ id: 'native-capacity', status: 'failed', attempt: 1 }]);
});

it('preserves accepted tools and adoption after capacity failure without advertising a forbidden retry', async () => {
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  args[13] = async () => 'verified context';
  args[14] = vi.fn();
  args[17] = true;
  const f = await setup(...args);
  await f.c.send({ id: 'accepted-capacity', prompt: 'hello' });
  await f.callbacks.onRequest(
    'item/tool/call',
    {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'tool-capacity',
      tool: 'Read',
      arguments: {},
    },
    new AbortController().signal,
  );
  expect(f.execute).toHaveBeenCalledOnce();
  expect(args[14]).toHaveBeenCalledExactlyOnceWith(
    'accepted-capacity',
    'provider-thread',
    'turn-1',
    'verified context',
  );
  const acceptance = f.store.readThreadAcceptances('app', binding);
  f.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-1',
      status: 'failed',
      error: {
        message: 'Bearer sk-private at https://private.invalid',
        codex_error_info: 'server_overloaded',
      },
    },
  });
  expect(f.store.readThreadAcceptances('app', binding)).toEqual(acceptance);
  expect(f.store.queueSummary('app', binding)).toMatchObject({
    failed: 1,
    retryable: false,
    requiresRetryConfirmation: true,
  });
  expect(await f.c.retryLatestFailed(true)).toBe('not_retryable');
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(f.c.queue()).toMatchObject([{ id: 'accepted-capacity', status: 'failed', attempt: 1 }]);
  expect(JSON.stringify(f.events)).not.toMatch(/sk-private|private.invalid|Bearer/);
  expect(f.execute).toHaveBeenCalledOnce();
});

it('does not fork or automatically continue queued work for capacity with a misleading stream message', async () => {
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  const f = await setup(...args);
  await f.c.send({ id: 'capacity-stream', prompt: 'hello' });
  f.c.enqueue({ id: 'later', prompt: 'later' });
  f.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-1',
      status: 'failed',
      error: {
        codex_error_info: 'server_overloaded',
        message: 'stream disconnected before completion: selected model is at capacity',
      },
    },
  });
  expect(f.store.read('app', binding).recoveryStrategy).toBe('resume');
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(f.c.isPaused()).toBe(true);
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(f.requests.filter(({ method }) => method === 'thread/fork')).toHaveLength(0);
  expect(f.c.queue()).toMatchObject([
    { id: 'capacity-stream', status: 'failed' },
    { id: 'later', status: 'queued' },
  ]);
});

it('continues accepted saved progress after thirty seconds without resending the original prompt', async () => {
  vi.useFakeTimers();
  try {
    const args: Parameters<typeof setup> = [];
    args[4] = async () => binding;
    args[13] = async () => 'fresh shared context';
    args[14] = vi.fn();
    args[17] = true;
    args[20] = true;
    const f = await setup(...args);
    await f.c.send({
      id: 'capacity-original',
      prompt: 'Original user prompt must not be replayed',
    });
    f.c.enqueue({ id: 'old-fifo', prompt: 'Queued before failure' });
    f.callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status: 'failed', error: { codex_error_info: 'server_overloaded' } },
    });
    const original = f.c.queue()[0];
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const starts = f.requests.filter((r) => r.method === 'turn/start');
    expect(starts).toHaveLength(2);
    expect(f.requests.find((r) => r.method === 'thread/turns/list')?.params).toMatchObject({
      limit: 1,
      itemsView: 'notLoaded',
    });
    expect(starts[1].params).toMatchObject({
      threadId: 'provider-thread',
      model: 'test-model',
      input: [],
    });
    expect(f.c.queue()[0]).toEqual(original);
    expect(f.c.queue().find((c) => c.id === 'old-fifo')?.status).toBe('queued');
    expect(args[14]).toHaveBeenCalledTimes(2);
    expect(f.store.capacityRecovery('app', binding)).toMatchObject({
      status: 'running',
      attempts: 1,
    });
    f.c.close();
  } finally {
    vi.useRealTimers();
  }
});

async function capacityFixture(prepareSystemPrompt?: Parameters<typeof setup>[13]) {
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  args[13] = prepareSystemPrompt;
  args[17] = true;
  args[20] = true;
  const f = await setup(...args);
  await f.c.send({ id: 'root-capacity', prompt: 'Original work' });
  const fail = (turnId: string) =>
    f.callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: turnId, status: 'failed', error: { codex_error_info: 'server_overloaded' } },
    });
  fail('turn-1');
  return { ...f, fail };
}
it('shares manual capacity attempts with automatic five-attempt backoff, then explicitly starts a new cycle', async () => {
  vi.useFakeTimers();
  try {
    const f = await capacityFixture();
    const initial = f.store.capacityRecovery('app', binding)!;
    await f.c.tryCapacityNow(initial.id, initial.sourceCommandId);
    f.fail('turn-2');
    expect(f.store.capacityRecovery('app', binding)).toMatchObject({
      id: initial.id,
      status: 'waiting',
      attempts: 1,
      nextRetryAt: Date.now() + 30_000,
    });
    for (let i = 2; i <= 5; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(i + 1);
      f.fail(`turn-${i + 1}`);
    }
    expect(f.store.capacityRecovery('app', binding)).toMatchObject({
      id: initial.id,
      status: 'exhausted',
      attempts: 5,
    });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(6);
    await f.c.tryCapacityNow(initial.id, initial.sourceCommandId);
    expect(f.store.capacityRecovery('app', binding)).toMatchObject({
      status: 'running',
      attempts: 1,
    });
    expect(f.store.capacityRecovery('app', binding)?.id).not.toBe(initial.id);
    expect(
      f.requests
        .filter((r) => r.method === 'turn/start')
        .slice(1)
        .every((r) => (r.params.input as unknown[]).length === 0),
    ).toBe(true);
    f.c.close();
  } finally {
    vi.useRealTimers();
  }
});
it.each([false, true])(
  'serializes a held manual capacity probe with deadline and Stop (stop=%s)',
  async (stop) => {
    vi.useFakeTimers();
    try {
      const f = await capacityFixture();
      const episode = f.store.capacityRecovery('app', binding)!;
      const original = f.rpc.request.getMockImplementation()!;
      let release!: () => void;
      f.rpc.request.mockImplementation(async (method, params) => {
        if (method === 'thread/turns/list')
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return original(method, params);
      });
      const manual = f.c.tryCapacityNow(episode.id, episode.sourceCommandId, Date.now() + 60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(release).toBeTypeOf('function');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
      if (stop) await f.c.stopCapacityRetry(episode.id, episode.sourceCommandId);
      release();
      if (stop) {
        await expect(manual).rejects.toThrow('changed');
        expect(f.store.capacityRecovery('app', binding)).toMatchObject({
          status: 'stopped',
          attempts: 0,
        });
        expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
      } else {
        await manual;
        expect(f.store.capacityRecovery('app', binding)).toMatchObject({
          id: episode.id,
          status: 'running',
          attempts: 1,
        });
        expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
      }
      f.c.close();
    } finally {
      vi.useRealTimers();
    }
  },
);
it('stops only the owned active continuation and keeps unrelated FIFO paused', async () => {
  vi.useFakeTimers();
  try {
    const f = await capacityFixture();
    f.store.enqueue('app', binding, { id: 'unrelated', prompt: 'Later authorized work' });
    await vi.advanceTimersByTimeAsync(30_000);
    const episode = f.store.capacityRecovery('app', binding)!;
    await f.c.stopCapacityRetry(episode.id, episode.sourceCommandId);
    expect(f.requests.filter((r) => r.method === 'turn/interrupt')).toMatchObject([
      { params: { threadId: 'provider-thread', turnId: 'turn-2' } },
    ]);
    f.callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-2', status: 'interrupted' },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.c.isPaused()).toBe(true);
    expect(f.store.read('app', binding).recovery).toBe(1);
    expect(f.c.queue().find((c) => c.id === 'unrelated')?.status).toBe('queued');
    expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
    await expect(f.c.tryCapacityNow(episode.id, episode.sourceCommandId)).rejects.toThrow();
    f.c.close();
  } finally {
    vi.useRealTimers();
  }
});
it('lets explicit new user input supersede capacity scheduling without replaying original work', async () => {
  vi.useFakeTimers();
  try {
    const f = await capacityFixture();
    await f.c.send({ id: 'new-intent', prompt: 'New user instruction' });
    await vi.advanceTimersByTimeAsync(60_000);
    const starts = f.requests.filter((r) => r.method === 'turn/start');
    expect(starts).toHaveLength(2);
    expect(starts[1].params.input).toMatchObject([{ type: 'text', text: 'New user instruction' }]);
    expect(f.store.capacityRecovery('app', binding)).toBeUndefined();
    expect(f.c.queue()[0]).toMatchObject({ id: 'root-capacity', status: 'failed', attempt: 1 });
    f.c.close();
  } finally {
    vi.useRealTimers();
  }
});
it('explicitly reconnects an idle lost transport before a same-thread capacity continuation', async () => {
  vi.useFakeTimers();
  try {
    const f = await capacityFixture();
    f.callbacks.onClose(new Error('idle transport loss'));
    const stopped = f.store.capacityRecovery('app', binding)!;
    await f.c.tryCapacityNow(stopped.id, stopped.sourceCommandId);
    expect(f.requests.filter((r) => r.method === 'thread/resume')).toHaveLength(1);
    expect(f.requests.filter((r) => r.method === 'thread/fork')).toHaveLength(0);
    expect(f.requests.filter((r) => r.method === 'turn/start').at(-1)?.params).toMatchObject({
      threadId: 'provider-thread',
      input: [],
    });
    f.c.close();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['close', 'transport'] as const)(
  'cleans up capacity scheduling on %s despite a recovery persistence failure',
  async (kind) => {
    vi.useFakeTimers();
    try {
      const f = await capacityFixture();
      vi.spyOn(f.store, 'stopCapacityRecovery').mockImplementation(() => {
        throw new Error('private database diagnostic');
      });
      expect(() => {
        if (kind === 'close') f.c.close();
        else f.callbacks.onClose(new Error('transport closed'));
      }).not.toThrow();
      expect(f.onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Capacity recovery state could not be saved during cleanup.',
        }),
      );
      expect(f.c.isPaused()).toBe(true);
      if (kind === 'close') expect(f.rpc.close).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  },
);
it.each(['model', 'malformed', 'duplicate'] as const)(
  'does not supersede capacity backoff for an invalid %s send',
  async (kind) => {
    vi.useFakeTimers();
    try {
      const f = await capacityFixture();
      const before = f.store.capacityRecovery('app', binding);
      const input =
        kind === 'model'
          ? { id: 'invalid', prompt: 'new intent', model: 'unsupported-model' }
          : kind === 'malformed'
            ? { id: 'invalid', prompt: '' }
            : { id: 'root-capacity', prompt: 'different input' };
      expect(() => f.c.enqueue(input)).toThrow();
      expect(f.store.capacityRecovery('app', binding)).toEqual(before);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(2);
      f.c.close();
    } finally {
      vi.useRealTimers();
    }
  },
);
it('lets a validated new instruction supersede exhausted capacity retries', async () => {
  vi.useFakeTimers();
  try {
    const f = await capacityFixture();
    for (let i = 1; i <= 5; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      f.fail(`turn-${i + 1}`);
    }
    expect(f.store.capacityRecovery('app', binding)?.status).toBe('exhausted');
    const original = f.c.queue()[0];
    await f.c.send({ id: 'after-exhaustion', prompt: 'New authorized instruction' });
    expect(f.store.capacityRecovery('app', binding)).toBeUndefined();
    expect(
      f.requests.filter((request) => request.method === 'turn/start').at(-1)?.params.input,
    ).toMatchObject([{ type: 'text', text: 'New authorized instruction' }]);
    expect(f.c.queue()[0]).toMatchObject({
      id: original.id,
      attempt: original.attempt,
      status: 'failed',
    });
    f.c.close();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['probe', 'context'] as const)(
  'never dispatches a manual continuation after its deadline during %s admission',
  async (phase) => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      let prompts = 0;
      const f = await capacityFixture(async () => {
        if (phase === 'context' && ++prompts === 2)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return 'Verified context';
      });
      if (phase === 'probe') {
        const original = f.rpc.request.getMockImplementation()!;
        f.rpc.request.mockImplementation(async (method, params) => {
          if (method === 'thread/turns/list')
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          return original(method, params);
        });
      }
      const episode = f.store.capacityRecovery('app', binding)!;
      const originalCommand = f.c.queue()[0];
      const operation = f.c.tryCapacityNow(episode.id, episode.sourceCommandId);
      const outcome = operation.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(release).toBeTypeOf('function');
      await vi.advanceTimersByTimeAsync(15_000);
      release();
      await outcome;
      expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
      expect(f.store.capacityRecovery('app', binding)).toMatchObject({
        status: 'stopped',
        attempts: 0,
      });
      expect(f.c.queue()[0]).toEqual(originalCommand);
      if (phase === 'context') expect(f.c.queue().at(-1)?.status).toBe('cancelled');
      f.c.close();
    } finally {
      vi.useRealTimers();
    }
  },
);
it('keeps a continuation whose native dispatch crossed the manual deadline', async () => {
  vi.useFakeTimers();
  try {
    const f = await capacityFixture();
    const original = f.rpc.request.getMockImplementation()!;
    let release!: () => void;
    f.rpc.request.mockImplementation(async (method, params) => {
      const result = await original(method, params);
      if (method === 'turn/start')
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return result;
    });
    const episode = f.store.capacityRecovery('app', binding)!;
    const operation = f.c.tryCapacityNow(episode.id, episode.sourceCommandId);
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toBeTypeOf('function');
    await vi.advanceTimersByTimeAsync(15_000);
    release();
    expect(await operation).toBe('queued');
    expect(f.store.capacityRecovery('app', binding)).toMatchObject({
      status: 'running',
      attempts: 1,
    });
    expect(f.c.queue().at(-1)?.status).toBe('running');
    expect(f.requests.filter((request) => request.method === 'turn/interrupt')).toHaveLength(0);
    f.c.close();
  } finally {
    vi.useRealTimers();
  }
});
it.each(['none', 'sync', 'async'] as const)(
  'contains automatic retry cleanup failure even when the error observer throws (%s)',
  async (observerFailure) => {
    vi.useFakeTimers();
    try {
      const f = await capacityFixture();
      const originalCommand = f.c.queue()[0];
      const request = f.rpc.request.getMockImplementation()!;
      f.rpc.request.mockImplementation(async (method, params) => {
        if (method === 'thread/turns/list') throw new Error('private probe failure');
        return request(method, params);
      });
      const stop = vi.spyOn(f.store, 'stopCapacityRecovery').mockImplementation(() => {
        throw new Error('private cleanup write failure');
      });
      f.onError.mockClear();
      if (observerFailure === 'sync')
        f.onError.mockImplementation(() => {
          throw new Error('private observer failure');
        });
      if (observerFailure === 'async')
        f.onError.mockImplementation(async () => {
          throw new Error('private observer failure');
        });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Capacity recovery is paused. Inspect saved work before continuing.',
        }),
      );
      expect(f.c.isPaused()).toBe(true);
      expect(f.c.queue()[0]).toEqual(originalCommand);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
      stop.mockRestore();
      f.onError.mockReset();
      f.c.close();
    } finally {
      vi.useRealTimers();
    }
  },
);
it.each(['send', 'stop-then-send', 'send-then-stop'] as const)(
  'settles a running continuation with explicit intent ordering %s',
  async (order) => {
    vi.useFakeTimers();
    try {
      const f = await capacityFixture();
      await vi.advanceTimersByTimeAsync(30_000);
      const native = f.rpc.request.getMockImplementation()!;
      f.rpc.request.mockImplementation(async (method, params) => {
        if (method === 'turn/interrupt') {
          f.requests.push({ method, params });
          return {};
        }
        return native(method, params);
      });
      const episode = f.store.capacityRecovery('app', binding)!;
      const original = f.c.queue()[0];
      const acknowledge = vi.spyOn(f.store, 'acknowledgeRecovery');
      if (order === 'stop-then-send')
        await f.c.stopCapacityRetry(episode.id, episode.sourceCommandId);
      await f.c.send({ id: 'new-intent', prompt: 'New authorized instruction' });
      if (order === 'send-then-stop')
        await f.c.stopCapacityRetry(episode.id, episode.sourceCommandId);
      expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(2);
      f.callbacks.onNotification('turn/completed', {
        threadId: 'provider-thread',
        turn: { id: 'turn-2', status: 'completed' },
      });
      await vi.advanceTimersByTimeAsync(0);
      const starts = f.requests.filter((request) => request.method === 'turn/start');
      if (order === 'send-then-stop') {
        expect(starts).toHaveLength(2);
        expect(f.store.read('app', binding).recovery).toBe(1);
        expect(f.c.queue().find((command) => command.id === 'new-intent')?.status).toBe('queued');
      } else {
        expect(starts).toHaveLength(3);
        expect(starts[2].params.input).toMatchObject([
          { type: 'text', text: 'New authorized instruction' },
        ]);
        expect(f.store.read('app', binding).recovery).toBe(0);
      }
      expect(acknowledge).not.toHaveBeenCalled();
      expect(f.c.queue()[0]).toMatchObject({
        id: original.id,
        attempt: original.attempt,
        status: 'failed',
      });
      f.c.close();
    } finally {
      vi.useRealTimers();
    }
  },
);
it.each(['capacity', 'interrupted', 'transport'] as const)(
  'keeps superseding intent held after a continuation %s outcome',
  async (outcome) => {
    vi.useFakeTimers();
    try {
      const f = await capacityFixture();
      await vi.advanceTimersByTimeAsync(30_000);
      await f.c.send({ id: 'new-intent', prompt: 'New authorized instruction' });
      if (outcome === 'capacity') f.fail('turn-2');
      else if (outcome === 'transport') f.callbacks.onClose(new Error('Transport lost'));
      else
        f.callbacks.onNotification('turn/completed', {
          threadId: 'provider-thread',
          turn: { id: 'turn-2', status: 'interrupted' },
        });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.requests.filter((request) => request.method === 'turn/start')).toHaveLength(2);
      expect(f.c.queue().find((command) => command.id === 'new-intent')?.status).toBe('queued');
      expect(f.store.read('app', binding).recovery).toBe(1);
      f.c.close();
    } finally {
      vi.useRealTimers();
    }
  },
);
it('persists the exact delayed child ACK after new intent stops its future retries', async () => {
  vi.useFakeTimers();
  try {
    const f = await capacityFixture();
    const native = f.rpc.request.getMockImplementation()!;
    let acknowledge!: () => void;
    f.rpc.request.mockImplementation(async (method, params) => {
      const result = await native(method, params);
      if (method === 'turn/start')
        await new Promise<void>((resolve) => {
          acknowledge = resolve;
        });
      return result;
    });
    const episode = f.store.capacityRecovery('app', binding)!;
    const retry = f.c.tryCapacityNow(episode.id, episode.sourceCommandId);
    await vi.advanceTimersByTimeAsync(0);
    expect(acknowledge).toBeTypeOf('function');
    await f.c.send({ id: 'new-intent', prompt: 'New authorized instruction' });
    expect(f.store.capacityRecovery('app', binding)?.status).toBe('stopped');
    acknowledge();
    await retry;
    expect(f.store.capacityRecovery('app', binding)).toMatchObject({
      status: 'stopped',
      supersedingCommandId: 'new-intent',
    });
    f.rpc.request.mockImplementation(native);
    f.callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-2', status: 'completed' },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(
      f.requests.filter((request) => request.method === 'turn/start').at(-1)?.params.input,
    ).toMatchObject([{ type: 'text', text: 'New authorized instruction' }]);
    f.c.close();
  } finally {
    vi.useRealTimers();
  }
});

it.each([undefined, 'none', 'concise', 'detailed'] as const)(
  'requests Codex reasoning summaries for an explicit runtime (override: %s)',
  async (summary) => {
    const args: Parameters<typeof setup> = [];
    args[21] = { web_search: 'disabled', ...(summary ? { model_reasoning_summary: summary } : {}) };
    const { requests } = await setup(...args);
    const thread = requests.find((r) => r.method === 'thread/start');
    expect(thread?.params.config).toMatchObject({
      model_reasoning_summary: summary ?? 'auto',
      web_search: 'disabled',
    });
  },
);

it.each([undefined, null, 'none', 'auto', 'concise', 'detailed'])(
  'preserves inherited %s summaries on an explicit OpenShell runtime',
  async (summary) => {
    const args: Parameters<typeof setup> = [];
    args[21] = { web_search: 'disabled' };
    args[22] = { model_reasoning_summary: summary };
    const { requests } = await setup(...args);
    expect(requests.find((r) => r.method === 'thread/start')?.params.config).toMatchObject({
      model_reasoning_summary: summary ?? 'auto',
    });
  },
);

it('rejects invalid inherited reasoning summary settings on an explicit runtime', async () => {
  const args: Parameters<typeof setup> = [];
  args[21] = { web_search: 'disabled' };
  args[22] = { model_reasoning_summary: 'unsupported' };
  await expect(setup(...args)).rejects.toThrow();
});

it('counts native dispatch only after runtime admission and turn preparation succeed', async () => {
  const args: Parameters<typeof setup> = [];
  args[15] = async () => {
    throw new Error('policy mismatch PRIVATE_COMMAND');
  };
  const { c, requests } = await setup(...args);
  await expect(c.send({ id: 'pre-dispatch', prompt: 'first' })).rejects.toThrow('policy mismatch');
  expect(c.getTurnDispatchCount()).toBe(0);
  expect(requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
  expect(c.queue()).toMatchObject([{ id: 'pre-dispatch', status: 'queued' }]);
  expect(c.isPaused()).toBe(true);
});

it('counts a turn/start attempt even when its response is lost', async () => {
  const { c, rpc } = await setup();
  const request = rpc.request.getMockImplementation()!;
  rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/start') throw new Error('lost native ACK');
    return request(method, params);
  });
  await expect(c.send({ id: 'uncertain-dispatch', prompt: 'first' })).rejects.toThrow(
    'lost native ACK',
  );
  expect(c.getTurnDispatchCount()).toBe(1);
});

it('keeps preparation failures ahead of the native dispatch counter', async () => {
  const args: Parameters<typeof setup> = [];
  args[13] = async () => {
    throw new Error('context preparation failed');
  };
  const { c, requests } = await setup(...args);
  await expect(c.send({ id: 'preparation-failed', prompt: 'first' })).rejects.toThrow(
    'context preparation failed',
  );
  expect(c.getTurnDispatchCount()).toBe(0);
  expect(requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
});

it('preserves unavailable-project diagnostics through terminal results without retrying', async () => {
  const { c, callbacks, events, onError, requests } = await setup();
  await c.send({ id: 'project-failed', prompt: 'hello' });
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: {
      id: 'turn-1',
      status: 'failed',
      error: {
        message:
          'unexpected status 401 Unauthorized, url: https://private.invalid, Bearer sk-private, auth error: 401, auth error code: not_authorized_invalid_project',
      },
    },
  });
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'result',
      is_error: true,
      provider_failure: expect.objectContaining({
        category: 'authentication',
        code: 'not_authorized_invalid_project',
        retryable: false,
        ambiguous: false,
        correlationId: 'turn-1',
        message:
          'The selected account’s project is unavailable or archived. Check its project configuration before starting a new turn.',
      }),
    }),
  );
  expect(onError.mock.calls[0]?.[0]).toMatchObject({
    failure: expect.objectContaining({ code: 'not_authorized_invalid_project' }),
  });
  expect(await c.retryLatestFailed()).toBe('not_retryable');
  expect(c.isPaused()).toBe(true);
  expect(requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(JSON.stringify({ events, errors: onError.mock.calls })).not.toMatch(
    /sk-private|private.invalid|Bearer/,
  );
});

it('rechecks agent source authority after async turn preparation before any provider dispatch', async () => {
  let current = true;
  const accepted = vi.fn();
  const args: Parameters<typeof setup> = [];
  args[7] = async () => {
    await Promise.resolve();
    current = false;
  };
  args[10] = accepted;
  args[25] = async () => {
    if (!current) throw Error('Agent source authority revoked');
  };
  const { c, requests } = await setup(...args);
  await expect(c.send({ id: 'revoked-context', prompt: 'first' })).rejects.toThrow(
    'Agent source authority revoked',
  );
  expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
  expect(c.getTurnDispatchCount()).toBe(0);
  expect(accepted).not.toHaveBeenCalled();
});
it('blocks revoked source authority on a later queued command without recording acceptance', async () => {
  let current = true;
  const accepted = vi.fn();
  const args: Parameters<typeof setup> = [];
  args[10] = accepted;
  args[25] = async () => {
    if (!current) throw Error('Agent source authority revoked');
  };
  const { c, requests, callbacks } = await setup(...args);
  await c.send({ id: 'first-authorized', prompt: 'first' });
  await c.send({ id: 'queued-revoked', prompt: 'second' });
  current = false;
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(c.isPaused()).toBe(true));
  expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  expect(accepted).toHaveBeenCalledOnce();
});
it('does not transmit private developer instructions when source authority is denied at thread setup', async () => {
  const requests: string[] = [];
  const args: Parameters<typeof setup> = [];
  args[24] = (method) => requests.push(method);
  args[25] = async () => {
    throw Error('Source authority revoked before thread setup');
  };
  await expect(setup(...args)).rejects.toThrow('Source authority revoked before thread setup');
  expect(requests).not.toContain('thread/start');
  expect(requests).not.toContain('thread/resume');
  expect(requests).not.toContain('turn/start');
});

it.each([
  ['host', false, undefined],
  ['host', true, undefined],
  ['sandbox', false, { web_search: 'disabled', project_doc_max_bytes: 65536 }],
  ['sandbox', true, { web_search: 'disabled', project_doc_max_bytes: 65536 }],
] as const)(
  'enforces independent native document preference on %s start, resume and fork (disabled=%s)',
  async (_route, packBound, runtimeConfig) => {
    const args: Parameters<typeof setup> = [];
    args[21] = runtimeConfig ? { ...runtimeConfig } : undefined;
    args[22] = { project_doc_max_bytes: 65536 };
    args[26] = packBound;
    const first = await setup(...args);
    const assertPolicy = (requests: typeof first.requests, method: string) => {
      const request = requests.find((entry) => entry.method === method);
      expect(request, `${method} must actually be dispatched`).toBeDefined();
      const configuration = request!.params.config as Record<string, unknown>;
      if (packBound) expect(configuration.project_doc_max_bytes).toBe(0);
      else if (runtimeConfig) expect(configuration.project_doc_max_bytes).toBe(65536);
      else expect(configuration).not.toHaveProperty('project_doc_max_bytes');
    };
    assertPolicy(first.requests, 'thread/start');
    first.c.close();
    args[0] = first.store;
    const resumed = await setup(...args);
    assertPolicy(resumed.requests, 'thread/resume');
    resumed.c.close();
    args[0] = undefined;
    const forked = await setup(...args);
    await forked.c.send({ id: 'clean-checkpoint', prompt: 'first' });
    forked.callbacks.onNotification('turn/completed', {
      threadId: forked.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    await forked.c.send({ id: 'failed-turn', prompt: 'second' });
    forked.callbacks.onNotification('turn/completed', {
      threadId: forked.getProviderThread(),
      turn: {
        id: 'turn-2',
        status: 'failed',
        error: { message: 'stream disconnected before completion' },
      },
    });
    await expect(forked.c.send({ id: 'replacement-turn', prompt: 'third' })).rejects.toThrow(
      /phase|effect/,
    );
    expect(forked.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(2);
    assertPolicy(forked.requests, 'thread/fork');
  },
);

it.each([false, true])(
  'forwards captured document preference and source into approved search after option mutation (disabled=%s)',
  async (packBound) => {
    const searchModule = await import('../codex-approved-search.js');
    const search = vi
      .spyOn(searchModule, 'searchCodex')
      .mockResolvedValue('Mocked approved search');
    const args: Parameters<typeof setup> = [];
    args[21] = { web_search: 'live', project_doc_max_bytes: 65536 };
    args[26] = packBound;
    const { c, conversationOptions } = await setup(...args);
    Object.assign(conversationOptions, {
      disableProjectDocuments: !packBound,
      agentContextSource: 'packs',
    });
    const signal = new AbortController().signal;
    await expect(c.searchWeb('Approved query', signal)).resolves.toBe('Mocked approved search');
    expect(search).toHaveBeenCalledWith(
      'Approved query',
      signal,
      expect.objectContaining({
        disableProjectDocuments: packBound,
        agentContextSource: undefined,
      }),
    );
  },
);

it.each([
  'tool-success',
  'tool-failure',
  'question',
  'duplicate',
  'symposium-replay',
  'durable-observer',
] as const)(
  'closes Codex before a host continuation can deliver revoked retained context (%s)',
  async (path) => {
    let current = true;
    let replaying = false;
    const accepted = vi.fn();
    const authorize = vi.fn(async () => {
      if (!current) throw Error('Retained accepted Knowledge was revoked during host work');
    });
    const observer = vi.fn(async () => {
      if (path === 'durable-observer' || (path === 'symposium-replay' && replaying))
        current = false;
    });
    const args: Parameters<typeof setup> = [];
    args[10] = accepted;
    args[25] = authorize;
    if (path === 'symposium-replay' || path === 'durable-observer')
      args[19] = { ownerKind: 'symposium', onToolResultDurable: observer };
    const { c, callbacks, execute, requestUserInput, rpc, requests, onError } = await setup(
      ...args,
    );
    await c.send({ id: 'accepted-command', prompt: 'Review' });
    let continuationSignal: AbortSignal | undefined;
    const call = {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'host-call',
      namespace: null,
      tool: 'Read',
      arguments: {},
    };
    const question = {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      itemId: 'question-1',
      isBlocking: true,
      autoResolutionMs: null,
      questions: [
        {
          id: 'q1',
          header: 'Scope',
          question: 'Which scope?',
          isSecret: false,
          isOther: false,
          options: [{ label: 'Current', description: 'Current task' }],
        },
      ],
    };
    if (path === 'duplicate' || path === 'symposium-replay') {
      expect(
        await callbacks.onRequest('item/tool/call', call, new AbortController().signal),
      ).toMatchObject({ success: true });
      if (path === 'duplicate') current = false;
      replaying = true;
    } else if (path === 'question') {
      requestUserInput.mockImplementation(async (_params, signal) => {
        continuationSignal = signal;
        await Promise.resolve();
        current = false;
        return { answers: { q1: { answers: ['Current'] } } };
      });
    } else if (path === 'tool-success' || path === 'tool-failure') {
      execute.mockImplementation(async (_name, _input, signal) => {
        continuationSignal = signal;
        await Promise.resolve();
        current = false;
        if (path === 'tool-failure') throw Error('Tool failed after Knowledge refresh');
        return { content: 'Completed host work', isError: false };
      });
    }
    let providerContinuations = 0;
    try {
      await callbacks.onRequest(
        path === 'question' ? 'item/tool/requestUserInput' : 'item/tool/call',
        path === 'question' ? question : call,
        new AbortController().signal,
      );
    } catch {
      // The transport translates host RPC errors into recoverable tool results.
    }
    if (!rpc.close.mock.calls.length) providerContinuations++;
    expect(providerContinuations).toBe(0);
    expect(rpc.close).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    expect(c.isPaused()).toBe(true);
    if (continuationSignal) expect(continuationSignal.aborted).toBe(true);
    expect(accepted).toHaveBeenCalledOnce();
    expect(requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
    current = true;
    await expect(c.send({ id: 'must-not-revive', prompt: 'Continue' })).rejects.toThrow(
      /unavailable|closed/,
    );
  },
);

it('preserves authorized Codex host continuations and their exact tool responses', async () => {
  const authorize = vi.fn(async () => {});
  const args: Parameters<typeof setup> = [];
  args[25] = authorize;
  const { c, callbacks, execute, rpc } = await setup(...args);
  await c.send({ id: 'authorized-command', prompt: 'Review' });
  const checksBeforeHostWork = authorize.mock.calls.length;
  execute.mockResolvedValue({ content: 'Exact authorized result', isError: false });
  const result = await callbacks.onRequest(
    'item/tool/call',
    {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'authorized-tool',
      namespace: null,
      tool: 'Read',
      arguments: {},
    },
    new AbortController().signal,
  );
  expect(result).toEqual({
    success: true,
    contentItems: [{ type: 'inputText', text: 'Exact authorized result' }],
  });
  expect(authorize).toHaveBeenCalledTimes(checksBeforeHostWork + 2);
  expect(rpc.close).not.toHaveBeenCalled();
});

it.each([
  'provider-completion',
  'ledger-error-observer',
  'mapper-flush',
  'queue-observer',
  'closed-observer',
] as const)(
  'guarantees actual Codex shutdown when close callbacks fail after source revocation (%s)',
  async (failureStep) => {
    let current = true;
    const failure = Error(`Throwing close callback: ${failureStep}`);
    const args: Parameters<typeof setup> = [];
    args[25] = async () => {
      if (!current) throw Error('Accepted source revoked');
    };
    const {
      c,
      callbacks,
      execute,
      rpc,
      store,
      onError,
      onClosed,
      conversationOptions,
      getBinding,
    } = await setup(...args);
    await c.send({ id: 'guarded-close', prompt: 'Read' });
    const completed = vi.fn(() => {
      if (failureStep === 'provider-completion') throw failure;
    });
    conversationOptions.onProviderComplete = completed;
    if (failureStep === 'ledger-error-observer') {
      vi.spyOn(store, 'pauseForRecovery').mockImplementation(() => {
        throw Error('Recovery ledger unavailable');
      });
      onError.mockImplementation((error) => {
        if (error.message === 'Recovery ledger unavailable') throw failure;
      });
    }
    if (failureStep === 'mapper-flush') {
      const mapper = (c as unknown as { mapper: { flush(): void } }).mapper;
      const flush = mapper.flush.bind(mapper);
      vi.spyOn(mapper, 'flush').mockImplementation(() => {
        if (!current) throw failure;
        flush();
      });
    }
    if (failureStep === 'queue-observer')
      conversationOptions.onQueueChange = () => {
        throw failure;
      };
    if (failureStep === 'closed-observer')
      onClosed.mockImplementation(() => {
        throw failure;
      });
    let toolSignal: AbortSignal | undefined;
    execute.mockImplementation(async (_name, _input, signal) => {
      toolSignal = signal;
      current = false;
      return { content: 'Host action completed', isError: false };
    });
    await expect(
      callbacks.onRequest(
        'item/tool/call',
        {
          threadId: 'provider-thread',
          turnId: 'turn-1',
          callId: 'close-failure-tool',
          namespace: null,
          tool: 'Read',
          arguments: {},
        },
        new AbortController().signal,
      ),
    ).rejects.toBe(failure);
    expect(rpc.close).toHaveBeenCalledOnce();
    expect(toolSignal?.aborted).toBe(true);
    expect(completed).toHaveBeenCalledWith('guarded-close', 'failed');
    expect(onClosed).toHaveBeenCalledOnce();
    if (failureStep !== 'ledger-error-observer')
      expect(store.read('app', getBinding()).recovery).toBeTruthy();
    c.close();
    expect(rpc.close).toHaveBeenCalledOnce();
  },
);

it('rejects trusted pack context before constructing any native client', () => {
  const createClient = vi.fn();
  expect(
    () =>
      new CodexConversation({
        agentContextSource: 'packs',
        createClient,
      } as unknown as CodexConversationOptions),
  ).toThrow(/trusted native continuation barrier/);
  expect(createClient).not.toHaveBeenCalled();
});

it('continues one trusted environment grant only after exact completion, preserving model and source without replay', async () => {
  const args: Parameters<typeof setup> = [];
  args[27] = () => true;
  const { c, callbacks, requests, execute } = await setup(...args);
  await c.send({
    id: 'grant-task',
    prompt: 'expanded original',
    intent: 'Read my pending mail',
    model: 'other-model',
    reasoningEffort: 'low',
  });
  const call = {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    callId: 'grant',
    tool: 'Read',
    arguments: {},
  };
  await callbacks.onRequest('item/tool/call', call, new AbortController().signal);
  await callbacks.onRequest('item/tool/call', call, new AbortController().signal);
  expect(execute).toHaveBeenCalledOnce();
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  expect(c.queue().filter((command) => command.environmentContinuation)).toHaveLength(1);
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(2));
  const second = requests.filter((r) => r.method === 'turn/start')[1].params;
  expect(second).toMatchObject({ threadId: 'provider-thread', model: 'other-model' });
  expect(JSON.stringify(second.input)).not.toContain('expanded original');
  await callbacks.onRequest(
    'item/tool/call',
    { ...call, turnId: 'turn-2', callId: 'another-grant' },
    new AbortController().signal,
  );
  expect(c.queue().filter((command) => command.environmentContinuation)).toHaveLength(1);
});
it('interrupt between trusted continuation admission and completion never dispatches the child', async () => {
  const args: Parameters<typeof setup> = [];
  args[27] = () => true;
  const { c, callbacks, requests } = await setup(...args);
  await c.send({ id: 'grant-stop', prompt: 'original', intent: 'Read pending mail' });
  await callbacks.onRequest(
    'item/tool/call',
    { threadId: 'provider-thread', turnId: 'turn-1', callId: 'grant', tool: 'Read', arguments: {} },
    new AbortController().signal,
  );
  await c.interrupt();
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  expect(c.isPaused()).toBe(true);
});

it('a stop while the synthetic child prepares prevents renewed provider dispatch', async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  let preparing = false;
  const args: Parameters<typeof setup> = [];
  args[27] = () => true;
  args[7] = async ({ providerPrompt }) => {
    if (providerPrompt.startsWith('Mitzo has applied')) {
      preparing = true;
      await waiting;
    }
  };
  const { c, callbacks, requests } = await setup(...args);
  await c.send({ id: 'stop-child', prompt: 'original', intent: 'Read pending mail' });
  const result = await callbacks.onRequest(
    'item/tool/call',
    { threadId: 'provider-thread', turnId: 'turn-1', callId: 'grant', tool: 'Read', arguments: {} },
    new AbortController().signal,
  );
  expect(JSON.stringify(result)).toContain('Do not execute credential-dependent commands');
  callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(preparing).toBe(true));
  await c.interrupt();
  release();
  await vi.waitFor(() =>
    expect(c.queue().some((command) => command.status === 'running')).toBe(false),
  );
  expect(c.isPaused()).toBe(true);
  expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
});

it('reports a trusted external owner environment receipt without creating an unadmitted child', async () => {
  const state = await setup();
  const pending = vi.fn();
  state.conversationOptions.shouldContinueAfterToolResult = () => true;
  state.conversationOptions.environmentContinuationOwner = 'external';
  state.conversationOptions.onEnvironmentPending = pending;
  await state.c.send({
    id: 'external-command',
    prompt: 'Read approved evidence',
    intent: 'Read Gmail',
  });
  const result = await state.callbacks.onRequest(
    'item/tool/call',
    { threadId: 'provider-thread', turnId: 'turn-1', callId: 'grant', tool: 'Read', arguments: {} },
    new AbortController().signal,
  );
  expect(pending).toHaveBeenCalledWith('external-command', 'turn-1');
  expect(JSON.stringify(result)).toContain('unfinished');
  expect(state.c.queue().filter((command) => command.environmentContinuation)).toHaveLength(0);
  const terminal = vi.fn();
  state.conversationOptions.onProviderTerminal = terminal;
  state.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(terminal).toHaveBeenCalledWith('external-command', 'turn-1', 'completed');
});

it('refuses synthetic retry children when command admission owns the queue', async () => {
  const args: Parameters<typeof setup> = [];
  args[28] = () => true;
  const { c, store } = await setup(...args);
  const retry = vi.spyOn(store, 'retryLatestFailed');
  expect(await c.retryLatestFailed(true)).toBe('not_retryable');
  expect(retry).not.toHaveBeenCalled();
});

it.each(['guarded', 'disabled'] as const)(
  'preserves a retained capacity receipt when direct retry is %s',
  async (mode) => {
    vi.useFakeTimers();
    try {
      const f = await capacityFixture();
      const retained = f.store.capacityRecovery('app', binding)!;
      const commands = f.store.commands('app', binding);
      if (mode === 'guarded') f.conversationOptions.canClaimCommand = () => true;
      else f.conversationOptions.enableCapacityRecovery = false;
      const reserve = vi.spyOn(f.store, 'queueCapacityRetry');
      await expect(f.c.tryCapacityNow(retained.id, retained.sourceCommandId)).rejects.toThrow(
        'Capacity recovery unavailable',
      );
      expect(reserve).not.toHaveBeenCalled();
      expect(f.store.capacityRecovery('app', binding)).toEqual(retained);
      expect(f.store.commands('app', binding)).toEqual(commands);
      f.c.close();
    } finally {
      vi.useRealTimers();
    }
  },
);

it('retains the full host policy with excluded search on actual start and resume packets', async () => {
  const args: Parameters<typeof setup> = [];
  args[22] = {
    mcp_servers: { inherited: { command: 'untrusted' } },
    features: {
      shell_tool: true,
      unified_exec: true,
      apps: true,
      plugins: true,
      hooks: true,
      multi_agent: true,
    },
    model_reasoning_summary: 'concise',
  };
  args[30] = { disableWebSearch: true, workspaceId: 'selected-workspace' };
  const first = await setup(...args);
  Object.assign(first.conversationOptions, { disableWebSearch: false });
  first.c.close();
  args[0] = first.store;
  const resumed = await setup(...args);
  for (const [fixture, method] of [
    [first, 'thread/start'],
    [resumed, 'thread/resume'],
  ] as const) {
    expect(fixture.requests.find((entry) => entry.method === method)?.params.config).toMatchObject({
      web_search: 'disabled',
      'agents.enabled': false,
      'mcp_servers.inherited.enabled': false,
      'features.shell_tool': false,
      'features.unified_exec': false,
      'features.apps': false,
      'features.plugins': false,
      'features.hooks': false,
      'features.multi_agent': false,
      'features.code_mode_host': true,
      forced_chatgpt_workspace_id: 'selected-workspace',
      model_reasoning_summary: 'concise',
    });
    await expect(
      fixture.c.searchWeb('unselected search', new AbortController().signal),
    ).rejects.toThrow('Search is unavailable');
  }
});

it.each([
  [
    { model_providers: { openai: { base_url: 'https://custom.invalid' } } },
    'Custom OpenAI routing',
  ],
  [{ mcp_servers: { 'invalid.name': {} } }, 'Unsupported inherited Codex MCP server name'],
])(
  'still inspects and refuses invalid inherited host configuration when search is excluded: %j',
  async (inherited, message) => {
    const requests: string[] = [];
    const args: Parameters<typeof setup> = [];
    args[22] = inherited;
    args[24] = (method) => requests.push(method);
    args[30] = { disableWebSearch: true };
    await expect(setup(...args)).rejects.toThrow(message);
    expect(requests).toEqual(['account/read', 'config/read']);
  },
);

it('claims an exact accepted target once and reconciles its original interruption without another RPC', async () => {
  const f = await setup();
  await f.c.send({ id: 'target-a', prompt: 'First' });
  const target = f.c.captureInterruptTarget()!;
  expect(target).toMatchObject({
    commandId: 'target-a',
    attempt: 1,
    threadId: f.getProviderThread(),
    turnId: 'turn-1',
    generation: 0,
  });
  const first = await f.c.interruptIfCurrent('stop-a', target);
  expect(first).toMatchObject({
    status: 'claimed',
    replayed: false,
    receipt: { requestId: 'stop-a', target: { commandId: 'target-a' } },
  });
  expect(await f.c.interruptIfCurrent('stop-a', target)).toMatchObject({
    status: 'claimed',
    replayed: true,
  });
  expect(f.requests.filter((r) => r.method === 'turn/interrupt')).toEqual([
    { method: 'turn/interrupt', params: { threadId: target.threadId, turnId: target.turnId } },
  ]);
  expect(f.store.targetedInterruptReceipt('app', f.getBinding(), 'stop-a')).toEqual(
    first.status === 'claimed' ? first.receipt : undefined,
  );
});
it('holds new native FIFO claims without blocking the current terminal evidence', async () => {
  const f = await setup();
  f.conversationOptions.nativeExecution = codexNativeExecutionPolicy({
    bindingRevision: 'maintenance-owner',
    mode: 'agent',
    cwd: '/workspace',
    readableRoots: ['/'],
    writableRoots: ['/workspace'],
    deniedRoots: ['/private/auth'],
  });
  f.conversationOptions.assertNativeExecutionCurrent = () => {};
  f.conversationOptions.requestNativeApproval = async () => ({ decision: 'decline' });
  await f.c.send({ id: 'before-deployment', prompt: 'First' });
  const target = f.c.captureInterruptTarget()!;
  f.conversationOptions.canStartCommand = () => false;
  await f.c.enqueue({ id: 'saved-followup', prompt: 'Keep this queued input' });
  expect(f.c.deploymentTurnSettled(target)).toBe(false);
  f.callbacks.onNotification('turn/completed', {
    threadId: target.threadId,
    turn: { id: target.turnId, status: 'completed' },
  });
  await vi.waitFor(() => expect(f.c.deploymentTurnSettled(target)).toBe(true));
  expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  expect(f.c.queue().find((command) => command.id === 'saved-followup')?.status).toBe('queued');
  f.conversationOptions.canStartCommand = () => true;
  await f.c.startQueued();
  expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
  const second = CodexNativeTurnTargetSchema.parse(f.c.captureInterruptTarget());
  const observer = new CodexConversationStore(f.storePath!, { observation: true });
  try {
    expect(observer.maintenanceRunningNativeTurnTarget('app', f.getBinding())).toEqual(second);
    expect(() =>
      observer.enqueue('app', f.getBinding(), { id: 'forbidden', prompt: 'No write' }),
    ).toThrow(/readonly/);
    f.conversationOptions.canStartCommand = () => false;
    await f.c.enqueue({ id: 'retained-after-close', prompt: 'Keep queued' });
    f.callbacks.onNotification('turn/completed', {
      threadId: second.threadId,
      turn: { id: second.turnId, status: 'completed' },
    });
    await vi.waitFor(() => expect(f.c.deploymentTurnSettled(second)).toBe(true));
    f.c.close();
    expect(observer.read('app', f.getBinding()).recovery).toBe(1);
    expect(observer.maintenanceCompletedNativeTurnTarget('app', f.getBinding())).toEqual(second);
    expect(observer.deploymentTurnSettled('app', f.getBinding(), second)).toBe(true);
    expect(observer.commands('app', f.getBinding()).at(-1)?.status).toBe('queued');
    expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
    const legacy = new Database(f.storePath!);
    try {
      legacy
        .prepare(
          `INSERT INTO codex_tools(conversation_id,command_id,call_id,tool_name,result_content,result_is_error,result_effect_outcome)
        VALUES('app','before-deployment','legacy-idle-effect','TaskExecution','{"ok":true}',0,'unknown')`,
        )
        .run();
      // This is a frozen historical barrier, never a settlement fact. Generic
      // deployment/recovery continues refusing it; the idle proof sends nothing.
      expect(observer.deploymentRecoveryPending()).toBe(true);
      const idle = observer.maintenanceIdleFingerprint([], ['app']);
      expect(idle).toMatch(/^[a-f0-9]{64}$/);
      expect(observer.maintenanceIdleFingerprint([], ['app'])).toBe(idle);
      const capacity = {
        revision: 0,
        id: randomUUID(),
        sourceCommandId: 'before-deployment',
        status: 'stopped',
        attempts: 0,
        maxAttempts: 5,
        latestCommandId: 'before-deployment',
        latestAttempt: 1,
        latestTurnId: target.turnId,
        threadId: target.threadId,
        generation: 0,
        model: 'fixture-model',
        toolSurfaceRevision: null,
        webSearchRevision: 0,
        artifactIdentity: 'fixture',
      };
      const setCapacity = legacy.prepare(
        "INSERT OR REPLACE INTO codex_capacity_recoveries(conversation_id,data) VALUES('app',?)",
      );
      setCapacity.run(JSON.stringify(capacity));
      expect(observer.maintenanceIdleFingerprint([], ['app'])).not.toBe(idle);
      for (const value of [
        { ...capacity, status: 'waiting' },
        { ...capacity, supersedingCommandId: 'retained-after-close' },
        { status: 'stopped' },
      ]) {
        setCapacity.run(JSON.stringify(value));
        expect(() => observer.maintenanceIdleFingerprint([], ['app'])).toThrow();
      }
      legacy.prepare("DELETE FROM codex_capacity_recoveries WHERE conversation_id='app'").run();
      expect(observer.maintenanceIdleFingerprint([], ['app'])).toBe(idle);
      legacy.prepare("UPDATE codex_conversations SET automatic_recovery=1 WHERE id='app'").run();
      expect(() => observer.maintenanceIdleFingerprint([], ['app'])).toThrow(/idle/);
      legacy.prepare("UPDATE codex_conversations SET automatic_recovery=0 WHERE id='app'").run();
      legacy
        .prepare(
          "INSERT INTO codex_pending_thread_dispatches(conversation_id,parent_thread_id,thread_id,command_id,attempt,parent_generation) VALUES('app','parent','unproved','before-deployment',1,0)",
        )
        .run();
      expect(() => observer.maintenanceIdleFingerprint([], ['app'])).toThrow(/ownership/);
      legacy
        .prepare("DELETE FROM codex_pending_thread_dispatches WHERE conversation_id='app'")
        .run();
      legacy
        .prepare(
          "UPDATE codex_tools SET result_content='changed' WHERE call_id='legacy-idle-effect'",
        )
        .run();
      expect(observer.maintenanceIdleFingerprint([], ['app'])).not.toBe(idle);
      legacy
        .prepare("UPDATE codex_commands SET status='running' WHERE id='retained-after-close'")
        .run();
      expect(() => observer.maintenanceIdleFingerprint([], ['app'])).toThrow(/idle/);
      legacy
        .prepare("UPDATE codex_commands SET status='queued' WHERE id='retained-after-close'")
        .run();
      expect(observer.deploymentRecoveryPending()).toBe(true);
      expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
    } finally {
      legacy.close();
    }
  } finally {
    observer.close();
  }
});
it('refuses deployment settlement for an interrupted native command with unknown effects', async () => {
  const f = await setup();
  await f.c.send({ id: 'deployment-command', prompt: 'Existing task' });
  const target = f.c.captureInterruptTarget()!;
  f.callbacks.onNotification('turn/completed', {
    threadId: target.threadId,
    turn: { id: target.turnId, status: 'interrupted' },
  });
  await vi.waitFor(() => expect(f.c.deploymentTurnSettled(target)).toBe(true));
  const original = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) =>
    method === 'thread/turns/list' || method === 'thread/items/list'
      ? recoveryPage(method, params, {
          id: target.turnId,
          status: 'interrupted',
          error: null,
          itemsView: 'full',
          items: [
            { type: 'commandExecution', id: 'still-running', status: 'inProgress', exitCode: null },
          ],
        })
      : original(method, params),
  );
  await expect(f.c.observeDeploymentSettlement(target, () => {})).rejects.toThrow(
    /effects remain unknown/,
  );
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
});
it('retains cold parent uncertainty in the global deployment inventory after transport retirement', async () => {
  const f = await setup();
  await f.c.send({ id: 'cold-deployment-effect', prompt: 'Original task' });
  f.c.close();
  expect(f.store.hasRunningCommands()).toBe(false);
  expect(f.store.deploymentRecoveryPending()).toBe(true);
  expect(f.store.deploymentRecoveryPending(['app'])).toBe(false);
});
it('blocks a cold returned unknown host receipt without phase or ambiguity and ignores generic acknowledgement', async () => {
  const f = await setup();
  await f.c.send({ id: 'legacy-unknown', prompt: 'Original retained task' });
  const target = f.c.captureInterruptTarget()!;
  const identity = {
    turnId: target.turnId,
    toolName: 'Read',
    requestHash: createHash('sha256').update('{}').digest('hex'),
  };
  f.store.claimTool('app', f.getBinding(), target.commandId, 'returned-unknown', identity);
  f.store.recordToolResult(
    'app',
    f.getBinding(),
    target.commandId,
    'returned-unknown',
    identity,
    retainCallbackOutcome({ content: 'Original returned outcome', isError: true }, 'unknown'),
  );
  f.callbacks.onNotification('turn/completed', {
    threadId: target.threadId,
    turn: { id: target.turnId, status: 'interrupted' },
  });
  f.c.close();
  // Retained sources can lack these convenience flags. The original receipt,
  // not a reconstructed phase or generic acknowledgement, owns its uncertainty.
  const db = (f.store as unknown as { db: Database.Database }).db;
  db.prepare(
    "UPDATE codex_commands SET status='interrupted',completion_phases=NULL,ambiguous=0 WHERE conversation_id='app' AND id=?",
  ).run(target.commandId);
  expect(f.store.hasRunningCommands()).toBe(false);
  f.store.acknowledgeRecovery('app', f.getBinding());
  expect(f.store.deploymentRecoveryPending()).toBe(true);
  expect(
    db
      .prepare(
        "SELECT result_content,result_effect_outcome FROM codex_tools WHERE call_id='returned-unknown'",
      )
      .get(),
  ).toEqual({ result_content: 'Original returned outcome', result_effect_outcome: 'unknown' });
});
it('records only fresh original settlement facts and invalidates them when receipts change', async () => {
  const f = await setup();
  await f.c.send({ id: 'proved-deployment', prompt: 'Original task' });
  const target = f.c.captureInterruptTarget()!;
  await f.callbacks.onRequest(
    'item/tool/call',
    {
      threadId: target.threadId,
      turnId: target.turnId,
      callId: 'known-read',
      tool: 'Read',
      arguments: {},
    },
    new AbortController().signal,
  );
  f.callbacks.onNotification('turn/completed', {
    threadId: target.threadId,
    turn: { id: target.turnId, status: 'interrupted' },
  });
  await vi.waitFor(() => expect(f.c.deploymentTurnSettled(target)).toBe(true));
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) =>
    method === 'thread/turns/list' || method === 'thread/items/list'
      ? recoveryPage(method, params, {
          id: target.turnId,
          status: 'interrupted',
          error: null,
          itemsView: 'full',
          items: [
            {
              type: 'dynamicToolCall',
              id: 'known-read',
              tool: 'Read',
              arguments: {},
              status: 'completed',
              success: true,
            },
          ],
        })
      : request(method, params),
  );
  const db = (f.store as unknown as { db: Database.Database }).db;
  await expect(
    f.c.observeDeploymentSettlement(target, () => {
      throw Error('Revoked');
    }),
  ).rejects.toThrow('Revoked');
  expect(db.prepare('SELECT count(*) AS n FROM codex_effect_settlements').get()).toEqual({ n: 0 });
  expect(() =>
    f.store.assertDeploymentHostEffects(
      'app',
      f.getBinding(),
      target,
      undefined,
      {} as never,
      () => {},
    ),
  ).toThrow(/observation/);
  expect(db.prepare('SELECT count(*) AS n FROM codex_effect_settlements').get()).toEqual({ n: 0 });
  let checkedUnderLock = false;
  expect(
    await f.c.observeDeploymentSettlement(target, () => {
      checkedUnderLock ||= db.inTransaction;
    }),
  ).toBe(true);
  expect(checkedUnderLock).toBe(true);
  expect(db.prepare('SELECT count(*) AS n FROM codex_effect_settlements').get()).toEqual({ n: 1 });
  // A late or altered original result cannot borrow the earlier positive fact.
  db.prepare(
    "UPDATE codex_tools SET result_effect_outcome='unknown' WHERE call_id='known-read'",
  ).run();
  expect(f.store.deploymentRecoveryPending()).toBe(true);
  expect(f.execute).toHaveBeenCalledOnce();
});
it('settles a host call refused before its claim as never executed, and only a failed one', async () => {
  // Work CoS 765ab9e2 (7-8 Dec 2026): a host tool admission timeout closed the
  // transport before the conversation claimed the call. Codex recorded it as a
  // failed dynamic tool call with no codex_tools row, and every recovery refused.
  const db = async () => {
    const f = await setup();
    await f.c.send({ id: 'refused-before-claim', prompt: 'Original task' });
    const target = f.c.captureInterruptTarget()!;
    const call = (callId: string, tool: string) =>
      f.callbacks.onRequest(
        'item/tool/call',
        { threadId: target.threadId, turnId: target.turnId, callId, tool, arguments: {} },
        new AbortController().signal,
      );
    await call('known-read', 'Read');
    // A conversation-level refusal before the claim leaves no row either.
    await expect(call('unavailable', 'NotARegisteredTool')).rejects.toMatchObject({
      category: 'tool_unavailable',
    });
    const store = (f.store as unknown as { db: Database.Database }).db;
    expect(store.prepare('SELECT call_id FROM codex_tools ORDER BY call_id').all()).toEqual([
      { call_id: 'known-read' },
    ]);
    f.callbacks.onNotification('turn/completed', {
      threadId: target.threadId,
      turn: { id: target.turnId, status: 'interrupted' },
    });
    await vi.waitFor(() => expect(f.c.deploymentTurnSettled(target)).toBe(true));
    return { f, target };
  };
  const observe = async (refusedSuccess: boolean) => {
    const { f, target } = await db();
    const request = f.rpc.request.getMockImplementation()!;
    const item = (id: string, tool: string, success: boolean) => ({
      type: 'dynamicToolCall',
      id,
      tool,
      arguments: {},
      status: success ? 'completed' : 'failed',
      success,
    });
    f.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list' || method === 'thread/items/list'
        ? recoveryPage(method, params, {
            id: target.turnId,
            status: 'interrupted',
            error: null,
            itemsView: 'full',
            items: [
              item('known-read', 'Read', true),
              item('unavailable', 'NotARegisteredTool', false),
              // Refused by the lifecycle bridge before the conversation saw it.
              item('admission-refused', 'Read', refusedSuccess),
            ],
          })
        : request(method, params),
    );
    return { f, settled: f.c.observeDeploymentSettlement(target, () => {}) };
  };
  const refused = await observe(false);
  expect(await refused.settled).toBe(true);
  expect(refused.f.execute).toHaveBeenCalledOnce();
  // An unclaimed call that Codex reports as successful contradicts the ledger.
  const contradicted = await observe(true);
  const error = await contradicted.settled.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(
    'Native terminal host effects lack matching settled receipts',
  );
  expect(runtimeFailureDiagnostics(error)).toMatchObject({
    failedCheck: 'recovery.host_receipt.unclaimed_success',
  });
});
it('refuses a retired target before pausing or cancelling the successor', async () => {
  const f = await setup();
  await f.c.send({ id: 'target-a', prompt: 'First' });
  const target = f.c.captureInterruptTarget()!;
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(f.c.queue()[0].status).toBe('completed'));
  await f.c.send({ id: 'target-b', prompt: 'Second' });
  const before = f.store.read('app', f.getBinding());
  expect(await f.c.interruptIfCurrent('stale-stop', target)).toEqual({ status: 'stale_target' });
  expect(f.store.read('app', f.getBinding())).toEqual(before);
  expect(f.c.isPaused()).toBe(false);
  expect(f.requests.filter((r) => r.method === 'turn/interrupt')).toHaveLength(0);
  expect(f.c.queue().find((c) => c.id === 'target-b')?.status).toBe('running');
});
it('refuses copied and foreign target metadata before any effect', async () => {
  const f = await setup(),
    other = await setup();
  await f.c.send({ id: 'target-a', prompt: 'First' });
  await other.c.send({ id: 'target-a', prompt: 'Same labels, different owner' });
  const target = f.c.captureInterruptTarget()!;
  const before = f.store.read('app', f.getBinding());
  expect(await f.c.interruptIfCurrent('copy', { ...target })).toEqual({ status: 'stale_target' });
  expect(await f.c.interruptIfCurrent('foreign', other.c.captureInterruptTarget()!)).toEqual({
    status: 'stale_target',
  });
  expect(f.store.read('app', f.getBinding())).toEqual(before);
  expect(f.requests.filter((r) => r.method === 'turn/interrupt')).toHaveLength(0);
});
it('retains an ambiguous interruption claim after a lost RPC response without reissuing it', async () => {
  const f = await setup();
  await f.c.send({ id: 'target-a', prompt: 'First' });
  const target = f.c.captureInterruptTarget()!;
  const original = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/interrupt') {
      f.requests.push({ method, params });
      throw Error('Lost interruption response');
    }
    return original(method, params);
  });
  await expect(f.c.interruptIfCurrent('lost-stop', target)).rejects.toThrow(
    'Lost interruption response',
  );
  expect(f.c.queue()[0].status).toBe('running');
  expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
  expect(await f.c.interruptIfCurrent('lost-stop', target)).toMatchObject({
    status: 'claimed',
    replayed: true,
  });
  expect(f.requests.filter((r) => r.method === 'turn/interrupt')).toHaveLength(1);
});
it('refuses a changed durable attempt or generation before pause, abort or RPC', async () => {
  for (const changed of ['attempt', 'generation'] as const) {
    const f = await setup();
    await f.c.send({ id: 'target-a', prompt: 'First' });
    const target = f.c.captureInterruptTarget()!;
    const privateStore = f.store as unknown as { db: Database.Database };
    if (changed === 'attempt')
      privateStore.db
        .prepare('UPDATE codex_commands SET attempt=attempt+1 WHERE conversation_id=? AND id=?')
        .run('app', 'target-a');
    else
      privateStore.db
        .prepare('UPDATE codex_conversations SET thread_generation=thread_generation+1 WHERE id=?')
        .run('app');
    const before = f.store.read('app', f.getBinding());
    expect(await f.c.interruptIfCurrent(`stale-${changed}`, target)).toEqual({
      status: 'stale_target',
    });
    expect(f.store.read('app', f.getBinding())).toEqual(before);
    expect(f.c.isPaused()).toBe(false);
    expect(f.requests.filter((r) => r.method === 'turn/interrupt')).toHaveLength(0);
  }
});
it('refuses a retired transport and never borrows the successor client', async () => {
  const f = await setup();
  await f.c.send({ id: 'target-a', prompt: 'First' });
  const target = f.c.captureInterruptTarget()!;
  f.callbacks.onClose(new Error('Retired original transport'));
  const before = f.store.read('app', f.getBinding());
  expect(await f.c.interruptIfCurrent('retired-stop', target)).toEqual({ status: 'stale_target' });
  expect(f.store.read('app', f.getBinding())).toEqual(before);
  expect(f.requests.filter((r) => r.method === 'turn/interrupt')).toHaveLength(0);
});
it('refuses an original interruption request reused against an actual successor turn', async () => {
  const f = await setup();
  await f.c.send({ id: 'target-a', prompt: 'First' });
  const original = f.c.captureInterruptTarget()!;
  await f.c.interruptIfCurrent('same-control', original);
  await vi.waitFor(() => expect(f.c.queue()[0].status).toBe('interrupted'));
  await f.c.send({ id: 'target-b', prompt: 'Second' });
  await f.c.resumeAfterExplicitSend();
  const successor = f.c.captureInterruptTarget()!;
  expect(successor.commandId).toBe('target-b');
  const before = f.store.read('app', f.getBinding());
  await expect(f.c.interruptIfCurrent('same-control', successor)).rejects.toThrow(
    /different target/,
  );
  expect(f.store.read('app', f.getBinding())).toEqual(before);
  expect(f.c.isPaused()).toBe(false);
  expect(f.requests.filter((r) => r.method === 'turn/interrupt')).toHaveLength(1);
  expect(await f.c.interruptIfCurrent('same-control', original)).toMatchObject({
    status: 'claimed',
    replayed: true,
  });
  expect(f.requests.filter((r) => r.method === 'turn/interrupt')).toHaveLength(1);
});
it('has no cancellation target while the actual turn/start acknowledgement is pending', async () => {
  const f = await setup();
  expect(f.c.captureInterruptTarget()).toBeUndefined();
  const original = f.rpc.request.getMockImplementation()!;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/start') await pending;
    return original(method, params);
  });
  const send = f.c.send({ id: 'pending-ack', prompt: 'First' });
  await vi.waitFor(() => expect(f.c.queue()[0]?.status).toBe('running'));
  expect(f.c.captureInterruptTarget()).toBeUndefined();
  release();
  await send;
  expect(f.c.captureInterruptTarget()?.commandId).toBe('pending-ack');
});
it('retains the original cancellation claim if an abort listener retires the actual transport', async () => {
  const f = await setup();
  await f.c.send({ id: 'target-a', prompt: 'First' });
  const target = f.c.captureInterruptTarget()!;
  let toolSignal: AbortSignal | undefined;
  f.execute.mockImplementation((_name, _input, signal) => {
    toolSignal = signal;
    return new Promise((resolve) =>
      signal.addEventListener('abort', () => {
        f.callbacks.onClose(new Error('Retired during abort'));
        resolve({ content: 'cancelled', isError: true });
      }),
    );
  });
  const tool = f.callbacks.onRequest(
    'item/tool/call',
    {
      threadId: target.threadId,
      turnId: target.turnId,
      callId: 'abort-retirement',
      namespace: null,
      tool: 'Read',
      arguments: {},
    },
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(toolSignal).toBeDefined());
  await expect(f.c.interruptIfCurrent('retired-during-abort', target)).rejects.toThrow(
    /transport retired/,
  );
  await tool;
  expect(toolSignal?.aborted).toBe(true);
  expect(f.requests.filter((r) => r.method === 'turn/interrupt')).toHaveLength(0);
  expect(
    f.store.targetedInterruptReceipt('app', f.getBinding(), 'retired-during-abort'),
  ).toMatchObject({ target: { commandId: 'target-a' }, disposition: 'claimed' });
});
it('does not duplicate a targeted cancellation invoked during the actual acceptance observer', async () => {
  const f = await setup();
  let interrupted: ReturnType<typeof f.c.interruptIfCurrent> | undefined;
  f.conversationOptions.onProviderAccepted = () => {
    const target = f.c.captureInterruptTarget()!;
    expect(target.commandId).toBe('observer-target');
    interrupted = f.c.interruptIfCurrent('observer-control', target);
  };
  await f.c.send({ id: 'observer-target', prompt: 'First' });
  expect(interrupted).toBeDefined();
  expect(await interrupted).toMatchObject({ status: 'claimed', replayed: false });
  expect(f.requests.filter((r) => r.method === 'turn/interrupt')).toHaveLength(1);
  expect(f.store.targetedInterruptReceipt('app', f.getBinding(), 'observer-control')).toMatchObject(
    { target: { commandId: 'observer-target' }, disposition: 'claimed' },
  );
});

it('automatically reconnects a dropped transport and dispatches saved FIFO work after settled work without replaying the completed turn', async () => {
  vi.useFakeTimers();
  const f = await setup();
  await f.c.send({ id: 'lost', prompt: 'Synthetic first request' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  f.c.enqueue({ id: 'saved', prompt: 'Synthetic follow-up' });
  f.callbacks.onClose(new Error('connection closed'));
  expect(f.c.isRecovering()).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.c.queue().map(({ id, status }) => ({ id, status }))).toEqual([
    { id: 'lost', status: 'completed' },
    { id: 'saved', status: 'running' },
  ]);
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(2);
  expect(f.c.isRecovering()).toBe(false);
});

it('retries transient reconnect failures with backoff without consuming saved commands', async () => {
  vi.useFakeTimers();
  const f = await setup();
  await f.c.send({ id: 'lost', prompt: 'Synthetic first request' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  f.c.enqueue({ id: 'saved', prompt: 'Synthetic follow-up' });
  f.rpc.initialize.mockRejectedValueOnce(new Error('temporary outage'));
  f.callbacks.onClose(new Error('connection closed'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.c.queue().find(({ id }) => id === 'saved')?.status).toBe('queued');
  expect(f.c.isRecovering()).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.c.queue().find(({ id }) => id === 'saved')?.status).toBe('running');
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(2);
});

it('cancels pending automatic recovery when the user stops the conversation', async () => {
  vi.useFakeTimers();
  const f = await setup();
  await f.c.send({ id: 'lost', prompt: 'Synthetic first request' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  f.c.enqueue({ id: 'saved', prompt: 'Synthetic follow-up' });
  f.callbacks.onClose(new Error('connection closed'));
  await f.c.interrupt();
  await vi.advanceTimersByTimeAsync(60000);
  expect(f.c.queue().find(({ id }) => id === 'saved')?.status).toBe('queued');
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(f.c.isRecovering()).toBe(false);
});

it('does not release saved work while provider metadata still reports an active turn', async () => {
  vi.useFakeTimers();
  const f = await setup();
  await f.c.send({ id: 'lost', prompt: 'Synthetic first request' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  f.c.enqueue({ id: 'saved', prompt: 'Synthetic follow-up' });
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) =>
    method === 'thread/turns/list'
      ? { data: [{ id: 'turn-1', status: 'inProgress' }], nextCursor: null }
      : request(method, params),
  );
  f.callbacks.onClose(new Error('connection closed'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.c.queue().find(({ id }) => id === 'saved')?.status).toBe('queued');
  f.rpc.request.mockImplementation(request);
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.c.queue().find(({ id }) => id === 'saved')?.status).toBe('running');
  expect(f.rpc.request).toHaveBeenCalledWith(
    'thread/turns/list',
    expect.objectContaining({ itemsView: 'notLoaded', limit: 1 }),
  );
});

it('bounds automatic reconnect attempts and preserves the queue during a sustained outage', async () => {
  vi.useFakeTimers();
  const f = await setup();
  await f.c.send({ id: 'lost', prompt: 'Synthetic request' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  f.c.enqueue({ id: 'saved', prompt: 'Synthetic follow-up' });
  f.rpc.initialize.mockRejectedValue(new Error('still offline'));
  f.callbacks.onClose(new Error('connection closed'));
  await vi.advanceTimersByTimeAsync(120000);
  expect(f.rpc.initialize).toHaveBeenCalledTimes(6); // first initialization + five reconnects
  expect(f.c.isRecovering()).toBe(false);
  expect(f.c.queue().find(({ id }) => id === 'saved')?.status).toBe('queued');
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
});

it('does not undo an explicit Stop when its idle transport later closes', async () => {
  vi.useFakeTimers();
  const f = await setup();
  await f.c.send({ id: 'first', prompt: 'Synthetic request' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  f.c.enqueue({ id: 'saved', prompt: 'Synthetic follow-up' });
  await f.c.interrupt();
  f.callbacks.onClose(new Error('idle transport expired'));
  await vi.advanceTimersByTimeAsync(60000);
  expect(f.c.isPaused()).toBe(true);
  expect(f.c.isRecovering()).toBe(false);
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
});

it('fences an in-flight automatic reconnect when Stop arrives during workspace startup', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const args: Parameters<typeof setup> = [];
  args[5] = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const f = await setup(...args);
  await f.c.send({ id: 'lost', prompt: 'Synthetic request' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  f.c.enqueue({ id: 'saved', prompt: 'Synthetic follow-up' });
  f.callbacks.onClose(new Error('connection closed'));
  await vi.advanceTimersByTimeAsync(1000);
  await f.c.interrupt();
  release();
  await vi.advanceTimersByTimeAsync(60000);
  expect(f.c.queue().find(({ id }) => id === 'saved')?.status).toBe('queued');
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(f.c.isRecovering()).toBe(false);
});

it('retains qualified transport recovery across a cold reattach without replaying previous work', async () => {
  vi.useFakeTimers();
  const first = await setup();
  await first.c.send({ id: 'lost', prompt: 'Synthetic request' });
  first.callbacks.onNotification('turn/completed', {
    threadId: first.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  first.c.enqueue({ id: 'saved', prompt: 'Synthetic follow-up' });
  first.callbacks.onClose(new Error('connection closed'));
  expect(first.store.automaticRecoveryPending('app', first.getBinding())).toBe(true);
  first.c.close();
  expect(first.store.automaticRecoveryPending('app', first.getBinding())).toBe(true);
  const restored = await setup(first.store);
  restored.c.recoverSavedQueue();
  await vi.advanceTimersByTimeAsync(1000);
  expect(restored.c.queue().find(({ id }) => id === 'saved')?.status).toBe('running');
  expect(restored.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(first.store.automaticRecoveryPending('app', first.getBinding())).toBe(false);
});

it('does not restore automatic eligibility when a reconnect transport closes after Stop', async () => {
  vi.useFakeTimers();
  const f = await setup();
  await f.c.send({ id: 'lost', prompt: 'Synthetic request' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  f.c.enqueue({ id: 'saved', prompt: 'Synthetic follow-up' });
  let release!: () => void;
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/turns/list') {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { data: [], nextCursor: null };
    }
    return request(method, params);
  });
  f.callbacks.onClose(new Error('connection closed'));
  await vi.advanceTimersByTimeAsync(1000);
  await f.c.interrupt();
  f.callbacks.onClose(new Error('reconnect closed after Stop'));
  expect(f.store.automaticRecoveryPending('app', f.getBinding())).toBe(false);
  release();
  await vi.advanceTimersByTimeAsync(60000);
  f.c.close();
  expect(f.store.automaticRecoveryPending('app', f.getBinding())).toBe(false);
  const restored = await setup(f.store);
  restored.c.recoverSavedQueue();
  await vi.advanceTimersByTimeAsync(60000);
  expect(restored.c.queue().find(({ id }) => id === 'saved')?.status).toBe('queued');
  expect(restored.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
});

it('rejects recovery metadata from a transport that closes before its continuation runs', async () => {
  vi.useFakeTimers();
  const f = await setup();
  await f.c.send({ id: 'lost', prompt: 'Synthetic request' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  f.c.enqueue({ id: 'saved', prompt: 'Synthetic follow-up' });
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/turns/list') {
      f.callbacks.onClose(new Error('metadata transport closed'));
      return { data: [], nextCursor: null };
    }
    return request(method, params);
  });
  f.callbacks.onClose(new Error('connection closed'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.c.queue().find(({ id }) => id === 'saved')?.status).toBe('queued');
  expect(f.store.automaticRecoveryPending('app', f.getBinding())).toBe(true);
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  f.rpc.request.mockImplementation(request);
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.c.queue().find(({ id }) => id === 'saved')?.status).toBe('running');
});

it('leaves recovery of guarded ordinary routes to their existing runtime owner', async () => {
  vi.useFakeTimers();
  const f = await setup();
  f.conversationOptions.canClaimCommand = () => true;
  await f.c.send({ id: 'lost', prompt: 'Synthetic request' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  f.c.enqueue({ id: 'saved', prompt: 'Synthetic follow-up' });
  f.callbacks.onClose(new Error('connection closed'));
  await vi.advanceTimersByTimeAsync(60000);
  expect(f.c.isRecovering()).toBe(false);
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
});

it('does not drain further saved commands if the automatic follow-up loses its transport too', async () => {
  vi.useFakeTimers();
  const f = await setup();
  await f.c.send({ id: 'lost', prompt: 'Synthetic request' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  f.c.enqueue({ id: 'probe', prompt: 'Synthetic follow-up' });
  f.c.enqueue({ id: 'preserved', prompt: 'Synthetic later work' });
  const request = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    const result = await request(method, params);
    if (method === 'turn/start') f.callbacks.onClose(new Error('still offline'));
    return result;
  });
  f.callbacks.onClose(new Error('connection closed'));
  await vi.advanceTimersByTimeAsync(120000);
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(2);
  expect(f.c.queue().find(({ id }) => id === 'preserved')?.status).toBe('queued');
  expect(f.c.isRecovering()).toBe(false);
});

it('bounds timing spans on duplicate/failed enqueue, queued cancel/close and preparation refusal/close', async () => {
  const timings: Array<{
    name: string;
    end: ReturnType<typeof vi.fn>;
    setAttribute: ReturnType<typeof vi.fn>;
  }> = [];
  const original = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, parent) => {
    if (!name.startsWith('codex.command.')) return original(name, options, parent);
    const span = { name, end: vi.fn(), setAttribute: vi.fn() };
    timings.push(span);
    return span as unknown as Span;
  });
  const f = await setup();
  expect(() => f.c.enqueue({ id: 'invalid', prompt: 'offline', model: 'not-admitted' })).toThrow();
  expect(timings).toHaveLength(0);
  f.c.enqueue({ id: 'cancelled', prompt: 'offline' });
  f.c.enqueue({ id: 'cancelled', prompt: 'offline' });
  expect(timings).toHaveLength(1);
  expect(f.c.cancelQueued('cancelled')).toBe('cancelled');
  expect(timings[0].setAttribute).toHaveBeenCalledWith('mitzo.timing.outcome', 'cancelled');
  f.c.enqueue({ id: 'closed', prompt: 'offline' });
  f.c.close();
  expect(timings[1].setAttribute).toHaveBeenCalledWith('mitzo.timing.outcome', 'closed');
  const refused = await setup();
  refused.conversationOptions.prepareSystemPrompt = async () => {
    throw Error('Private refusal');
  };
  await expect(refused.c.send({ id: 'refused', prompt: 'offline' })).rejects.toThrow();
  expect(timings.at(-1)?.setAttribute).toHaveBeenCalledWith('mitzo.timing.outcome', 'stopped');
  const closed = await setup();
  let release!: () => void;
  closed.conversationOptions.prepareSystemPrompt = () =>
    new Promise((resolve) => {
      release = () => resolve(undefined);
    });
  const sending = closed.c.send({ id: 'preparing-close', prompt: 'offline' });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  closed.c.close();
  expect(timings.at(-1)?.setAttribute).toHaveBeenCalledWith('mitzo.timing.outcome', 'closed');
  release();
  await Promise.allSettled([sending]);
  for (const span of timings) expect(span.end).toHaveBeenCalledOnce();
});

it('invokes the genuine native base-scope owner despite a poisoned original call property', async () => {
  const f = await setup();
  const policy = codexNativeExecutionPolicy({
    bindingRevision: 'owner',
    mode: 'agent',
    cwd: '/workspace',
    readableRoots: ['/'],
    writableRoots: ['/workspace'],
    deniedRoots: ['/private/auth'],
  });
  let revoked = false,
    captured = false;
  const poisoned = vi.fn(() => undefined);
  const current = Object.assign(
    function (this: unknown) {
      expect(this).toBe(f.conversationOptions);
      if (revoked) throw Error('Original base-scope owner revoked');
    },
    { call: poisoned },
  );
  f.conversationOptions.nativeExecution = policy;
  f.conversationOptions.assertNativeExecutionCurrent = current;
  f.conversationOptions.requestNativeApproval = async () => ({ decision: 'decline' });
  await f.c.send({ id: 'base-scope-poison', prompt: 'Read current workspace' });
  f.conversationOptions.executeTool = async (_name, _input, _signal, invocation) => {
    revoked = true;
    invocation.captureNativeBaseReadScope!();
    captured = true;
    return { content: 'unsafe', isError: false };
  };
  const result = await f.callbacks.onRequest(
    'item/tool/call',
    {
      threadId: f.getProviderThread(),
      turnId: 'turn-1',
      callId: 'poisoned-base',
      tool: 'Read',
      arguments: { file_path: '/workspace/a' },
    },
    new AbortController().signal,
  );
  expect(result.success).toBe(false);
  expect(captured).toBe(false);
  expect(poisoned).not.toHaveBeenCalled();
});

it.each(['prepareSystemPrompt', 'prepareTurn'] as const)(
  'resumes new explicit work after repairing a proved %s pre-dispatch failure',
  async (callback) => {
    const f = await setup();
    f.conversationOptions[callback] = async () => {
      throw Error('Offline preparation needs repair');
    };
    await expect(
      f.c.send({ id: 'preparation-failed', prompt: 'Original retained work' }),
    ).rejects.toThrow('Offline preparation needs repair');
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(
      f.store.assertUndispatchedCommand('app', f.getBinding(), 'preparation-failed'),
    ).toMatchObject({ status: 'failed', attempt: 1 });
    f.conversationOptions[callback] = async () => undefined;
    await f.c.send({ id: 'after-repair', prompt: 'New explicit work' });
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    expect(f.c.queue()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'preparation-failed', status: 'failed', attempt: 1 }),
        expect.objectContaining({ id: 'after-repair', status: 'running', attempt: 1 }),
      ]),
    );
  },
);

it.each(['prepareSystemPrompt', 'prepareTurn'] as const)(
  'completes the repaired original %s input and its completion hook after qualified requeue',
  async (callback) => {
    const hook = vi.fn(async () => {});
    const f = await setup(undefined, undefined, hook);
    f.conversationOptions[callback] = async () => {
      throw Error('Repair needed');
    };
    await expect(
      f.c.send({ id: 'repaired-original', prompt: 'Retained original' }),
    ).rejects.toThrow('Repair needed');
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    f.conversationOptions[callback] = async () => undefined;
    const recordRecovery = vi.fn();
    f.store.requeueUndispatchedCommand('app', f.getBinding(), 'repaired-original', recordRecovery);
    await f.c.acknowledgeRecovery();
    expect(recordRecovery).toHaveBeenCalledOnce();
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    f.callbacks.onNotification('turn/completed', {
      threadId: f.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    await vi.waitFor(() =>
      expect(f.store.commandLifecycle('app', f.getBinding(), 'repaired-original')).toMatchObject({
        state: 'completed',
        effectStatus: 'completed',
      }),
    );
    expect(hook).toHaveBeenCalledOnce();
    await f.c.send({ id: 'later-new-work', prompt: 'Later explicit work' });
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(2);
  },
);

it.each(['prepareSystemPrompt', 'prepareTurn'] as const)(
  'completes a repaired %s failure through confirmed generic retry and its completion hook',
  async (callback) => {
    const hook = vi.fn(async () => {});
    const f = await setup(undefined, undefined, hook);
    f.conversationOptions[callback] = async () => {
      throw Error('Repair retry preparation');
    };
    await expect(
      f.c.send({ id: 'retry-preparation', prompt: 'Retained retry input' }),
    ).rejects.toThrow('Repair retry preparation');
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    f.conversationOptions[callback] = async () => undefined;
    await expect(f.c.retryLatestFailed()).resolves.toBe('confirmation_required');
    await expect(f.c.retryLatestFailed(true)).resolves.toBe('queued');
    const db = (f.store as unknown as { db: Database.Database }).db;
    expect(
      db
        .prepare(
          "SELECT attempt,pre_dispatch_failure,ambiguous FROM codex_commands WHERE id='retry-preparation'",
        )
        .get(),
    ).toEqual({ attempt: 2, pre_dispatch_failure: 0, ambiguous: 0 });
    expect(f.c.queue()).toEqual([
      expect.objectContaining({ id: 'retry-preparation', status: 'running', attempt: 2 }),
    ]);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    f.callbacks.onNotification('turn/completed', {
      threadId: f.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    await vi.waitFor(() =>
      expect(f.store.commandLifecycle('app', f.getBinding(), 'retry-preparation')).toMatchObject({
        state: 'completed',
        effectStatus: 'completed',
        attempt: 2,
      }),
    );
    expect(hook).toHaveBeenCalledOnce();
    await f.c.send({ id: 'after-confirmed-retry', prompt: 'Later explicit work' });
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(2);
  },
);

it.each(['preparation-error', 'closed-during-preparation'] as const)(
  'records a positive undispatched failure witness for %s only',
  async (mode) => {
    const f = await setup();
    let preparing = false;
    let release!: () => void;
    const pending = new Promise<string>((resolve) => {
      release = () => resolve('prepared');
    });
    f.conversationOptions.prepareSystemPrompt = async () => {
      preparing = true;
      if (mode === 'preparation-error') throw Error('Offline preparation failed');
      return pending;
    };
    const sending = f.c.send({ id: 'proved-preparation-failure', prompt: 'Preserved task' });
    if (mode === 'closed-during-preparation') {
      await vi.waitFor(() => expect(preparing).toBe(true));
      f.c.close();
      release();
      await sending;
    } else await expect(sending).rejects.toThrow('Offline preparation failed');
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(
      f.store.assertUndispatchedCommand('app', f.getBinding(), 'proved-preparation-failure'),
    ).toMatchObject({ status: 'failed', attempt: 1 });
  },
);

it.each(['lost-ack', 'synchronous-close'] as const)(
  'never records pre-dispatch proof after an attempted turn/start with %s',
  async (mode) => {
    const f = await setup();
    const request = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'turn/start') {
        if (mode === 'synchronous-close') f.c.close();
        throw Error('Offline lost provider acknowledgment');
      }
      return request(method, params);
    });
    const sending = f.c.send({ id: 'possible-provider-effects', prompt: 'Do the original task' });
    if (mode === 'synchronous-close') await sending;
    else await expect(sending).rejects.toThrow('Offline lost provider acknowledgment');
    expect(() =>
      f.store.assertUndispatchedCommand('app', f.getBinding(), 'possible-provider-effects'),
    ).toThrow();
  },
);

it('invokes the genuine retained prepared admission despite its poisoned original call property', async () => {
  const f = await setup();
  await f.c.send({ id: 'before-poisoned-boundary', prompt: 'Original task' });
  const admit = vi.fn(async function (this: unknown) {
    expect(this).toBe(boundary);
    throw Error('Original prepared owner refuses');
  });
  const poisoned = vi.fn(async () => {
    f.c.enqueue({ id: 'counterfeit-child', prompt: 'Unauthorized continuation' });
  });
  Object.defineProperty(admit, 'call', { value: poisoned });
  const boundary = { kind: 'prepared-repository-primary' as const, admit };
  f.conversationOptions.beforeRuntimeAdmission = boundary;
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() =>
    expect(admit.mock.calls.length + poisoned.mock.calls.length).toBeGreaterThan(0),
  );
  expect(admit).toHaveBeenCalledOnce();
  expect(poisoned).not.toHaveBeenCalled();
  expect(f.c.queue().some((c) => c.id === 'counterfeit-child')).toBe(false);
  expect(f.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
});

it('rechecks a host readiness receipt after the idle transport probe before native enqueue', async () => {
  const { c, rpc, requests } = await setup();
  const original = rpc.request.getMockImplementation()!;
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((done) => {
    release = done;
  });
  const probing = new Promise<void>((done) => {
    entered = done;
  });
  rpc.request.mockImplementation(async (method, params) => {
    if (method === 'config/read') {
      entered();
      await blocked;
    }
    return original(method, params);
  });
  let current = true;
  const admission = c.admitExplicitSend(
    { id: 'private-ready', prompt: 'Safe readiness only' },
    undefined,
    () => {
      if (!current) throw Error('Private setup expired or revoked');
    },
  );
  const rejected = expect(admission).rejects.toThrow('Private setup expired or revoked');
  await probing;
  current = false;
  release();
  await rejected;
  expect(c.queue()).toEqual([]);
  expect(requests.filter(({ method }) => method === 'turn/start')).toEqual([]);
});

it('restores approved web research when reopening an existing owned conversation with stale tools', async () => {
  const args: Parameters<typeof setup> = [];
  args[4] = async () => binding;
  args[29] = 'terminal';
  args[30] = { disableWebSearch: false, approvedSearchOnCurrentTransport: true };
  const f = await setup(...args);
  await f.c.send({ id: 'existing-command', prompt: 'Keep this research workstream.' });
  f.callbacks.onNotification('turn/completed', {
    threadId: f.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() => expect(f.c.queue()[0].status).toBe('completed'));
  const oldThread = f.c.getThreadId();
  f.c.close();

  const resumed = new CodexConversation({
    ...f.conversationOptions,
    storedBinding: binding,
    tools: [...f.conversationOptions.tools, webAccessDefinition],
  });
  const original = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/start' && params.ephemeral)
      return { thread: { id: 'resumed-search' }, model: binding.model, modelProvider: 'openai' };
    if (method === 'turn/start' && params.threadId === 'resumed-search') {
      f.callbacks.onNotification('item/completed', {
        threadId: 'resumed-search',
        turnId: 'search-turn',
        item: { type: 'webSearch', id: 'receipt', query: 'Ireland' },
      });
      f.callbacks.onNotification('item/completed', {
        threadId: 'resumed-search',
        turnId: 'search-turn',
        item: { type: 'agentMessage', text: 'Evidence https://example.test/source' },
      });
      f.callbacks.onNotification('turn/completed', {
        threadId: 'resumed-search',
        turn: { id: 'search-turn', status: 'completed' },
      });
      return { turn: { id: 'search-turn' } };
    }
    return original(method, params);
  });
  try {
    await resumed.initialize();
    const parent = resumed.getThreadId();
    expect(parent).not.toBe(oldThread);
    expect(f.store.read('app', binding)).toMatchObject({
      threadId: parent,
      threadGeneration: 1,
      rolloverContext: expect.stringContaining('Keep the existing workstream.'),
    });
    expect(
      f.requests.filter(({ method }) => method === 'thread/start').at(-1)?.params,
    ).toMatchObject({
      model: binding.model,
      dynamicTools: expect.arrayContaining([expect.objectContaining({ name: 'RequestWebAccess' })]),
      config: { web_search: 'disabled' },
    });
    expect(resumed.queue()).toContainEqual(
      expect.objectContaining({ id: 'existing-command', status: 'completed' }),
    );
    await resumed.send({ id: 'continued-command', prompt: 'Research the current web.' });
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(2);
    expect(f.requests.at(-1)?.params.additionalContext).toHaveProperty(
      'mitzo.tool-surface-rollover',
    );
    await expect(resumed.searchWeb('Ireland', new AbortController().signal)).resolves.toContain(
      'https://example.test/source',
    );
    expect(resumed.getThreadId()).toBe(parent);
    expect(resumed.queue()).toContainEqual(
      expect.objectContaining({ id: 'continued-command', status: 'running' }),
    );
    expect(f.rpc.close).toHaveBeenCalledTimes(1); // Only the previous attachment closed.
  } finally {
    resumed.close();
  }
});

it.each(['completed', 'cleanup-failure', 'transport-loss'] as const)(
  'isolates owned approved search from its parent (%s)',
  async (outcome) => {
    const args: Parameters<typeof setup> = [];
    args[4] = async () => binding;
    args[29] = 'terminal';
    args[30] = { disableWebSearch: false, approvedSearchOnCurrentTransport: true };
    const f = await setup(...args);
    const original = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'thread/start' && params.ephemeral)
        return { thread: { id: 'approved-search' }, model: 'test-model', modelProvider: 'openai' };
      if (method === 'thread/unsubscribe' && outcome === 'cleanup-failure')
        throw Error('Offline cleanup failure');
      if (method === 'turn/start' && params.threadId === 'approved-search') {
        if (outcome === 'transport-loss') {
          f.getCallbacks().onClose(new CodexTransportError('connection'));
          return { turn: { id: 'search-turn' } };
        }
        f.callbacks.onNotification('item/completed', {
          threadId: 'approved-search',
          turnId: 'search-turn',
          item: { type: 'webSearch', id: 'search-receipt', query: 'Ireland' },
        });
        f.callbacks.onNotification('item/completed', {
          threadId: 'approved-search',
          turnId: 'search-turn',
          item: { type: 'agentMessage', text: 'Evidence https://example.test/' },
        });
        f.callbacks.onNotification('turn/completed', {
          threadId: 'approved-search',
          turn: { id: 'search-turn', status: 'completed' },
        });
        return { turn: { id: 'search-turn' } };
      }
      return original(method, params);
    });
    await f.c.send({ id: 'parent', prompt: 'Research Ireland' });
    if (outcome !== 'completed') {
      await expect(f.c.searchWeb('Ireland', new AbortController().signal)).rejects.toThrow();
      expect(f.rpc.close).toHaveBeenCalled();
      expect(f.c.isPaused()).toBe(true);
      return;
    }
    await expect(f.c.searchWeb('Ireland', new AbortController().signal)).resolves.toContain(
      'https://example.test/',
    );
    expect(f.rpc.initialize).toHaveBeenCalledTimes(1);
    expect(f.rpc.close).not.toHaveBeenCalled();
    expect(f.c.getThreadId()).toBe('provider-thread');
    expect(f.c.queue().find((command) => command.id === 'parent')?.status).toBe('running');
    expect(
      f.requests.find((request) => request.method === 'thread/start')?.params.config,
    ).toMatchObject({ web_search: 'disabled' });
    expect(f.rpc.request).toHaveBeenCalledWith('thread/unsubscribe', {
      threadId: 'approved-search',
    });
  },
);

it('retains a safe tool diagnostic with its exact durable call identity across restart', async () => {
  const f = await setup();
  await f.c.send({ id: 'diagnostic-command', prompt: 'read' });
  f.execute.mockRejectedValue(Object.assign(Error('SECRET /private/key'), { code: 'EPERM' }));
  const call = {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    callId: 'diagnostic-call',
    tool: 'Read',
    arguments: { file_path: 'note' },
  };
  const result = await f.callbacks.onRequest('item/tool/call', call, new AbortController().signal);
  const text = (result.contentItems as Array<{ text: string }>)[0].text;
  const parsed = JSON.parse(text);
  expect(parsed.diagnostic).toMatchObject({
    stage: 'tool_execution',
    reason: 'filesystem_denied',
    effectStatus: 'unknown',
    commandId: 'diagnostic-command',
    attempt: 1,
    callId: 'diagnostic-call',
    threadId: 'provider-thread',
    turnId: 'turn-1',
    generation: 0,
    release: expect.any(String),
    nativeVersion: expect.any(String),
    workspaceDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(text).not.toContain('SECRET');
  f.c.close();
  const resumed = await setup(f.store);
  const receipt = f.store.replayToolResult(
    'app',
    f.getBinding(),
    'diagnostic-command',
    call.callId,
    {
      turnId: call.turnId,
      toolName: call.tool,
      requestHash: createHash('sha256').update(JSON.stringify(call.arguments)).digest('hex'),
    },
  );
  expect(receipt?.content).toBe(text);
  expect(resumed.execute).not.toHaveBeenCalled();
});

it.each([
  { phase: 'transport', diagnostic: { reason: 'child_exit', exitCode: null, signal: 'SIGKILL' } },
  { phase: 'transport', diagnostic: { reason: 'reply_provenance_failed' } },
  { phase: 'transport', diagnostic: { reason: 'notification_handler_failed' } },
  { phase: 'transport', diagnostic: { reason: 'host_tool_admission_timeout' } },
  { phase: 'transport', diagnostic: { reason: 'host_response_fence_failed' } },
  { phase: 'ack', diagnostic: { reason: 'reply_provenance_failed' } },
  { phase: 'buffered', diagnostic: { reason: 'reply_provenance_failed' } },
] as const)(
  'retains $diagnostic.reason at $phase on the existing command across shutdown and restart',
  async ({ diagnostic, phase }) => {
    const f = await setup();
    const failure = new CodexTransportError('connection', diagnostic);
    const fail = () => {
      throw failure;
    };
    if (phase === 'ack') f.conversationOptions.onProviderAccepted = fail;
    if (phase === 'buffered') {
      f.conversationOptions.onProviderMessageSource = fail;
      const request = f.rpc.request.getMockImplementation()!;
      f.rpc.request.mockImplementation(async (...args) => {
        const result = await request(...args);
        if (args[0] === 'turn/start')
          f.callbacks.onNotification('item/agentMessage/delta', {
            threadId: f.getProviderThread(),
            turnId: 'turn-1',
            itemId: 'early-reply',
            delta: 'Early output',
          });
        return result;
      });
    }
    const sending = f.c.send({ id: 'native-diagnostic', prompt: 'work' }, () => {
      f.c.enqueue({ id: 'next-after-native', prompt: 'queued' });
    });
    if (phase === 'transport') await sending;
    else await expect(sending).rejects.toBe(failure);
    if (phase === 'transport') f.callbacks.onClose(failure);
    const projection = f.store.commandLifecycle('app', f.getBinding(), 'native-diagnostic');
    expect(projection).toMatchObject({
      state: 'ambiguous_effect',
      nextAction: 'reconcile_native_outcome',
      nativeTarget: {
        commandId: 'native-diagnostic',
        attempt: 1,
        threadId: 'provider-thread',
        turnId: 'turn-1',
        generation: 0,
      },
      diagnostic: {
        stage: 'native_transport',
        ...diagnostic,
        release: expect.any(String),
      },
    });
    f.c.close();
    const resumed = await setup(f.store);
    expect(f.store.commandLifecycle('app', f.getBinding(), 'native-diagnostic')).toEqual(
      projection,
    );
    expect(resumed.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(resumed.c.queue().map(({ status }) => status)).toEqual(['interrupted', 'queued']);
  },
);

function setupTerminalTransport(
  existingStore?: CodexConversationStore,
  beforeComplete?: CodexConversationOptions['beforeComplete'],
) {
  const args: Parameters<typeof setup> = [];
  args[0] = existingStore;
  args[2] = beforeComplete;
  args[29] = 'terminal';
  return setup(...args);
}

it('records the exact recovery stage and reviewed failure code without private payloads', async () => {
  const setAttribute = vi.fn();
  const span = {
    setAttribute,
    setAttributes: (values: Record<string, unknown>) =>
      Object.entries(values).forEach(([key, value]) => setAttribute(key, value)),
    setStatus: vi.fn(),
    end: vi.fn(),
    spanContext: () => ({
      traceId: '12345678901234567890123456789012',
      spanId: '1234567890123456',
      traceFlags: 1,
    }),
  };
  const start = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, 'startSpan').mockImplementation((name, options, ctx) =>
    name === 'codex.transport.recovery' ? (span as unknown as Span) : start(name, options, ctx),
  );
  const { restored: f, request } = await nativeRecoveryFixture();
  f.rpc.request.mockImplementation(async (method, params) =>
    method === 'thread/turns/list'
      ? {
          data: [
            { id: 'foreign-turn', status: 'failed', error: { message: 'private provider error' } },
          ],
        }
      : request(method, params),
  );
  await expect(f.c.acknowledgeRecovery()).rejects.toMatchObject({ code: 'provider_identity' });
  expect(span.setStatus).toHaveBeenCalledWith({ code: 2 });
  expect(span.setAttribute).toHaveBeenCalledWith('mitzo.recovery.stage', 'history');
  expect(span.setAttribute).toHaveBeenCalledWith('mitzo.recovery.code', 'provider_identity');
  expect(span.setAttribute).toHaveBeenCalledWith('mitzo.command.id', 'uncertain-native');
  expect(JSON.stringify(span.setAttribute.mock.calls)).not.toMatch(
    /private user prompt|private provider error/,
  );
  expect(span.end).toHaveBeenCalledOnce();
});

function recoveryPage(
  method: string,
  params: Record<string, unknown>,
  turn: Record<string, unknown>,
) {
  if (method === 'thread/turns/list')
    return { data: [{ ...turn, items: undefined, itemsView: 'notLoaded' }] };
  if (turn.itemsView !== 'full' || !Array.isArray(turn.items))
    return { data: [], nextCursor: undefined };
  const index = params.cursor ? Number(params.cursor) : 0;
  return {
    data: turn.items.slice(index, index + 1).map((item) => ({ turnId: turn.id, item })),
    nextCursor: index + 1 < turn.items.length ? String(index + 1) : null,
  };
}

async function nativeRecoveryFixture(
  retirement: 'transport' | 'stop' = 'transport',
  settledHostTool = false,
  nativeExecution?: CodexConversationOptions['nativeExecution'],
  hostFailure?: 'failed-read' | 'settled-refusal',
) {
  const old = await setupTerminalTransport();
  const toolName =
    hostFailure === 'settled-refusal' ? 'Write' : hostFailure ? 'RequestWebAccess' : 'Read';
  const arguments_ =
    hostFailure && hostFailure !== 'settled-refusal'
      ? {
          operation: 'fetch',
          url: 'http://localhost:16686/api/v3/traces',
          reason: 'Inspect traces',
        }
      : {};
  if (hostFailure) {
    old.conversationOptions.tools = [
      ...old.conversationOptions.tools,
      toolName === 'RequestWebAccess'
        ? webAccessDefinition
        : { name: toolName, description: 'offline mutation', input_schema: { type: 'object' } },
    ];
    const failure = { content: 'Read returned HTTP 404', isError: true };
    old.execute.mockResolvedValue(
      hostFailure === 'settled-refusal' ? retainCallbackOutcome(failure, 'settled') : failure,
    );
  }
  if (nativeExecution)
    Object.assign(old.conversationOptions, {
      nativeExecution,
      assertNativeExecutionCurrent: () => {},
      requestNativeApproval: async () => ({ decision: 'decline' as const }),
    });
  await old.c.send({ id: 'uncertain-native', prompt: 'retain completed work' });
  await old.c.send({ id: 'queued-native', prompt: 'next phase' });
  if (settledHostTool)
    await old.callbacks.onRequest(
      'item/tool/call',
      {
        threadId: old.getProviderThread(),
        turnId: 'turn-1',
        callId: 'settled-read',
        tool: toolName,
        arguments: arguments_,
      },
      new AbortController().signal,
    );
  if (retirement === 'stop') old.c.close();
  else
    old.callbacks.onClose(
      new CodexTransportError('connection', { reason: 'child_exit', exitCode: 1, signal: null }),
    );
  const restored = await setupTerminalTransport(old.store);
  const request = restored.rpc.request.getMockImplementation()!;
  return { old, restored, request, toolName, arguments_ };
}

it('recovers completed retained results without hydrating their oversized native payload', async () => {
  const { restored: f, request } = await nativeRecoveryFixture();
  f.rpc.request.mockImplementation(async (method, params) => {
    if (
      method === 'thread/items/list' ||
      (method === 'thread/turns/list' && params.itemsView !== 'notLoaded')
    )
      throw new CodexTransportError('protocol', {
        reason: 'frame_too_large',
        frameBytes: 6_776_609,
        limitBytes: 4_194_304,
      });
    if (method === 'thread/turns/list') return { data: [{ id: 'turn-1', status: 'completed' }] };
    return request(method, params);
  });
  await f.c.acknowledgeRecovery();
  expect(f.c.queue().map(({ status }) => status)).toEqual(['completed', 'running']);
  expect(
    f.rpc.request.mock.calls.filter(([method]) => method === 'thread/items/list'),
  ).toHaveLength(0);
});

// Reuse the existing recovery journeys for ordinary development's terminal
// failures and applied edits; no extra app/SQLite lifetime is needed.
function nativeDevelopmentItems() {
  return [
    { type: 'commandExecution', id: 'finished-command', status: 'completed', exitCode: 0 },
    { type: 'commandExecution', id: 'known-failed-command', status: 'failed', exitCode: 127 },
    {
      type: 'fileChange',
      id: 'applied-patch',
      status: 'completed',
      changes: [{ path: '/sandbox/workspaces/task/fix.ts', kind: { type: 'add' }, diff: '+fixed' }],
    },
  ];
}

it.each(
  (['stop', 'transport'] as const).flatMap((retirement) =>
    (['none', 'native-command', 'host-tool', 'failed-read', 'settled-refusal'] as const).map(
      (effects) => ({ retirement, effects }),
    ),
  ),
)(
  'reconciles an interrupted turn with full settled items after $retirement ($effects)',
  async ({ retirement, effects }) => {
    const {
      old,
      restored: f,
      request,
      toolName,
      arguments_,
    } = await nativeRecoveryFixture(
      retirement,
      !['none', 'native-command'].includes(effects),
      undefined,
      effects === 'failed-read' || effects === 'settled-refusal' ? effects : undefined,
    );
    f.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list' || method === 'thread/items/list'
        ? recoveryPage(method, params, {
            id: 'turn-1',
            status: 'interrupted',
            error: null,
            itemsView: 'full',
            items:
              effects === 'native-command'
                ? nativeDevelopmentItems()
                : !['none', 'native-command'].includes(effects)
                  ? [
                      {
                        type: 'dynamicToolCall',
                        id: 'settled-read',
                        tool: toolName,
                        arguments: arguments_,
                        status: effects === 'host-tool' ? 'completed' : 'failed',
                        success: effects === 'host-tool',
                      },
                    ]
                  : [],
          })
        : request(method, params),
    );
    await f.c.acknowledgeRecovery();
    expect(f.c.queue().map(({ id, status }) => ({ id, status }))).toEqual([
      { id: 'uncertain-native', status: 'interrupted' },
      { id: 'queued-native', status: 'running' },
    ]);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    expect(f.store.read('app', f.getBinding()).recovery).toBe(0);
    expect(f.store.deploymentRecoveryPending()).toBe(false);
    expect(f.store.completionPhase('app', f.getBinding(), 'uncertain-native', 1)?.status).toBe(
      'completed',
    );
    expect(old.execute).toHaveBeenCalledTimes(
      !['none', 'native-command'].includes(effects) ? 1 : 0,
    );
    expect(f.execute).not.toHaveBeenCalled();
    if (['failed-read', 'settled-refusal'].includes(effects))
      expect(
        f.store.replayToolResult('app', f.getBinding(), 'uncertain-native', 'settled-read', {
          turnId: 'turn-1',
          toolName,
          requestHash: createHash('sha256').update(JSON.stringify(arguments_)).digest('hex'),
        }),
      ).toMatchObject({ isError: true, content: 'Read returned HTTP 404' });
    expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/turns/list')).toEqual([
      [
        'thread/turns/list',
        {
          threadId: old.getProviderThread(),
          limit: 1,
          sortDirection: 'desc',
          itemsView: 'notLoaded',
        },
      ],
      [
        'thread/turns/list',
        {
          threadId: old.getProviderThread(),
          limit: 1,
          sortDirection: 'desc',
          itemsView: 'notLoaded',
        },
      ],
    ]);
    expect(
      f.rpc.request.mock.calls.filter(([method]) => method === 'thread/items/list'),
    ).toHaveLength(effects === 'native-command' ? 3 : 1);
  },
);

it('keeps interrupted effects fenced for incomplete snapshots and unmatched durable host receipts', async () => {
  const { restored: f, request } = await nativeRecoveryFixture('transport', true);
  const tool = {
    type: 'dynamicToolCall',
    id: 'settled-read',
    tool: 'Read',
    arguments: {},
    status: 'completed',
    success: true,
  };
  const turn = {
    id: 'turn-1',
    status: 'interrupted',
    itemsView: 'full',
    error: null,
    items: [tool],
  };
  // Reuse the same still-fenced owner: every failed observation leaves custody
  // unchanged, so these schema/receipt variants need no extra app/DB journey.
  const invalid = [
    { ...turn, itemsView: 'summary' },
    { ...turn, items: undefined },
    { ...turn, error: { message: 'native error' } },
    { ...turn, items: [] },
    { ...turn, items: [tool, tool] },
    ...[
      { ...tool, tool: 'Write' },
      { ...tool, arguments: { changed: true } },
      { ...tool, id: 'foreign' },
      { ...tool, namespace: 'foreign' },
      { ...tool, success: false },
      { ...tool, status: 'inProgress' },
      { type: 'commandExecution', id: 'pending', status: 'inProgress', exitCode: null },
      { type: 'commandExecution', id: 'failed', status: 'completed', exitCode: 1 },
      { type: 'fileChange', id: 'unproved-write', status: 'completed' },
      { type: 'collabAgentToolCall', id: 'unknown-agent', status: 'completed' },
      { type: 'futureEffect', id: 'unknown' },
    ].map((item) => ({ ...turn, items: [item] })),
  ];
  for (const snapshot of invalid) {
    f.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list' || method === 'thread/items/list'
        ? recoveryPage(method, params, snapshot)
        : request(method, params),
    );
    await expect(f.c.acknowledgeRecovery()).rejects.toThrow();
    expect(f.store.completionPhase('app', f.getBinding(), 'uncertain-native', 1)?.status).toBe(
      'unknown',
    );
    expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(f.execute).not.toHaveBeenCalled();
  }
  // A matching native failure still cannot erase an explicit original-owner
  // unknown outcome, even for a read. A native success cannot match a saved error.
  const db = (f.store as unknown as { db: Database.Database }).db;
  for (const [isError, outcome, nativeError] of [
    [1, 'unknown', true],
    [1, null, false],
    [1, null, true],
    [0, 'unknown', false],
  ] as const) {
    db.prepare('UPDATE codex_tools SET result_is_error=?,result_effect_outcome=?').run(
      isError,
      outcome,
    );
    f.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list' || method === 'thread/items/list'
        ? recoveryPage(method, params, {
            ...turn,
            items: [
              { ...tool, status: nativeError ? 'failed' : 'completed', success: !nativeError },
            ],
          })
        : request(method, params),
    );
    await expect(f.c.acknowledgeRecovery()).rejects.toThrow();
    expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
  }
  db.prepare("UPDATE codex_tools SET result_is_error=0,result_effect_outcome='settled'").run();
  const frameFailure = new CodexTransportError('protocol', {
    reason: 'frame_too_large',
    frameBytes: 4_194_305,
    limitBytes: 4_194_304,
  });
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/items/list') throw frameFailure;
    return method === 'thread/turns/list'
      ? recoveryPage(method, params, turn)
      : request(method, params);
  });
  const recoveryError = await f.c.acknowledgeRecovery().catch((error: unknown) => error);
  expect(recoveryError).toBeInstanceOf(SessionRuntimeError);
  expect(recoveryError).toMatchObject({ code: 'recovery_history_unavailable' });
  expect((recoveryError as SessionRuntimeError).cause).toBe(frameFailure);
  expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
  expect(f.store.completionPhase('app', f.getBinding(), 'uncertain-native', 1)?.status).toBe(
    'unknown',
  );
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
  const phase = f.store.completionPhase('app', f.getBinding(), 'uncertain-native', 1)!;
  const reconcile = (assertCurrent?: () => void) =>
    f.store.reconcileCompletionPhase(
      'app',
      f.getBinding(),
      phase.target,
      phase.workspaceDigest,
      phase.policyRevision,
      {} as never,
      assertCurrent,
    );
  expect(() => reconcile()).toThrow('Interrupted effect recovery authority unavailable');
  const assertCurrent = vi.fn();
  expect(() => reconcile(assertCurrent)).toThrow(
    'Fresh interrupted native effect observation unavailable',
  );
  expect(assertCurrent).toHaveBeenCalledOnce();
  expect(f.store.completionPhase('app', f.getBinding(), 'uncertain-native', 1)).toEqual(phase);
  expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
});

it.each(['stop', 'account', 'receipt', 'effect-outcome'] as const)(
  'keeps interrupted custody fenced when %s changes at final recovery authority check',
  async (change) => {
    const { restored: f, request } = await nativeRecoveryFixture('stop', true);
    const db = (f.store as unknown as { db: Database.Database }).db;
    let metadataReads = 0;
    let finalObservation = false;
    let revoked = false;
    f.conversationOptions.verifyBinding = async () => {
      if (finalObservation && !revoked) {
        revoked = true;
        if (change === 'stop') await f.c.interrupt();
        if (change === 'account') throw Error('Account revoked during completion qualification');
        if (change === 'effect-outcome')
          db.prepare(
            "UPDATE codex_tools SET result_effect_outcome='unknown' WHERE call_id='settled-read'",
          ).run();
        if (change === 'receipt')
          db.prepare("UPDATE codex_tools SET request_hash=? WHERE call_id='settled-read'").run(
            'a'.repeat(64),
          );
      }
      return f.getBinding();
    };
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'thread/turns/list' && ++metadataReads === 2) finalObservation = true;
      return method === 'thread/turns/list' || method === 'thread/items/list'
        ? recoveryPage(method, params, {
            id: 'turn-1',
            status: 'interrupted',
            itemsView: 'full',
            error: null,
            items: [
              {
                type: 'dynamicToolCall',
                id: 'settled-read',
                tool: 'Read',
                arguments: {},
                status: 'completed',
                success: true,
              },
            ],
          })
        : request(method, params);
    });
    await expect(f.c.acknowledgeRecovery()).rejects.toThrow();
    expect(finalObservation).toBe(true);
    expect(revoked).toBe(true);
    expect(f.store.completionPhase('app', f.getBinding(), 'uncertain-native', 1)?.status).toBe(
      'unknown',
    );
    expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(f.execute).not.toHaveBeenCalled();
  },
);

it.each(['full', 'summary'] as const)(
  'settles interrupted custody before changed-tool startup only with a %s native snapshot',
  async (itemsView) => {
    const developmentPolicy = (release: string) =>
      codexNativeExecutionPolicy({
        bindingRevision: 'same-original-account-and-operator',
        mode: 'agent',
        cwd: '/workspace',
        readableRoots: ['/'],
        writableRoots: ['/workspace'],
        deniedRoots: [`/releases/${release}/.env`, '/private/auth'],
      });
    const historicalPolicy = developmentPolicy('old'),
      currentPolicy = developmentPolicy('new');
    const { old, restored } = await nativeRecoveryFixture('stop', false, historicalPolicy);
    restored.c.close();
    const original = old.store.read('app', old.getBinding());
    const request = old.rpc.request.getMockImplementation()!;
    old.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list' || method === 'thread/items/list'
        ? recoveryPage(method, params, {
            id: 'turn-1',
            status: 'interrupted',
            itemsView,
            error: null,
            items: nativeDevelopmentItems(),
          })
        : request(method, params),
    );
    const candidate = new CodexConversation({
      ...old.conversationOptions,
      storedBinding: old.getBinding(),
      nativeExecution: currentPolicy,
      assertNativeExecutionCurrent: (policy) => {
        expect(policy).toEqual(currentPolicy);
      },
      tools: [
        ...old.conversationOptions.tools,
        { name: 'NewRead', description: 'Offline read', input_schema: { type: 'object' } },
      ],
    });
    cleanup.push(() => candidate.close());
    if (itemsView === 'full') {
      await candidate.initialize();
      expect(
        old.store.completionPhase('app', old.getBinding(), 'uncertain-native', 1)?.status,
      ).toBe('completed');
      expect(old.store.commandStatus('app', old.getBinding(), 'uncertain-native')).toBe(
        'interrupted',
      );
      expect(old.store.read('app', old.getBinding()).threadGeneration).toBe(
        original.threadGeneration + 1,
      );
      await candidate.acknowledgeRecovery();
      expect(candidate.queue().map(({ status }) => status)).toEqual(['interrupted', 'running']);
      expect(
        old.store.readNativeExecution('app', old.getBinding(), {
          id: 'uncertain-native',
          attempt: 1,
        })?.policy,
      ).toEqual(historicalPolicy);
      expect(
        old.store.readNativeExecution('app', old.getBinding(), { id: 'queued-native', attempt: 1 })
          ?.policy,
      ).toEqual(currentPolicy);
    } else {
      await expect(candidate.initialize()).rejects.toThrow(/nextCursor/);
      expect(old.store.read('app', old.getBinding()).threadGeneration).toBe(
        original.threadGeneration,
      );
      expect(
        old.store.completionPhase('app', old.getBinding(), 'uncertain-native', 1)?.status,
      ).toBe('unknown');
    }
    expect(old.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(
      itemsView === 'full' ? 2 : 1,
    );
  },
);

it.each(['revoked-under-lock', 'missing-owner', 'async-owner'] as const)(
  'retains interrupted custody when recovery authority is %s',
  async (change) => {
    const { restored: f, request } = await nativeRecoveryFixture('stop');
    const db = (f.store as unknown as { db: Database.Database }).db;
    const authority = vi.fn(() => {
      expect(db.inTransaction).toBe(true);
      if (change === 'async-owner') return Promise.resolve();
      throw Error('Original owner revoked after acquiring writer lock');
    });
    f.conversationOptions.assertRecoveryCurrent =
      change === 'missing-owner' ? undefined : authority;
    f.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list' || method === 'thread/items/list'
        ? recoveryPage(method, params, {
            id: 'turn-1',
            status: 'interrupted',
            itemsView: 'full',
            error: null,
            items: [],
          })
        : request(method, params),
    );
    await expect(f.c.acknowledgeRecovery()).rejects.toThrow(/owner|synchronous/);
    expect(authority).toHaveBeenCalledTimes(change === 'missing-owner' ? 0 : 1);
    expect(f.store.completionPhase('app', f.getBinding(), 'uncertain-native', 1)?.status).toBe(
      'unknown',
    );
    expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
  },
);

async function remoteRecoveryFixture(pendingTool = false) {
  const args: Parameters<typeof setup> = [];
  args[28] = () => true; // Owned remote admission, never automatic recovery.
  const old = await setup(...args);
  Object.assign(old.conversationOptions, { recoveryReconciliation: 'exact-turn' });
  await old.c.send({ id: 'remote-operation', prompt: 'retain remote work' });
  await old.c.send({ id: 'remote-next', prompt: 'explicit later work' });
  if (pendingTool)
    old.store.claimTool('app', old.getBinding(), 'remote-operation', 'unknown-write', {
      turnId: 'turn-1',
      toolName: 'Write',
      requestHash: 'a'.repeat(64),
    });
  old.callbacks.onClose(
    new CodexTransportError('connection', { reason: 'child_exit', exitCode: 0, signal: null }),
  );
  // The local CLI's successful exit says nothing about remote agent completion.
  expect(old.store.commandLifecycle('app', old.getBinding(), 'remote-operation').state).toBe(
    'ambiguous_effect',
  );
  expect(old.store.completionPhase('app', old.getBinding(), 'remote-operation', 1)).toEqual(
    pendingTool
      ? undefined
      : expect.objectContaining({ status: 'unknown', observedOutcome: 'completed' }),
  );
  old.c.close();
  args[0] = old.store;
  const restored = await setup(...args);
  Object.assign(restored.conversationOptions, { recoveryReconciliation: 'exact-turn' });
  const request = restored.rpc.request.getMockImplementation()!;
  return { old, restored, request };
}

it.each([
  'wrong_turn',
  'unknown',
  'active',
  'lost_acceptance',
  'pending_tool',
  'missing_phase',
] as const)(
  'keeps remote recovery fenced for %s without replay or a Local execution policy',
  async (outcome) => {
    const { restored: f, request } = await remoteRecoveryFixture(outcome === 'pending_tool');
    const db = (f.store as unknown as { db: Database.Database }).db;
    if (outcome === 'lost_acceptance')
      db.prepare("UPDATE codex_commands SET native_turns=NULL WHERE id='remote-operation'").run();
    if (outcome === 'missing_phase')
      db.prepare(
        "UPDATE codex_commands SET completion_phases=NULL WHERE id='remote-operation'",
      ).run();
    f.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list'
        ? {
            data:
              outcome === 'unknown'
                ? []
                : [
                    {
                      id: outcome === 'wrong_turn' ? 'foreign' : 'turn-1',
                      status: outcome === 'active' ? 'inProgress' : 'completed',
                    },
                  ],
          }
        : request(method, params),
    );
    await expect(f.c.acknowledgeRecovery()).rejects.toThrow();
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(f.store.read('app', f.getBinding()).recovery).toBeTruthy();
    expect(f.c.queue().find(({ id }) => id === 'remote-next')?.status).toBe('queued');
    expect(f.conversationOptions.nativeExecution).toBeUndefined();
    if (outcome === 'missing_phase') {
      f.c.close();
      expect(f.store.completionPhase('app', f.getBinding(), 'remote-operation', 1)).toBeUndefined();
    }
  },
);

it('reconciles a lost remote completion ACK once and dispatches only the original FIFO successor', async () => {
  const { restored: f, request } = await remoteRecoveryFixture();
  const authority = vi.fn(async () => f.getBinding());
  f.conversationOptions.verifyBinding = authority;
  const terminal = vi.fn();
  f.conversationOptions.onProviderTerminal = terminal;
  f.rpc.request.mockImplementation(async (method, params) =>
    method === 'thread/turns/list'
      ? { data: [{ id: 'turn-1', status: 'completed' }] }
      : request(method, params),
  );
  await f.c.acknowledgeRecovery();
  expect(authority.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(f.c.queue().map(({ id, status }) => ({ id, status }))).toEqual([
    { id: 'remote-operation', status: 'completed' },
    { id: 'remote-next', status: 'running' },
  ]);
  expect(terminal).toHaveBeenCalledExactlyOnceWith('remote-operation', 'turn-1', 'completed');
});

it.each(['authority', 'attempt', 'generation', 'stop', 'transport'] as const)(
  'rechecks remote recovery after metadata await when %s changes',
  async (change) => {
    const { restored: f, request } = await remoteRecoveryFixture();
    let current = true;
    f.conversationOptions.verifyBinding = async () => {
      if (!current) throw Error('Remote custody/account/permission revoked');
      return f.getBinding();
    };
    const db = (f.store as unknown as { db: Database.Database }).db;
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method !== 'thread/turns/list') return request(method, params);
      if (change === 'authority') current = false;
      if (change === 'attempt')
        db.prepare("UPDATE codex_commands SET attempt=attempt+1 WHERE id='remote-operation'").run();
      if (change === 'generation')
        db.prepare(
          "UPDATE codex_conversations SET thread_generation=thread_generation+1 WHERE id='app'",
        ).run();
      if (change === 'stop') await f.c.interrupt();
      if (change === 'transport') f.callbacks.onClose(new Error('remote transport retired'));
      return { data: [{ id: 'turn-1', status: 'completed' }] };
    });
    await expect(f.c.acknowledgeRecovery()).rejects.toThrow();
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(f.store.read('app', f.getBinding()).recovery).toBeTruthy();
  },
);

it.each(['wrong_turn', 'unknown', 'active'] as const)(
  'fences exact native recovery when outcome is %s',
  async (outcome) => {
    const { restored: f, request } = await nativeRecoveryFixture();
    f.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list'
        ? {
            data:
              outcome === 'unknown'
                ? []
                : [
                    {
                      id: outcome === 'wrong_turn' ? 'unrelated' : 'turn-1',
                      status: outcome === 'active' ? 'inProgress' : 'completed',
                    },
                  ],
          }
        : request(method, params),
    );
    await expect(f.c.acknowledgeRecovery()).rejects.toMatchObject({
      code: outcome === 'wrong_turn' ? 'provider_identity' : 'provider_active',
    });
    expect(f.c.queue().map(({ status }) => status)).toEqual(['interrupted', 'queued']);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(f.store.read('app', f.getBinding()).recovery).toBeTruthy();
  },
);

it.each(['transport', 'direct'] as const)(
  'retains original no-hook downstream evidence before terminal %s retirement observers',
  async (retirement) => {
    const f = await setupTerminalTransport();
    await f.c.send({ id: 'empty-downstream', prompt: 'work' });
    const observe = vi.fn(() => {
      expect(f.store.completionPhase('app', f.getBinding(), 'empty-downstream', 1)).toMatchObject({
        status: 'unknown',
        observedOutcome: 'completed',
        priorEffectsUnknown: false,
        target: { commandId: 'empty-downstream', turnId: 'turn-1', generation: 0 },
      });
    });
    f.conversationOptions.onTransportClosed = observe;
    if (retirement === 'transport') {
      f.callbacks.onClose(new CodexTransportError('connection'));
      expect(observe).toHaveBeenCalledOnce();
    } else {
      f.c.close();
      observe();
    }
    expect(f.store.commandStatus('app', f.getBinding(), 'empty-downstream')).toBe('interrupted');
    expect(f.store.commandLifecycle('app', f.getBinding(), 'empty-downstream').nextAction).toBe(
      'reconcile_native_outcome',
    );
  },
);

it.each(['plain', 'hook', 'tool', 'ambiguous'] as const)(
  'does not mint no-hook success evidence from %s retirement',
  async (uncertainty) => {
    const f =
      uncertainty === 'plain'
        ? await setup()
        : await setupTerminalTransport(
            undefined,
            uncertainty === 'hook' ? async () => {} : undefined,
          );
    await f.c.send({ id: 'no-empty-proof', prompt: 'work' });
    if (uncertainty === 'tool')
      f.store.claimTool('app', f.getBinding(), 'no-empty-proof', 'pending-effect', {
        turnId: 'turn-1',
        toolName: 'RequestGithubPublish',
        requestHash: 'c'.repeat(64),
      });
    if (uncertainty === 'ambiguous')
      (f.store as unknown as { db: Database.Database }).db
        .prepare("UPDATE codex_commands SET ambiguous=1 WHERE id='no-empty-proof'")
        .run();
    f.callbacks.onClose(new CodexTransportError('connection'));
    expect(f.store.completionPhase('app', f.getBinding(), 'no-empty-proof', 1)).toBeUndefined();
  },
);

it('keeps retirement witness persistence failure inspection-only without replacing transport cleanup', async () => {
  const f = await setupTerminalTransport();
  await f.c.send({ id: 'missing-empty-evidence', prompt: 'work' });
  await f.c.send({ id: 'after-missing-empty-evidence', prompt: 'later' });
  vi.spyOn(f.store, 'observeEmptyCompletionPhase').mockImplementation(() => {
    throw Error('receipt unavailable');
  });
  expect(() =>
    f.callbacks.onClose(
      new CodexTransportError('connection', {
        reason: 'child_exit',
        exitCode: 7,
        signal: null,
      }),
    ),
  ).not.toThrow();
  expect(
    f.store.completionPhase('app', f.getBinding(), 'missing-empty-evidence', 1),
  ).toBeUndefined();
  expect(
    f.store.commandLifecycle('app', f.getBinding(), 'missing-empty-evidence').diagnostic,
  ).toMatchObject({ reason: 'child_exit', exitCode: 7 });
  const restored = await setupTerminalTransport(f.store);
  const request = restored.rpc.request.getMockImplementation()!;
  restored.rpc.request.mockImplementation(async (method, params) =>
    method === 'thread/turns/list'
      ? { data: [{ id: 'turn-1', status: 'completed' }] }
      : request(method, params),
  );
  await expect(restored.c.acknowledgeRecovery()).rejects.toThrow(/phase|effect/);
  expect(restored.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
});

it.each(['plain', 'failed', 'interrupted'] as const)(
  'keeps original empty downstream evidence fenced after %s recovery',
  async (outcome) => {
    const { old, restored: terminal, request } = await nativeRecoveryFixture();
    const f = outcome === 'plain' ? await setup(old.store) : terminal;
    f.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list'
        ? { data: [{ id: 'turn-1', status: outcome === 'plain' ? 'completed' : outcome }] }
        : request(method, params),
    );
    await expect(f.c.acknowledgeRecovery()).rejects.toThrow(/phase|effect|outcome/);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
  },
);

it('reconciles completed exact native outcome and resumes only queued phase after restart', async () => {
  const { restored: f, request } = await nativeRecoveryFixture();
  const terminal = vi.fn();
  f.conversationOptions.onProviderTerminal = terminal;
  f.rpc.request.mockImplementation(async (method, params) =>
    method === 'thread/turns/list'
      ? { data: [{ id: 'turn-1', status: 'completed' }] }
      : request(method, params),
  );
  await f.c.acknowledgeRecovery();
  expect(f.c.queue().map(({ id, status }) => ({ id, status }))).toEqual([
    { id: 'uncertain-native', status: 'completed' },
    { id: 'queued-native', status: 'running' },
  ]);
  expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  expect(f.store.commandLifecycle('app', f.getBinding(), 'uncertain-native').state).toBe(
    'completed',
  );
  expect(terminal).toHaveBeenCalledExactlyOnceWith('uncertain-native', 'turn-1', 'completed');
});

it.each(['account', 'attempt', 'generation'] as const)(
  'revalidates native recovery %s after metadata await before releasing saved work',
  async (changed) => {
    const { restored: f, request } = await nativeRecoveryFixture();
    let revoked = false;
    f.conversationOptions.verifyBinding = async () => {
      if (revoked) throw Error('account revoked');
      return f.getBinding();
    };
    const db = (f.store as unknown as { db: Database.Database }).db;
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method !== 'thread/turns/list') return request(method, params);
      if (changed === 'account') revoked = true;
      if (changed === 'attempt')
        db.prepare("UPDATE codex_commands SET attempt=attempt+1 WHERE id='uncertain-native'").run();
      if (changed === 'generation')
        db.prepare(
          "UPDATE codex_conversations SET thread_generation=thread_generation+1 WHERE id='app'",
        ).run();
      return { data: [{ id: 'turn-1', status: 'completed' }] };
    });
    await expect(f.c.acknowledgeRecovery()).rejects.toThrow();
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(f.store.read('app', f.getBinding()).recovery).toBeTruthy();
  },
);

it.each([
  ['PrepareLocalRepository', 'repository_preparation'],
  ['RequestGithubPublish', 'publication'],
])('retains the known %s phase for a wrapped executor exception', async (tool, stage) => {
  const f = await setup();
  f.conversationOptions.tools = [
    { name: tool, description: 'Offline', input_schema: { type: 'object' } },
  ];
  await f.c.send({ id: 'known-phase', prompt: 'offline' });
  f.execute.mockRejectedValue(
    Error('SECRET wrapper', { cause: Object.assign(Error('SECRET resource'), { code: 'EPERM' }) }),
  );
  const result = await f.callbacks.onRequest(
    'item/tool/call',
    {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'phase-call',
      tool,
      arguments: {},
    },
    new AbortController().signal,
  );
  const text = (result.contentItems as Array<{ text: string }>)[0].text;
  expect(JSON.parse(text).diagnostic).toMatchObject({
    stage,
    reason: 'filesystem_denied',
    effectStatus: 'unknown',
  });
  expect(text).not.toContain('SECRET');
});

it('retains original diagnostic generation when native identity changes during a failed tool await', async () => {
  const f = await setup();
  await f.c.send({ id: 'original-generation', prompt: 'offline' });
  const db = (f.store as unknown as { db: Database.Database }).db;
  f.execute.mockImplementation(async () => {
    db.prepare("UPDATE codex_conversations SET thread_generation=1 WHERE id='app'").run();
    throw Object.assign(Error('SECRET'), { code: 'EPERM' });
  });
  const result = await f.callbacks.onRequest(
    'item/tool/call',
    {
      threadId: 'provider-thread',
      turnId: 'turn-1',
      callId: 'changed-generation',
      tool: 'Read',
      arguments: {},
    },
    new AbortController().signal,
  );
  const text = (result.contentItems as Array<{ text: string }>)[0].text;
  expect(JSON.parse(text).diagnostic).toMatchObject({ generation: 0, reason: 'filesystem_denied' });
});

it.each(['hook_failure', 'transport_closed'] as const)(
  'preserves exact provider completion when later phase has %s',
  async (failure) => {
    let reject!: (error: Error) => void;
    const gate = new Promise<void>((_resolve, fail) => {
      reject = fail;
    });
    const f = await setup(undefined, undefined, () => gate);
    const terminal = vi.fn();
    f.conversationOptions.onProviderTerminal = terminal;
    await f.c.send({ id: 'provider-done', prompt: 'work' });
    await f.c.send({ id: 'remaining-phase', prompt: 'follow up' });
    f.callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status: 'completed' },
    });
    if (failure === 'hook_failure') reject(Error('SECRET hook error'));
    else {
      f.callbacks.onClose(
        new CodexTransportError('connection', { reason: 'child_exit', exitCode: 1, signal: null }),
      );
      reject(Error('SECRET late hook error'));
    }
    await vi.waitFor(() => expect(f.c.isPaused()).toBe(true));
    expect(f.c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
    expect(terminal).toHaveBeenCalledExactlyOnceWith('provider-done', 'turn-1', 'completed');
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  },
);

it.each(['pending_tool_result', 'pending_completion_hook'] as const)(
  'keeps queued work fenced after exact native completion with %s',
  async (phase) => {
    let failHook!: (error: Error) => void;
    const hook = new Promise<void>((_resolve, reject) => {
      failHook = reject;
    });
    const old = await setupTerminalTransport(
      undefined,
      phase === 'pending_completion_hook' ? () => hook : undefined,
    );
    await old.c.send({ id: 'unknown-phase', prompt: 'work' });
    await old.c.send({ id: 'queued-after-phase', prompt: 'next phase' });
    if (phase === 'pending_tool_result')
      old.store.claimTool('app', old.getBinding(), 'unknown-phase', 'lost-effect-ack', {
        turnId: 'turn-1',
        toolName: 'RequestGithubPublish',
        requestHash: 'e'.repeat(64),
      });
    else
      old.callbacks.onNotification('turn/completed', {
        threadId: 'provider-thread',
        turn: { id: 'turn-1', status: 'completed' },
      });
    old.callbacks.onClose(
      new CodexTransportError('connection', { reason: 'child_exit', exitCode: 1, signal: null }),
    );
    if (phase === 'pending_completion_hook') failHook(Error('late cancellation'));
    const restored = await setupTerminalTransport(old.store);
    const request = restored.rpc.request.getMockImplementation()!;
    restored.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list'
        ? { data: [{ id: 'turn-1', status: 'completed' }] }
        : request(method, params),
    );
    await expect(restored.c.acknowledgeRecovery()).rejects.toThrow(/phase|effect/);
    expect(restored.c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
    expect(restored.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
    expect(restored.store.read('app', restored.getBinding()).recovery).toBeTruthy();
    expect(
      restored.store.commandLifecycle('app', restored.getBinding(), 'unknown-phase'),
    ).toMatchObject({
      state: 'completed',
      effectStatus: 'unknown',
      nextAction: 'inspect_retained_work',
    });
  },
);

it('omits oversized optional diagnostic correlation without replacing the original executor failure', async () => {
  const f = await setup();
  await f.c.send({ id: 'oversized-correlation', prompt: 'offline' });
  f.execute.mockRejectedValue(Object.assign(Error('SECRET original'), { code: 'EPERM' }));
  const call = {
    threadId: 'provider-thread',
    turnId: 'turn-1',
    callId: 'x'.repeat(250),
    tool: 'Read',
    arguments: {},
  };
  const result = await f.callbacks.onRequest('item/tool/call', call, new AbortController().signal);
  const text = (result.contentItems as Array<{ text: string }>)[0].text;
  expect(JSON.parse(text).diagnostic).toMatchObject({
    reason: 'filesystem_denied',
    effectStatus: 'unknown',
  });
  expect(JSON.parse(text).diagnostic).not.toHaveProperty('callId');
  expect(text).not.toContain('SECRET');
  expect(
    f.store.replayToolResult('app', f.getBinding(), 'oversized-correlation', call.callId, {
      turnId: call.turnId,
      toolName: call.tool,
      requestHash: createHash('sha256').update('{}').digest('hex'),
    })?.content,
  ).toBe(text);
});

it('retains accepted provider completion and unknown hook effects when diagnostic persistence throws', async () => {
  let reject!: (error: Error) => void;
  const hook = new Promise<void>((_resolve, fail) => {
    reject = fail;
  });
  const f = await setup(undefined, undefined, () => hook);
  await f.c.send({ id: 'diagnostic-storage-fault', prompt: 'offline' });
  await f.c.send({ id: 'queued-storage-fault', prompt: 'later' });
  f.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  vi.spyOn(f.store, 'recordTransportDiagnostic').mockImplementation(() => {
    throw Error('diagnostic unavailable');
  });
  f.callbacks.onClose(
    new CodexTransportError('connection', { reason: 'child_exit', exitCode: 1, signal: null }),
  );
  reject(Error('late abort'));
  expect(f.c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
  expect(f.store.commandLifecycle('app', f.getBinding(), 'diagnostic-storage-fault')).toMatchObject(
    { state: 'completed', effectStatus: 'unknown' },
  );
});

it('records a pending completion-phase receipt before invoking the original hook effect', async () => {
  let phaseSeen: unknown;
  const f = await setup(undefined, undefined, async () => {
    phaseSeen = f.store.completionPhase('app', f.getBinding(), 'phase-before-effect', 1);
  });
  await f.c.send({ id: 'phase-before-effect', prompt: 'work' });
  f.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await vi.waitFor(() =>
    expect(phaseSeen).toMatchObject({
      status: 'pending',
      target: {
        commandId: 'phase-before-effect',
        attempt: 1,
        threadId: 'provider-thread',
        turnId: 'turn-1',
        generation: 0,
      },
    }),
  );
  await vi.waitFor(() =>
    expect(f.store.completionPhase('app', f.getBinding(), 'phase-before-effect', 1)?.status).toBe(
      'completed',
    ),
  );
});

it.each([undefined, 'terminal'] as const)(
  'reconciles a late original hook success under fresh authority without replay or automatic queue release (%s)',
  async (closure) => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const hook = vi.fn(() => gate);
    const args: Parameters<typeof setup> = [];
    args[2] = hook;
    args[29] = closure;
    const old = await setup(...args);
    await old.c.send({ id: 'late-hook', prompt: 'work' });
    await old.c.send({ id: 'after-late-hook', prompt: 'later' });
    old.callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status: 'completed' },
    });
    old.callbacks.onClose(new CodexTransportError('connection'));
    old.conversationOptions.verifyBinding = async () => {
      throw Error('original authority retired');
    };
    finish();
    await vi.waitFor(() =>
      expect(old.store.completionPhase('app', old.getBinding(), 'late-hook', 1)).toMatchObject({
        status: 'unknown',
        observedOutcome: 'completed',
      }),
    );
    expect(old.c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
    expect(old.store.commandLifecycle('app', old.getBinding(), 'late-hook').nextAction).toBe(
      'reconcile_completion_phase',
    );
    args[0] = old.store;
    args[2] = undefined;
    const restored = await setup(...args);
    const request = restored.rpc.request.getMockImplementation()!;
    restored.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list'
        ? { data: [{ id: 'turn-1', status: 'completed' }] }
        : request(method, params),
    );
    await restored.c.acknowledgeRecovery();
    expect(
      restored.store.completionPhase('app', restored.getBinding(), 'late-hook', 1)?.status,
    ).toBe('completed');
    expect(restored.c.queue().map(({ status }) => status)).toEqual(['completed', 'running']);
    expect(hook).toHaveBeenCalledOnce();
  },
);

it('keeps an unknown hook phase fenced when diagnostic persistence is unavailable', async () => {
  const gate = new Promise<void>(() => {});
  const old = await setupTerminalTransport(undefined, () => gate);
  await old.c.send({ id: 'phase-without-diagnostic', prompt: 'work' });
  await old.c.send({ id: 'after-phase-without-diagnostic', prompt: 'later' });
  old.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  vi.spyOn(old.store, 'recordTransportDiagnostic').mockImplementation(() => {
    throw Error('diagnostic unavailable');
  });
  old.callbacks.onClose(new CodexTransportError('connection'));
  const restored = await setupTerminalTransport(old.store);
  const request = restored.rpc.request.getMockImplementation()!;
  restored.rpc.request.mockImplementation(async (method, params) =>
    method === 'thread/turns/list'
      ? { data: [{ id: 'turn-1', status: 'completed' }] }
      : request(method, params),
  );
  await expect(restored.c.acknowledgeRecovery()).rejects.toThrow(/phase|effect/);
  expect(restored.c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
});

it.each(['attempt', 'generation', 'account'] as const)(
  'does not settle an original hook phase through changed %s authority',
  async (changed) => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const f = await setup(undefined, undefined, () => gate);
    await f.c.send({ id: 'phase-fence-change', prompt: 'work' });
    f.callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status: 'completed' },
    });
    const db = (f.store as unknown as { db: Database.Database }).db;
    if (changed === 'attempt')
      db.prepare("UPDATE codex_commands SET attempt=2 WHERE id='phase-fence-change'").run();
    if (changed === 'generation')
      db.prepare("UPDATE codex_conversations SET thread_generation=1 WHERE id='app'").run();
    if (changed === 'account')
      f.conversationOptions.verifyBinding = async () => {
        throw Error('revoked');
      };
    finish();
    await vi.waitFor(() => expect(f.c.isPaused()).toBe(true));
    expect(
      f.store.completionPhase('app', f.getBinding(), 'phase-fence-change', 1)?.status,
    ).not.toBe('completed');
  },
);

it.each(['close', 'stop'] as const)(
  'preserves recovery fences when %s arrives during late hook success authority revalidation',
  async (retirement) => {
    let finishHook!: () => void;
    const original = await setupTerminalTransport(
      undefined,
      () =>
        new Promise<void>((resolve) => {
          finishHook = resolve;
        }),
    );
    await original.c.send({ id: 'phase-race', prompt: 'work' });
    await original.c.send({ id: 'after-phase-race', prompt: 'later' });
    original.callbacks.onNotification('turn/completed', {
      threadId: 'provider-thread',
      turn: { id: 'turn-1', status: 'completed' },
    });
    original.callbacks.onClose(new CodexTransportError('connection'));
    original.conversationOptions.verifyBinding = async () => {
      throw Error('retired original owner');
    };
    finishHook();
    await vi.waitFor(() =>
      expect(
        original.store.completionPhase('app', original.getBinding(), 'phase-race', 1)
          ?.observedOutcome,
      ).toBe('completed'),
    );
    const restored = await setupTerminalTransport(original.store);
    const request = restored.rpc.request.getMockImplementation()!;
    restored.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list'
        ? { data: [{ id: 'turn-1', status: 'completed' }] }
        : request(method, params),
    );
    let releaseAuthority!: () => void;
    const authority = new Promise<void>((resolve) => {
      releaseAuthority = resolve;
    });
    const verify = vi.fn(async () => {
      if (verify.mock.calls.length === 3) await authority;
      return restored.getBinding();
    });
    restored.conversationOptions.verifyBinding = verify;
    const recovery = restored.c.acknowledgeRecovery();
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(3));
    if (retirement === 'close') restored.callbacks.onClose(new CodexTransportError('connection'));
    else await restored.c.interrupt();
    releaseAuthority();
    await expect(recovery).rejects.toThrow(/closed|replaced|cancelled|Stopped/);
    expect(restored.store.read('app', restored.getBinding()).recovery).toBeTruthy();
    expect(restored.c.isPaused()).toBe(true);
    expect(restored.c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
    expect(restored.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
  },
);

it.each(['failed', 'timeout'] as const)(
  'retains a sole completed command with %s hook effects across cold reopen and a new send',
  async (outcome) => {
    const root = mkdtempSync(join(tmpdir(), 'mitzo-phase-cold-'));
    const path = join(root, 'private.db');
    let store = new CodexConversationStore(path);
    const hook = vi.fn(async () => {
      if (outcome === 'failed') throw Error('unknown original hook effects');
      await new Promise<void>(() => {});
    });
    const old = await setup(store, undefined, hook, 10);
    let restored: Awaited<ReturnType<typeof setup>> | undefined;
    try {
      await old.c.send({ id: 'sole-hook', prompt: 'work' });
      old.callbacks.onNotification('turn/completed', {
        threadId: old.getProviderThread(),
        turn: { id: 'turn-1', status: 'completed' },
      });
      await vi.waitFor(() => expect(old.onClosed).toHaveBeenCalledOnce());
      expect(store.read('app', old.getBinding()).recovery).toBe(1);
      expect(old.c.queue()).toMatchObject([{ id: 'sole-hook', status: 'completed' }]);
      store.close();
      store = new CodexConversationStore(path);
      store.recoverAtStartup();
      restored = await setup(store);
      expect(restored.c.isPaused()).toBe(true);
      await expect(
        restored.c.send({ id: 'after-cold-hook', prompt: 'new intent' }),
      ).rejects.toThrow(/phase|effect/);
      expect(restored.c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
      expect(restored.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
      expect(hook).toHaveBeenCalledOnce();
    } finally {
      old.c.close();
      restored?.c.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.each(['explicit', 'automatic'] as const)(
  'fences plain transport %s recovery while the original completion hook remains pending',
  async (mode) => {
    const hook = vi.fn(() => new Promise<void>(() => {}));
    const f = await setup(undefined, undefined, hook);
    await f.c.send({ id: 'plain-hook', prompt: 'work' });
    await f.c.send({ id: 'after-plain-hook', prompt: 'later' });
    f.callbacks.onNotification('turn/completed', {
      threadId: f.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    const request = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation(async (method, params) =>
      method === 'thread/turns/list'
        ? { data: [{ id: 'turn-1', status: 'completed' }] }
        : request(method, params),
    );
    if (mode === 'automatic') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    f.callbacks.onClose(new CodexTransportError('connection'));
    if (mode === 'explicit')
      await expect(f.c.acknowledgeRecovery()).rejects.toThrow(/phase|effect/);
    else await vi.advanceTimersByTimeAsync(1000);
    expect(f.store.read('app', f.getBinding()).recovery).toBe(1);
    expect(f.c.isPaused()).toBe(true);
    expect(f.c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
    expect(f.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    expect(hook).toHaveBeenCalledOnce();
  },
);

it('retains no-Stop pending tool effects after sole provider completion and plain cold recovery', async () => {
  const old = await setup();
  await old.c.send({ id: 'sole-tool', prompt: 'work' });
  old.store.claimTool('app', old.getBinding(), 'sole-tool', 'lost-result', {
    turnId: 'turn-1',
    toolName: 'RequestGithubPublish',
    requestHash: 'a'.repeat(64),
  });
  old.callbacks.onNotification('turn/completed', {
    threadId: old.getProviderThread(),
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(old.store.read('app', old.getBinding()).recovery).toBe(1);
  old.c.close();
  old.store.recoverAtStartup();
  const restored = await setup(old.store);
  const allocation = vi.fn();
  const admission = vi.fn(async () => {
    allocation();
  });
  restored.conversationOptions.beforeRuntimeAdmission = {
    kind: 'prepared-repository-primary',
    admit: admission,
  };
  expect(restored.c.isPaused()).toBe(true);
  await expect(restored.c.send({ id: 'after-sole-tool', prompt: 'new intent' })).rejects.toThrow(
    /phase|effect/,
  );
  expect(restored.c.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
  expect(restored.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(0);
  expect(admission).not.toHaveBeenCalled();
  expect(allocation).not.toHaveBeenCalled();
});

it.each([false, true])(
  'preserves actual completion phase custody before changed-tool replacement (known success=%s)',
  async (known) => {
    let finish!: () => void;
    const hook = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const old = await setup(undefined, undefined, hook);
    await old.c.send({ id: 'surface-phase', prompt: 'work' });
    await old.c.send({ id: 'surface-followup', prompt: 'later' });
    old.callbacks.onNotification('turn/completed', {
      threadId: old.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    old.callbacks.onClose(new CodexTransportError('connection'));
    old.conversationOptions.verifyBinding = async () => {
      throw Error('original authority retired');
    };
    if (known) {
      finish();
      await vi.waitFor(() =>
        expect(
          old.store.completionPhase('app', old.getBinding(), 'surface-phase', 1),
        ).toMatchObject({ status: 'unknown', observedOutcome: 'completed' }),
      );
    }
    const original = old.store.read('app', old.getBinding());
    const startCount = old.requests.filter(({ method }) => method === 'thread/start').length;
    const restored = new CodexConversation({
      ...old.conversationOptions,
      storedBinding: old.getBinding(),
      beforeComplete: undefined,
      verifyBinding: async () => old.getBinding(),
      tools: [
        ...old.conversationOptions.tools,
        { name: 'NewRead', description: 'Offline read', input_schema: { type: 'object' } },
      ],
    });
    cleanup.push(() => restored.close());
    if (known) {
      await restored.initialize();
      expect(old.store.completionPhase('app', old.getBinding(), 'surface-phase', 1)?.status).toBe(
        'completed',
      );
      expect(old.store.read('app', old.getBinding()).threadGeneration).toBe(
        original.threadGeneration + 1,
      );
      expect(old.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
      await restored.acknowledgeRecovery();
      expect(restored.queue().map(({ status }) => status)).toEqual(['completed', 'running']);
    } else {
      await expect(restored.initialize()).rejects.toThrow(/phase|effect/);
      expect(old.requests.filter(({ method }) => method === 'thread/start')).toHaveLength(
        startCount,
      );
      expect(old.store.read('app', old.getBinding()).threadGeneration).toBe(
        original.threadGeneration,
      );
      expect(old.store.read('app', old.getBinding()).threadId).toBe(original.threadId);
      finish();
    }
    expect(hook).toHaveBeenCalledOnce();
  },
);

it('refuses native lineage adoption when the original hook gains custody during replacement RPC', async () => {
  let finish!: () => void;
  const old = await setup(
    undefined,
    undefined,
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await old.c.send({ id: 'replacement-custody-race', prompt: 'work' });
  const originalCallbacks = old.getCallbacks();
  const request = old.rpc.request.getMockImplementation()!;
  old.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/start')
      originalCallbacks.onNotification('turn/completed', {
        threadId: 'provider-thread',
        turn: { id: 'turn-1', status: 'completed' },
      });
    return request(method, params);
  });
  const restored = new CodexConversation({
    ...old.conversationOptions,
    storedBinding: old.getBinding(),
    beforeComplete: undefined,
    verifyBinding: async () => old.getBinding(),
    tools: [
      ...old.conversationOptions.tools,
      { name: 'NewRead', description: 'Offline read', input_schema: { type: 'object' } },
    ],
  });
  cleanup.push(() => restored.close());
  await expect(restored.initialize()).rejects.toThrow(/phase|custody/);
  expect(old.store.read('app', old.getBinding())).toMatchObject({
    threadId: 'provider-thread',
    threadGeneration: 0,
  });
  expect(
    old.store.completionPhase('app', old.getBinding(), 'replacement-custody-race', 1)?.status,
  ).toBe('pending');
  expect(old.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
  old.c.close();
  finish();
});

it.each([undefined, 'terminal'] as const)(
  'retains the actual provider completion through raw process loss during a hook (%s)',
  async (closure) => {
    vi.useFakeTimers();
    let stateAtEffect: string | undefined;
    const hook = vi.fn(() => {
      stateAtEffect = old.store.commandStatus('app', old.getBinding(), 'raw-hook');
      return new Promise<void>(() => {});
    });
    const terminal = vi.fn();
    const complete = vi.fn();
    const args: Parameters<typeof setup> = [];
    args[2] = hook;
    args[9] = complete;
    args[11] = terminal;
    args[29] = closure;
    const ownerCleanupIndex = cleanup.length;
    const old = await setup(...args);
    await old.c.send({ id: 'raw-hook', prompt: 'work' });
    old.callbacks.onNotification('turn/completed', {
      threadId: old.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
    expect(stateAtEffect).toBe('completed');
    expect(terminal).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    const binding = old.getBinding();
    const path = (old.store as unknown as { db: Database.Database }).db.name;
    // A dead process cannot run its conversation close/finally path.
    cleanup.splice(ownerCleanupIndex, 1);
    old.store.close();
    const store = new CodexConversationStore(path);
    store.recoverAtStartup();
    const restored = new CodexConversation({
      ...old.conversationOptions,
      store,
      storedBinding: binding,
      beforeComplete: undefined,
      verifyBinding: async () => binding,
    });
    cleanup.push(() => {
      restored.close();
      store.close();
      rmSync(dirname(path), { recursive: true, force: true });
    });
    expect(store.commandStatus('app', binding, 'raw-hook')).toBe('completed');
    expect(store.read('app', binding)).toMatchObject({
      recovery: 1,
      lastCompletedTurnId: 'turn-1',
    });
    expect(store.commandLifecycle('app', binding, 'raw-hook')).toMatchObject({
      state: 'completed',
      effectStatus: 'unknown',
    });
    await restored.initialize();
    await expect(restored.send({ id: 'raw-followup', prompt: 'later' })).rejects.toThrow(
      /phase|effect/,
    );
    expect(restored.queue().map(({ status }) => status)).toEqual(['completed', 'queued']);
    expect(old.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
    expect(hook).toHaveBeenCalledOnce();
  },
);

it('observes each native base-read claim once per fence and refreshes after the policy callback', async () => {
  const f = await setup(undefined, undefined, undefined, undefined, async () => binding);
  const policy = codexNativeExecutionPolicy({
    bindingRevision: 'selected-owner',
    mode: 'agent',
    cwd: '/workspace',
    readableRoots: ['/workspace'],
    writableRoots: ['/workspace'],
    deniedRoots: ['/private/auth'],
  });
  f.conversationOptions.nativeExecution = policy;
  let revoke: (() => void) | undefined;
  f.conversationOptions.assertNativeExecutionCurrent = () => {
    revoke?.();
  };
  f.conversationOptions.requestNativeApproval = async () => ({ decision: 'decline' });
  await f.c.send({ id: 'read-command', prompt: 'Read' });
  const call = {
    threadId: f.getProviderThread(),
    turnId: 'turn-1',
    callId: 'base-read',
    tool: 'Read',
    arguments: { file_path: '/workspace/note' },
  };
  const pending = vi.spyOn(f.store, 'pendingNativeHostTool');
  f.conversationOptions.executeTool = async (_name, _args, _signal, invocation) => {
    // Setup captures one freshly validated claim, without another transaction.
    expect.soft(pending).toHaveBeenCalledTimes(1);
    pending.mockClear();
    const scope = invocation.captureNativeBaseReadScope!();
    expect.soft(pending).toHaveBeenCalledTimes(1);
    expect(invocation.assertCurrentSync!()).toBeUndefined();
    pending.mockClear();
    scope.assertCurrentSync();
    expect.soft(pending).toHaveBeenCalledTimes(1);
    const observed = pending.mock.results.at(-1)!.value;
    // A mutable policy callback can revoke the claim. The next fence must read again.
    let revoked = false;
    pending.mockImplementation(() => (revoked ? undefined : observed));
    revoke = () => {
      revoked = true;
    };
    scope.assertCurrentSync();
    expect(() => scope.assertCurrentSync()).toThrow('claim is no longer current');
    revoked = false;
    revoke = undefined;
    return { content: 'read', isError: false };
  };
  await expect(
    f.callbacks.onRequest('item/tool/call', call, new AbortController().signal),
  ).resolves.toMatchObject({ success: true });
});

it.each(['before-claim', 'after-claim'] as const)(
  'rejects a held source context %s without sending a correction',
  async (phase) => {
    const f = await setup();
    await f.c.send({ id: 'a', prompt: 'First' });
    let held = phase === 'before-claim';
    f.conversationOptions.assertQueueCommandCurrent = (id) => {
      expect(id).toBe('a');
      if (held) throw Error('Context held');
    };
    f.conversationOptions.onSteeringUpdate = (_input, status) => {
      if (status === 'steering') held = true;
    };
    const input = { requestId: 'context-correction', targetCommandId: 'a', text: 'Correction' };
    expect(await f.c.steer(input, () => {})).toEqual({ status: 'rejected' });
    expect(f.requests.filter(({ method }) => method === 'turn/steer')).toHaveLength(0);
    const receipt = f.store.steeringReceipt('app', f.getBinding(), input);
    expect(receipt?.status).toBe(phase === 'before-claim' ? undefined : 'rejected');
    if (phase === 'after-claim') {
      // Reading the retained result must remain possible while admission is held.
      f.conversationOptions.assertQueueCommandCurrent = () => {
        throw Error('Do not readmit');
      };
      expect(await f.c.steer(input, () => {})).toEqual({ status: 'rejected' });
    }
  },
);

it.each(['ack', 'sync-failure'] as const)(
  'serializes correction claim and submission but releases the writer before %s',
  async (outcome) => {
    const f = await setup();
    await f.c.send({ id: 'a', prompt: 'First' });
    const eventsPath = join(dirname(f.storePath!), 'steering-events.db');
    const events = new EventStore(eventsPath);
    const writer = new Database(eventsPath, { timeout: 0 });
    const rpc = f.rpc.request.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const input = { requestId: 'serialized-correction', targetCommandId: 'a', text: 'Correction' };
    f.conversationOptions.withQueueMutation = (operation) =>
      events.contextTransitions.withAdmissionLock(operation);
    const claim = f.store.claimSteering.bind(f.store);
    vi.spyOn(f.store, 'claimSteering').mockImplementation((...args) => {
      expect(() => writer.exec('BEGIN IMMEDIATE')).toThrow(/locked/i);
      return claim(...args);
    });
    f.rpc.request.mockImplementation((method, params) => {
      if (method !== 'turn/steer') return rpc(method, params);
      expect(() => writer.exec('BEGIN IMMEDIATE')).toThrow(/locked/i);
      expect(f.store.steeringReceipt('app', f.getBinding(), input)?.status).toBe('claimed');
      if (outcome === 'sync-failure') throw Error('Lost correction ACK');
      return pending.then(() => ({ turnId: params.expectedTurnId }));
    });
    try {
      const steering = f.c.steer(input, () => {});
      await vi.waitFor(() =>
        expect(f.rpc.request.mock.calls.some(([method]) => method === 'turn/steer')).toBe(true),
      );
      writer.exec('BEGIN IMMEDIATE; ROLLBACK');
      release();
      expect(await steering).toEqual({ status: outcome === 'ack' ? 'accepted' : 'uncertain' });
      expect(await f.c.steer(input, () => {})).toEqual({
        status: outcome === 'ack' ? 'accepted' : 'uncertain',
      });
      expect(f.rpc.request.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(
        1,
      );
    } finally {
      release();
      f.conversationOptions.withQueueMutation = undefined;
      writer.close();
      events.close();
    }
  },
);

it.each(['admission', 'submission'] as const)(
  'preserves a correction outcome when %s diagnostics also fail',
  async (phase) => {
    const f = await setup();
    await f.c.send({ id: 'a', prompt: 'First' });
    const diagnostic = vi
      .spyOn(runtimeDiagnostics, 'codexRuntimeErrorTelemetry')
      .mockImplementation(() => {
        throw Error('Diagnostic extraction failed');
      });
    const input = { requestId: 'diagnostic-correction', targetCommandId: 'a', text: 'Correction' };
    const failure = Error('Original failure');
    const rpc = f.rpc.request.getMockImplementation()!;
    if (phase === 'admission')
      f.conversationOptions.assertSteeringCurrent = () => {
        throw failure;
      };
    else
      f.rpc.request.mockImplementation((method, params) => {
        if (method === 'turn/steer') throw failure;
        return rpc(method, params);
      });
    try {
      const expected = { status: phase === 'admission' ? 'rejected' : 'uncertain' };
      expect(await f.c.steer(input, () => {})).toEqual(expected);
      expect(diagnostic).toHaveBeenCalledWith(failure);
      expect(await f.c.steer(input, () => {})).toEqual(expected);
      expect(f.rpc.request.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(
        phase === 'admission' ? 0 : 1,
      );
      expect(f.store.steeringReceipt('app', f.getBinding(), input)?.status).toBe(
        phase === 'admission' ? undefined : 'uncertain',
      );
    } finally {
      diagnostic.mockRestore();
    }
  },
);

it('steers screenshot bytes only to the selected active turn with an immutable receipt', async () => {
  const f = await setup();
  // An image-capable model: unknown fixture ids resolve text-only and drop images.
  await f.c.send({ id: 'a', prompt: 'First', model: 'gpt-5' });
  const rpc = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) =>
    method === 'turn/steer'
      ? (f.requests.push({ method, params }), { turnId: params.expectedTurnId })
      : rpc(method, params),
  );
  const input = {
    requestId: 'image-correction',
    targetCommandId: 'a',
    text: 'Use this screenshot',
    images: [{ data: 'aGk=', mediaType: 'image/png' as const }],
  };
  expect(await f.c.steer(input, () => {})).toEqual({ status: 'accepted' });
  expect(await f.c.steer(input, () => {})).toEqual({ status: 'accepted' });
  expect(f.requests.filter((r) => r.method === 'turn/steer')).toEqual([
    {
      method: 'turn/steer',
      params: {
        threadId: f.getProviderThread(),
        expectedTurnId: 'turn-1',
        input: [
          { type: 'text', text: input.text },
          { type: 'image', url: 'data:image/png;base64,aGk=' },
        ],
      },
    },
  ]);
  await expect(
    f.c.steer({ ...input, images: [{ ...input.images[0], data: 'YQ==' }] }, () => {}),
  ).rejects.toThrow('Correction identity reused');
});

it('steers only the selected active turn, preserving the FIFO and at-most-once receipt', async () => {
  const f = await setup();
  await f.c.send({ id: 'a', prompt: 'First' });
  await f.c.send({ id: 'b', prompt: 'Later' });
  const rpc = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) =>
    method === 'turn/steer'
      ? (f.requests.push({ method, params }), { turnId: 'turn-1' })
      : rpc(method, params),
  );
  expect(f.c.captureInterruptTarget()).toMatchObject({ commandId: 'a' });
  const input = {
    requestId: 'correction',
    targetCommandId: 'a',
    text: 'The current priorities are fine.',
  };
  const authorize = vi.fn();
  expect(await f.c.steer(input, authorize)).toEqual({ status: 'accepted' });
  expect(await f.c.steer(input, authorize)).toEqual({ status: 'accepted' });
  expect(f.requests.filter((r) => r.method === 'turn/steer')).toEqual([
    {
      method: 'turn/steer',
      params: {
        threadId: f.getProviderThread(),
        expectedTurnId: 'turn-1',
        input: [{ type: 'text', text: input.text }],
      },
    },
  ]);
  expect(f.c.queue().map((c) => [c.id, c.status])).toEqual([
    ['a', 'running'],
    ['b', 'queued'],
  ]);
  await expect(f.c.steer({ ...input, text: 'Different correction' }, authorize)).rejects.toThrow();
  expect(
    await f.c.steer({ ...input, requestId: 'stale', targetCommandId: 'b' }, authorize),
  ).toEqual({ status: 'stale_target' });
});
it('never resends a correction after an uncertain provider response or changes its target', async () => {
  const f = await setup();
  await f.c.send({ id: 'a', prompt: 'First' });
  const rpc = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'turn/steer') {
      f.requests.push({ method, params });
      throw new Error('Synthetic lost response');
    }
    return rpc(method, params);
  });
  const input = { requestId: 'lost', targetCommandId: 'a', text: 'Correction' };
  expect(await f.c.steer(input, () => {})).toEqual({ status: 'uncertain' });
  expect(await f.c.steer(input, () => {})).toEqual({ status: 'uncertain' });
  expect(f.requests.filter((r) => r.method === 'turn/steer')).toHaveLength(1);
});
it('does not steer a successor when authorization changes the target during validation', async () => {
  const f = await setup();
  await f.c.send({ id: 'a', prompt: 'First' });
  const input = { requestId: 'stale', targetCommandId: 'a', text: 'Correction' };
  const authorize = () => {
    f.callbacks.onNotification('turn/completed', {
      threadId: f.getProviderThread(),
      turn: { id: 'turn-1', status: 'completed' },
    });
  };
  expect(await f.c.steer(input, authorize)).toEqual({ status: 'stale_target' });
  expect(f.requests.filter((r) => r.method === 'turn/steer')).toHaveLength(0);
});

it('rechecks the operator after publishing correction progress, before any steering RPC', async () => {
  const f = await setup();
  await f.c.send({ id: 'a', prompt: 'First' });
  let revoked = false;
  f.conversationOptions.onSteeringUpdate = (_input, status) => {
    if (status === 'steering') revoked = true;
  };
  expect(
    await f.c.steer(
      { requestId: 'revoked-correction', targetCommandId: 'a', text: 'Correction' },
      () => {
        if (revoked) throw Error('revoked');
      },
    ),
  ).toEqual({ status: 'rejected' });
  expect(f.requests.filter((r) => r.method === 'turn/steer')).toHaveLength(0);
});

it('requires the universal steering owner fence even without a native filesystem policy', async () => {
  const f = await setup();
  await f.c.send({ id: 'a', prompt: 'First' });
  const failure = new SessionRuntimeError('native_policy_changed');
  const diagnostic = vi.spyOn(runtimeDiagnostics, 'codexRuntimeErrorTelemetry');
  f.conversationOptions.assertSteeringCurrent = () => {
    throw failure;
  };
  expect(
    await f.c.steer(
      { requestId: 'work-revoked', targetCommandId: 'a', text: 'Correction' },
      () => {},
    ),
  ).toEqual({ status: 'rejected' });
  expect(diagnostic).toHaveBeenCalledWith(failure);
  expect(f.requests.filter((r) => r.method === 'turn/steer')).toHaveLength(0);
});
it('reserves a correction ID against later ordinary commands too', async () => {
  const f = await setup();
  await f.c.send({ id: 'a', prompt: 'First' });
  const rpc = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) =>
    method === 'turn/steer' ? { turnId: 'turn-1' } : rpc(method, params),
  );
  await f.c.steer({ requestId: 'shared-id', targetCommandId: 'a', text: 'Correction' }, () => {});
  await expect(f.c.send({ id: 'shared-id', prompt: 'Another task' })).rejects.toThrow(
    /correction|steer/i,
  );
});

it.each(['missing', 'revoked'])(
  'rejects %s universal steering authority before a provider effect',
  async (mode) => {
    const f = await setup();
    await f.c.send({ id: 'a', prompt: 'First' });
    if (mode === 'missing') f.conversationOptions.assertSteeringCurrent = undefined;
    else {
      let revoked = false;
      f.conversationOptions.assertSteeringCurrent = () => {
        if (revoked) throw Error('Work allocation revoked');
      };
      f.conversationOptions.onSteeringUpdate = (_input, status) => {
        if (status === 'steering') revoked = true;
      };
    }
    expect(
      await f.c.steer(
        { requestId: 'owner-fence', targetCommandId: 'a', text: 'Correction' },
        () => {},
      ),
    ).toEqual({ status: 'rejected' });
    expect(f.requests.filter((r) => r.method === 'turn/steer')).toHaveLength(0);
  },
);

it('delivers server-prepared reply context through steering without changing the captured turn', async () => {
  const f = await setup();
  await f.c.send({ id: 'a', prompt: 'First' });
  f.conversationOptions.prepareSteeringText = (input) =>
    'Quoted source: Original answer.\nNew reply: ' + input.text;
  const rpc = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) =>
    method === 'turn/steer' ? { turnId: 'turn-1' } : rpc(method, params),
  );
  expect(
    await f.c.steer(
      {
        requestId: 'quoted',
        targetCommandId: 'a',
        text: 'Correct this.',
        replyToMessageId: 'source',
      },
      () => {},
    ),
  ).toEqual({ status: 'accepted' });
  expect(f.rpc.request).toHaveBeenCalledWith('turn/steer', {
    threadId: f.getProviderThread(),
    expectedTurnId: 'turn-1',
    input: [{ type: 'text', text: 'Quoted source: Original answer.\nNew reply: Correct this.' }],
  });
});

/** After a completed turn the queue pump re-verifies the binding when a runtime
 * admission boundary is installed (native Mac execution in production). Hold
 * that verification and fail it, optionally closing the runtime first. */
async function failHeldPostTurnCheck(closeDuringCheck: boolean) {
  const f = await setup();
  await f.c.send({ id: 'completed-turn', prompt: 'Task' });
  f.conversationOptions.beforeRuntimeAdmission = {
    kind: 'prepared-repository-primary',
    admit: vi.fn(async () => {}),
  };
  let held!: () => void;
  const holding = new Promise<void>((resolve) => {
    held = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.conversationOptions.verifyBinding = async () => {
    held();
    await released;
    // What a retired owner lease reports once the runtime is closed.
    throw Error('Owned local Codex chat unavailable');
  };
  f.callbacks.onNotification('turn/completed', {
    threadId: 'provider-thread',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await holding;
  if (closeDuringCheck) f.c.close();
  release();
  await vi.waitFor(() =>
    expect(f.store.commands('app', f.getBinding())).toMatchObject([
      { id: 'completed-turn', status: 'completed' },
    ]),
  );
  // Let the rejected check reach the pump's handler.
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  return f;
}

it('does not report a post-turn queue check that its own close interrupts', async () => {
  const f = await failHeldPostTurnCheck(true);
  expect(f.onError).not.toHaveBeenCalled();
});

it('still reports a post-turn queue check failure when the runtime was not closed', async () => {
  const f = await failHeldPostTurnCheck(false);
  expect(f.onError).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'Owned local Codex chat unavailable' }),
  );
});
