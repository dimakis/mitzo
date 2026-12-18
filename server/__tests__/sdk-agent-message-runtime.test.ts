import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { EventStore } from '../event-store.js';
import { SessionRegistry } from '@mitzo/harness';
import { agentMessagePrompt } from '@mitzo/protocol';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { SdkAgentMessageRuntime } from '../sdk-agent-message-runtime.js';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from '../async-queue.js';
import {
  createOrdinaryLocalVertexSdkQuery,
  SdkHookLifetime,
} from '../ordinary-local-vertex-sdk-query.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runQueryLoop } from '../query-loop.js';
import { OrdinaryLocalVertexCommandOwner } from '../ordinary-local-vertex-command-owner.js';
import * as nativeHistory from '../ordinary-local-vertex-native-history.js';
import express from 'express';
import request from 'supertest';
import { createCodexQueueRouter } from '../codex-queue-routes.js';
import { lateSteerHold } from '../sdk-late-steer-hold.js';
import { AgentCommunicationError } from '../agent-message-runtime.js';
import { SessionPromptStore } from '../session-prompt-store.js';
import { sessionPromptText } from '../session-prompt-dispatch.js';
import {
  agentMessageOutcomeRequestId,
  createAgentMessageOutcomeNotices,
  type AgentMessageOutcomeNoticeDeps,
} from '../agent-message-outcome-notice.js';
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
// Settlement failures must stay observable, so capture the warning rather than
// letting it reach the root logger.
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }),
}));

