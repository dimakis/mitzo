import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ManagedSession } from '@mitzo/harness';
import { acceptSendCommandAsync } from '../send-command.js';
const runtime = vi.hoisted(() => ({
  admitExplicitSend: vi.fn(),
  enqueue: vi.fn(),
  send: vi.fn().mockResolvedValue(undefined),
  resumeAfterExplicitSend: vi.fn().mockResolvedValue(undefined),
  interrupt: vi.fn().mockResolvedValue(undefined),
  validateModel: vi.fn(),
}));
vi.mock('../codex-chat-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../codex-chat-session.js')>()),
  getCodexRuntime: () => runtime,
  openCodexChat: vi.fn(),
}));
vi.mock('../account-session-name.js', () => ({ accountSessionName: vi.fn(async () => '') }));
vi.mock('../mcp-config.js', () => ({ loadMcpServers: () => ({}) }));
const root = mkdtempSync(join(tmpdir(), 'codex-queue-retry-'));
vi.stubEnv('REPO_PATH', root);
// The send path refuses image attachments a model cannot read, reading the
// account catalog. Register the synthetic work-api account with a declared
// image-capable model so the API attachment validation below is what runs;
// the bare 'gpt' id is not in the reviewed allowlist.
writeFileSync(
  join(root, 'accounts.json'),
  JSON.stringify([
    {
      id: 'work-api',
      label: 'Work API',
      provider: 'openai',
      credentialRef: { provider: 'keychain', service: 'synthetic-work', account: 'api-key' },
      models: [{ id: 'gpt', label: 'GPT', inputModalities: ['text', 'image'] }],
    },
  ]),
);
vi.stubEnv('MITZO_ACCOUNT_PROFILES_FILE', join(root, 'accounts.json'));
const chat = await import('../chat.js');
beforeEach(() => {
  runtime.admitExplicitSend.mockReset().mockResolvedValue({
    model: 'gpt',
    reasoningEffort: undefined,
  });
  runtime.enqueue.mockReset();
  runtime.interrupt.mockReset().mockResolvedValue(undefined);
  runtime.validateModel.mockReset();
  runtime.resumeAfterExplicitSend.mockReset().mockResolvedValue(undefined);
  runtime.send.mockReset().mockImplementation(async (_input, onEnqueued?: () => void) => {
    onEnqueued?.();
  });
});

const invalidApiImages = [
  {
    name: 'noncanonical base64 padding',
    image: () => ({ data: 'ab==', mediaType: 'image/png' }),
    error: 'API image data must be valid nonempty base64',
  },
  {
    name: 'unpadded base64',
    image: () => ({ data: 'aGk', mediaType: 'image/png' }),
    error: 'API image data must be valid nonempty base64',
  },
  {
    name: 'malformed base64',
    image: () => ({ data: 'bad!', mediaType: 'image/png' }),
    error: 'API image data must be valid nonempty base64',
  },
  {
    name: 'more than 10 MiB decoded',
    image: () => ({
      data: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64'),
      mediaType: 'image/png',
    }),
    error: 'API images must be at most 10 MiB each',
  },
  {
    name: 'unsupported MIME',
    image: () => ({ data: 'aGk=', mediaType: 'image/svg+xml' }),
    error: 'Unsupported image media type for API chat',
  },
];

it.each(
  invalidApiImages.flatMap((input) =>
    ['send', 'interrupt'].flatMap((command) =>
      ['registry', 'durable'].map((bindingSource) => ({ ...input, command, bindingSource })),
    ),
  ),
)(
  'rejects OpenShell API $command with $name before queue admission, echo, or interruption ($bindingSource binding)',
  async ({ name, image, error, command, bindingSource }) => {
    const send = vi.fn();
    const push = vi.fn();
    const queryInterrupt = vi.fn();
    const sessionId = `api-invalid-${command}-${bindingSource}-${name.replaceAll(' ', '-')}`;
    const binding = {
      accountId: 'work-api',
      accountLabel: 'Work API',
      provider: 'openai' as const,
      model: 'gpt',
      profileRevision: 'offline-fixture',
    };
    const session = {
      inputQueue: { push },
      queryInstance: { interrupt: queryInterrupt },
      sessionId,
      cwd: root,
      model: 'gpt',
      ...(bindingSource === 'registry' ? { accountBinding: binding } : {}),
      transport: { send, isOpen: () => true },
      observers: new Set(),
    } as unknown as ManagedSession;
    vi.spyOn(chat.registry, 'get').mockReturnValue(session);
    chat.eventStore.upsertSession({ sessionId, accountBinding: binding, selectedModel: 'gpt' });
    const echo = vi.spyOn(chat.eventStore, 'hasUserMessage').mockReturnValue(false);
    echo.mockClear();
    const images = [image()];
    const dispatch = command === 'send' ? chat.sendToChat : chat.interruptChat;
    await expect(
      dispatch('api-client', 'Inspect image', images, undefined, 'invalid-image-command'),
    ).resolves.toBe(false);
    expect(runtime.admitExplicitSend).not.toHaveBeenCalled();
    expect(runtime.enqueue).not.toHaveBeenCalled();
    expect(runtime.resumeAfterExplicitSend).not.toHaveBeenCalled();
    expect(runtime.interrupt).not.toHaveBeenCalled();
    expect(queryInterrupt).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(echo).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'error', sessionId, error });
    expect(session.model).toBe('gpt');
    expect(
      chat.eventStore.getExecutionAdmission(sessionId, 'invalid-image-command'),
    ).toBeUndefined();
  },
);

