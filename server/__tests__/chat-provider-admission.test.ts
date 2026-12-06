import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountProfiles } from '../account-profiles.js';

const geminiProfile = {
  id: 'work-api',
  label: 'Work API',
  provider: 'google-vertex',
  credentialRef: '/fixture/google-adc.json',
  projectId: 'fixture-project',
  region: 'global',
  models: [
    { id: 'old-model', label: 'Old model', reasoningEfforts: ['high'] },
    { id: 'new-model', label: 'New model', reasoningEfforts: ['high'] },
  ],
};

const responses = vi.hoisted(() => ({
  prepare: vi.fn(),
  track: vi.fn(),
  abandon: vi.fn(),
  interrupt: vi.fn(),
  isRunning: vi.fn(() => false),
}));

vi.mock('../responses-chat-session.js', () => ({
  getResponsesRuntime: () => responses,
  openResponsesChat: vi.fn(),
  trackResponsesProviderAdmission: responses.track,
}));

describe('active deferred Gemini provider admission', () => {
  const clientId = 'provider-admission-client';
  let root: string;
  let chat: typeof import('../chat.js');

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mitzo-provider-admission-'));
    const profilesPath = join(root, 'account-profiles.json');
    writeFileSync(profilesPath, JSON.stringify([geminiProfile]));
    vi.stubEnv('REPO_PATH', root);
    vi.stubEnv('WORKTREE_ENABLED', 'false');
    vi.stubEnv('MITZO_ACCOUNT_PROFILES_FILE', profilesPath);
    chat = await import('../chat.js');
  });

  beforeEach(() => {
    responses.prepare.mockReset();
    responses.track.mockReset();
    responses.abandon.mockReset();
    responses.interrupt.mockReset();
    responses.isRunning.mockReset();
    responses.isRunning.mockReturnValue(false);
    chat.registry.abort(clientId);
  });

  afterAll(() => {
    chat.registry.abort(clientId);
    chat.eventStore.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('reuses the durable admission without a second provider preparation or queue push', async () => {
    const push = vi.fn();
    const sessionId = 'session-1';
    chat.registry.register(clientId, {
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    chat.registry.get(clientId)!.inputQueue = { push, close: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });

    await expect(
      chat.sendToChat(clientId, 'answer this', undefined, undefined, 'command-1'),
    ).resolves.toBe(true);
    await expect(
      chat.sendToChat(clientId, 'answer this', undefined, undefined, 'command-1'),
    ).resolves.toBe(true);

    expect(responses.prepare).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledOnce();
    const queued = push.mock.calls[0][0] as Record<string, unknown>;
    expect(queued.providerAdmission).toMatchObject({
      duplicate: false,
      requestFingerprint: expect.any(String),
      token: { sessionId },
    });
  });

  it('reuses an exact model-switch retry after session selection changes', async () => {
    const push = vi.fn();
    const sessionId = 'session-model-retry';
    const binding = new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model');
    chat.registry.register(clientId, {
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      model: 'old-model',
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    chat.registry.get(clientId)!.inputQueue = { push, close: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: binding,
      selectedModel: 'old-model',
      reasoningEffort: 'high',
    });

    await expect(
      chat.sendToChat(
        clientId,
        'switch models',
        undefined,
        undefined,
        'command-model-switch',
        'new-model',
      ),
    ).resolves.toBe(true);
    await expect(
      chat.sendToChat(
        clientId,
        'switch models',
        undefined,
        undefined,
        'command-model-switch',
        'new-model',
      ),
    ).resolves.toBe(true);

    expect(responses.prepare).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledOnce();
    expect(chat.registry.get(clientId)?.model).toBe('new-model');
  });

  it('rejects a changed request before a second provider preparation', async () => {
    const push = vi.fn();
    const sessionId = 'session-2';
    chat.registry.register(clientId, {
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    chat.registry.get(clientId)!.inputQueue = { push, close: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });

    await chat.sendToChat(clientId, 'first prompt', undefined, undefined, 'command-2');
    await expect(
      chat.sendToChat(clientId, 'changed prompt', undefined, undefined, 'command-2'),
    ).rejects.toThrow(/fingerprint/i);

    expect(responses.prepare).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledOnce();
  });

  it('rejects a conflicting interrupt before stopping the active turn', async () => {
    const push = vi.fn();
    const interrupt = vi.fn().mockResolvedValue(undefined);
    const sessionId = 'session-interrupt-conflict';
    chat.registry.register(clientId, {
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    const session = chat.registry.get(clientId)!;
    session.inputQueue = { push, close: vi.fn() };
    session.queryInstance = { interrupt, close: vi.fn(), stopTask: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });

    await chat.sendToChat(clientId, 'first prompt', undefined, undefined, 'interrupt-command');
    await expect(
      chat.interruptChat(clientId, 'changed prompt', undefined, undefined, 'interrupt-command'),
    ).rejects.toThrow(/fingerprint/i);

    expect(interrupt).not.toHaveBeenCalled();
    expect(responses.prepare).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledOnce();
  });

  it('treats an exact interrupt retry as a no-op', async () => {
    const push = vi.fn();
    const interrupt = vi.fn().mockResolvedValue(undefined);
    const sessionId = 'session-interrupt-duplicate';
    chat.registry.register(clientId, {
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    const session = chat.registry.get(clientId)!;
    session.inputQueue = { push, close: vi.fn() };
    session.queryInstance = { interrupt, close: vi.fn(), stopTask: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });

    await chat.sendToChat(clientId, 'same prompt', undefined, undefined, 'duplicate-interrupt');
    await expect(
      chat.interruptChat(clientId, 'same prompt', undefined, undefined, 'duplicate-interrupt'),
    ).resolves.toBe(true);

    expect(interrupt).not.toHaveBeenCalled();
    expect(responses.prepare).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledOnce();
  });

  it('carries a reply quote through an interrupt into the sent Gemini prompt', async () => {
    const push = vi.fn();
    const interrupt = vi.fn().mockResolvedValue(undefined);
    const sessionId = 'session-interrupt-reply';
    const accountBinding = new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model');
    chat.registry.register(clientId, {
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      sessionAllowList: new Set(),
      accountBinding,
    });
    const session = chat.registry.get(clientId)!;
    session.inputQueue = { push, close: vi.fn() };
    session.queryInstance = { interrupt, close: vi.fn(), stopTask: vi.fn() };
    chat.eventStore.upsertSession({ sessionId, accountBinding });
    chat.eventStore.append(sessionId, 'user_message', {
      v: 2,
      type: 'user_message',
      ts: Date.now(),
      messageId: 'reply-source',
      text: 'The earlier message being quoted',
    });

    await expect(
      chat.interruptChat(
        clientId,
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

    expect(interrupt).toHaveBeenCalledOnce();
    expect(responses.prepare).toHaveBeenCalledOnce();
    expect(responses.prepare.mock.calls[0][0]).toBe('reply-interrupt');
    for (const sent of [
      JSON.stringify(responses.prepare.mock.calls[0][1]),
      JSON.stringify(push.mock.calls[0][0]),
    ]) {
      expect(sent).toContain('<mitzo_message_reply>');
      expect(sent).toContain('The earlier message being quoted');
      expect(sent).toContain('Change of plan');
    }
    expect(chat.eventStore.getMessageReplyContext(sessionId, 'reply-interrupt')).toMatchObject({
      messageId: 'reply-source',
      text: 'The earlier message being quoted',
    });

    // An exact retry is recognised as the same admitted command.
    await expect(
      chat.interruptChat(
        clientId,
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
    expect(interrupt).toHaveBeenCalledOnce();
    expect(responses.prepare).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledOnce();
  });

  it('refuses unsupported Gemini images before durable admission, preparation or queue visibility', async () => {
    const push = vi.fn(),
      send = vi.fn(),
      sessionId = 'session-images';
    const accountBinding = new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model');
    chat.registry.register(clientId, {
      transport: { send, isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      sessionAllowList: new Set(),
      accountBinding,
    });
    chat.registry.get(clientId)!.inputQueue = { push, close: vi.fn() };
    chat.eventStore.upsertSession({ sessionId, accountBinding });
    const images = [{ data: Buffer.from('same-image').toString('base64'), mediaType: 'image/png' }];
    expect(
      await chat.sendToChat(clientId, 'inspect this', images, undefined, 'command-images'),
    ).toBe(false);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Gemini image attachments are not yet supported' }),
    );
    expect(responses.prepare).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(chat.eventStore.getExecutionAdmission(sessionId, 'command-images')).toBeUndefined();
  });

  it('does not create an execution when a legacy transcript message already exists', async () => {
    const push = vi.fn();
    const sessionId = 'session-legacy';
    chat.registry.register(clientId, {
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    chat.registry.get(clientId)!.inputQueue = { push, close: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    chat.eventStore.append(sessionId, 'user_message', {
      v: 2,
      type: 'user_message',
      ts: Date.now(),
      messageId: 'legacy-command',
      text: 'already stored',
    });

    await expect(
      chat.sendToChat(clientId, 'already stored', undefined, undefined, 'legacy-command'),
    ).resolves.toBe(true);

    expect(responses.prepare).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(chat.eventStore.getExecutionAdmission(sessionId, 'legacy-command')).toBeUndefined();
  });

  it('admits active provider sends that use a server-generated message ID', async () => {
    const push = vi.fn();
    const sessionId = 'session-generated-id';
    chat.registry.register(clientId, {
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    chat.registry.get(clientId)!.inputQueue = { push, close: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });

    await expect(chat.sendToChat(clientId, 'generated identity')).resolves.toBe(true);

    const queued = push.mock.calls[0][0] as {
      mitzoMessageId: string;
      providerAdmission?: { token: { sessionId: string } };
    };
    expect(queued.providerAdmission?.token.sessionId).toBe(sessionId);
    expect(chat.eventStore.getExecutionAdmission(sessionId, queued.mitzoMessageId)).toBeDefined();
  });

  it('terminalizes and clears preparation when acknowledgement throws', async () => {
    const sessionId = 'session-ack-failure';
    const binding = new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model');
    chat.registry.register(clientId, {
      transport: {
        send: vi.fn(() => {
          throw new Error('socket closed');
        }),
        isOpen: () => true,
      },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      model: 'old-model',
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    chat.registry.get(clientId)!.inputQueue = { push: vi.fn(), close: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: binding,
      selectedModel: 'old-model',
      reasoningEffort: 'high',
    });

    await expect(
      chat.sendToChat(
        clientId,
        'cannot acknowledge',
        undefined,
        undefined,
        'ack-failure',
        'new-model',
      ),
    ).rejects.toThrow('socket closed');

    expect(responses.abandon).toHaveBeenCalledWith('ack-failure');
    expect(responses.interrupt).not.toHaveBeenCalled();
    expect(chat.eventStore.getSession(sessionId)).toMatchObject({
      executionPhase: 'TERMINAL',
      executionTerminalReason: 'startup_failed',
      selectedModel: 'old-model',
      reasoningEffort: 'high',
    });
    expect(chat.registry.get(clientId)?.model).toBe('old-model');
  });

  it('does not expose a prepared command when selection persistence fails', async () => {
    const push = vi.fn();
    const sessionId = 'session-selection-storage-failure';
    const binding = new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model');
    chat.registry.register(clientId, {
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      model: 'old-model',
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    chat.registry.get(clientId)!.inputQueue = { push, close: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: binding,
      selectedModel: 'old-model',
      reasoningEffort: 'high',
    });
    const upsert = vi.spyOn(chat.eventStore, 'upsertSession').mockImplementationOnce(() => {
      throw new Error('selection storage failed');
    });

    try {
      await expect(
        chat.sendToChat(
          clientId,
          'persist selection first',
          undefined,
          undefined,
          'selection-storage-failure',
          'new-model',
        ),
      ).rejects.toThrow('selection storage failed');
    } finally {
      upsert.mockRestore();
    }

    expect(push).not.toHaveBeenCalled();
    expect(responses.abandon).toHaveBeenCalledWith('selection-storage-failure');
    expect(responses.interrupt).not.toHaveBeenCalled();
    expect(chat.registry.get(clientId)?.model).toBe('old-model');
    expect(chat.eventStore.getSession(sessionId)).toMatchObject({
      executionPhase: 'TERMINAL',
      executionTerminalReason: 'startup_failed',
      selectedModel: 'old-model',
      reasoningEffort: 'high',
    });
  });

  it('abandons preparation even when startup-failure persistence also fails', async () => {
    const sessionId = 'session-double-storage-failure';
    chat.registry.register(clientId, {
      transport: {
        send: vi.fn(() => {
          throw new Error('socket closed');
        }),
        isOpen: () => true,
      },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    chat.registry.get(clientId)!.inputQueue = { push: vi.fn(), close: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    const transition = vi
      .spyOn(chat.eventStore, 'transitionExecution')
      .mockImplementationOnce(() => {
        throw new Error('execution storage failed');
      });

    try {
      await expect(
        chat.sendToChat(
          clientId,
          'cannot acknowledge or terminalize',
          undefined,
          undefined,
          'double-storage-failure',
        ),
      ).rejects.toThrow('socket closed');
    } finally {
      transition.mockRestore();
      chat.eventStore.recoverOrphanedExecutions();
    }

    expect(responses.abandon).toHaveBeenCalledWith('double-storage-failure');
  });

  it('rejects a retry when resolved context-block content changes', async () => {
    const push = vi.fn();
    const sessionId = 'session-context-change';
    const contextPath = join(root, 'context.md');
    writeFileSync(contextPath, 'first context');
    writeFileSync(
      join(root, '.mitzo.json'),
      JSON.stringify({ contextBlocks: { attached: 'context.md' } }),
    );
    chat.registry.register(clientId, {
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    chat.registry.get(clientId)!.inputQueue = { push, close: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    const now = vi.spyOn(Date, 'now').mockReturnValue(9_000_000_000_000_000);

    try {
      await chat.sendToChat(clientId, 'use context', undefined, ['attached'], 'context-command');
      writeFileSync(contextPath, 'changed context');
      now.mockReturnValue(9_000_000_000_006_000);
      await expect(
        chat.sendToChat(clientId, 'use context', undefined, ['attached'], 'context-command'),
      ).rejects.toThrow(/fingerprint/i);
    } finally {
      now.mockRestore();
    }

    expect(responses.prepare).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledOnce();
  });

  it('does not poison durable admission when the native runtime is busy', async () => {
    const sessionId = 'session-busy';
    responses.isRunning.mockReturnValue(true);
    chat.registry.register(clientId, {
      transport: { send: vi.fn(), isOpen: () => true },
      abortController: new AbortController(),
      mode: 'agent',
      sessionId,
      cwd: root,
      sessionAllowList: new Set(),
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });
    chat.registry.get(clientId)!.inputQueue = { push: vi.fn(), close: vi.fn() };
    chat.eventStore.upsertSession({
      sessionId,
      accountBinding: new AccountProfiles([geminiProfile]).resolve('work-api', 'old-model'),
    });

    await expect(
      chat.sendToChat(clientId, 'busy command', undefined, undefined, 'busy-command'),
    ).resolves.toBe(false);

    expect(responses.prepare).not.toHaveBeenCalled();
    expect(chat.eventStore.getExecutionAdmission(sessionId, 'busy-command')).toBeUndefined();
  });
});