const cleanup: Array<() => void> = [];
const defaultEchoTimeout = lateSteerHold.echoTimeoutMs;
beforeEach(() => {
  // A result with an un-echoed steer is held for the CLI's follow-up turn.
  // Keep that bound short so tests of the no-follow-up path stay fast.
  lateSteerHold.echoTimeoutMs = 50;
});
afterEach(() => {
  lateSteerHold.echoTimeoutMs = defaultEchoTimeout;
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture(prepareWorker?: (events: EventStore) => void) {
  const root = mkdtempSync(join(tmpdir(), 'sdk-peer-receipt-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'events.db');
  let events = new EventStore(path);
  cleanup.push(() => events.close());
  events.upsertSession({ sessionId: 'sender' });
  if (prepareWorker) prepareWorker(events);
  else events.upsertSession({ sessionId: 'worker' });
  const registry = new SessionRegistry();
  cleanup.push(() => registry.dispose());
  const identity = {};
  registry.register('operator:worker', {
    sessionId: 'worker',
    transport: { send() {}, isOpen: () => true },
    abortController: new AbortController(),
    mode: 'agent',
    sessionAllowList: new Set(),
    ordinaryRuntimeOwner: {
      location: 'local',
      authSessionId: 'operator',
      identity,
      initialCommandId: 'original',
      admit: vi.fn(),
      retryInitial: vi.fn(),
      close() {},
    },
  });
  const session = registry.get('operator:worker')!;
  const message = events.agentCommunication.reserve(
    'sender',
    'operator',
    { turnId: 'sender-turn', callId: 'sender-call' },
    {
      requestId: randomUUID(),
      recipientConversationId: 'worker',
      text: 'Keep your existing task; account for this correction.',
    },
  );
  events.agentCommunication.claim(message.messageId);
  let active: string | undefined = 'original';
  let paused = false;
  const push = vi.fn<(input: SDKUserMessage) => void>();
  const assertCurrent = vi.fn();
  const enqueue = vi.fn<ConstructorParameters<typeof SdkAgentMessageRuntime>[0]['enqueue']>(
    async () => {},
  );
  const create = (activeCommandId = () => active) =>
    new SdkAgentMessageRuntime({
      events,
      session,
      identity,
      operatorAuthSessionId: 'operator',
      assertCurrent,
      activeCommandId,
      stopped: () => paused,
      push,
      enqueue,
    });
  return {
    get events() {
      return events;
    },
    reopen: () => {
      // A restart is a process boundary: the previous process's controller and
      // every abort listener bound to it die with it. Handing the registered
      // session a fresh controller keeps teardown from aborting a runtime that
      // has already outlived the store it was created with.
      session.abortController = new AbortController();
      events.close();
      events = new EventStore(path);
    },
    session,
    registry,
    message,
    push,
    assertCurrent,
    enqueue,
    create,
    setActive: (id: string | undefined) => {
      active = id;
    },
    stop: () => {
      paused = true;
    },
  };
}

const originalInputId = '00000000-0000-4000-8000-000000000001';
const successorInputId = '00000000-0000-4000-8000-000000000002';

it('retains idle admission authority until real SDK stdin and refuses lost live guards after reopen', async () => {
  const f = fixture();
  f.setActive(undefined);
  const runtime = f.create();
  let allowed = true;
  const current = () => {
    if (!allowed) throw Error('Peer grant revoked');
  };
  await runtime.enqueue(f.message, current, new AbortController().signal, {
    id: 'operator',
    expiresAt: Date.now() + 60000,
  });
  const ordinaryInput = {
    type: 'user' as const,
    parent_tool_use_id: null,
    mitzoMessageId: f.message.commandId,
    message: { role: 'user' as const, content: agentMessagePrompt(f.message) },
  };
  allowed = false;
  expect(() => runtime.beforeInput(ordinaryInput)).toThrow();
  expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
    status: 'failed',
    reason: 'before_provider_submission',
  });
  f.reopen();
  expect(() => f.create().beforeInput(ordinaryInput)).toThrow();
});

it('requires exact submitted idle input acknowledgement and rejects replay after SQLite reopen', async () => {
  const f = fixture();
  f.setActive(undefined);
  const runtime = f.create();
  await runtime.enqueue(f.message, () => {}, new AbortController().signal, {
    id: 'operator',
    expiresAt: Date.now() + 60000,
  });
  f.setActive(f.message.commandId);
  const input: SDKUserMessage & { mitzoMessageId: string } = {
    type: 'user',
    parent_tool_use_id: null,
    mitzoMessageId: f.message.commandId,
    message: { role: 'user', content: `Context\n${agentMessagePrompt(f.message)}` },
  };
  expect(runtime.beforeInput(input)).toBe(true);
  const ack = { type: 'user', uuid: input.uuid, message: input.message };
  expect(runtime.observe({ ...ack, uuid: randomUUID() })).toBe(true);
  expect(runtime.observe({ ...ack, message: { content: 'Wrong text' } })).toBe(true);
  expect(f.events.agentCommunication.read('sender', f.message.messageId).status).not.toBe(
    'delivered',
  );
  expect(runtime.observe(ack)).toBe(false);
  expect(f.events.agentCommunication.read('sender', f.message.messageId).status).toBe('delivered');
  expect(runtime.observe(ack)).toBe(true);
  const correction = f.events.agentCommunication.reserve(
    'sender',
    'operator',
    { turnId: 'second-turn', callId: 'second-call' },
    {
      requestId: randomUUID(),
      recipientConversationId: 'worker',
      text: 'Correct the now active peer command.',
    },
  );
  f.events.agentCommunication.claim(correction.messageId);
  await runtime.steer(correction, () => {}, new AbortController().signal);
  const correctionInput = f.push.mock.calls.at(-1)![0];
  expect(runtime.beforeInput(correctionInput)).toBe(true);
  expect(
    runtime.observe({ type: 'user', uuid: correctionInput.uuid, message: correctionInput.message }),
  ).toBe(true);
  expect(f.events.agentCommunication.read('sender', correction.messageId).status).toBe('delivered');
  f.reopen();
  expect(f.create().observe(ack)).toBe(true);
});

async function composedFixture(personal = false) {
  const binding = {
    version: 2 as const,
    account: {
      accountId: 'vertex',
      provider: personal ? ('anthropic-claude' as const) : ('anthropic-vertex' as const),
      profileRevision: 'exact-profile',
    },
    harness: { implementation: 'claude-sdk' as const },
    execution: { location: 'local' as const, targetId: 'mac', targetRevision: 'exact-target' },
  };
  const meta = {
    sessionId: 'worker',
    repositoryWorkspaceId: 'workspace',
    cwd: '/fixture',
    accountBinding: { ...binding.account, accountLabel: 'Vertex', model: 'offline' },
  };
  const command = (id: string) => ({
    clientMsgId: id,
    requestFingerprint: `exact-${id}`,
    payload: { text: id },
    selection: {
      version: 1 as const,
      agent: { profileId: 'published', revision: 1 },
      context: { source: 'none' as const, revision: null },
      permission: { mode: 'ask' as const, revision: 0 },
      model: 'offline',
      thinking: null,
    },
  });
  const f = fixture((store) =>
    store.admitOrdinaryLocalVertexCommand(meta, binding, command('original')),
  );
  const events = new AsyncQueue<Record<string, unknown>>();
  const accountInfo = vi.fn(async () => ({
    email: 'fixture@example.com',
    subscriptionType: 'Claude Pro',
    apiProvider: 'firstParty',
    apiKeySource: 'none',
  }));
  let stdin!: AsyncIterable<SDKUserMessage>;
  vi.mocked(query).mockImplementation((request) => {
    stdin = request.prompt as typeof stdin;
    return {
      close: () => events.close(),
      accountInfo,
      [Symbol.asyncIterator]: () => events[Symbol.asyncIterator](),
    } as never;
  });
  let state!: { completing: boolean };
  const controller = f.session.abortController;
  cleanup.push(() => controller.abort());
  const sdk = createOrdinaryLocalVertexSdkQuery<
    AsyncIterable<Record<string, unknown>> & { close(): void }
  >({
    options: personal
      ? {
          env: {
            MITZO_CLAUDE_EXPECTED_EMAIL: 'fixture@example.com',
            MITZO_CLAUDE_EXPECTED_PLAN: 'pro',
          },
        }
      : {},
    input: new AsyncQueue<SDKUserMessage>(),
    lifetime: new SdkHookLifetime(),
    sdkSessionId: 'worker',
    cwd: '/fixture',
    controller,
    authorize: async () => f.assertCurrent(),
    authorizeSync: () => f.assertCurrent(),
    adapt: (q) => q as never,
    settings: () => ({}),
    inputChanged: () => {},
    onUnsent: (_message, error) => {
      throw error;
    },
    peerMessages: () => runtime,
    mcpServers: (current) => {
      state = current;
      return {};
    },
  });
  const abort = vi.fn(() => controller.abort());
  const push = vi.fn((id: string) => {
    sdk.push({
      type: 'user',
      uuid: id === 'original' ? originalInputId : successorInputId,
      parent_tool_use_id: null,
      message: { role: 'user', content: id },
    });
  });
  const commands = new OrdinaryLocalVertexCommandOwner({
    store: f.events,
    sessionId: 'worker',
    assertCurrent: f.assertCurrent,
    query: {
      setModel: async () => {},
      setMaxThinkingTokens: async () => {},
      push,
      abort,
    },
    settings: () => ({ model: 'offline', thinkingTokens: null }),
  });
  const runtime = f.create(() => commands.peerTurnTarget());
  f.push.mockImplementation((input) => sdk.push(input));
  await commands.enqueue('original');
  f.events.admitOrdinaryLocalVertexContinuation(meta, binding, command('successor'));
  await commands.enqueue('successor');
  const inputs = stdin[Symbol.asyncIterator]();
  expect((await inputs.next()).value?.uuid).toBe(originalInputId);
  const observedInputs = vi.fn((id: string) => commands.inputObserved(id));
  const afterAssistant = vi.fn();
  async function* observedQuery() {
    for await (const event of sdk.query) {
      yield event;
      if (event.type === 'assistant') afterAssistant();
    }
  }
  const resultIds: Array<string | undefined> = [];
  const settlements: Array<Promise<string>> = [];
  const loop = runQueryLoop(
    observedQuery(),
    'operator:worker',
    f.registry,
    controller,
    undefined,
    undefined,
    {
      onUserInput: (_clientId, id) => observedInputs(id),
      onResult: (_clientId, result, id) => {
        resultIds.push(id);
        settlements.push(
          commands.resultObserved(id, result.is_error === true).then(
            () => 'completed',
            () => 'refused',
          ),
        );
      },
    },
  );
  events.push({
    type: 'user',
    session_id: 'worker',
    uuid: originalInputId,
    message: { role: 'user', content: 'Original task' },
  });
  events.push({
    type: 'stream_event',
    session_id: 'worker',
    event: { type: 'message_start', message: { id: 'original-assistant' } },
  });
  await vi.waitFor(() => expect(commands.peerTurnTarget()).toBe('original'));
  return {
    ...f,
    runtime,
    commands,
    sdk,
    inputs,
    stream: events,
    observedInputs,
    afterAssistant,
    resultIds,
    settlements,
    ordinaryPush: push,
    abort,
    state: () => state,
    accountInfo,
    finish: async () => {
      sdk.query.close();
      await loop;
    },
  };
}

it.each([
  ['unsubmitted', 'rejected', 409],
  ['submitted', 'unconfirmed', 409],
  ['acknowledged', 'accepted', 200],
] as const)(
  'reports a %s personal Claude correction through HTTP and the real SDK consumer',
  async (stage, status, code) => {
    const f = await composedFixture(true);
    const input = {
      requestId: randomUUID(),
      targetCommandId: 'original',
      text: 'Correct the order.',
    };
    const app = express();
    app.use(express.json());
    app.use(
      createCodexQueueRouter({
        authorizeMutation: () => f.assertCurrent(),
        binding: () => f.events.getSession('worker')!.accountBinding!,
        overview: () => ({ queued: [], cancelledIds: [], hasMore: false }),
        cancel: () => 'not_found',
        retry: async () => 'not_found',
        reattach: async () => 'unavailable',
        steer: async (_id, _binding, correction) =>
          f.runtime.steerUser(correction, f.assertCurrent),
      }),
    );
    const response = request(app)
      .post('/worker/codex-queue/steer')
      .send(input)
      .then((value) => value);
    await vi.waitFor(() => expect(f.push).toHaveBeenCalledOnce());
    const queued = f.push.mock.calls[0][0];
    if (stage !== 'unsubmitted') {
      expect((await f.inputs.next()).value).toBe(queued);
      if (stage === 'acknowledged')
        f.stream.push({
          type: 'user',
          session_id: 'worker',
          uuid: queued.uuid,
          message: queued.message,
        });
    }
    f.stream.push({
      type: 'result',
      session_id: 'worker',
      uuid: 'original-result',
      is_error: false,
    });
    const res = await response;
    expect(res.status).toBe(code);
    expect(res.body).toEqual({ requestId: input.requestId, status });
    await vi.waitFor(() => expect(f.resultIds).toEqual([originalInputId]));
    expect(await f.settlements[0]).toBe('completed');
    expect(f.observedInputs.mock.calls).toEqual([[originalInputId]]);
    expect(f.ordinaryPush.mock.calls.map(([id]) => id)).toEqual(['original', 'successor']);
    expect(f.accountInfo).toHaveBeenCalledTimes(stage === 'unsubmitted' ? 1 : 2);
    const retry = await request(app).post('/worker/codex-queue/steer').send(input);
    expect(retry.body).toEqual(res.body);
    expect(f.push).toHaveBeenCalledOnce();
    expect(f.abort).not.toHaveBeenCalled();
    await f.finish();
  },
);

it('consumes a user correction ACK before the ordinary owner and releases its successor only on the original result', async () => {
  const f = await composedFixture();
  const correction = {
    requestId: randomUUID(),
    targetCommandId: 'original',
    text: 'Preserve the current task and correct its order.',
  };
  expect(await f.runtime.steerUser(correction, f.assertCurrent)).toEqual({ status: 'uncertain' });
  const input = (await f.inputs.next()).value!;
  expect(input).toMatchObject({ priority: 'next', message: { content: correction.text } });
  f.stream.push({ type: 'user', session_id: 'worker', uuid: input.uuid, message: input.message });
  f.stream.push({
    type: 'assistant',
    session_id: 'worker',
    message: { id: 'original-assistant', content: [] },
  });
  await vi.waitFor(() => expect(f.afterAssistant).toHaveBeenCalledOnce());
  expect(await f.runtime.steerUser(correction, f.assertCurrent)).toEqual({ status: 'accepted' });
  expect(f.observedInputs.mock.calls).toEqual([[originalInputId]]);
  expect(f.commands.activeCommandId()).toBe('original');
  expect(f.ordinaryPush.mock.calls.map(([id]) => id)).toEqual(['original']);
  expect(f.resultIds).toEqual([]);
  expect(f.state().completing).toBe(false);
  f.stream.push({ type: 'result', session_id: 'worker', uuid: 'original-result', is_error: false });
  await vi.waitFor(() => expect(f.resultIds).toEqual([originalInputId]));
  expect(await f.settlements[0]).toBe('completed');
  expect(f.ordinaryPush.mock.calls.map(([id]) => id)).toEqual(['original', 'successor']);
  expect(f.abort).not.toHaveBeenCalled();
  await f.finish();
});

it('runs a late correction as a follow-up turn of the same command when the CLI echoes it after the result', async () => {
  const f = await composedFixture();
  lateSteerHold.echoTimeoutMs = 10_000;
  const correction = {
    requestId: randomUUID(),
    targetCommandId: 'original',
    text: 'Also mention the follow-up in your reply.',
  };
  await f.runtime.steerUser(correction, f.assertCurrent);
  const input = (await f.inputs.next()).value!;
  // The final model request was already in flight: the CLI ends that turn first.
  f.stream.push({ type: 'result', session_id: 'worker', uuid: 'first-result', is_error: false });
  f.stream.push({ type: 'system', subtype: 'init', session_id: 'worker' });
  f.stream.push({ type: 'user', session_id: 'worker', uuid: input.uuid, message: input.message });
  f.stream.push({
    type: 'assistant',
    session_id: 'worker',
    message: { id: 'follow-up-assistant', content: [] },
  });
  await vi.waitFor(() => expect(f.afterAssistant).toHaveBeenCalledOnce());
  expect(await f.runtime.steerUser(correction, f.assertCurrent)).toEqual({ status: 'accepted' });
  // The held result never completed the command, so its tools stayed live.
  expect(f.resultIds).toEqual([]);
  expect(f.state().completing).toBe(false);
  expect(f.commands.activeCommandId()).toBe('original');
  f.stream.push({ type: 'result', session_id: 'worker', uuid: 'final-result', is_error: false });
  await vi.waitFor(() => expect(f.resultIds).toEqual([originalInputId]));
  expect(await f.settlements[0]).toBe('completed');
  expect(f.observedInputs.mock.calls).toEqual([[originalInputId]]);
  expect(f.ordinaryPush.mock.calls.map(([id]) => id)).toEqual(['original', 'successor']);
  expect(f.abort).not.toHaveBeenCalled();
  await f.finish();
});

it('keeps an unconfirmed user correction unconfirmed when a successor SDK query replays its ACK', async () => {
  const f = await composedFixture();
  const correction = {
    requestId: randomUUID(),
    targetCommandId: 'original',
    text: 'Keep this correction on the original query.',
  };
  await f.runtime.steerUser(correction, f.assertCurrent);
  const input = (await f.inputs.next()).value!;
  f.stream.push({ type: 'result', session_id: 'worker', uuid: 'original-result', is_error: false });
  await vi.waitFor(() => expect(f.resultIds).toEqual([originalInputId]));
  expect(await f.settlements[0]).toBe('completed');
  const nextEvents = new AsyncQueue<Record<string, unknown>>();
  vi.mocked(query).mockImplementationOnce(
    () =>
      ({
        close: () => nextEvents.close(),
        [Symbol.asyncIterator]: () => nextEvents[Symbol.asyncIterator](),
      }) as never,
  );
  const selection = f.events.getOrdinaryLocalVertexCommandAdmission('successor')!.selection;
  await f.sdk.apply(selection);
  const history = vi
    .spyOn(nativeHistory, 'assertOrdinaryLocalVertexHistory')
    .mockResolvedValueOnce();
  try {
    await f.sdk.apply(selection);
  } finally {
    history.mockRestore();
  }
  nextEvents.push({ type: 'user', session_id: 'worker', uuid: input.uuid, message: input.message });
  nextEvents.push({
    type: 'assistant',
    session_id: 'worker',
    message: { id: 'successor-assistant', content: [] },
  });
  await vi.waitFor(() => expect(f.afterAssistant).toHaveBeenCalledOnce());
  expect(await f.runtime.steerUser(correction, f.assertCurrent)).toEqual({
    status: 'unconfirmed',
  });
  expect(f.observedInputs.mock.calls).toEqual([[originalInputId]]);
  await f.finish();
});

it.each(['exact', 'wrong-text', 'foreign-uuid'] as const)(
  'keeps the active ordinary command and successor fenced through a %s peer ACK and the original result',
  async (ack) => {
    const f = await composedFixture();
    await f.runtime.steer(f.message, () => {}, f.session.abortController.signal);
    const input = (await f.inputs.next()).value!;
    f.stream.push({
      type: 'user',
      session_id: 'worker',
      uuid: ack === 'foreign-uuid' ? 'stale-foreign-input' : input.uuid,
      message: ack === 'wrong-text' ? { role: 'user', content: 'Wrong input' } : input.message,
    });
    // This event follows the ACK in the real wrapper/consumer, providing a
    // deterministic barrier without relying on a timer to prove no completion.
    f.stream.push({
      type: 'assistant',
      session_id: 'worker',
      message: { id: 'original-assistant', content: [] },
    });
    await vi.waitFor(() => expect(f.afterAssistant).toHaveBeenCalledOnce());
    expect(f.observedInputs.mock.calls).toEqual([[originalInputId]]);
    expect(f.commands.activeCommandId()).toBe('original');
    expect(f.events.getSession('worker')?.executionPhase).toBe('RUNNING');
    expect(f.ordinaryPush.mock.calls.map(([id]) => id)).toEqual(['original']);
    expect(f.resultIds).toEqual([]);
    expect(f.state().completing).toBe(false);
    // A mismatched echo makes delivery unknown. A foreign echo is not this
    // message's ACK: the claimed admission is still awaiting its provider ACK.
    expect(f.events.agentCommunication.read('sender', f.message.messageId).status).toBe(
      ack === 'exact' ? 'delivered' : ack === 'wrong-text' ? 'uncertain' : 'pending',
    );
    if (ack !== 'exact') {
      expect(await f.runtime.steer(f.message, () => {}, f.session.abortController.signal)).toBe(
        'uncertain',
      );
      expect(f.push).toHaveBeenCalledOnce();
    }
    f.stream.push({
      type: 'result',
      session_id: 'worker',
      uuid: 'original-result',
      is_error: false,
    });
    await vi.waitFor(() => expect(f.resultIds).toHaveLength(1));
    expect(f.resultIds).toEqual([ack === 'foreign-uuid' ? undefined : originalInputId]);
    expect(await f.settlements[0]).toBe(ack === 'foreign-uuid' ? 'refused' : 'completed');
    expect(f.state().completing).toBe(true);
    expect(f.ordinaryPush.mock.calls.map(([id]) => id)).toEqual(
      ack === 'foreign-uuid' ? ['original'] : ['original', 'successor'],
    );
    expect(f.abort).toHaveBeenCalledTimes(ack === 'foreign-uuid' ? 1 : 0);
    await f.finish();
  },
);

it('drops a revoked peer correction at real stdin yield while the original result alone releases its successor', async () => {
  const f = await composedFixture();
  let allowed = true;
  const current = () => {
    if (!allowed) throw Error('Messaging grant revoked');
  };
  await f.runtime.steer(f.message, current, f.session.abortController.signal);
  allowed = false;
  const nextInput = f.inputs.next();
  await vi.waitFor(() =>
    expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
      status: 'failed',
      reason: 'before_provider_submission',
    }),
  );
  expect(f.commands.activeCommandId()).toBe('original');
  expect(f.state().completing).toBe(false);
  expect(f.observedInputs.mock.calls).toEqual([[originalInputId]]);
  expect(f.ordinaryPush.mock.calls.map(([id]) => id)).toEqual(['original']);
  expect(f.resultIds).toEqual([]);
  await expect(
    f.runtime.steer(f.message, current, f.session.abortController.signal),
  ).rejects.toThrow('Messaging grant revoked');
  expect(f.push).toHaveBeenCalledOnce();
  f.stream.push({ type: 'result', session_id: 'worker', uuid: 'original-result', is_error: false });
  await vi.waitFor(() => expect(f.resultIds).toEqual([originalInputId]));
  expect(await f.settlements[0]).toBe('completed');
  expect((await nextInput).value?.uuid).toBe(successorInputId);
  expect(f.abort).not.toHaveBeenCalled();
  await f.finish();
});

