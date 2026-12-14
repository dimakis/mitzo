import { resetOfflineUserEnvironment } from './fixtures/offline-user-home.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from '../async-queue.js';
import { sdkFixtureBoundary, sdkInputReplay, sdkQueryPeer } from './fixtures/sdk-query-peer.js';
import { hostKnowledgePublication } from './fixtures/host-knowledge-publication.js';

// Chat 4db5a298 (Ronald): an owned Claude SDK turn ended without a result while
// the server kept running. Its execution stayed RUNNING, so every later
// message was refused with "The previous API turn has an unconfirmed
// outcome". These cases drive the real owned entry, startChat, command owner,
// owned SDK query and query loop against an offline SDK protocol peer.

vi.mock('../auth.js', async (original) => ({
  ...(await original<object>()),
  hasPersistentRevocationAuthority: () => true,
}));
vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
  ...(await original<object>()),
  query: vi.fn(),
  getSessionInfo: vi.fn(async (sessionId: string, options: { dir: string }) => ({
    sessionId,
    cwd: options.dir,
  })),
  getSessionMessages: vi.fn(async () => [{ uuid: 'retained-input' }]),
}));
vi.mock('../mcp-config.js', () => ({ loadMcpServers: () => ({}) }));
vi.mock('../session-index.js', async (original) => ({
  ...(await original<object>()),
  registerSession: vi.fn(),
}));
vi.mock('../prompt-compare.js', () => ({ capturePromptComparison: vi.fn(async () => {}) }));
vi.mock('../auto-rename.js', async (original) => ({
  ...(await original<object>()),
  shouldAutoRename: () => false,
}));
vi.mock('../hook-bridge.js', async (original) => ({
  ...(await original<object>()),
  loadProjectHooks: vi.fn(),
}));
// The real chat logger, observed: a contained follow-up failure is still logged.
const chatWarnings = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', async (original) => {
  const actual = await original<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const logger = actual.createLogger(module);
      if (module !== 'chat') return logger;
      return {
        ...logger,
        warn: (message: string, ctx?: Record<string, unknown>) => {
          chatWarnings(message, ctx);
          logger.warn(message, ctx);
        },
      };
    },
  };
});

