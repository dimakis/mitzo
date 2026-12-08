import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { sdkFixtureBoundary, sdkQueryPeer } from './fixtures/sdk-query-peer.js';

vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
  ...(await original<object>()),
  query: vi.fn(),
}));
vi.mock('../session-index.js', async (original) => ({
  ...(await original<object>()),
  registerSession: vi.fn(),
}));
vi.mock('../prompt-compare.js', () => ({ capturePromptComparison: vi.fn(async () => {}) }));
vi.mock('../mcp-config.js', () => ({ loadMcpServers: () => ({}) }));
vi.mock('../hook-bridge.js', async (original) => ({
  ...(await original<object>()),
  loadProjectHooks: vi.fn(),
}));
vi.mock('../auto-rename.js', async (original) => ({
  ...(await original<object>()),
  shouldAutoRename: vi.fn(() => false),
}));

const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-565656565656';
let root: string;
let chat: typeof import('../chat.js');
let calls: Options[];

/** The SDK stream for one query: each yielded event, then the stream ends. */
async function useQuery(events: Array<Record<string, unknown>> | Error) {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  vi.mocked(query).mockImplementation((request) => {
    calls.push(request.options!);
    if (events instanceof Error) throw events;
    return sdkQueryPeer(
      request,
      (async function* () {
        for (const event of events) yield event;
      })(),
    );
  });
}

// Transform the chat module graph once, outside any test's duration budget;
// each test still imports a fresh instance after resetModules.
beforeAll(async () => {
  const warm = await mkdtemp(join(tmpdir(), 'mitzo-agent-reset-warm-'));
  vi.stubEnv('REPO_PATH', warm);
  vi.stubEnv('MITZO_CODEX_PRIVATE_DIR', join(warm, 'private'));
  vi.stubEnv('WORKTREE_ENABLED', 'false');
  try {
    const warmed = await import('../chat.js');
    warmed.registry.dispose();
    warmed.eventStore.close();
  } finally {
    vi.unstubAllEnvs();
    await rm(warm, { recursive: true, force: true });
  }
}, 30_000);

beforeEach(async () => {
  vi.resetModules();
  calls = [];
  root = await mkdtemp(join(tmpdir(), 'mitzo-agent-reset-'));
  // A resume is honoured only in a git workspace; otherwise startChat starts
  // fresh and the test would pass or fail with the host's TMPDIR.
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'pipe' });
  vi.stubEnv('REPO_PATH', root);
  vi.stubEnv('MITZO_CODEX_PRIVATE_DIR', join(root, 'private'));
  vi.stubEnv('WORKTREE_ENABLED', 'false');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ boot: {} }))),
  );
  const boundary = await import('../credential-sdk-boundary.js');
  vi.spyOn(boundary, 'credentialSdkBoundary').mockReturnValue({
    ...sdkFixtureBoundary(),
    credentialIsolation: true,
  } as never);
  chat = await import('../chat.js');
  chat.eventStore.upsertSession({ sessionId, cwd: root });
  chat.eventStore.append(sessionId, 'user_message', {
    type: 'user_message',
    v: 2,
    sessionId,
    messageId: 'earlier',
    text: 'Earlier message',
  });
});
afterEach(async () => {
  chat?.registry.dispose();
  chat?.eventStore.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

const start = (transport = { send: vi.fn(), isOpen: () => true }) =>
  chat
    .startChat(transport, 'reset-client', 'Continue please', {
      resume: sessionId,
      cwd: root,
      isolation: false,
      mode: 'agent',
      clientMsgId: 'next-message',
    })
    .catch(() => undefined);

const init = { type: 'system', subtype: 'init', session_id: sessionId };

it('resumes the saved agent conversation when no reset is pending', async () => {
  await useQuery([init]);
  await start();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.resume).toBe(sessionId);
  expect(calls[0]!.sessionId).toBeUndefined();
});

it('starts a fresh agent conversation under the same session ID once, after a reset', async () => {
  chat.eventStore.recordMissingAgentConversation(sessionId, 1);
  await useQuery([init]);
  await start();
  expect(calls[0]!.resume).toBeUndefined();
  expect(calls[0]!.sessionId).toBe(sessionId);
  // The first SDK event completes the reset: the next start resumes the new one.
  expect(chat.eventStore.hasPendingAgentConversationReset(sessionId)).toBe(false);
});

it('keeps the reset pending when the fresh start fails on its first event', async () => {
  chat.eventStore.recordMissingAgentConversation(sessionId, 1);
  await useQuery([
    {
      type: 'result',
      subtype: 'error_during_execution',
      session_id: sessionId,
      is_error: true,
      errors: ['Something else failed'],
    },
  ]);
  await start();
  expect(calls[0]!.sessionId).toBe(sessionId);
  expect(chat.eventStore.hasPendingAgentConversationReset(sessionId)).toBe(true);
});

it('names a thrown missing-conversation failure durably and records the reset', async () => {
  await useQuery(Error(`No conversation found with session ID: ${sessionId}`));
  const transport = { send: vi.fn(), isOpen: () => true };
  await start(transport);
  const notice = chat.eventStore
    .getSessionEvents(sessionId)
    .find((event) => event.type === 'error' && event.payload.code === 'agent_conversation_missing');
  expect(notice?.payload).toMatchObject({
    sessionId,
    error: expect.stringMatching(/Send it again to continue in a fresh Claude conversation/),
  });
  expect(transport.send).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'error',
      sessionId,
      code: 'agent_conversation_missing',
      seq: notice!.seq,
    }),
  );
  expect(chat.eventStore.hasPendingAgentConversationReset(sessionId)).toBe(true);
  // The unscoped legacy message is gone.
  expect(JSON.stringify(transport.send.mock.calls)).not.toContain('Session expired');
});

it('refuses a message to a closed input queue instead of silently dropping it', async () => {
  const push = vi.fn();
  chat.registry.register('closed-client', {
    transport: { send: vi.fn(), isOpen: () => true },
    abortController: new AbortController(),
    mode: 'agent',
    sessionAllowList: new Set(),
    sessionId,
  });
  chat.registry.get('closed-client')!.inputQueue = { push, close: () => {}, isClosed: true };
  await expect(chat.sendToChat('closed-client', 'follow-up')).resolves.toBe(false);
  expect(push).not.toHaveBeenCalled();
  expect(
    chat.eventStore
      .getSessionEvents(sessionId)
      .some((event) => event.type === 'user_message' && event.payload.text === 'follow-up'),
  ).toBe(false);
});
