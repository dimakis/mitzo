import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildPermissionHandler,
  SessionRegistry,
  permissionDisplayInput,
  ntfy,
  pushover as pushoverTransport,
  githubCommandConsentDescription,
} from '@mitzo/harness';
import { registerPending, resolvePending, removePending } from '../permissions.js';
import { NotificationStore, type ChatProgress } from '../notification-store.js';
import { NotificationCenter, nextDeliveryAt } from '../notification-center.js';
import type { PermissionRequest } from '@mitzo/protocol';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isConfigured as legacyConfigured,
  sendPermissionNotification as legacySend,
} from '../pushover.js';
vi.mock('../pushover.js', () => ({
  isConfigured: vi.fn(() => false),
  sendPermissionNotification: vi.fn(async () => true),
}));
vi.mock('../notify.js', () => ({
  isConfigured: vi.fn(() => false),
  sendPermissionNotification: vi.fn(async () => true),
}));

const request: PermissionRequest = {
  permId: 'notify-perm',
  toolName: 'Bash',
  toolInput: 'npm test',
  sessionId: 'notify-session',
  expiresAt: Date.now() + 60000,
};
function setup(
  devices = () => 1,
  badge?: (count: number) => Promise<'accepted' | 'failed' | 'unavailable'>,
  title = 'Fix notifications',
) {
  const store = new NotificationStore(':memory:');
  const push = vi.fn().mockResolvedValue({ status: 'accepted', acceptedDevices: [] });
  const changed = vi.fn();
  const center = new NotificationCenter(store, {
    push,
    changed,
    configured: () => true,
    devices,
    badge,
    sessionTitle: () => title,
  });
  return { store, center, push, changed };
}
describe('central notification delivery', () => {
  it('delivers an oversized Pushover preview through the real transport as a review-only alert', async () => {
    const { center, store, push } = setup(() => 0, undefined, 't'.repeat(80));
    const permId = 'pushover-preview-limit';
    vi.stubEnv('PUSHOVER_API_TOKEN', 'fixture-token');
    vi.stubEnv('PUSHOVER_USER_KEY', 'fixture-user');
    vi.stubEnv('BASE_URL', 'https://mitzo.example');
    const fetch = vi.fn(async (_url: unknown, options: { body: string }) => {
      const body = JSON.parse(options.body);
      const ok = body.message.length <= 1024 && body.title.length <= 250;
      return { ok, status: ok ? 200 : 400 };
    });
    vi.stubGlobal('fetch', fetch);
    vi.mocked(legacyConfigured).mockReturnValue(true);
    vi.mocked(legacySend).mockImplementation(pushoverTransport.sendPermissionNotification);
    store.setPreferences({ sensitivePreviews: true });
    try {
      registerPending(
        permId,
        'Bash',
        vi.fn(),
        { command: 'x'.repeat(765) },
        'elevated',
        request.sessionId,
        {
          ...request,
          permId,
          toolInput: 'x'.repeat(765),
          sessionGrantDescription: githubCommandConsentDescription('dimakis/mitzo'),
        },
      );
      await center.flush();
      expect(legacySend).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(String),
        permId,
        request.sessionId,
        { reviewOnly: true },
      );
      expect(vi.mocked(legacySend).mock.lastCall![1].length).toBeGreaterThan(1024);
      expect(fetch).toHaveBeenCalledOnce();
      const body = JSON.parse(fetch.mock.calls[0][1].body);
      expect(body.message).toBe('Open Mitzo to review this notification.');
      expect(body.url).toBe(`https://mitzo.example/chat/${request.sessionId}`);
      expect(body.url_title).toBe('Open Mitzo');
      expect(store.deliveredDevices(`permission:${permId}`)).toEqual(['legacy:pushover']);
      expect(push).not.toHaveBeenCalled();
    } finally {
      removePending(permId);
      center.close();
      store.close();
      vi.mocked(legacyConfigured).mockReturnValue(false);
      vi.mocked(legacySend).mockReset().mockResolvedValue(true);
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it('delivers every distinct approval across batches, including another chat and a question', async () => {
    const { center, store, push } = setup();
    const ids = Array.from({ length: 28 }, (_, index) => `deferred-${index}`);
    try {
      registerPending(ids[0], 'Bash', vi.fn(), {}, 'elevated', request.sessionId, {
        ...request,
        permId: ids[0],
      });
      await center.flush();
      for (const [index, permId] of ids.slice(1).entries()) {
        const sessionId = index === 25 ? 'another-chat' : request.sessionId;
        registerPending(permId, 'Bash', vi.fn(), {}, 'elevated', sessionId, {
          ...request,
          permId,
          sessionId,
          ...(index === 26
            ? {
                questions: [
                  {
                    id: 'q',
                    header: 'Target',
                    question: 'Which target?',
                    options: [],
                    multiSelect: false,
                  },
                ],
              }
            : {}),
        });
      }
      await center.flush();
      await center.flush();
      expect(push.mock.calls.map(([message]) => message.data.notificationId)).toEqual(
        ids.map((id) => `permission:${id}`),
      );
    } finally {
      ids.forEach((id) => removePending(id));
      center.close();
      store.close();
    }
  });

  it('delivers concurrent decisions in one chat once each without waiting for a response', async () => {
    const { center, store, push } = setup();
    const ids = ['coalesced-first', 'coalesced-pending'];
    try {
      for (const permId of ids)
        registerPending(permId, 'Bash', vi.fn(), {}, 'elevated', request.sessionId, {
          ...request,
          permId,
        });
      await center.flush();
      expect(push).toHaveBeenCalledTimes(2);
      await center.flush();
      expect(push).toHaveBeenCalledTimes(2);
      resolvePending(ids[0], 'once');
      await center.flush();
      expect(push).toHaveBeenCalledTimes(2);
      expect(push.mock.calls[1][0].data.notificationId).toBe(`permission:${ids[1]}`);
    } finally {
      ids.forEach((id) => removePending(id));
      center.close();
      store.close();
    }
  });

  it('does not switch to legacy alerts after a partial native delivery', async () => {
    vi.useFakeTimers();
    let devices = 2;
    const { center, store, push } = setup(() => devices);
    vi.mocked(legacyConfigured).mockReturnValue(true);
    vi.mocked(legacySend).mockClear();
    push.mockResolvedValueOnce({ status: 'failed', acceptedDevices: ['native-device'] });
    const permId = 'partial-native';
    try {
      registerPending(permId, 'Bash', vi.fn(), {}, 'elevated', request.sessionId, {
        ...request,
        permId,
        expiresAt: Date.now() + 120000,
      });
      await center.flush();
      devices = 0;
      vi.advanceTimersByTime(60000);
      await center.flush();
      expect(legacySend).not.toHaveBeenCalled();
      expect(store.deliveredDevices(`permission:${permId}`)).toEqual(['native-device']);
      devices = 2;
      await center.flush();
      expect(push).toHaveBeenCalledTimes(2);
      expect(push.mock.calls[1][0].deliveredDevices).toEqual(['native-device']);
    } finally {
      removePending(permId);
      center.close();
      store.close();
      vi.mocked(legacyConfigured).mockReturnValue(false);
      vi.useRealTimers();
    }
  });

  it('prevents the shared provider handler from independently sending legacy alerts', async () => {
    vi.useFakeTimers();
    const configured = vi.spyOn(ntfy, 'isConfigured').mockReturnValue(true);
    const send = vi.spyOn(ntfy, 'sendPermissionNotification').mockResolvedValue(true);
    const { center, store } = setup();
    const registry = new SessionRegistry();
    const abort = new AbortController();
    registry.register('delivery-client', {
      sessionId: 'delivery-session',
      mode: 'agent',
      abortController: abort,
      sessionAllowList: new Set(),
      transport: { send() {}, isOpen: () => true },
    });
    const pending = buildPermissionHandler('delivery-client', registry)(
      'Bash',
      { command: 'npm test' },
      { signal: abort.signal, toolUseID: 'tool' },
    );
    try {
      await vi.advanceTimersByTimeAsync(10_001);
      expect(store.feed('needs').items).toHaveLength(1);
      expect(send).not.toHaveBeenCalled();
    } finally {
      abort.abort();
      await pending;
      registry.dispose();
      center.close();
      store.close();
      configured.mockRestore();
      send.mockRestore();
      vi.useRealTimers();
    }
  });

  it('retains failed legacy delivery for a bounded retry without claiming acceptance', async () => {
    const { center, store } = setup(() => 0);
    vi.mocked(legacyConfigured).mockReturnValue(true);
    vi.mocked(legacySend).mockResolvedValueOnce(false);
    const permId = 'legacy-failed';
    try {
      registerPending(permId, 'Bash', vi.fn(), {}, 'elevated', request.sessionId, {
        ...request,
        permId,
      });
      await center.flush();
      expect(store.deliveredDevices(`permission:${permId}`)).toEqual([]);
      expect(store.attempts(`permission:${permId}`)).toBe(1);
      expect(store.feed('needs').items).toHaveLength(1);
    } finally {
      removePending(permId);
      center.close();
      store.close();
      vi.mocked(legacyConfigured).mockReturnValue(false);
    }
  });

  it('delivers each legacy approval through preferences, and prefers native push', async () => {
    let devices = 0;
    const { center, store, push } = setup(() => devices);
    const ids = ['legacy-muted', 'legacy-first', 'legacy-second', 'legacy-native'];
    vi.mocked(legacyConfigured).mockReturnValue(true);
    vi.mocked(legacySend).mockClear();
    const add = (permId: string, sessionId = request.sessionId) =>
      registerPending(permId, 'Bash', vi.fn(), {}, 'elevated', sessionId, {
        ...request,
        permId,
        sessionId,
      });
    try {
      store.setPreferences({ approvals: false });
      add(ids[0]);
      await center.flush();
      expect(legacySend).not.toHaveBeenCalled();
      store.setPreferences({ approvals: true });
      add(ids[1]);
      add(ids[2]);
      await center.flush();
      expect(legacySend).toHaveBeenCalledTimes(2);
      expect(legacySend).toHaveBeenCalledWith(
        'Mitzo needs your approval',
        'Open Mitzo to review this notification.',
        ids[1],
        request.sessionId,
        { reviewOnly: true },
      );
      devices = 1;
      add(ids[3], 'native-session');
      await center.flush();
      expect(push).toHaveBeenCalledTimes(1);
      expect(legacySend).toHaveBeenCalledTimes(2);
    } finally {
      ids.forEach((id) => removePending(id));
      center.close();
      store.close();
      vi.mocked(legacyConfigured).mockReturnValue(false);
    }
  });

  it('deduplicates each request across restart while allowing new decisions after expiry', async () => {
    const f = setup();
    let center = f.center;
    const ids = ['episode-first', 'episode-parallel', 'episode-retry', 'episode-after-read'];
    const add = (permId: string) =>
      registerPending(permId, 'Bash', vi.fn(), {}, 'elevated', request.sessionId, {
        ...request,
        permId,
      });
    try {
      add(ids[0]);
      add(ids[1]);
      await center.flush();
      expect(f.push).toHaveBeenCalledTimes(2);
      expect(f.store.feed('needs').items).toHaveLength(2);
      center.close();
      center = new NotificationCenter(f.store, {
        push: f.push,
        changed: f.changed,
        configured: () => true,
        devices: () => 1,
        sessionTitle: () => 'Fix notifications',
      });
      await center.flush();
      expect(f.push).toHaveBeenCalledTimes(2);
      removePending(ids[0]);
      removePending(ids[1]);
      center.close();
      center = new NotificationCenter(f.store, {
        push: f.push,
        changed: f.changed,
        configured: () => true,
        devices: () => 1,
        sessionTitle: () => 'Fix notifications',
      });
      add(ids[2]);
      await center.flush();
      expect(f.push).toHaveBeenCalledTimes(3);
      expect(f.store.feed('needs').items.map((item) => item.permId)).toEqual([ids[2]]);
      f.store.markRead(`permission:${ids[0]}`);
      add(ids[3]);
      await center.flush();
      expect(f.push).toHaveBeenCalledTimes(4);
    } finally {
      ids.forEach((id) => removePending(id));
      center.close();
      f.store.close();
    }
  });

  it('does not coalesce separate chats, questions or requests after an explicit decision', async () => {
    const { center, store, push } = setup();
    const ids = ['attention-one', 'attention-other', 'attention-question', 'attention-new'];
    try {
      for (const [index, permId] of ids.slice(0, 3).entries())
        registerPending(
          permId,
          'Bash',
          vi.fn(),
          {},
          'elevated',
          index === 1 ? 'other-session' : request.sessionId,
          {
            ...request,
            permId,
            sessionId: index === 1 ? 'other-session' : request.sessionId,
            ...(index === 2
              ? {
                  questions: [
                    {
                      id: 'q',
                      header: 'Target',
                      question: 'Which target?',
                      options: [],
                      multiSelect: false,
                    },
                  ],
                }
              : {}),
          },
        );
      await center.flush();
      expect(push).toHaveBeenCalledTimes(3);
      resolvePending(ids[0], 'once');
      registerPending(ids[3], 'Bash', vi.fn(), {}, 'elevated', request.sessionId, {
        ...request,
        permId: ids[3],
      });
      await center.flush();
      expect(push).toHaveBeenCalledTimes(4);
    } finally {
      ids.forEach((id) => removePending(id));
      center.close();
      store.close();
    }
  });

  it('keeps the notification owner active while an asynchronous source scan is pending', async () => {
    const { store, center } = setup();
    let finish!: (changed: boolean) => void;
    center.setAsyncInboxReconciler(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = center.reconcileAsync();
    try {
      expect(() => center.closeIdle()).toThrow('Notification owner active');
    } finally {
      finish(false);
      await pending.catch(() => {});
      center.close();
      store.close();
    }
  });
  it('does not manufacture completion alerts when there is no written result', async () => {
    const { store, center, push } = setup();
    try {
      center.turnComplete('s1', 1, '  ', 'Watch approvals', true);
      await center.flush();
      expect(push).not.toHaveBeenCalled();
      expect(store.get('turn:s1:1')).toBeUndefined();
    } finally {
      center.close();
      store.close();
    }
  });
  it.each(['closed', 'failed'])('keeps deferred approval refresh safe when %s', async (state) => {
    const { store, center, changed } = setup();
    const permId = `refresh-${state}`;
    try {
      registerPending(permId, 'Bash', vi.fn(), {}, 'elevated', request.sessionId, {
        ...request,
        permId,
      });
      changed.mockClear();
      expect(resolvePending(permId, 'deny')).toBe(true);
      if (state === 'closed') center.close();
      else
        changed.mockImplementation(() => {
          throw new Error('subscriber failed');
        });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(changed).toHaveBeenCalledTimes(state === 'closed' ? 0 : 1);
      expect(store.get(`permission:${permId}`)?.resolution).toBe('denied');
    } finally {
      removePending(permId);
      center.close();
      store.close();
    }
  });

  it('persists approval resolution immediately and coalesces auxiliary refresh after the response', async () => {
    const { store, center, changed } = setup();
    const ids = ['deferred-one', 'deferred-two'];
    try {
      for (const permId of ids)
        registerPending(permId, 'Bash', vi.fn(), {}, 'elevated', request.sessionId, {
          ...request,
          permId,
        });
      changed.mockClear();
      const feed = vi.spyOn(store, 'feed');
      const count = vi.spyOn(store, 'needsAttentionCount');
      for (const id of ids) expect(resolvePending(id, 'once')).toBe(true);
      expect(changed).not.toHaveBeenCalled();
      expect(feed).not.toHaveBeenCalled();
      expect(store.get(`permission:${ids[0]}`)?.resolution).toBe('allowed');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(changed).toHaveBeenCalledOnce();
      expect(feed).not.toHaveBeenCalled();
      expect(count).toHaveBeenCalledOnce();
    } finally {
      ids.forEach((id) => removePending(id));
      center.close();
      store.close();
    }
  });

  it.each([false, true])(
    'binds notification retention to the displayed scope and removes oversized details (%s)',
    async (oversized) => {
      const { store, center, push } = setup();
      store.setPreferences({ sensitivePreviews: true });
      const permId = `displayed-scope-${oversized}`;
      const description = oversized
        ? 'scope '.repeat(600)
        : 'Keep workspace shell checks allowed until this session ends.';
      try {
        registerPending(permId, 'Bash', vi.fn(), { command: 'npm test' }, 'elevated', 's1', {
          permId,
          toolName: 'Bash',
          toolInput: 'npm test',
          sessionId: 's1',
          approvalScope: 'session',
          sessionGrantDescription: description,
        });
        await center.flush();
        const message = push.mock.calls[0][0];
        if (oversized) {
          expect(message.category).toBe('SESSION_PERMISSION');
          expect(message.data.approvalSessionGrantDescription).toBeUndefined();
          expect(message.data.approvalInput).toBeUndefined();
        } else {
          expect(message.category).toBe('SESSION_APPROVAL');
          expect(message.body).toContain(description);
          expect(message.data.approvalSessionGrantDescription).toBe(description);
          expect(store.get(`permission:${permId}`)?.request?.sessionGrantDescription).toBe(
            description,
          );
        }
      } finally {
        removePending(permId);
        center.close();
        store.close();
      }
    },
  );

  afterEach(() => vi.useRealTimers());
  it('persists accepted devices across restart and excludes them from a partial alert retry', async () => {
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), 'notification-device-retry-'));
    const path = join(directory, 'notifications.db');
    let store = new NotificationStore(path);
    const push = vi
      .fn()
      .mockResolvedValueOnce({ status: 'failed', acceptedDevices: ['a'] })
      .mockResolvedValue({ status: 'accepted', acceptedDevices: ['b'] });
    const deps = {
      push,
      changed: vi.fn(),
      configured: () => true,
      devices: () => 2,
      sessionTitle: () => undefined,
    };
    let center = new NotificationCenter(store, deps);
    try {
      center.turnComplete('s1', 110, 'Done', 'Tests', true);
      await center.flush();
      center.close();
      store.close();
      store = new NotificationStore(path);
      center = new NotificationCenter(store, deps);
      vi.advanceTimersByTime(60000);
      await center.flush();
      expect(push).toHaveBeenCalledTimes(2);
      expect(push.mock.calls[1][0].deliveredDevices).toEqual(['a']);
      expect(store.due()).toHaveLength(0);
      await center.flush();
      expect(push).toHaveBeenCalledTimes(2);
    } finally {
      center.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it.each(['failed', 'throw'])(
    'retries an unchanged zero badge after a transient %s delivery and stops once accepted',
    async (failure) => {
      vi.useFakeTimers();
      const badge = vi.fn().mockResolvedValue('accepted');
      if (failure === 'throw') badge.mockRejectedValueOnce(new Error('APNs unavailable'));
      else badge.mockResolvedValueOnce('failed');
      const { store, center } = setup(() => 1, badge);
      await center.syncBadge();
      expect(badge).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(59999);
      await center.flush();
      expect(badge).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      await center.flush();
      expect(badge).toHaveBeenCalledTimes(2);
      expect(badge).toHaveBeenLastCalledWith(0);
      vi.advanceTimersByTime(120000);
      await center.flush();
      expect(badge).toHaveBeenCalledTimes(2);
      center.close();
      store.close();
    },
  );
  it.each(['resolved', 'expired', 'read'])(
    'does not send a later batched alert that becomes %s while an earlier push is in flight',
    async (change) => {
      vi.useFakeTimers();
      const { store, center, push } = setup();
      let finishFirst!: (result: { status: string; acceptedDevices: string[] }) => void;
      push.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
      );
      center.turnComplete('s1', 100, 'First', 'Tests', true);
      const later = { ...request, permId: `race-${change}`, expiresAt: Date.now() + 60000 };
      if (change === 'read') center.turnComplete('s1', 101, 'Later', 'Tests', true);
      else registerPending(later.permId, 'Bash', vi.fn(), {}, 'elevated', later.sessionId, later);
      const flushing = center.flush();
      expect(push).toHaveBeenCalledTimes(1);
      if (change === 'resolved') resolvePending(later.permId, 'deny');
      else if (change === 'expired') vi.advanceTimersByTime(60001);
      else store.markRead('turn:s1:101');
      finishFirst({ status: 'accepted', acceptedDevices: [] });
      await flushing;
      expect(push).toHaveBeenCalledTimes(1);
      expect(store.due()).toHaveLength(0);
      removePending(later.permId);
      center.close();
      store.close();
    },
  );
  it.each(['unavailable', 'no-device'])(
    'ages out queued informational pushes after %s without removing feed items',
    async (outage) => {
      vi.useFakeTimers();
      let deviceCount = outage === 'no-device' ? 0 : 1;
      const { store, center, push } = setup(() => deviceCount);
      push.mockResolvedValue({ status: 'unavailable', acceptedDevices: [] });
      center.turnComplete('s1', 90, 'Done', 'Tests', true);
      const testId = center.test();
      await center.flush();
      vi.advanceTimersByTime(13 * 60 * 60 * 1000);
      deviceCount = 1;
      push.mockClear().mockResolvedValue({ status: 'accepted', acceptedDevices: [] });
      await center.flush();
      expect(push).not.toHaveBeenCalled();
      expect(store.due()).toHaveLength(0);
      expect(store.get(testId)).toBeDefined();
      expect(store.get('turn:s1:90')).toMatchObject({ resolution: null });
      center.turnComplete('s1', 91, 'Fresh', 'Tests', true);
      center.test();
      await center.flush();
      expect(push).toHaveBeenCalledTimes(2);
      center.close();
      store.close();
    },
  );
  it('expires a queued test alert after five minutes while retaining a recent completion', async () => {
    vi.useFakeTimers();
    const { store, center, push } = setup();
    push.mockResolvedValue({ status: 'unavailable', acceptedDevices: [] });
    center.test();
    center.turnComplete('s1', 92, 'Done', 'Tests', true);
    await center.flush();
    vi.advanceTimersByTime(5 * 60 * 1000);
    push.mockClear().mockResolvedValue({ status: 'accepted', acceptedDevices: [] });
    await center.flush();
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][0].data.type).toBe('session');
    expect(store.due()).toHaveLength(0);
    center.close();
    store.close();
  });
  it.each([
    ['search', 'session', 'SESSION_SEARCH_PERMISSION'],
    ['fetch', 'request', 'SESSION_APPROVAL'],
    ['grant', 'conversation', 'SESSION_CONVERSATION_APPROVAL'],
  ] as const)(
    'selects actions appropriate to %s approval scope',
    async (operation, approvalScope, category) => {
      const { store, center, push } = setup();
      store.setPreferences({ sensitivePreviews: true });
      const permId = `category-${operation}`;
      registerPending(permId, 'RequestWebAccess', vi.fn(), { operation }, 'unknown', 's1', {
        permId,
        toolName: 'RequestWebAccess',
        toolInput: JSON.stringify({ operation }),
        sessionId: 's1',
        approvalScope,
      });
      await center.flush();
      expect(push.mock.calls[0][0].category).toBe(category);
      removePending(permId);
      center.close();
      store.close();
    },
  );
  it.each([false, true])(
    'quick approval requires the full request to be disclosed (previews: %s)',
    async (previews) => {
      const { store, center, push } = setup();
      store.setPreferences({ sensitivePreviews: previews });
      const toolInput = permissionDisplayInput('Bash', { command: 'echo exact-command' })!;
      registerPending(
        'visible-command',
        'Bash',
        vi.fn(),
        { command: toolInput },
        'elevated',
        's1',
        {
          permId: 'visible-command',
          toolName: 'Bash',
          toolInput,
          sessionId: 's1',
          approvalScope: 'request',
        },
      );
      await center.flush();
      const message = push.mock.calls[0][0];
      expect(message.category).toBe(previews ? 'SESSION_APPROVAL' : 'SESSION_PERMISSION');
      if (previews) {
        expect(message.body).toContain(toolInput);
        expect(message.data).toMatchObject({ approvalInput: toolInput, approvalToolName: 'Bash' });
      } else {
        expect(message.body).not.toContain(toolInput);
        expect(message.data.approvalInput).toBeUndefined();
      }
      removePending('visible-command');
      center.close();
      store.close();
    },
  );
  it.each([
    {},
    { timeout: 600000 },
    { dangerouslyDisableSandbox: true },
    { description: 'omitted details' },
  ])('checks all original Bash fields before quick approval (%j)', async (extra) => {
    const { store, center, push } = setup();
    const registry = new SessionRegistry();
    const abort = new AbortController();
    store.setPreferences({ sensitivePreviews: true });
    registry.register('owner', {
      sessionId: 's1',
      mode: 'agent',
      sessionAllowList: new Set(),
      abortController: abort,
      transport: { isOpen: () => true, send: vi.fn() },
    });
    const command = 'printf "exact command\\n"';
    const pending = buildPermissionHandler('owner', registry)(
      'Bash',
      { command, ...extra },
      {
        signal: abort.signal,
        toolUseID: 'real-bash',
        forcePrompt: true,
        approvalScope: 'request',
      },
    );
    try {
      await vi.waitFor(() => expect(store.feed('needs').needsYou).toBe(1));
      await center.flush();
      const quick = Object.keys(extra).length === 0;
      expect(push.mock.calls[0][0].category).toBe(
        quick ? 'SESSION_APPROVAL' : 'SESSION_PERMISSION',
      );
      if (quick)
        expect(push.mock.calls[0][0].data).toMatchObject({
          approvalInput: command,
          approvalToolName: 'Bash',
        });
      else expect(push.mock.calls[0][0].data.approvalInput).toBeUndefined();
      if (quick) expect(push.mock.calls[0][0].body).toContain(command);
      const item = store.feed('needs').items[0];
      resolvePending(item.permId!, 'once');
      expect(await pending).toMatchObject({
        behavior: 'allow',
        updatedInput: { command, ...extra },
      });
    } finally {
      abort.abort();
      await pending;
      registry.dispose();
      center.close();
      store.close();
    }
  });
  it.each(['oversized'])(
    'keeps %s requests review-only even with previews enabled',
    async (kind) => {
      const { store, center, push } = setup();
      store.setPreferences({ sensitivePreviews: true });
      registerPending('review-only', 'Bash', vi.fn(), {}, 'elevated', 's1', {
        permId: 'review-only',
        toolName: 'Bash',
        toolInput: kind === 'oversized' ? 'x'.repeat(2000) : '{}',
        sessionId: 's1',
      });
      await center.flush();
      expect(push.mock.calls[0][0].category).toBe('SESSION_PERMISSION');
      expect(push.mock.calls[0][0].data.approvalInput).toBeUndefined();
      removePending('review-only');
      center.close();
      store.close();
    },
  );
  it('captures and resolves permissions from any client without duplicate pushes', async () => {
    const { store, center, push } = setup();
    const resolve = vi.fn();
    registerPending(request.permId, 'Bash', resolve, {}, 'elevated', request.sessionId, request);
    expect(store.feed('needs').needsYou).toBe(1);
    await center.flush();
    await center.flush();
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][0].body).not.toContain('npm test');
    expect(resolvePending(request.permId, 'once', undefined, request.sessionId)).toBe(true);
    expect(store.feed('needs').needsYou).toBe(0);
    expect(store.get(`permission:${request.permId}`)?.resolution).toBe('allowed');
    center.close();
    store.close();
  });
  it('records completion once and honors unattended/off preferences at delivery', async () => {
    const { store, center, push } = setup();
    center.turnComplete('s1', 42, 'Summary', 'Tests', false);
    center.turnComplete('s1', 42, 'Summary', 'Tests', false);
    await center.flush();
    expect(push).not.toHaveBeenCalled();
    expect(store.feed().items).toHaveLength(1);
    center.turnComplete('s1', 43, 'Summary', 'Tests', true);
    store.setPreferences({ completion: 'off' });
    await center.flush();
    expect(push).not.toHaveBeenCalled();
    center.close();
    store.close();
  });
  // A stopped chat is often the only signal that work halted (9 Dec 2026).
  it('pushes a stopped chat with completion pushes off, still honoring quiet hours', async () => {
    const { store, center, push } = setup();
    store.setPreferences({
      completion: 'off',
      quietHours: true,
      quietStart: '00:00',
      quietEnd: '00:00',
    });
    center.stoppedChat({
      sessionId: 's1',
      commandId: 'c1',
      title: 'r17 author stopped',
      body: 'It stopped mid-turn.',
    });
    center.turnComplete('s1', 80, 'Done', 'Tests', true);
    await center.flush();
    expect(push).not.toHaveBeenCalled();
    store.setPreferences({ quietHours: false });
    await center.flush();
    expect(push).toHaveBeenCalledOnce();
    expect(push.mock.calls[0][0]).toMatchObject({
      category: 'SESSION_UPDATE',
      data: { notificationId: 'stopped:s1:c1', sessionId: 's1' },
    });
    center.close();
    store.close();
  });
  it('retires a resumed chat stop at the next feed read; a failing chat read keeps the feed', () => {
    const store = new NotificationStore(':memory:');
    let progress: ChatProgress = () => {
      throw new Error('event store closed');
    };
    const changed = vi.fn();
    const center = new NotificationCenter(store, {
      push: vi.fn().mockResolvedValue({ status: 'accepted', acceptedDevices: [] }),
      changed,
      configured: () => true,
      devices: () => 0,
      sessionTitle: () => 'Worker',
      chatProgress: (id) => progress(id),
    });
    try {
      center.stoppedChat({ sessionId: 's1', commandId: 'c1', title: 'Stopped', body: 'Mid-turn.' });
      expect(center.feed('needs').items.map((item) => item.id)).toEqual(['stopped:s1:c1']);
      changed.mockClear();
      progress = () => ({ gone: false, lastMessageAt: Date.now() + 1000 });
      expect(center.feed('needs').items).toEqual([]);
      expect(changed).toHaveBeenCalled();
    } finally {
      center.close();
      store.close();
    }
  });
  it('retires stale rows from the delivery sweep at most once a minute, without a read', async () => {
    const store = new NotificationStore(':memory:');
    let resumedAt: number | null = null;
    const center = new NotificationCenter(store, {
      push: vi.fn().mockResolvedValue({ status: 'accepted', acceptedDevices: [] }),
      changed: vi.fn(),
      configured: () => false,
      devices: () => 0,
      sessionTitle: () => 'Worker',
      chatProgress: () => ({ gone: false, lastMessageAt: resumedAt }),
    });
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      center.stoppedChat({ sessionId: 's1', commandId: 'c1', title: 'Stopped', body: 'Mid-turn.' });
      await center.flush();
      resumedAt = start + 1000;
      clock.mockReturnValue(start + 30_000);
      await center.flush();
      // The store read below runs no reconcile: only the sweep can retire it.
      expect(store.needsAttentionCount(start + 30_000)).toBe(1);
      clock.mockReturnValue(start + 61_000);
      await center.flush();
      expect(store.needsAttentionCount(start + 61_000)).toBe(0);
    } finally {
      clock.mockRestore();
      center.close();
      store.close();
    }
  });
  it('delivers an account failure as a failed request and honors notification preferences', async () => {
    const { store, center, push } = setup();
    const explanation = 'The selected account’s project is unavailable or archived.';
    center.turnFailed('s1', 54, explanation, 'Work OpenAI API', false);
    await center.flush();
    expect(push).not.toHaveBeenCalled();
    expect(store.get('turn:s1:54')).toMatchObject({
      title: 'Work OpenAI API: request failed',
      body: explanation,
    });
    center.turnFailed('s1', 55, explanation, 'Work OpenAI API', true);
    await center.flush();
    expect(push).toHaveBeenCalledOnce();
    expect(JSON.stringify(push.mock.calls)).not.toContain('finished its turn');
    center.close();
    store.close();
  });
  it('retains native session reply actions for completion alerts', async () => {
    const { store, center, push } = setup();
    center.turnComplete('s1', 55, 'Done', 'Tests', true);
    await center.flush();
    expect(push.mock.calls[0][0].category).toBe('SESSION_UPDATE');
    center.close();
    store.close();
  });
  it('never delivers expired approvals or replays previous notifications on restart', async () => {
    const { store, center, push } = setup();
    registerPending(request.permId, 'Bash', vi.fn(), {}, 'elevated', request.sessionId, request);
    removePending(request.permId);
    await center.flush();
    expect(push).not.toHaveBeenCalled();
    expect(store.feed('history').items[0].resolution).toBe('expired');
    center.close();
    store.close();
  });
  it('cancels queued informational alerts after reading without cancelling pending decisions', async () => {
    const { store, center, push } = setup();
    center.turnComplete('s1', 70, 'Done', 'Tests', true);
    store.markRead('turn:s1:70');
    await center.flush();
    expect(push).not.toHaveBeenCalled();
    registerPending(request.permId, 'Bash', vi.fn(), {}, 'elevated', request.sessionId, request);
    store.markRead(`permission:${request.permId}`);
    await center.flush();
    expect(push).toHaveBeenCalledTimes(1);
    removePending(request.permId);
    center.close();
    store.close();
  });
  it('defers quiet-hour delivery in the selected timezone and permits all-day quiet', () => {
    const { store, center } = setup();
    const prefs = store.setPreferences({
      quietHours: true,
      quietStart: '22:00',
      quietEnd: '08:00',
      timezone: 'Europe/Dublin',
    });
    const now = Date.parse('2026-10-03T22:30:00Z');
    expect(nextDeliveryAt(prefs, now)).toBe(Date.parse('2026-10-04T07:00:00Z'));
    expect(nextDeliveryAt({ ...prefs, quietEnd: '22:00' }, now)).toBeNull();
    center.close();
    store.close();
  });
});

it('notifies about a seat access request without offering a blind permission action, then resolves only that session notice', async () => {
  const { center, store, push } = setup();
  try {
    center.seatAccessRequest('symposium', 'request', 'url', 'Builder', Date.now() + 60000);
    expect(center.feed('needs').items[0]).toMatchObject({
      id: 'seat-access:request',
      kind: 'approval',
      sessionId: 'symposium',
    });
    expect(center.feed('needs').items[0].permId).toBeUndefined();
    await center.flush();
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'NOTIFICATION_UPDATE',
        data: expect.objectContaining({ sessionId: 'symposium' }),
      }),
    );
    center.resolveSeatAccessRequest('other', 'request', 'allowed');
    expect(center.feed('needs').needsYou).toBe(1);
    center.resolveSeatAccessRequest('symposium', 'request', 'denied');
    expect(center.feed('needs').needsYou).toBe(0);
  } finally {
    center.close();
    store.close();
  }
});