// Each case builds a real repository workspace and owned SDK route; bound it
// like the sibling owned-runtime suites rather than the 5s default.
vi.setConfig({ testTimeout: 20_000 });
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => {
  resetOfflineUserEnvironment();
  vi.resetModules();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** One offline SDK process per native query. */
type Peer = {
  events: AsyncQueue<Record<string, unknown>>;
  inputs: SDKUserMessage[];
  /** The process exits cleanly: its stream ends with no result. */
  exit(): void;
  /** The process crashes: its stream fails with no result. */
  crash(): void;
};

/** `holdInput`: the CLI process never reads its input, so no input is yielded. */
async function ownedClaudeChat({ holdInput = false } = {}) {
  const { ownedVertexRuntimeFixture } = await import('./fixtures/owned-local-vertex-runtime.js');
  const f = await ownedVertexRuntimeFixture(cleanups, { chatRoute: true });
  vi.stubEnv('WORKTREE_ENABLED', 'false');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ boot: { content: '', sources: [] } }))),
  );
  const repositories = await import('../repository-workspace-runtime.js');
  vi.spyOn(repositories, 'getRepositoryWorkspaces').mockReturnValue(f.workspace);
  const library = await import('../agent-library-runtime.js');
  vi.spyOn(library, 'getAgentLibrary').mockReturnValue(f.library);
  const boundary = await import('../credential-sdk-boundary.js');
  vi.spyOn(boundary, 'credentialSdkBoundary').mockReturnValue({
    ...sdkFixtureBoundary(),
    credentialIsolation: true,
  } as never);
  const knowledge = await import('../published-host-knowledge.js');
  const publication = hostKnowledgePublication(f.root, 'a', 'Accepted shared memory');
  cleanups.push(
    knowledge.installHostKnowledgeStore({ id: 'mgmt', reconcile: async () => publication }),
  );
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const peers: Peer[] = [];
  vi.mocked(query).mockImplementation((request) => {
    const events = new AsyncQueue<Record<string, unknown>>();
    let failure: Error | undefined;
    const peer: Peer = {
      events,
      inputs: [],
      exit: () => events.close(),
      crash: () => {
        failure = Error('Claude Code process exited with code 1');
        events.close();
      },
    };
    peers.push(peer);
    if (typeof request.prompt === 'string') throw Error('Expected guarded SDK input');
    const input = request.prompt[Symbol.asyncIterator]();
    if (!holdInput)
      void (async () => {
        for (let next = await input.next(); !next.done; next = await input.next())
          peer.inputs.push(next.value);
      })().catch(() => events.close());
    const native = sdkQueryPeer(
      request,
      (async function* () {
        for await (const event of events) yield event;
        if (failure) throw failure;
      })(),
    );
    const close = native.close;
    native.close = () => {
      events.close();
      close();
    };
    return native;
  });
  const chat = await import('../chat.js');
  const entry = await import('../ordinary-local-vertex-entry.js');
  const { ordinaryCodexContinuationStatus } =
    await import('../ordinary-codex-continuation-status.js');
  const sessionId = f.reservation.conversationId;
  cleanups.push(async () => {
    chat.registry.findBySessionId(sessionId)?.session.ordinaryRuntimeOwner?.close();
    chat.registry.dispose();
    chat.eventStore.close();
  });
  const sent = vi.fn();
  const store = chat.eventStore;
  const start = (clientMsgId: string, resume = false) =>
    entry.startOwnedLocalVertexCommand(
      { send: sent, isOpen: () => true },
      `client-${clientMsgId}`,
      {
        command: { ...f.request, clientMsgId },
        reservation: f.reservation,
        operatorConnectionId: f.dependencies.operatorConnectionId,
        ownerConnectionId: `conn-${clientMsgId}`,
        ownerAuthSessionId: f.auth.id,
        resume,
      },
    );
  const stream = (peer: Peer, event: Record<string, unknown>) =>
    peer.events.push({ session_id: sessionId, parent_tool_use_id: null, ...event });
  /** The first turn is running: its input reached the CLI process. */
  const firstTurn = async () => {
    await expect(start(f.request.clientMsgId)).resolves.toMatchObject({ dispatched: true });
    const peer = peers[0]!;
    await vi.waitFor(() => expect(peer.inputs).toHaveLength(1), { timeout: 10_000 });
    stream(peer, { type: 'system', subtype: 'init', uuid: 'init' });
    return peer;
  };
  /** The CLI acknowledges the submitted input and starts its reply. */
  const acknowledge = (peer: Peer) => {
    peer.events.push(sdkInputReplay(peer.inputs[0]!, sessionId));
    stream(peer, {
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'reply', usage: {} } },
    });
  };
  let index = 0;
  /** A streamed top-level tool call; it gets a result only when one is given. */
  const toolCall = (peer: Peer, id: string, name: string, input: object, result?: string) => {
    const at = index++;
    stream(peer, {
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: at,
        content_block: { type: 'tool_use', id, name, input: {} },
      },
    });
    stream(peer, {
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: at,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
      },
    });
    stream(peer, { type: 'stream_event', event: { type: 'content_block_stop', index: at } });
    if (result !== undefined)
      stream(peer, {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: id, content: result }],
        },
      });
  };
  const errors = () =>
    store
      .getSessionEvents(sessionId)
      .filter((event) => event.type === 'error')
      .map((event) => event.payload as Record<string, unknown>);
  const notices = () => errors().filter((error) => error.interruption || error.restartSettlement);
  /** The runtime released the conversation and its turn settled as interrupted. */
  const settled = () =>
    vi.waitFor(
      () => {
        expect(chat.registry.findBySessionId(sessionId)).toBeFalsy();
        expect(store.getSession(sessionId)).toMatchObject({
          executionPhase: 'TERMINAL',
          executionTerminalReason: 'interrupted',
        });
      },
      { timeout: 10_000 },
    );
  /** The next explicit message dispatches through a fresh runtime, nothing is
   * replayed, and settlement is not repeated. */
  const nextMessageDispatches = async () => {
    const before = notices().length;
    expect(store.hasUncertainOrdinaryCommand(sessionId)).toBe(false);
    expect(ordinaryCodexContinuationStatus(sessionId, f.auth.id)).toEqual({ available: true });
    await expect(start('next', true)).resolves.toMatchObject({ dispatched: true });
    await vi.waitFor(() => expect(peers[1]?.inputs).toHaveLength(1), { timeout: 10_000 });
    // The interrupted command was delivered once, to the first process only.
    expect(peers.flatMap((peer) => peer.inputs)).toHaveLength(2);
    expect(peers[1]!.inputs[0]!.uuid).not.toBe(peers[0]!.inputs[0]!.uuid);
    expect(store.getSendCommand('next')?.error ?? null).toBeNull();
    expect(notices()).toHaveLength(before);
  };
  const { replayEventsToMessages } = await import('../conversation-transcript.js');
  /** What a reopened chat shows, through the public replay contract. */
  const restoredText = () =>
    replayEventsToMessages(store.getSessionEvents(sessionId))
      .flatMap((message) =>
        message.blocks.map((block) => ('content' in block ? block.content : '')),
      )
      .join('\n');
  return {
    f,
    store,
    chat,
    sessionId,
    sent,
    peers,
    start,
    firstTurn,
    acknowledge,
    toolCall,
    notices,
    settled,
    nextMessageDispatches,
    continuation: () => ordinaryCodexContinuationStatus(sessionId, f.auth.id),
    restoredText,
  };
}