it('keeps the original command unsettled and never replays it when recipient authority is revoked before its result', async () => {
  const f = await composedFixture();
  await f.runtime.steer(f.message, () => {}, f.session.abortController.signal);
  const input = (await f.inputs.next()).value!;
  f.stream.push({
    type: 'user',
    session_id: 'worker',
    uuid: input.uuid,
    message: input.message,
  });
  await vi.waitFor(() =>
    expect(f.events.agentCommunication.read('sender', f.message.messageId).status).toBe(
      'delivered',
    ),
  );
  f.assertCurrent.mockImplementation(() => {
    throw Error('Original recipient authority revoked');
  });
  f.stream.push({ type: 'result', session_id: 'worker', uuid: 'original-result', is_error: false });
  await f.finish();
  expect(f.resultIds).toEqual([]);
  expect(f.commands.activeCommandId()).toBe('original');
  expect(f.events.getSession('worker')?.executionPhase).toBe('RUNNING');
  await expect(f.commands.enqueue('original')).rejects.toThrow(
    'Original recipient authority revoked',
  );
  expect(f.ordinaryPush.mock.calls.map(([id]) => id)).toEqual(['original']);
  expect(f.push).toHaveBeenCalledOnce();
  expect(f.abort).toHaveBeenCalledOnce();
});
it('uses priority-next stdin input (now would abort the running turn), and accepts only its exact replay ACK without consuming the original command input or result', async () => {
  const f = fixture();
  const runtime = f.create();
  // Held by the live query's input stream: queued until its exact replay ACK.
  expect(await runtime.steer(f.message, () => {}, new AbortController().signal)).toBe('queued');
  const input = f.push.mock.calls[0][0];
  expect(input).toMatchObject({
    uuid: f.message.messageId,
    priority: 'next',
    message: { content: agentMessagePrompt(f.message) },
  });
  expect(runtime.beforeInput(input)).toBe(true);
  expect(
    runtime.observe({
      type: 'user',
      uuid: 'original-input',
      message: { content: 'Original task' },
    }),
  ).toBe(false);
  expect(runtime.observe({ type: 'user', uuid: f.message.messageId, message: input.message })).toBe(
    true,
  );
  expect(f.events.agentCommunication.read('sender', f.message.messageId).status).toBe('delivered');
  expect(runtime.observe({ type: 'result', uuid: 'original-result' })).toBe(false);
  expect(f.push).toHaveBeenCalledTimes(1);
});
it('refuses a peer input bound to a completing or retired SDK query even while its ordinary command is still active', async () => {
  const f = fixture();
  const runtime = f.create();
  await runtime.steer(f.message, () => {}, new AbortController().signal);
  expect(runtime.beforeInput(f.push.mock.calls[0][0], false)).toBe(false);
  expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
    status: 'failed',
    reason: 'before_provider_submission',
  });
});

