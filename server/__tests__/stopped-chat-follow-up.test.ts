import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionLaunchConfig } from '@mitzo/protocol';
import {
  createStoppedChatFollowUp,
  createStoppedChatFollowUpRuntime,
  stoppedTurnRequestId,
} from '../stopped-chat-follow-up.js';
import { NotificationStore } from '../notification-store.js';
import { NotificationCenter, setNotificationCenter } from '../notification-center.js';
import { SeatStore } from '../seat-store.js';
import { needsYouView } from '../seat-needs-you.js';
import { SessionLaunchStore } from '../session-launch-store.js';
import { SessionPromptStore } from '../session-prompt-store.js';
import { sessionPromptText } from '../session-prompt-dispatch.js';

const launchConfig = {
  version: 1,
  runtime: {
    version: 1,
    account: { accountId: 'personal', model: 'fixture-model', reasoningEffort: 'high' },
    accountReference: { accountId: 'personal', provider: 'openai-codex', profileRevision: 'v1' },
    agentProfile: { kind: 'builtin', profileId: 'default-mitzo', revision: 1 },
    execution: { location: 'local', targetId: 'mac' },
  },
  mode: 'agent',
  isolation: true,
  repositoryWorkspaceId: null,
  contextBlocks: [],
  extraTools: [],
} as unknown as SessionLaunchConfig;

const login = { id: 'login-current', expiresAt: Date.now() + 60_000 };
function fixture(overrides: Partial<Parameters<typeof createStoppedChatFollowUp>[0]> = {}) {
  const deps = {
    sessionTitle: vi.fn((id: string) => (id === 'child' ? 'kernel-v1.md r17' : undefined)),
    notify: vi.fn(),
    resolve: vi.fn(),
    requester: vi.fn((): string | undefined => 'seat-term'),
    currentLogin: vi.fn((id: string) => (id === login.id ? login : undefined)),
    wake: vi.fn(),
    ...overrides,
  };
  return { deps, followUp: createStoppedChatFollowUp(deps) };
}
const turn = {
  sessionId: 'child',
  commandId: 'cmd-1',
  cause: 'runtime_ended',
  uncertainOperations: 1,
  authSessionId: login.id,
};