it.each([
  ['crashes', (peer: Peer) => peer.crash()],
  ['exits cleanly', (peer: Peer) => peer.exit()],
] as const)(
  'settles a turn whose CLI %s mid tool call and dispatches the next message',
  async (_label, end) => {
    const x = await ownedClaudeChat();
    const peer = await x.firstTurn();
    x.acknowledge(peer);
    x.toolCall(peer, 'toolu_read', 'Read', { file_path: 'README.md' }, 'contents');
    x.toolCall(peer, 'toolu_bash', 'Bash', { command: 'npm test' });
    // The CLI process ends while Bash is running: no result ever arrives.
    end(peer);

    await x.settled();
    expect(x.notices()).toEqual([
      expect.objectContaining({
        interruption: {
          reason: 'runtime_ended',
          commandId: x.f.request.clientMsgId,
          uncertainOperations: [
            expect.objectContaining({ toolUseId: 'toolu_bash', toolName: 'Bash' }),
          ],
        },
        error: expect.stringMatching(/stopped unexpectedly.*Nothing was re-run.*Bash/),
      }),
    ]);
    // The notice reached the live client too.
    expect(x.sent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', interruption: expect.anything() }),
    );
    await x.nextMessageDispatches();
  },
);

// 9 Dec 2026: stopped chats told nobody but themselves for 13 hours.
it('tells the follow-up observer about a stopped turn once, and again when the chat resumes', async () => {
  const x = await ownedClaudeChat();
  const observer = { stopped: vi.fn(), resumed: vi.fn() };
  x.chat.setTurnInterruptionObserver(observer);
  cleanups.push(() => x.chat.setTurnInterruptionObserver(undefined));
  const peer = await x.firstTurn();
  x.acknowledge(peer);
  x.toolCall(peer, 'toolu_bash', 'Bash', { command: 'npm test' });
  peer.crash();

  await x.settled();
  await vi.waitFor(() => expect(observer.stopped).toHaveBeenCalledOnce());
  expect(observer.stopped).toHaveBeenCalledWith({
    sessionId: x.sessionId,
    commandId: x.f.request.clientMsgId,
    cause: 'runtime_ended',
    uncertainOperations: 1,
    authSessionId: x.f.auth.id,
  });
  // Each turn start names its command, so the observer can tell the operator's
  // next message from an automated one.
  await x.nextMessageDispatches();
  await vi.waitFor(() => expect(observer.resumed).toHaveBeenCalledWith(x.sessionId, 'next'));
  expect(observer.stopped).toHaveBeenCalledOnce();
});

it('settles, delivers its notice and dispatches the next message when the observer throws', async () => {
  const x = await ownedClaudeChat();
  const observer = {
    stopped: vi.fn(() => {
      throw Error('observer failed');
    }),
    resumed: vi.fn(() => {
      throw Error('observer failed');
    }),
  };
  x.chat.setTurnInterruptionObserver(observer);
  cleanups.push(() => x.chat.setTurnInterruptionObserver(undefined));
  const peer = await x.firstTurn();
  x.acknowledge(peer);
  x.toolCall(peer, 'toolu_bash', 'Bash', { command: 'npm test' });
  peer.crash();

  await x.settled();
  await vi.waitFor(() => expect(observer.stopped).toHaveBeenCalledOnce());
  // Settlement wrote and delivered its notice despite the throwing observer...
  expect(x.notices()).toEqual([
    expect.objectContaining({ interruption: expect.objectContaining({ reason: 'runtime_ended' }) }),
  ]);
  expect(x.sent).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'error', interruption: expect.anything() }),
  );
  // ...and the failure is reported with the stopped command's identity.
  expect(chatWarnings).toHaveBeenCalledWith(
    'Stopped turn follow-up failed',
    expect.objectContaining({
      code: 'stopped_chat_follow_up_failed',
      stage: 'runtime_end_settlement',
      sessionId: x.sessionId,
      commandId: x.f.request.clientMsgId,
    }),
  );
  // A throwing turn-start observer never fails the command it was told about.
  await x.nextMessageDispatches();
  expect(chatWarnings).toHaveBeenCalledWith(
    'Stopped chat resume follow-up failed',
    expect.objectContaining({
      code: 'stopped_chat_resume_failed',
      stage: 'turn_start',
      sessionId: x.sessionId,
      commandId: 'next',
    }),
  );
});