it.each(['revoked', 'expired', 'stopped', 'successor'] as const)(
  'refuses %s authority/target at stdin yield and retains positive evidence of no submission',
  async (reason) => {
    const f = fixture();
    const runtime = f.create();
    let allowed = true;
    const current = () => {
      if (!allowed) throw Error(reason);
    };
    await runtime.steer(f.message, current, new AbortController().signal);
    if (reason === 'stopped') f.stop();
    else if (reason === 'successor') f.setActive('successor');
    else allowed = false;
    expect(runtime.beforeInput(f.push.mock.calls[0][0])).toBe(false);
    expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
      status: 'failed',
      reason: 'before_provider_submission',
    });
  },
);

it('leaves a lost ACK uncertain and reconciles the exact retained replay after restart without resending', async () => {
  const f = fixture();
  const runtime = f.create();
  expect(await runtime.steer(f.message, () => {}, new AbortController().signal)).toBe('queued');
  // As the AgentCommunication admission owner records it.
  f.events.agentCommunication.settleAdmission(f.message.messageId, 'queued');
  const input = f.push.mock.calls[0][0];
  runtime.beforeInput(input);
  expect(f.events.agentCommunication.read('sender', f.message.messageId).status).toBe('queued');
  f.reopen();
  // The process that held the steer is gone without its ACK: unknown, not queued.
  expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
    status: 'uncertain',
    reason: 'admission_uncertain',
  });
  const restarted = f.create();
  expect(
    restarted.observe({ type: 'user', uuid: f.message.messageId, message: input.message }),
  ).toBe(true);
  expect(f.events.agentCommunication.read('sender', f.message.messageId).status).toBe('delivered');
  expect(f.push).toHaveBeenCalledTimes(1);
});

