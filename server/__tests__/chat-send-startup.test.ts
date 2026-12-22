import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { AccountProfiles } from '../account-profiles.js';
vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
  ...(await original<object>()),
  query: vi.fn(),
}));
vi.mock('../session-index.js', async (original) => ({
  ...(await original<object>()),
  registerSession: vi.fn(),
}));
vi.mock('../prompt-compare.js', () => ({
  capturePromptComparison: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../mcp-config.js', () => ({ loadMcpServers: () => ({}) }));
vi.mock('../auto-rename.js', async (original) => ({
  ...(await original<object>()),
  shouldAutoRename: () => false,
}));
// Warm the chat module graph once so the first test is not charged for the
// cold transform; resetModules keeps each test's own fresh module instance.
beforeAll(async () => {
  await import('../chat.js');
  vi.resetModules();
}, 30_000);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it('makes an accepted session routable before boot completes and preserves its prompt identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mitzo-send-start-'));
  vi.stubEnv('REPO_PATH', root);
  vi.stubEnv('WORKTREE_ENABLED', 'false');
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ boot: { tokens: 1, fullMarkdown: 'boot' } })),
      ),
  );
  const chat = await import('../chat.js');
  const sessionId = '5f68a371-73d1-4994-a512-b71d4bc44c65';
  const events: Record<string, unknown>[] = [];
  vi.mocked(query).mockImplementation((args) => {
    expect(args.options?.sessionId).toBe(sessionId);
    return (async function* () {
      yield {
        type: 'assistant',
        session_id: sessionId,
        message: {
          id: 'answer',
          content: [{ type: 'text', text: 'response to first prompt' }],
          usage: {},
        },
      };
      yield {
        type: 'result',
        session_id: sessionId,
        subtype: 'success',
        usage: {},
        total_cost_usd: 0,
        num_turns: 1,
      };
    })() as ReturnType<typeof query>;
  });
  try {
    const running = chat.startChat(
      { send: (event) => events.push(event), isOpen: () => true },
      'stable-driver',
      'hello',
      {
        cwd: root,
        isolation: false,
        initialSessionId: sessionId,
        clientMsgId: 'original-prompt',
      },
    );
    // Default chats remain routable synchronously while asynchronous boot context is pending.
    expect(query).not.toHaveBeenCalled();
    expect(chat.registry.findBySessionId(sessionId)?.clientId).toBe('stable-driver');
    await expect(
      chat.sendToChat('stable-driver', 'rapid follow-up', undefined, undefined, 'follow-up'),
    ).resolves.toBe(true);
    await running;
    expect(chat.eventStore.hasUserMessage(sessionId, 'original-prompt')).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: 'session_end', sessionId }));
  } finally {
    chat.eventStore.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('counts native messages once for naming and ignores retried message IDs', async () => {
  vi.resetModules();
  const root = await mkdtemp(join(tmpdir(), 'mitzo-native-naming-'));
  vi.stubEnv('REPO_PATH', root);
  const chat = await import('../chat.js');
  const { AsyncQueue } = await import('../async-queue.js');
  const sessionId = 'native-naming';
  chat.eventStore.upsertSession({
    sessionId,
    conversationSource: 'mitzo',
    accountBinding: {
      accountId: 'offline',
      accountLabel: 'Offline fixture',
      provider: 'openai-codex',
      model: 'luna-fixture',
      profileRevision: 'fixture',
    },
  });
  chat.registry.register('native-naming-client', {
    transport: { send: () => {}, isOpen: () => true },
    abortController: new AbortController(),
    mode: 'auto',
    cwd: root,
    sessionId,
    sessionAllowList: new Set(),
    agentName: 'fixture',
  });
  chat.registry.get('native-naming-client')!.inputQueue = new AsyncQueue();
  try {
    await chat.sendToChat('native-naming-client', 'Fix calendar sync', undefined, undefined, 'one');
    expect(chat.eventStore.getSession(sessionId)?.promptCount).toBe(1);
    await chat.sendToChat('native-naming-client', 'Fix calendar sync', undefined, undefined, 'one');
    expect(chat.eventStore.getSession(sessionId)?.promptCount).toBe(1);
    await chat.sendToChat('native-naming-client', 'Add a regression', undefined, undefined, 'two');
    expect(chat.eventStore.getSession(sessionId)?.promptCount).toBe(2);
    await chat.sendToChat('native-naming-client', 'Check calendar', undefined, undefined, 'three');
    expect(chat.eventStore.getSession(sessionId)?.promptCount).toBe(3);
    chat.closeoutSession('native-naming-client', { id: 'test-closeout', source: 'automatic' });
    expect(chat.eventStore.getSession(sessionId)?.promptCount).toBe(3);
    const closeout = chat.eventStore
      .getSessionEvents(sessionId)
      .find(
        (event) =>
          event.type === 'user_message' && String(event.payload.messageId).startsWith('closeout-'),
      );
    expect(closeout?.payload.source).toBe('closeout');
  } finally {
    chat.registry.dispose();
    chat.eventStore.close();
    await rm(root, { recursive: true, force: true });
  }
});
it('keeps reply anchors in provider input while the legacy transcript echoes only the new user text', async () => {
  vi.resetModules();
  const root = await mkdtemp(join(tmpdir(), 'mitzo-legacy-reply-'));
  vi.stubEnv('REPO_PATH', root);
  const chat = await import('../chat.js');
  const { AsyncQueue } = await import('../async-queue.js');
  const sessionId = 'legacy-reply';
  const events: Record<string, unknown>[] = [];
  chat.eventStore.upsertSession({ sessionId });
  chat.eventStore.append(sessionId, 'user_message', {
    messageId: 'source',
    text: 'Earlier source',
  });
  chat.registry.register('legacy-reply-client', {
    transport: { send: (event) => events.push(event), isOpen: () => true },
    abortController: new AbortController(),
    mode: 'auto',
    cwd: root,
    sessionId,
    sessionAllowList: new Set(),
    agentName: 'fixture',
  });
  const queue = new AsyncQueue<unknown>();
  chat.registry.get('legacy-reply-client')!.inputQueue = queue;
  try {
    expect(
      await chat.sendToChat(
        'legacy-reply-client',
        'New reply',
        undefined,
        undefined,
        'new',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'source',
      ),
    ).toBe(true);
    const provider = await queue[Symbol.asyncIterator]().next();
    expect(JSON.stringify(provider.value)).toContain('Earlier source');
    expect(JSON.stringify(provider.value)).toContain('mitzo_message_reply');
    const echo = events.find((event) => event.type === 'user_message');
    expect(echo).toMatchObject({
      text: 'New reply',
      inReplyTo: { messageId: 'source', text: 'Earlier source' },
    });
    expect(
      chat.eventStore
        .getSessionEvents(sessionId)
        .filter((event) => event.type === 'user_message')
        .at(-1)?.payload.text,
    ).toBe('New reply');
  } finally {
    chat.registry.dispose();
    chat.eventStore.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses image attachments for a model without image input with the stable code and never starts a query', async () => {
  vi.resetModules();
  const root = await mkdtemp(join(tmpdir(), 'mitzo-send-modality-'));
  vi.stubEnv('REPO_PATH', root);
  vi.stubEnv('WORKTREE_ENABLED', 'false');
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ boot: { tokens: 1, fullMarkdown: 'boot' } })),
      ),
  );
  const chat = await import('../chat.js');
  // resetModules re-instantiates the SDK mock inside chat.js, so assert on
  // that exact instance, not the top-level import.
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const sessionId = 'c8c04b0a-6f6d-4a0f-8d0c-1a2b3c4d5e6f';
  const events: Record<string, unknown>[] = [];
  vi.mocked(sdk.query).mockClear();
  const profiles = new AccountProfiles([
    {
      id: 'work-vertex',
      label: 'Work Vertex',
      provider: 'anthropic-vertex',
      projectId: 'work-project',
      region: 'us-east5',
      credentialRef: '/credentials/work-adc.json',
      models: [
        {
          id: 'rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4',
          label: 'Muse Spark',
        },
      ],
    },
  ]);
  try {
    await chat.startChat(
      { send: (event) => events.push(event), isOpen: () => true },
      'modality-driver',
      'hello',
      {
        cwd: root,
        isolation: false,
        initialSessionId: sessionId,
        accountId: 'work-vertex',
        model: 'rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4',
        accountProfiles: profiles,
        images: [{ data: 'aGVsbG8=', mediaType: 'image/png' }],
        clientMsgId: 'bricking-prompt',
      },
    );
    expect(sdk.query).not.toHaveBeenCalled();
    const failure = events.find((event) => (event as { type?: string }).type === 'error') as
      { error?: string; providerFailure?: { code: string; category: string } } | undefined;
    expect(failure?.error).toMatch(/can't read images/i);
    expect(failure?.providerFailure).toMatchObject({
      category: 'input_modality',
      code: 'model_input_modality_unsupported',
    });
    expect(JSON.stringify(events)).not.toContain('aGVsbG8=');
    expect(chat.registry.findBySessionId(sessionId)).toBeNull();
  } finally {
    chat.registry.dispose();
    chat.eventStore.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('admits image attachments for an image-capable model on the same account and sends them to the query', async () => {
  vi.resetModules();
  const root = await mkdtemp(join(tmpdir(), 'mitzo-send-modality-admit-'));
  vi.stubEnv('REPO_PATH', root);
  vi.stubEnv('WORKTREE_ENABLED', 'false');
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ boot: { tokens: 1, fullMarkdown: 'boot' } })),
      ),
  );
  const chat = await import('../chat.js');
  // resetModules re-instantiates the SDK mock inside chat.js; configure and
  // assert on that exact instance.
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const sessionId = 'd1e2f3a4-5b6c-4d7e-8f90-1a2b3c4d5e6f';
  const events: Record<string, unknown>[] = [];
  vi.mocked(sdk.query).mockClear();
  const profiles = new AccountProfiles([
    {
      id: 'work-vertex',
      label: 'Work Vertex',
      provider: 'anthropic-vertex',
      projectId: 'work-project',
      region: 'us-east5',
      credentialRef: '/credentials/work-adc.json',
      models: [
        {
          id: 'rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4',
          label: 'Muse Spark',
        },
        {
          id: 'claude-sonnet-4-5',
          label: 'Sonnet',
        },
      ],
    },
  ]);
  vi.mocked(sdk.query).mockImplementation(
    () =>
      (async function* () {
        yield {
          type: 'assistant',
          session_id: sessionId,
          message: {
            id: 'answer',
            content: [{ type: 'text', text: 'response to first prompt' }],
            usage: {},
          },
        };
        yield {
          type: 'result',
          session_id: sessionId,
          subtype: 'success',
          usage: {},
          total_cost_usd: 0,
          num_turns: 1,
        };
      })() as ReturnType<typeof query>,
  );
  try {
    await chat.startChat(
      { send: (event) => events.push(event), isOpen: () => true },
      'modality-admit-driver',
      'hello',
      {
        cwd: root,
        isolation: false,
        initialSessionId: sessionId,
        accountId: 'work-vertex',
        model: 'claude-sonnet-4-5',
        accountProfiles: profiles,
        images: [{ data: 'aGVsbG8=', mediaType: 'image/png' }],
        clientMsgId: 'image-prompt',
      },
    );
    expect(sdk.query).toHaveBeenCalledOnce();
    // The attachment was admitted and delivered (echoed into the session)
    // rather than refused: the same account's image-capable model receives it.
    expect(JSON.stringify(events)).toContain('aGVsbG8=');
    expect(JSON.stringify(events)).not.toContain('model_input_modality_unsupported');
    expect(JSON.stringify(events)).not.toMatch(/can't read images/i);
    expect(chat.eventStore.hasUserMessage(sessionId, 'image-prompt')).toBe(true);
  } finally {
    chat.registry.dispose();
    chat.eventStore.close();
    await rm(root, { recursive: true, force: true });
  }
});