// Centaur CEN-EB5F3EF1C9C3: with #1609, an expired login names the cause even
// when the input was pushed but never echoed (delivery unknown, no turn
// notice). Needs you must say the same as the chat's own notice, never
// "stopped unexpectedly".
it('tells the observer the expired login when an unacknowledged input ends', async () => {
  const x = await ownedClaudeChat();
  const observer = { stopped: vi.fn(), resumed: vi.fn() };
  x.chat.setTurnInterruptionObserver(observer);
  cleanups.push(() => x.chat.setTurnInterruptionObserver(undefined));
  const peer = await x.firstTurn();
  await vi.waitFor(() => expect(peer.inputs).toHaveLength(1));
  // The owner's login expired: the runtime ends before the CLI echoes the input.
  const owner = x.chat.registry.findBySessionId(x.sessionId)!.session.ordinaryRuntimeOwner!;
  vi.spyOn(owner, 'authorityFailure').mockReturnValue('auth_expired');
  peer.crash();

  await x.settled();
  expect(x.notices()).toEqual([
    expect.objectContaining({
      restartCommandId: x.f.request.clientMsgId,
      restartSettlement: 'unknown',
    }),
  ]);
  await vi.waitFor(() => expect(observer.stopped).toHaveBeenCalledOnce());
  expect(observer.stopped).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: x.sessionId,
      commandId: x.f.request.clientMsgId,
      cause: 'operator_login_expired',
    }),
  );
});

// The chat's own notice says this input never reached the agent: nothing
// stopped mid-turn, so nothing is raised in Needs you and nobody is woken.
it('tells the observer nothing when settlement proves the input never reached the CLI', async () => {
  const x = await ownedClaudeChat({ holdInput: true });
  const observer = { stopped: vi.fn(), resumed: vi.fn() };
  x.chat.setTurnInterruptionObserver(observer);
  cleanups.push(() => x.chat.setTurnInterruptionObserver(undefined));
  await expect(x.start(x.f.request.clientMsgId)).resolves.toMatchObject({ dispatched: true });
  await vi.waitFor(() => expect(x.peers).toHaveLength(1), { timeout: 10_000 });
  x.peers[0]!.crash();

  await vi.waitFor(
    () =>
      expect(x.notices()).toEqual([
        expect.objectContaining({
          restartCommandId: x.f.request.clientMsgId,
          restartSettlement: 'not_delivered',
        }),
      ]),
    { timeout: 10_000 },
  );
  expect(x.peers[0]!.inputs).toEqual([]);
  expect(observer.stopped).not.toHaveBeenCalled();
});

it('settles a turn interrupted while built-in Agent sub-agents are running', async () => {
  const x = await ownedClaudeChat();
  const peer = await x.firstTurn();
  x.acknowledge(peer);
  x.toolCall(peer, 'toolu_agent_a', 'Agent', { description: 'Survey disk', prompt: 'a' });
  x.toolCall(peer, 'toolu_agent_b', 'Agent', { description: 'Survey logs', prompt: 'b' });
  for (const [task, tool] of [
    ['task-a', 'toolu_agent_a'],
    ['task-b', 'toolu_agent_b'],
  ] as const) {
    peer.events.push({
      type: 'system',
      subtype: 'task_started',
      session_id: x.sessionId,
      task_id: task,
      tool_use_id: tool,
      description: `Run ${task}`,
    });
    // Each sub-agent is mid-turn, running its own tool.
    peer.events.push({
      type: 'stream_event',
      session_id: x.sessionId,
      parent_tool_use_id: tool,
      event: { type: 'message_start', message: { id: `child-${task}`, usage: {} } },
    });
  }
  peer.crash();

  await x.settled();
  const [notice, ...others] = x.notices();
  expect(others).toEqual([]);
  // Both parent Agent calls are unconfirmed; sub-agent internals are not listed.
  expect(notice!.interruption).toMatchObject({
    reason: 'runtime_ended',
    uncertainOperations: [
      expect.objectContaining({ toolUseId: 'toolu_agent_a', toolName: 'Agent' }),
      expect.objectContaining({ toolUseId: 'toolu_agent_b', toolName: 'Agent' }),
    ],
  });
  await x.nextMessageDispatches();
});