it.each(['send', 'interrupt'] as const)(
  'admits a valid OpenShell API image $0 with its unchanged attachment payload',
  async (command) => {
    const send = vi.fn();
    const sessionId = `api-valid-${command}`;
    const binding = {
      accountId: 'work-api',
      accountLabel: 'Work API',
      provider: 'openai' as const,
      model: 'gpt',
      profileRevision: 'offline-fixture',
    };
    vi.spyOn(chat.registry, 'get').mockReturnValue({
      inputQueue: {},
      queryInstance: { interrupt: vi.fn() },
      sessionId,
      cwd: root,
      model: 'gpt',
      accountBinding: binding,
      transport: { send, isOpen: () => true },
      observers: new Set(),
    } as unknown as ManagedSession);
    chat.eventStore.upsertSession({ sessionId, accountBinding: binding });
    vi.spyOn(chat.eventStore, 'hasUserMessage').mockReturnValue(false);
    const images = [{ data: 'aGk=', mediaType: 'image/png' }];
    const dispatch = command === 'send' ? chat.sendToChat : chat.interruptChat;
    await expect(
      dispatch('api-client', 'Inspect image', images, undefined, 'valid-image-command'),
    ).resolves.toBe(true);
    expect(runtime.admitExplicitSend).toHaveBeenCalledExactlyOnceWith(
      {
        id: 'valid-image-command',
        prompt: 'Inspect image',
        intent: 'Inspect image',
        images,
        reasoningEffort: undefined,
      },
      undefined,
    );
    expect(runtime.interrupt).toHaveBeenCalledTimes(command === 'interrupt' ? 1 : 0);
    expect(runtime.resumeAfterExplicitSend).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'user_message', images: ['data:image/png;base64,aGk='] }),
    );
  },
);
afterAll(() => {
  chat.eventStore.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
it('waits for recovery-aware admission before resuming an idle follow-up', async () => {
  const send = vi.fn();
  let admit!: (selection: { model: string; reasoningEffort?: string | null }) => void;
  runtime.admitExplicitSend.mockImplementationOnce(() => {
    return new Promise((resolve) => {
      admit = resolve;
    });
  });
  vi.spyOn(chat.registry, 'get').mockReturnValue({
    inputQueue: {},
    sessionId: 's',
    cwd: root,
    transport: { send, isOpen: () => true },
    observers: new Set(),
  } as unknown as ManagedSession);
  vi.spyOn(chat.eventStore, 'hasUserMessage').mockReturnValue(true);
  const result = chat.sendToChat('c', 'hello', undefined, undefined, 'same-id');
  expect(runtime.admitExplicitSend).toHaveBeenCalledWith(
    {
      id: 'same-id',
      prompt: 'hello',
      intent: 'hello',
      images: undefined,
      reasoningEffort: undefined,
    },
    undefined,
  );
  expect(runtime.enqueue).not.toHaveBeenCalled();
  expect(runtime.resumeAfterExplicitSend).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();

  admit({ model: 'gpt', reasoningEffort: undefined });
  await expect(result).resolves.toBe(true);
  expect(runtime.resumeAfterExplicitSend).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});
it.each(['failed', 'cancelled'] as const)(
  'retains an exact idle follow-up before transport admission and durably reports %s preparation',
  async (outcome) => {
    const sessionId = `idle-retention-${outcome}`;
    const command = {
      type: 'send' as const,
      prompt: 'Continue my retained request',
      sessionId,
      clientMsgId: `idle-retention-command-${outcome}`,
    };
    const events: Record<string, unknown>[] = [];
    const controller = new AbortController();
    let rejectAdmission!: (error: Error) => void;
    runtime.admitExplicitSend.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectAdmission = reject;
        }),
    );
    chat.eventStore.upsertSession({ sessionId });
    vi.spyOn(chat.registry, 'get').mockReturnValue({
      inputQueue: {},
      sessionId,
      cwd: root,
      transport: {
        isOpen: () => true,
        send(event: Record<string, unknown>) {
          events.push(event);
        },
      },
      observers: new Set(),
    } as unknown as ManagedSession);
    vi.spyOn(chat.eventStore, 'hasUserMessage').mockRestore();
    let admissionComplete = false;
    const dispatch = vi.fn<Parameters<typeof acceptSendCommandAsync>[2]>(
      async (_message, _sessionId, onRetained) => {
        const accepted = await chat.sendToChat(
          'idle-client',
          command.prompt,
          undefined,
          undefined,
          command.clientMsgId,
          undefined,
          undefined,
          controller.signal,
          undefined,
          undefined,
          onRetained,
        );
        admissionComplete = true;
        if (!accepted) throw Error('Codex queue admission failed');
      },
    );
    let receipt: unknown;
    const response = acceptSendCommandAsync(chat.eventStore, command, dispatch, {
      acknowledgeRetained: true,
    });
    void response.then(
      (value) => {
        receipt = value;
      },
      () => {},
    );
    try {
      await vi.waitFor(
        () =>
          expect(receipt).toMatchObject({
            accepted: true,
            retained: true,
            sessionId,
            clientMsgId: command.clientMsgId,
          }),
        { timeout: 100 },
      );
      expect(chat.eventStore.hasUserMessage(sessionId, command.clientMsgId)).toBe(true);
      expect(admissionComplete).toBe(false);
      expect(runtime.resumeAfterExplicitSend).not.toHaveBeenCalled();
      expect(
        await acceptSendCommandAsync(chat.eventStore, command, dispatch, {
          acknowledgeRetained: true,
        }),
      ).toEqual(receipt);
      expect(dispatch).toHaveBeenCalledOnce();
      if (outcome === 'cancelled') controller.abort();
      rejectAdmission(new Error('private transport admission failed'));
      await vi.waitFor(() =>
        expect(chat.eventStore.getSendCommand(command.clientMsgId)?.error).toMatch(
          /^Message saved\./,
        ),
      );
      expect(events.filter((event) => event.type === 'user_message')).toHaveLength(1);
      expect(runtime.resumeAfterExplicitSend).not.toHaveBeenCalled();
      expect(() =>
        acceptSendCommandAsync(chat.eventStore, command, dispatch, {
          acknowledgeRetained: true,
        }),
      ).toThrow(/^Message saved\./);
      expect(dispatch).toHaveBeenCalledOnce();
    } finally {
      rejectAdmission?.(new Error('test cleanup'));
      await Promise.resolve();
    }
  },
);
it('does not acknowledge or admit a message when durable prompt persistence fails', async () => {
  const send = vi.fn();
  vi.spyOn(chat.registry, 'get').mockReturnValue({
    inputQueue: {},
    sessionId: 's',
    cwd: root,
    transport: { send, isOpen: () => true },
    observers: new Set(),
  } as unknown as ManagedSession);
  const echo = vi.spyOn(chat.eventStore, 'hasUserMessage').mockReturnValue(false);
  echo.mockClear();
  vi.spyOn(chat.eventStore, 'append').mockImplementationOnce(() => {
    throw new Error('disk full');
  });
  await expect(chat.sendToChat('c', 'hello', undefined, undefined, 'new-id')).resolves.toBe(false);
  expect(echo).toHaveBeenCalledOnce();
  expect(runtime.admitExplicitSend).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'user_message' }));
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
});