it('reports a peer receipt it cannot settle on abort instead of leaving it looking queued', async () => {
  const f = fixture();
  const runtime = f.create();
  expect(await runtime.steer(f.message, () => {}, new AbortController().signal)).toBe('queued');
  f.events.agentCommunication.settleAdmission(f.message.messageId, 'queued');
  // Shutdown can abort a session after its durable store is already closed.
  // This steer never reached stdin, so its refusal is logged with its cause,
  // and the failed settlement is still visible.
  const controller = f.session.abortController;
  f.reopen();
  warn.mockClear();
  controller.abort();
  expect(warn).toHaveBeenCalledWith(
    'SDK peer input refused before submission',
    expect.objectContaining({
      code: 'before_provider_submission',
      cause: 'query_ended',
      stage: 'session_abort',
      messageId: f.message.messageId,
    }),
  );
  expect(warn).toHaveBeenCalledWith(
    'SDK peer refusal receipt not settled',
    expect.objectContaining({
      code: 'peer_receipt_settlement_failed',
      stage: 'session_abort',
      messageId: f.message.messageId,
      causeType: 'TypeError',
    }),
  );
  // The receipt never appears to have succeeded: restart recovery leaves it
  // unknown rather than delivered or queued.
  expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
    status: 'uncertain',
    reason: 'admission_uncertain',
  });
});

it('passes peer replay through the SDK adapter and real query consumer without changing original result correlation', async () => {
  const f = fixture();
  let stdin!: AsyncIterable<SDKUserMessage>;
  const events = new AsyncQueue<Record<string, unknown>>();
  vi.mocked(query).mockImplementation((request) => {
    stdin = request.prompt as typeof stdin;
    return {
      close: vi.fn(),
      [Symbol.asyncIterator]: () => events[Symbol.asyncIterator](),
    } as never;
  });
  const controller = new AbortController();
  cleanup.push(() => controller.abort());
  const runtime = f.create();
  const owner = createOrdinaryLocalVertexSdkQuery<AsyncIterable<Record<string, unknown>>>({
    options: {},
    input: new AsyncQueue<SDKUserMessage>(),
    lifetime: new SdkHookLifetime(),
    sdkSessionId: 'worker',
    cwd: '/task',
    controller,
    authorize: async () => {},
    authorizeSync: () => {},
    adapt: (q) => q as never,
    settings: () => ({}),
    inputChanged: () => {},
    onUnsent: (_message, error) => {
      throw error;
    },
    peerMessages: () => runtime,
  });
  f.push.mockImplementation((message) => owner.push(message));
  await runtime.steer(f.message, () => {}, controller.signal);
  const input = (await stdin[Symbol.asyncIterator]().next()).value!;
  const original = {
    type: 'user',
    session_id: 'worker',
    uuid: 'original-input',
    message: { content: 'Original task' },
  };
  events.push(original);
  events.push({
    type: 'stream_event',
    event: { type: 'message_start', message: { id: 'original-turn' } },
  });
  events.push({
    type: 'user',
    session_id: 'worker',
    uuid: input.uuid,
    message: input.message,
  });
  events.push({ type: 'result', session_id: 'worker', is_error: false });
  const onUserInput = vi.fn();
  const onResult = vi.fn();
  // Stop consuming after the result: the live SDK owner deliberately remains
  // open for a later ordinary command and must not be closed to complete this one.
  const currentTurn = async function* () {
    for await (const event of owner.query) {
      yield event;
      if (event.type === 'result') return;
    }
  };
  await runQueryLoop(
    currentTurn(),
    'operator:worker',
    f.registry,
    controller,
    undefined,
    undefined,
    {
      onUserInput,
      onResult,
    },
  );
  expect(onUserInput).toHaveBeenCalledExactlyOnceWith('operator:worker', 'original-input');
  expect(onResult).toHaveBeenCalledExactlyOnceWith(
    'operator:worker',
    expect.objectContaining({ is_error: false }),
    'original-input',
    { toolsStarted: false },
  );
  expect(f.events.agentCommunication.read('sender', f.message.messageId).status).toBe('delivered');
  expect(f.push).toHaveBeenCalledOnce();
});

it('retains uncertainty for a mismatched ACK instead of contaminating original command correlation', async () => {
  const f = fixture();
  const runtime = f.create();
  await runtime.steer(f.message, () => {}, new AbortController().signal);
  runtime.beforeInput(f.push.mock.calls[0][0]);
  expect(
    runtime.observe({
      type: 'user',
      uuid: f.message.messageId,
      message: { content: 'Different input' },
    }),
  ).toBe(true);
  expect(f.events.agentCommunication.read('sender', f.message.messageId).status).toBe('uncertain');
});