describe('stopped chat follow-up', () => {
  it('raises Needs you for the requesting seat and wakes the requester once per command', () => {
    const { deps, followUp } = fixture();
    followUp.stopped(turn);
    expect(deps.notify).toHaveBeenCalledWith({
      sessionId: 'child',
      commandId: 'cmd-1',
      relatedSessionId: 'seat-term',
      title: 'kernel-v1.md r17 stopped',
      body: expect.stringMatching(
        /stopped mid-turn because its agent process stopped unexpectedly\. Nothing was re-run\. 1 tool call may or may not have taken effect.*Open it and send a message/,
      ),
    });
    const requestId = stoppedTurnRequestId('child', 'cmd-1');
    expect(requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(stoppedTurnRequestId('child', 'cmd-2')).not.toBe(requestId);
    expect(deps.wake).toHaveBeenCalledWith(
      {
        requestId,
        sessionId: 'seat-term',
        text: expect.stringMatching(/"kernel-v1\.md r17" \(child\), stopped mid-turn/),
      },
      login,
      'child',
    );
    // The requester is told the operator continues it, not invited to message it.
    const text = vi.mocked(deps.wake).mock.calls[0]![0].text;
    expect(text).toMatch(/operator has been asked in Needs you to check it and continue it/);
    expect(text).not.toMatch(/sends? it a message/);
  });

  // 00:39: the login itself expired, so nothing could be woken until a sign-in.
  it('still raises Needs you but defers the wake when the login is no longer current', () => {
    const { deps, followUp } = fixture();
    followUp.stopped({ ...turn, cause: 'operator_login_expired', authSessionId: 'login-expired' });
    expect(deps.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringMatching(/because the Mitzo sign-in that started it expired/),
      }),
    );
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it('wakes nobody for a chat that no other chat started, or that started itself', () => {
    for (const requester of [undefined, 'child']) {
      const { deps, followUp } = fixture({ requester: vi.fn(() => requester) });
      followUp.stopped(turn);
      expect(deps.notify).toHaveBeenCalledOnce();
      expect(deps.wake).not.toHaveBeenCalled();
    }
  });

  it('says when Mitzo could not tell which tool calls were running', () => {
    const { deps, followUp } = fixture();
    followUp.stopped({ ...turn, uncertainOperations: undefined });
    expect(vi.mocked(deps.notify).mock.calls[0]![0].body).toMatch(
      /could not tell which tool calls/,
    );
  });

  it('keeps each step independent: a failing notice, lookup or wake never throws', () => {
    const { deps, followUp } = fixture({
      notify: vi.fn(() => {
        throw Error('notifications unavailable');
      }),
      sessionTitle: vi.fn(() => {
        throw Error('store closed');
      }),
      wake: vi.fn(() => {
        throw Error('recipient removed');
      }),
      resolve: vi.fn(() => {
        throw Error('store closed');
      }),
    });
    expect(() => followUp.stopped(turn)).not.toThrow();
    expect(deps.wake).toHaveBeenCalledOnce();
    expect(() => followUp.resumed('child', 'operator-next')).not.toThrow();
  });

  // Only the operator has been asked to check the uncertain tool calls.
  it('resolves the chat only when the operator sends its next message', () => {
    const { deps, followUp } = fixture();
    for (const automated of [
      'session-prompt:requester-notice',
      'agent-message:peer',
      'collaboration:group',
    ])
      followUp.resumed('child', automated);
    expect(deps.resolve).not.toHaveBeenCalled();
    followUp.resumed('child', '9b2c4f1e-browser-id');
    expect(deps.resolve).toHaveBeenCalledWith('child');
  });
});

// The production wiring app.ts installs, against the real stores.
it('raises the stop in its requesting seat and notifies the requester as Mitzo, through the production stores', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stopped-chat-'));
  const launches = new SessionLaunchStore(join(dir, 'events.db'));
  const prompts = new SessionPromptStore(join(dir, 'prompts.db'));
  const seats = new SeatStore(join(dir, 'seats.db'));
  const notifications = new NotificationStore(':memory:');
  const center = new NotificationCenter(notifications, {
    push: vi.fn(),
    changed() {},
    configured: () => true,
    devices: () => 1,
    sessionTitle: () => undefined,
  });
  setNotificationCenter(center);
  try {
    seats.createSeat({ id: 'cos', title: 'Chief of Staff', telosItemId: '9023449ff7a06d01' });
    seats.startTerm({
      seatId: 'cos',
      chatId: 'term-1',
      reason: 'first',
      expectedTerm: 0,
      requestId: crypto.randomUUID(),
    });
    // The seat term approved a StartSession for `child`; a seat rotation
    // started `rotated` (its source is not a chat).
    for (const [source, child] of [
      ['term-1', 'child'],
      ['seat-rotation:r1', 'rotated'],
    ] as const) {
      const proposal = {
        operatorId: 'user',
        sourceSessionId: source,
        requestId: crypto.randomUUID(),
        title: 'r17 author',
        prompt: 'Write r17.',
        configuration: launchConfig,
      };
      const record = launches.propose(proposal);
      launches.approve(record.proposalId, 'user', proposal, record.revision);
      launches.markPrepared(record.proposalId, child, `preparation-${child}`);
    }
    const followUp = createStoppedChatFollowUpRuntime({
      launches: () => launches,
      sessionTitle: (id) => (id === 'child' ? 'r17 author' : undefined),
      currentLogin: (id) => (id === login.id ? login : undefined),
      prompts: () => prompts,
    });

    followUp.stopped(turn);
    followUp.stopped({ ...turn, sessionId: 'rotated' });
    // A repeated settlement raises and queues nothing new.
    followUp.stopped(turn);

    const seatView = () =>
      needsYouView({
        seatId: 'cos',
        seats,
        inbox: { reconcile() {}, store: notifications },
        sessionTitle: () => undefined,
        scope: 'seat',
      }).items.map((item) => [item.id, item.relation]);
    expect(seatView()).toEqual([['stopped:child:cmd-1', 'worker']]);
    expect(notifications.get('stopped:rotated:cmd-1')).toMatchObject({ resolvedAt: null });
    expect(notifications.get('stopped:rotated:cmd-1')).not.toHaveProperty('relatedSessionId');

    // One notice, to the seat term only, attributed to Mitzo rather than the
    // stopped chat, and never inviting a reply to it.
    const [notice, ...others] = prompts.deliveries();
    expect(others).toEqual([]);
    expect(notice).toMatchObject({
      kind: 'agent',
      attribution: 'mitzo',
      senderSessionId: null,
      aboutSessionId: 'child',
      recipientSessionId: 'term-1',
      state: 'pending',
    });
    const text = sessionPromptText(notice!);
    expect(text).toMatch(/^Mitzo system notice about session child\n/);
    expect(text).not.toMatch(/Agent message from|Reply to session/);

    // The notice's own turn (or any automated one) leaves the stop raised;
    // the operator's next message in the chat clears it.
    followUp.resumed('child', notice!.commandId);
    expect(seatView()).toEqual([['stopped:child:cmd-1', 'worker']]);
    followUp.resumed('child', 'operator-next');
    expect(seatView()).toEqual([]);
    expect(notifications.get('stopped:rotated:cmd-1')).toMatchObject({ resolvedAt: null });
  } finally {
    center.close();
    notifications.close();
    seats.close();
    prompts.close();
    launches.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