it('queues image and thinking input on an existing conversation', async () => {
  const images = [{ data: 'aGVsbG8=', mediaType: 'image/png' }];
  runtime.admitExplicitSend.mockResolvedValueOnce({ model: 'gpt', reasoningEffort: 'high' });
  await expect(
    chat.sendToChat('c', 'describe', images, undefined, 'image-followup', 'gpt', 'high'),
  ).resolves.toBe(true);
  expect(runtime.admitExplicitSend).toHaveBeenLastCalledWith(
    {
      id: 'image-followup',
      prompt: 'describe',
      intent: 'describe',
      model: 'gpt',
      reasoningEffort: 'high',
      images,
    },
    undefined,
  );
});

it('keeps an admitted message saved and reports a bounded reconnect failure', async () => {
  const { KnowledgePublicationUnavailableError } =
    await import('../knowledge-publication-bridge.js');
  const send = vi.fn();
  vi.spyOn(chat.registry, 'get').mockReturnValue({
    inputQueue: {},
    sessionId: 's',
    cwd: root,
    transport: { send, isOpen: () => true },
    observers: new Set(),
  } as unknown as ManagedSession);
  vi.spyOn(chat.eventStore, 'hasUserMessage').mockReturnValue(true);
  runtime.resumeAfterExplicitSend.mockRejectedValueOnce(new KnowledgePublicationUnavailableError());
  await expect(chat.sendToChat('c', 'hello', undefined, undefined, 'saved-id')).resolves.toBe(true);
  await vi.waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        sessionId: 's',
        error:
          'Message saved. Knowledge publication is unavailable. Check the knowledge publisher before retrying. No provider turn was started.',
      }),
    ),
  );
});