it.each([false, true])(
  'preserves SDK tool output through an idle peer command and the real query consumer (error=%s)',
  async (isError) => {
    const f = fixture();
    f.setActive(undefined);
    const runtime = f.create();
    const stream = new AsyncQueue<Record<string, unknown>>();
    let stdin!: AsyncIterable<SDKUserMessage>;
    vi.mocked(query).mockImplementation((request) => {
      stdin = request.prompt as typeof stdin;
      return {
        close: () => stream.close(),
        [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
      } as never;
    });
    const controller = f.session.abortController;
    cleanup.push(() => controller.abort());
    const sdk = createOrdinaryLocalVertexSdkQuery<AsyncIterable<Record<string, unknown>>>({
      options: {},
      input: new AsyncQueue<SDKUserMessage>(),
      lifetime: new SdkHookLifetime(),
      sdkSessionId: 'worker',
      cwd: '/task',
      controller,
      authorize: async () => {},
      authorizeSync: () => {},
      adapt: (q) => q as never,
      settings: () => ({}),
      inputChanged: () => {},
      onUnsent: (_message, error) => {
        throw error;
      },
      peerMessages: () => runtime,
    });
    f.enqueue.mockImplementation(async () => {
      sdk.push({
        type: 'user',
        parent_tool_use_id: null,
        mitzoMessageId: f.message.commandId,
        message: { role: 'user', content: agentMessagePrompt(f.message) },
      } as SDKUserMessage);
    });
    await runtime.enqueue(f.message, () => {}, controller.signal, {
      id: 'operator',
      expiresAt: Date.now() + 60000,
    });
    f.setActive(f.message.commandId);
    const input = (await stdin[Symbol.asyncIterator]().next()).value!;
    const send = vi.fn();
    f.session.transport.send = send;
    stream.push({ type: 'user', session_id: 'worker', uuid: input.uuid, message: input.message });
    stream.push({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'peer-turn' } },
    });
    stream.push({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'peer-tool', name: 'Read' },
      },
    });
    stream.push({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
    stream.push({
      type: 'user',
      session_id: 'worker',
      parent_tool_use_id: null,
      uuid: randomUUID(),
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'peer-tool',
            content: 'Retained tool output',
            is_error: isError,
          },
        ],
      },
    });
    stream.push({ type: 'result', session_id: 'worker', is_error: false });
    async function* currentTurn() {
      for await (const event of sdk.query) {
        yield event;
        if (event.type === 'result') return;
      }
    }
    const onUserInput = vi.fn(),
      onResult = vi.fn();
    await runQueryLoop(
      currentTurn(),
      'operator:worker',
      f.registry,
      controller,
      f.events,
      undefined,
      { onUserInput, onResult },
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_result',
        toolId: 'peer-tool',
        result: 'Retained tool output',
        isError,
      }),
    );
    expect(f.events.getSessionEvents('worker')).toContainEqual(
      expect.objectContaining({
        type: 'tool_result',
        payload: expect.objectContaining({ toolId: 'peer-tool', isError }),
      }),
    );
    expect(onUserInput).toHaveBeenCalledExactlyOnceWith('operator:worker', input.uuid);
    expect(onResult).toHaveBeenCalledExactlyOnceWith(
      'operator:worker',
      expect.objectContaining({ is_error: false }),
      input.uuid,
      { toolsStarted: false },
    );
    expect(f.events.agentCommunication.read('sender', f.message.messageId).status).toBe(
      'delivered',
    );
  },
);

it('uses guarded ordinary admission for idle delivery and never resumes a stopped owner', async () => {
  const f = fixture();
  f.setActive(undefined);
  const runtime = f.create();
  const auth = { id: 'operator', expiresAt: Date.now() + 60_000 };
  expect(await runtime.enqueue(f.message, () => {}, new AbortController().signal, auth)).toBe(
    'queued',
  );
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.push).not.toHaveBeenCalled();
  f.stop();
  expect(await runtime.enqueue(f.message, () => {}, new AbortController().signal, auth)).toBe(
    'rejected',
  );
  expect(f.enqueue).toHaveBeenCalledTimes(1);
});