it('settles a turn whose owner aborted on a result identity failure', async () => {
  const x = await ownedClaudeChat();
  const peer = await x.firstTurn();
  // A result arrives without the CLI ever echoing this input, so the owner
  // cannot correlate it and aborts the runtime.
  x.toolCall(peer, 'toolu_write', 'Write', { file_path: 'notes.md' });
  peer.events.push({
    type: 'result',
    subtype: 'success',
    session_id: x.sessionId,
    is_error: false,
    num_turns: 1,
    result: 'done',
  });

  await x.settled();
  // The input was pushed but never acknowledged: delivery is unknown, and no
  // turn notice claims any tool ran.
  expect(x.notices()).toEqual([
    expect.objectContaining({
      restartCommandId: x.f.request.clientMsgId,
      restartSettlement: 'unknown',
      error: expect.stringMatching(/agent stopped while this message was being delivered/),
    }),
  ]);
  expect(x.restoredText()).toMatch(/agent stopped while this message was being delivered/);
  await x.nextMessageDispatches();
});

// 9 Dec 2026, 00:39: one operator login expired and the owned runtimes holding
// it stopped. Thirty chats stopped together, each saying only "The agent
// stopped unexpectedly", so nobody could tell the login was the cause.
it('names a sign-out that stopped a running turn instead of an unexplained stop', async () => {
  const x = await ownedClaudeChat();
  const peer = await x.firstTurn();
  x.acknowledge(peer);
  x.toolCall(peer, 'toolu_edit', 'Edit', { file_path: 'README.md' });
  const auth = await import('../auth.js');
  await vi.waitFor(() =>
    expect(JSON.stringify(x.store.getSessionEvents(x.sessionId))).toContain('toolu_edit'),
  );
  // The operator signs out while Edit is running: no result ever arrives.
  auth.revokeAuthSession(x.f.auth);

  await x.settled();
  expect(x.notices()).toEqual([
    expect.objectContaining({
      interruption: {
        reason: 'operator_signed_out',
        commandId: x.f.request.clientMsgId,
        uncertainOperations: [
          expect.objectContaining({ toolUseId: 'toolu_edit', toolName: 'Edit' }),
        ],
      },
      error: expect.stringMatching(
        /^This turn stopped because the Mitzo sign-in this chat was running under was signed out\. Nothing was re-run\..*Edit/,
      ),
    }),
  ]);
  // Settlement checks only this chat, so the notice claims nothing about others.
  expect(x.notices()[0]!.error).not.toMatch(/unexpectedly|every chat/i);
  // The live client and a reopened chat both see the named cause.
  expect(x.sent).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'error',
      interruption: expect.objectContaining({ reason: 'operator_signed_out' }),
    }),
  );
  expect(x.restoredText()).toMatch(/sign-in this chat was running under was signed out/);
  expect(x.store.getSession(x.sessionId)?.executionTerminalReason).toBe('interrupted');
});

it('names an expired login apart from a sign-out and never fails settlement on it', async () => {
  const warned: Array<[string, Record<string, unknown>]> = [];
  vi.doMock('../logger.js', async (original) => {
    const actual = await original<typeof import('../logger.js')>();
    return {
      ...actual,
      createLogger(module: string) {
        const log = actual.createLogger(module);
        if (module !== 'chat') return log;
        return {
          ...log,
          warn: (msg: string, ctx: Record<string, unknown>) => warned.push([msg, ctx]),
        };
      },
    };
  });
  cleanups.push(() => vi.doUnmock('../logger.js'));
  const { endedTurnCause } = await import('../chat.js');
  const { interruptionMessage } = await import('../restart-interruption.js');
  const turn = { sessionId: 'session-1', commandId: 'command-1' };
  expect(endedTurnCause({ authorityFailure: () => 'auth_expired' }, turn)).toBe(
    'operator_login_expired',
  );
  expect(endedTurnCause({ authorityFailure: () => 'auth_revoked' }, turn)).toBe(
    'operator_signed_out',
  );
  // Any other end, an owner without the accessor, or none at all: unchanged.
  expect(endedTurnCause({ authorityFailure: () => undefined }, turn)).toBe('runtime_ended');
  expect(endedTurnCause({}, turn)).toBe('runtime_ended');
  expect(endedTurnCause(undefined, turn)).toBe('runtime_ended');
  expect(warned).toEqual([]);
  // A classification that throws falls back rather than blocking settlement,
  // and the warning names the chat and command it concerns.
  expect(
    endedTurnCause(
      {
        authorityFailure: () => {
          throw Error('owner disposed');
        },
      },
      turn,
    ),
  ).toBe('runtime_ended');
  expect(warned).toEqual([
    [
      'Interruption cause classification failed',
      expect.objectContaining({
        code: 'ordinary_sdk_interruption_cause_unavailable',
        sessionId: 'session-1',
        commandId: 'command-1',
      }),
    ],
  ]);
  expect(interruptionMessage('operator_login_expired', [])).toBe(
    'This turn stopped because the Mitzo sign-in this chat was running under expired. Nothing was re-run. No tool call was in progress. Send a message to continue.',
  );
});