it('carries a reply quote through an interrupt into the sent Codex prompt', async () => {
  vi.restoreAllMocks();
  const sessionId = 'codex-interrupt-reply';
  chat.eventStore.upsertSession({ sessionId, cwd: root });
  chat.eventStore.append(sessionId, 'user_message', {
    v: 2,
    type: 'user_message',
    messageId: 'reply-source',
    text: 'The earlier message being quoted',
  });
  vi.spyOn(chat.registry, 'get').mockReturnValue({
    inputQueue: {},
    queryInstance: { interrupt: vi.fn() },
    sessionId,
    cwd: root,
    transport: { send: vi.fn(), isOpen: () => true },
    observers: new Set(),
  } as unknown as ManagedSession);
  await expect(
    chat.interruptChat(
      'c',
      'Change of plan',
      undefined,
      undefined,
      'reply-interrupt',
      undefined,
      undefined,
      undefined,
      'reply-source',
    ),
  ).resolves.toBe(true);
  expect(runtime.interrupt).toHaveBeenCalledOnce();
  expect(runtime.admitExplicitSend).toHaveBeenCalledOnce();
  const sent = runtime.admitExplicitSend.mock.calls[0][0] as { id: string; prompt: string };
  expect(sent.id).toBe('reply-interrupt');
  expect(sent.prompt).toContain('<mitzo_message_reply>');
  expect(sent.prompt).toContain('The earlier message being quoted');
  expect(sent.prompt).toContain('New user message:\nChange of plan');
  expect(chat.eventStore.getMessageReplyContext(sessionId, 'reply-interrupt')).toMatchObject({
    messageId: 'reply-source',
    text: 'The earlier message being quoted',
  });
});

it.each(['rejected', 'cancelled'] as const)(
  'keeps a retained but %s native send idle without needing a provider result',
  async (outcome) => {
    vi.restoreAllMocks();
    const { SessionOverviewEmitter } = await import('../session-overview.js');
    const id = `activity-${outcome}`;
    const controller = new AbortController();
    chat.eventStore.upsertSession({ sessionId: id, cwd: root });
    chat.registry.register(id, {
      sessionId: id,
      cwd: root,
      mode: 'agent',
      sessionAllowList: new Set(),
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: controller,
    });
    const session = chat.registry.get(id)!;
    session.inputQueue = { push: vi.fn(), close: vi.fn() };
    session.turnInProgress = false;
    const emitter = new SessionOverviewEmitter({
      registry: chat.registry,
      eventStore: chat.eventStore,
      sseRegistry: { broadcast: vi.fn() } as never,
      taskStore: { getTree: () => [] } as never,
      getLoopStatus: () => ({ state: 'idle' }) as never,
      getSessionTitle: () => id,
      isSessionHidden: () => false,
    });
    chat.setSessionChangeCallback((...args) => emitter.sessionChanged(...args));
    runtime.admitExplicitSend.mockImplementationOnce(async () => {
      if (outcome === 'cancelled') controller.abort();
      throw Error('Offline admission refused');
    });
    try {
      expect(
        await chat.sendToChat(
          id,
          'Saved request',
          undefined,
          undefined,
          `${id}-input`,
          undefined,
          undefined,
          controller.signal,
          undefined,
          undefined,
          vi.fn(),
        ),
      ).toBe(true);
      expect(chat.eventStore.hasUserMessage(id, `${id}-input`)).toBe(true);
      expect(emitter.getSnapshot()[0].state).not.toBe('working');
      expect(session.turnInProgress).toBe(false);
      expect(runtime.resumeAfterExplicitSend).not.toHaveBeenCalled();
    } finally {
      chat.setSessionChangeCallback(() => {});
      emitter.destroy();
      chat.registry.abort(id);
    }
  },
);