describe('a steer that cannot reach stdin after it was reported queued', () => {
  const auth = () => ({ id: 'operator', expiresAt: Date.now() + 60_000 });
  const ordinaryInputFor = (message: ReturnType<typeof fixture>['message']) => ({
    type: 'user' as const,
    parent_tool_use_id: null,
    mitzoMessageId: message.commandId,
    message: { role: 'user' as const, content: agentMessagePrompt(message) },
  });

  it('falls back once to guarded next-input admission when its target turn ended, and delivers on the exact ACK', async () => {
    const f = fixture();
    const runtime = f.create();
    const sender = auth();
    expect(await runtime.steer(f.message, () => {}, new AbortController().signal, sender)).toBe(
      'queued',
    );
    f.events.agentCommunication.settleAdmission(f.message.messageId, 'queued');
    const steerInput = f.push.mock.calls[0][0];
    // busy -> idle race: the targeted turn ended before stdin read the steer.
    f.setActive(undefined);
    expect(runtime.beforeInput(steerInput)).toBe(false);
    await vi.waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
    expect(f.enqueue.mock.calls[0][0]).toMatchObject({ messageId: f.message.messageId });
    expect(f.enqueue.mock.calls[0][3]).toBe(sender);
    // Still queued, not failed: no notice and no second admission for that input.
    expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
      status: 'queued',
      reason: null,
    });
    expect(runtime.beforeInput(steerInput)).toBe(false);
    // The ordinary owner runs it next; its stdin guard and exact ACK settle it.
    const ordinary = ordinaryInputFor(f.message);
    expect(runtime.beforeInput(ordinary)).toBe(true);
    f.setActive(f.message.commandId);
    expect(
      runtime.observe({ type: 'user', uuid: f.message.messageId, message: ordinary.message }),
    ).toBe(false);
    expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
      status: 'delivered',
    });
    expect(f.enqueue).toHaveBeenCalledOnce();
    expect(f.push).toHaveBeenCalledOnce();
  });

  it.each(['sender_authority_changed', 'recipient_stopped'] as const)(
    'fails visibly with %s, keeps the cause and never falls back',
    async (cause) => {
      const f = fixture();
      const runtime = f.create();
      let allowed = true;
      await runtime.steer(
        f.message,
        () => {
          if (!allowed) throw new AgentCommunicationError(cause, 'delivery_guard', cause);
        },
        new AbortController().signal,
        auth(),
      );
      f.events.agentCommunication.settleAdmission(f.message.messageId, 'queued');
      allowed = false;
      // Even with a stale target, the sender's guard decides first.
      f.setActive(undefined);
      expect(runtime.beforeInput(f.push.mock.calls[0][0])).toBe(false);
      expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
        status: 'failed',
        reason: 'before_provider_submission',
        cause,
      });
      expect(f.enqueue).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'SDK peer input refused before submission',
        expect.objectContaining({ code: 'before_provider_submission', cause }),
      );
    },
  );

  it('preserves a recipient operator change as recipient_owner_changed', async () => {
    const f = fixture();
    const runtime = f.create();
    await runtime.steer(f.message, () => {}, new AbortController().signal, auth());
    f.assertCurrent.mockImplementation(() => {
      throw Error('Recipient login revoked');
    });
    expect(runtime.beforeInput(f.push.mock.calls[0][0])).toBe(false);
    expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
      status: 'failed',
      reason: 'before_provider_submission',
      cause: 'recipient_owner_changed',
    });
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it('fails visibly when the next-input fallback cannot be admitted', async () => {
    const f = fixture();
    const runtime = f.create();
    f.enqueue.mockRejectedValueOnce(Error('Another command holds the latest admission'));
    await runtime.steer(f.message, () => {}, new AbortController().signal, auth());
    f.events.agentCommunication.settleAdmission(f.message.messageId, 'queued');
    f.setActive('successor');
    expect(runtime.beforeInput(f.push.mock.calls[0][0])).toBe(false);
    await vi.waitFor(() =>
      expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
        status: 'failed',
        reason: 'before_provider_submission',
        cause: 'fallback_admission_failed',
      }),
    );
    // Its guard was released: a later ordinary input for it is refused, not run.
    expect(() => runtime.beforeInput(ordinaryInputFor(f.message))).toThrow();
  });

  /** The production notice reconciler over a real SessionPromptStore. */
  function senderNotices(
    f: ReturnType<typeof fixture>,
    currentLogin: () => ReturnType<typeof auth> | undefined,
  ) {
    const root = mkdtempSync(join(tmpdir(), 'sdk-peer-notice-'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const prompts = new SessionPromptStore(join(root, 'prompts.db'));
    cleanup.push(() => prompts.close());
    const wake = vi.fn<AgentMessageOutcomeNoticeDeps['wake']>((raw, operator, about) => {
      prompts.notice(raw, operator, about);
    });
    const notices = createAgentMessageOutcomeNotices({
      owed: (after) => f.events.agentCommunication.owedSenderNotices(after),
      settle: (id, outcome) => f.events.agentCommunication.settleSenderNotice(id, outcome),
      alreadyQueued: (id) => prompts.hasRequest(id),
      senderClosed: (id) => prompts.isSessionClosed(id),
      sessionTitle: (id) => (id === 'worker' ? 'Merge worker' : undefined),
      currentLogin,
      wake,
    });
    const watch = () =>
      cleanup.push(f.events.agentCommunication.onSenderNoticeOwed(() => notices.reconcile()));
    watch();
    return { prompts, wake, notices, watch };
  }
  const queuedSteer = async (f: ReturnType<typeof fixture>, current = () => {}) => {
    const runtime = f.create();
    await runtime.steer(f.message, current, new AbortController().signal, auth());
    f.events.agentCommunication.settleAdmission(f.message.messageId, 'queued');
    return runtime;
  };

  it('wakes the sender once through the Mitzo notice queue with messageId, recipient, stage and cause', async () => {
    const f = fixture();
    const login = auth();
    const { prompts, wake, notices } = senderNotices(f, () => login);
    let allowed = true;
    const runtime = await queuedSteer(f, () => {
      if (!allowed)
        throw new AgentCommunicationError('sender_authority_changed', 'delivery_guard', 'auth');
    });
    allowed = false;
    expect(runtime.beforeInput(f.push.mock.calls[0][0])).toBe(false);
    await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
    const [raw, operator, about] = wake.mock.calls[0];
    expect(operator).toBe(login);
    expect(about).toBe('worker');
    expect(raw).toMatchObject({
      sessionId: 'sender',
      requestId: agentMessageOutcomeRequestId(f.message.messageId),
    });
    for (const part of [
      f.message.messageId,
      '"Merge worker" (worker)',
      'stage: before_provider_submission',
      'cause: sender_authority_changed',
      'new requestId',
    ])
      expect(raw.text).toContain(part);
    // A later outcome or another pass never wakes it again.
    f.events.agentCommunication.recordForHost(
      f.message.messageId,
      'uncertain',
      'admission_uncertain',
    );
    notices.reconcile();
    await Promise.resolve();
    expect(wake).toHaveBeenCalledOnce();
    expect(f.events.agentCommunication.owedSenderNotices()).toEqual([]);
    const queued = prompts.deliveries(['pending']);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      kind: 'agent',
      attribution: 'mitzo',
      senderSessionId: null,
      aboutSessionId: 'worker',
      recipientSessionId: 'sender',
    });
  });

  it('keeps the notice owed without a login and wakes exactly once when an authorized login returns', async () => {
    const f = fixture();
    const operator: { login?: ReturnType<typeof auth> } = {};
    const { wake, notices } = senderNotices(f, () => operator.login);
    let allowed = true;
    const runtime = await queuedSteer(f, () => {
      if (!allowed)
        throw new AgentCommunicationError('sender_authority_changed', 'delivery_guard', 'auth');
    });
    allowed = false;
    expect(runtime.beforeInput(f.push.mock.calls[0][0])).toBe(false);
    await Promise.resolve();
    expect(wake).not.toHaveBeenCalled();
    expect(f.events.agentCommunication.owedSenderNotices()).toHaveLength(1);
    operator.login = auth();
    notices.reconcile();
    notices.reconcile();
    expect(wake).toHaveBeenCalledOnce();
    expect(f.events.agentCommunication.owedSenderNotices()).toEqual([]);
  });

  it('owes a notice across a restart that settles a queued steer uncertain, and delivers it once', async () => {
    const f = fixture();
    await queuedSteer(f);
    // Startup recovery runs while the store opens, before any notice owner exists.
    f.reopen();
    expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
      status: 'uncertain',
      reason: 'admission_uncertain',
      cause: 'query_ended',
    });
    const { wake, notices } = senderNotices(f, () => auth());
    notices.reconcile();
    notices.reconcile();
    expect(wake).toHaveBeenCalledOnce();
    expect(wake.mock.calls[0][0].text).toContain('may not have been delivered');
    // A notice queued before its settlement was recorded is not queued again.
    f.events.agentCommunication.recordForHost(f.message.messageId, 'failed', 'cancelled');
    expect(f.events.agentCommunication.owedSenderNotices()).toEqual([]);
  });

  it('settles a notice already queued before a crash without queueing it twice', async () => {
    const f = fixture();
    const login = auth();
    const { wake, notices, prompts } = senderNotices(f, () => login);
    let allowed = true;
    const runtime = await queuedSteer(f, () => {
      if (!allowed)
        throw new AgentCommunicationError('sender_authority_changed', 'delivery_guard', 'auth');
    });
    allowed = false;
    // The process died between queueing the notice and recording that.
    const owed = vi
      .spyOn(f.events.agentCommunication, 'settleSenderNotice')
      .mockImplementationOnce(() => {
        throw Error('crash before settlement');
      });
    expect(runtime.beforeInput(f.push.mock.calls[0][0])).toBe(false);
    await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
    expect(f.events.agentCommunication.owedSenderNotices()).toHaveLength(1);
    owed.mockRestore();
    notices.reconcile();
    expect(wake).toHaveBeenCalledOnce();
    expect(prompts.deliveries(['pending'])).toHaveLength(1);
    expect(f.events.agentCommunication.owedSenderNotices()).toEqual([]);
  });

  it('does not wake the sender for a refusal it already sees in its send result', async () => {
    const f = fixture();
    const { wake } = senderNotices(f, () => auth());
    const runtime = f.create();
    // Still pending (in flight): the tool call itself returns this failure.
    await runtime.steer(f.message, () => {}, new AbortController().signal);
    f.setActive(undefined);
    expect(runtime.beforeInput(f.push.mock.calls[0][0])).toBe(false);
    await Promise.resolve();
    expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
      status: 'failed',
      cause: 'stale_target',
    });
    expect(wake).not.toHaveBeenCalled();
    expect(f.events.agentCommunication.owedSenderNotices()).toEqual([]);
  });

  it('falls back once when its query retires (normal result) before stdin, with no failure notice in between', async () => {
    const f = fixture();
    const { wake } = senderNotices(f, () => auth());
    const runtime = await queuedSteer(f);
    const steerInput = f.push.mock.calls[0][0];
    const query = {};
    runtime.bindInputToQuery(steerInput, query);
    // The turn's normal result retires its query before stdin read the steer.
    runtime.retireQuery(query);
    await vi.waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
    expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
      status: 'queued',
    });
    // The retired query's consumer may still offer it: never released.
    expect(runtime.beforeInput(steerInput, false, query)).toBe(false);
    runtime.retireQuery(query);
    expect(f.enqueue).toHaveBeenCalledOnce();
    const ordinary = ordinaryInputFor(f.message);
    expect(runtime.beforeInput(ordinary)).toBe(true);
    f.setActive(f.message.commandId);
    expect(
      runtime.observe({ type: 'user', uuid: f.message.messageId, message: ordinary.message }),
    ).toBe(false);
    expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
      status: 'delivered',
    });
    await Promise.resolve();
    expect(wake).not.toHaveBeenCalled();
    expect(f.events.agentCommunication.owedSenderNotices()).toEqual([]);
  });

  it.each(['stopped', 'revoked'] as const)(
    'refuses the retirement fallback for a %s recipient or sender, visibly and once',
    async (refusal) => {
      const f = fixture();
      const { wake } = senderNotices(f, () => auth());
      let allowed = true;
      const runtime = await queuedSteer(f, () => {
        if (!allowed)
          throw new AgentCommunicationError('sender_authority_changed', 'delivery_guard', 'auth');
      });
      const query = {};
      runtime.bindInputToQuery(f.push.mock.calls[0][0], query);
      if (refusal === 'stopped') f.stop();
      else allowed = false;
      runtime.retireQuery(query);
      await vi.waitFor(() =>
        expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
          status: 'failed',
          reason: 'before_provider_submission',
          cause: refusal === 'stopped' ? 'recipient_stopped' : 'sender_authority_changed',
        }),
      );
      expect(f.enqueue).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
    },
  );

  it.each(['before the notice is queued', 'after it is queued'] as const)(
    'still wakes the sender exactly once when the failed recipient is removed %s',
    async (when) => {
      const f = fixture();
      const { prompts, wake, notices } = senderNotices(f, () => auth());
      const refuseLater = { now: false };
      const runtime = await queuedSteer(f, () => {
        if (refuseLater.now)
          throw new AgentCommunicationError('sender_authority_changed', 'delivery_guard', 'auth');
      });
      // The recipient ('worker') is attribution only for the sender's notice.
      if (when === 'before the notice is queued') prompts.cancelSession('worker');
      refuseLater.now = true;
      expect(runtime.beforeInput(f.push.mock.calls[0][0])).toBe(false);
      await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
      if (when === 'after it is queued') prompts.cancelSession('worker');
      notices.reconcile();
      expect(wake).toHaveBeenCalledOnce();
      expect(f.events.agentCommunication.owedSenderNotices()).toEqual([]);
      const [notice, ...others] = prompts.deliveries(['pending']);
      expect(others).toEqual([]);
      expect(notice).toMatchObject({ recipientSessionId: 'sender', aboutSessionId: 'worker' });
      expect(() => prompts.assertDeliveryCurrent(notice!.id)).not.toThrow();
      expect(sessionPromptText(notice!)).toMatch(/^Mitzo system notice about session worker\n/);
    },
  );

  it.each(['before the notice is queued', 'after it is queued'] as const)(
    'never delivers a notice to a sender chat removed %s',
    async (when) => {
      const f = fixture();
      const { prompts, wake, notices } = senderNotices(f, () => auth());
      const refuseLater = { now: false };
      const runtime = await queuedSteer(f, () => {
        if (refuseLater.now)
          throw new AgentCommunicationError('sender_authority_changed', 'delivery_guard', 'auth');
      });
      if (when === 'before the notice is queued') prompts.cancelSession('sender');
      refuseLater.now = true;
      expect(runtime.beforeInput(f.push.mock.calls[0][0])).toBe(false);
      await Promise.resolve();
      if (when === 'after it is queued') {
        await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
        prompts.cancelSession('sender');
      } else expect(wake).not.toHaveBeenCalled();
      notices.reconcile();
      expect(f.events.agentCommunication.owedSenderNotices()).toEqual([]);
      expect(prompts.deliveries(['pending'])).toEqual([]);
    },
  );

  it('keeps a steer released to stdin uncertain when its query retires before the ACK', async () => {
    const f = fixture();
    const runtime = await queuedSteer(f);
    const steerInput = f.push.mock.calls[0][0];
    const query = {};
    runtime.bindInputToQuery(steerInput, query);
    expect(runtime.beforeInput(steerInput, true, query)).toBe(true);
    runtime.retireQuery(query);
    expect(f.events.agentCommunication.read('sender', f.message.messageId)).toMatchObject({
      status: 'uncertain',
      reason: 'admission_uncertain',
    });
    expect(f.enqueue).not.toHaveBeenCalled();
  });
});