it('settles a turn whose owner failed to record its input acknowledgement', async () => {
  const x = await ownedClaudeChat();
  const peer = await x.firstTurn();
  // The store refuses the durable acknowledgement, as on a full disk.
  const append = x.store.append.bind(x.store);
  vi.spyOn(x.store, 'append').mockImplementation((sessionId, type, payload) => {
    if (type === 'ordinary_sdk_turn_accepted') throw Error('SQLITE_FULL: database or disk is full');
    return append(sessionId, type, payload);
  });
  x.acknowledge(peer);

  await x.settled();
  expect(x.notices()).toEqual([
    expect.objectContaining({
      restartCommandId: x.f.request.clientMsgId,
      restartSettlement: 'unknown',
    }),
  ]);
  vi.mocked(x.store.append).mockRestore();
  await x.nextMessageDispatches();
});

it.each([
  ['the execution transition', 'interruptExecution'],
  ['the turn notice', 'append'],
] as const)(
  'reports a settlement failure at %s visibly and settles it once the store recovers, never silently',
  async (_label, failing) => {
    const x = await ownedClaudeChat();
    const chat = await import('../chat.js');
    // Only the explicit continuation check retries in this case.
    chat.ordinarySdkSettlementRetry.delaysMs = [60_000];
    const peer = await x.firstTurn();
    x.acknowledge(peer);
    x.toolCall(peer, 'toolu_bash', 'Bash', { command: 'npm test' });
    const original = (x.store[failing] as (...args: unknown[]) => unknown).bind(x.store);
    const interrupt = vi.spyOn(x.store, failing).mockImplementation(((...args: unknown[]) => {
      // Fail only the settlement write: the transition itself, or the notice
      // written after it (which must roll that transition back).
      if (failing === 'interruptExecution' || (args[2] as { interruption?: unknown })?.interruption)
        throw Error('SQLITE_FULL: database or disk is full');
      return original(...args);
    }) as never);
    peer.crash();

    await vi.waitFor(() => expect(x.chat.registry.findBySessionId(x.sessionId)).toBeFalsy(), {
      timeout: 10_000,
    });
    // The live stream names the failure with a stable code and reference...
    await vi.waitFor(() =>
      expect(x.sent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          error: expect.stringMatching(/could not record the outcome of this turn.*Reference: /),
          runtimeFailure: expect.objectContaining({ runtimeFailureCode: 'recovery_unavailable' }),
        }),
      ),
    );
    // ...nothing was half-settled, and the chat explains why it is blocked
    // rather than failing silently. Checking while the store still fails
    // retries and stays blocked.
    expect(x.store.getSession(x.sessionId)?.executionPhase).toBe('RUNNING');
    expect(x.notices()).toEqual([]);
    expect(x.continuation()).toEqual({
      available: false,
      reason: expect.stringMatching(/unconfirmed outcome/),
    });
    expect(x.notices()).toEqual([]);
    // Once the store is writable, reopening the chat settles the retained
    // turn live (no restart needed) with the same settlement.
    interrupt.mockRestore();
    expect(x.continuation()).toEqual({ available: true });
    expect(x.notices()).toEqual([
      expect.objectContaining({
        interruption: expect.objectContaining({
          reason: 'runtime_ended',
          uncertainOperations: [expect.objectContaining({ toolName: 'Bash' })],
        }),
      }),
    ]);
    // Startup settlement finds nothing left to settle.
    const { recoverAfterRestart } = await import('../restart-interruption.js');
    recoverAfterRestart(x.store);
    expect(x.notices()).toHaveLength(1);
    await x.nextMessageDispatches();
  },
);
