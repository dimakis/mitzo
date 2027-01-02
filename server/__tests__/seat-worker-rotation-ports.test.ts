import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionPromptStore } from '../session-prompt-store.js';
import { sessionPromptText } from '../session-prompt-dispatch.js';
import { createSeatWorkerRotationPorts } from '../seat-rotation-runtime.js';
import type { AuthSession } from '../interactive-auth-core.js';

// The production worker rotation port (docs/features/worker-rotation.md,
// flush step): the flush prompt is a host-only `rotation` delivery whose id is
// exactly the rotation's deliveryId, because the hold exempts that id.
const auth = { id: 'login-1', expiresAt: Number.MAX_SAFE_INTEGER } as AuthSession;
let dir: string;
let store: SessionPromptStore;
let busy: Set<string>;
let sessions: Map<string, { isHidden?: boolean; lastSpeakerAt?: number | null }>;
let abort: ReturnType<typeof vi.fn<(clientId: string) => void>>;
let upsertSession: ReturnType<typeof vi.fn>;
let ports: ReturnType<typeof createSeatWorkerRotationPorts>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-worker-rotation-ports-'));
  store = new SessionPromptStore(join(dir, 'events.db'));
  busy = new Set();
  sessions = new Map([['w1', { lastSpeakerAt: 500 }]]);
  abort = vi.fn();
  upsertSession = vi.fn();
  ports = createSeatWorkerRotationPorts({
    prompts: store,
    getSession: (chatId) => sessions.get(chatId) as never,
    upsertSession: upsertSession as never,
    prWatches: (chatId) => (chatId === 'w1' ? 2 : 0),
    busy: (chatId) => busy.has(chatId),
    findLive: (chatId) => (chatId === 'live' ? { clientId: 'client-live' } : undefined),
    abort,
  });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const flush = (deliveryId = '11111111-2222-4333-8444-555555555555') =>
  ports.deliverFlush({
    seatId: 'cos',
    chatId: 'w1',
    rotationId: 'rot-1',
    deliveryId,
    prompt: 'Mitzo is rotating you',
    auth,
  });

describe('the production worker rotation port', () => {
  it('enqueues the flush prompt under exactly the given delivery id, once', () => {
    flush();
    flush();
    const deliveries = store.deliveries().filter((d) => d.recipientSessionId === 'w1');
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      id: '11111111-2222-4333-8444-555555555555',
      kind: 'rotation',
      state: 'pending',
      senderSessionId: null,
      text: 'Mitzo is rotating you',
    });
    expect(sessionPromptText(deliveries[0]!)).toContain('Mitzo worker rotation');
    expect(sessionPromptText(deliveries[0]!)).toContain('Mitzo is rotating you');
  });

  it('maps delivery states to flush states', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    expect(ports.flushState(id)).toBe('absent');
    flush(id);
    expect(ports.flushState(id)).toBe('pending');
    expect(store.claim(id, 'w1')).toBe(true);
    expect(ports.flushState(id)).toBe('running');
    store.finish(id, 'accepted', null);
    busy.add('w1');
    expect(ports.flushState(id)).toBe('running');
    busy.clear();
    expect(ports.flushState(id)).toBe('settled');
    const refused = '21111111-2222-4333-8444-555555555555';
    flush(refused);
    store.finish(refused, 'failed', 'recipient refused admission');
    expect(ports.flushState(refused)).toBe('refused');
    const lost = '31111111-2222-4333-8444-555555555555';
    flush(lost);
    store.finish(lost, 'uncertain', 'interrupted');
    expect(ports.flushState(lost)).toBe('uncertain');
  });

  it('cancels a pending flush prompt only; a started one is left alone', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    flush(id);
    ports.cancelFlush(id);
    expect(store.delivery(id).state).toBe('cancelled');
    expect(ports.flushState(id)).toBe('refused');
    const running = '21111111-2222-4333-8444-555555555555';
    flush(running);
    store.claim(running, 'w1');
    ports.cancelFlush(running);
    expect(store.delivery(running).state).toBe('dispatching');
  });

  it('never moves a flush prompt with the worker check-ins', () => {
    flush();
    expect(
      store.retargetSession(
        'w1',
        'w1-next',
        () => true,
        () => true,
      ),
    ).toMatchObject({
      queuedMessages: 0,
    });
    expect(store.deliveries()[0]?.recipientSessionId).toBe('w1');
  });

  it('refuses a flush to a chat being removed', () => {
    store.cancelSession('w1');
    expect(() => flush()).toThrow();
  });

  it('reports facts without reading a transcript', () => {
    expect(ports.facts('w1')).toEqual({
      chatExists: true,
      prWatch: 2,
      liveTimers: 0,
      lastTurnAt: 500,
    });
    sessions.set('hidden', { isHidden: true });
    expect(ports.facts('hidden').chatExists).toBe(false);
    expect(ports.facts('missing').chatExists).toBe(false);
  });

  it('closes a prepared successor through its runtime and marks it abandoned', () => {
    ports.closeChat('live', 'worker rotation h-1 superseded');
    expect(abort).toHaveBeenCalledWith('client-live');
    expect(upsertSession).toHaveBeenCalledWith({
      sessionId: 'live',
      isActive: false,
      closedBy: 'abandoned',
    });
    ports.closeChat('cold', 'worker rotation h-1 deferred');
    expect(abort).toHaveBeenCalledTimes(1);
    expect(upsertSession).toHaveBeenLastCalledWith({
      sessionId: 'cold',
      isActive: false,
      closedBy: 'abandoned',
    });
  });

  it('closes a retired predecessor through its runtime, as an automatic close (never removal)', () => {
    sessions.set('live', { lastSpeakerAt: 1 });
    sessions.set('cold', { lastSpeakerAt: 1 });
    ports.closePredecessor('live', 'Rotated to w1-next (handover h-1)');
    expect(abort).toHaveBeenCalledWith('client-live');
    expect(upsertSession).toHaveBeenCalledWith({
      sessionId: 'live',
      isActive: false,
      closedBy: 'auto',
    });
    ports.closePredecessor('cold', 'Rotated to w1-next (handover h-1)');
    expect(abort).toHaveBeenCalledTimes(1);
    expect(upsertSession).toHaveBeenLastCalledWith({
      sessionId: 'cold',
      isActive: false,
      closedBy: 'auto',
    });
    // A chat with no row is never recreated as a stub session.
    upsertSession.mockClear();
    ports.closePredecessor('deleted', 'Rotated to w1-next (handover h-1)');
    expect(upsertSession).not.toHaveBeenCalled();
  });
});
