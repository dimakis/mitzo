import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SessionPromptStore } from '../session-prompt-store.js';

const cleanup: Array<() => void> = [];
afterEach(() =>
  cleanup
    .splice(0)
    .reverse()
    .forEach((close) => close()),
);
const auth = { id: 'signed-login', expiresAt: 10_000_000 };
it('deletes a timer with a fenced idempotent receipt and prevents future checks while retaining admitted delivery evidence', () => {
  const { store, input, path } = fixture();
  const timer = store.create({ ...input, startImmediately: true }, auth, 'agent', 'source', 1000);
  const delivery = store.due(1000)[0];
  store.claim(delivery.id);
  const removal = { requestId: randomUUID(), expectedRevision: timer.revision, action: 'delete' };
  const result = store.change(timer.id, removal, auth, 2000);
  expect(store.list()).toEqual([]);
  expect(store.due(900000)).toEqual([]);
  expect(store.delivery(delivery.id).id).toBe(delivery.id);
  expect(store.change(timer.id, removal, auth, 3000)).toEqual(result);
  expect(() =>
    store.change(timer.id, { ...removal, requestId: randomUUID(), action: 'resume' }, auth),
  ).toThrow();
  const reopened = new SessionPromptStore(path);
  try {
    expect(reopened.list()).toEqual([]);
  } finally {
    reopened.close();
  }
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'session-prompts-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'events.db');
  const store = new SessionPromptStore(path);
  cleanup.push(() => store.close());
  const input = {
    requestId: randomUUID(),
    sessionId: 'worker',
    prompt: 'Check PR #7',
    intervalMinutes: 10,
    startImmediately: false,
    maxRuns: null,
  };
  return { store, path, input };
}

it('retains exact timer creation and attribution across restart without returning login material', () => {
  const f = fixture();
  const first = f.store.create(f.input, auth, 'agent', 'coordinator', 1000);
  expect(first).toMatchObject({
    revision: 1,
    status: 'active',
    nextRunAt: 601000,
    createdBy: 'agent',
    sourceSessionId: 'coordinator',
    runCount: 0,
  });
  expect(f.store.create(f.input, auth, 'agent', 'coordinator', 2000)).toEqual(first);
  expect(() =>
    f.store.create({ ...f.input, prompt: 'Different work' }, auth, 'agent', 'coordinator', 2000),
  ).toThrow(/identity/i);
  expect(JSON.stringify(first)).not.toContain('signed-login');
  const reopened = new SessionPromptStore(f.path);
  cleanup.push(() => reopened.close());
  expect(reopened.list()).toEqual([first]);
});

it('retains removal cancellation across restart and keeping a chat never revives its timers', () => {
  const f = fixture();
  const timer = f.store.create(f.input, auth, 'user', null);
  f.store.cancelSession('worker');
  const reopened = new SessionPromptStore(f.path);
  cleanup.push(() => reopened.close());
  expect(() =>
    reopened.create({ ...f.input, requestId: randomUUID() }, auth, 'user', null),
  ).toThrow(/removed/);
  reopened.keepSession('worker');
  expect(reopened.get(timer.id).status).toBe('cancelled');
  expect(reopened.due(Date.now() + 1_000_000)).toEqual([]);
});

it('fences a retired chat: pauses its timers, cancels queued prompts, refuses admissions until Reopen', () => {
  // gap-no-close-chat-action: retired 57c695ff kept receiving wakes and
  // timer checks and kept working PRs its replacement owned.
  const f = fixture();
  const retired = new Set<string>();
  f.store.setRetirementFence((id) => retired.has(id));
  const checkIn = f.store.create(f.input, auth, 'agent', 'term', 1000);
  const userPaused = f.store.create(
    { ...f.input, requestId: randomUUID(), prompt: 'Other' },
    auth,
    'user',
    null,
    1000,
  );
  f.store.change(
    userPaused.id,
    { requestId: randomUUID(), expectedRevision: userPaused.revision, action: 'pause' },
    auth,
    1500,
  );
  const pending = f.store.due(700_000)[0]!;
  expect(pending).toMatchObject({ recipientSessionId: 'worker', state: 'pending' });
  retired.add('worker');
  expect(f.store.retireSession('worker', 800_000)).toEqual([checkIn.id]);
  expect(f.store.get(checkIn.id)).toMatchObject({ status: 'paused', nextRunAt: null });
  expect(f.store.delivery(pending.id).state).toBe('cancelled');
  expect(f.store.due(9_000_000)).toEqual([]);
  // Nothing new is admitted, and its timers cannot be resumed or run.
  expect(() =>
    f.store.create({ ...f.input, requestId: randomUUID() }, auth, 'agent', 'term'),
  ).toThrow(/retired/);
  expect(() =>
    f.store.change(
      checkIn.id,
      {
        requestId: randomUUID(),
        expectedRevision: f.store.get(checkIn.id).revision,
        action: 'run',
      },
      auth,
    ),
  ).toThrow(/retired/);
  expect(
    f.store.recordPrWake({
      recipientSessionId: 'worker',
      subscriptionId: randomUUID(),
      eventIds: ['e1'],
      text: 'CI failed',
    } as Parameters<SessionPromptStore['recordPrWake']>[0]),
  ).toMatchObject({ reason: 'conversation_unavailable' });
  // Reopen resumes exactly the timer retirement paused, from now, and it
  // reserves a fresh check when due (its cancelled one was unlinked).
  retired.delete('worker');
  expect(f.store.reopenSession('worker', 900_000)).toEqual({ resumed: [checkIn.id], held: [] });
  expect(f.store.get(checkIn.id)).toMatchObject({ status: 'active', nextRunAt: 1_500_000 });
  expect(f.store.get(userPaused.id).status).toBe('paused');
  const fresh = f.store.due(1_500_000);
  expect(fresh).toHaveLength(1);
  expect(fresh[0]).toMatchObject({ timerId: checkIn.id, state: 'pending' });
  expect(fresh[0]!.id).not.toBe(pending.id);
  expect(f.store.reopenSession('worker', 900_000)).toEqual({ resumed: [], held: [] });
});

it('holds a retired timer whose last check is still dispatching instead of resuming it', () => {
  const f = fixture();
  const retired = new Set<string>();
  f.store.setRetirementFence((id) => retired.has(id));
  const timer = f.store.create(f.input, auth, 'agent', 'term', 1000);
  const delivery = f.store.due(700_000)[0]!;
  expect(f.store.claim(delivery.id)).toBe(true);
  retired.add('worker');
  expect(f.store.retireSession('worker', 800_000)).toEqual([timer.id]);
  // The admitted check keeps its identity for its delivery owner.
  expect(f.store.delivery(delivery.id).state).toBe('dispatching');
  retired.delete('worker');
  expect(f.store.reopenSession('worker', 900_000)).toEqual({ resumed: [], held: [timer.id] });
  expect(f.store.get(timer.id).status).toBe('paused');
});

it('keeps a timer paused on Reopen while its other chat is still retired, until that chat reopens', () => {
  const f = fixture();
  const retired = new Set<string>();
  f.store.setRetirementFence((id) => retired.has(id));
  // The term's check-in to the worker: both ends retired.
  const timer = f.store.create(f.input, auth, 'agent', 'term', 1000);
  retired.add('worker');
  expect(f.store.retireSession('worker', 800_000)).toEqual([timer.id]);
  retired.add('term');
  expect(f.store.retireSession('term', 800_000)).toEqual([]);
  retired.delete('worker');
  // The term is still retired: resuming would only fail at the next claim.
  expect(f.store.reopenSession('worker', 900_000)).toEqual({ resumed: [], held: [timer.id] });
  expect(f.store.get(timer.id)).toMatchObject({ status: 'paused', nextRunAt: null });
  expect(f.store.due(9_000_000)).toEqual([]);
  // Reopening the term resumes it: it stayed marked.
  retired.delete('term');
  expect(f.store.reopenSession('term', 1_000_000)).toEqual({ resumed: [timer.id], held: [] });
  expect(f.store.get(timer.id)).toMatchObject({ status: 'active', nextRunAt: 1_600_000 });
});

it('coalesces overdue intervals into one stable pending delivery and fences edits and cancellation', () => {
  const { store, input } = fixture();
  const timer = store.create(input, auth, 'user', null, 0);
  const delivery = store.due(6_000_000)[0];
  expect(delivery).toMatchObject({
    timerId: timer.id,
    recipientSessionId: 'worker',
    state: 'pending',
  });
  expect(store.due(12_000_000)).toEqual([delivery]);
  expect(store.claim(delivery.id)).toBe(true);
  expect(store.claim(delivery.id)).toBe(false);
  const cancelled = store.change(
    timer.id,
    { requestId: randomUUID(), expectedRevision: 1, action: 'cancel' },
    auth,
    12_000_000,
  );
  expect(cancelled).toMatchObject({ status: 'cancelled', nextRunAt: null });
  expect(() => store.assertDeliveryCurrent(delivery.id)).toThrow(/cancel|current/i);
  expect(store.due(20_000_000)).toEqual([]);
  expect(() =>
    store.change(
      timer.id,
      { requestId: randomUUID(), expectedRevision: 1, action: 'resume' },
      auth,
      12_000_000,
    ),
  ).toThrow(/changed/i);
});

it('counts accepted prompts rather than model task completion and stops at the run limit', () => {
  const { store, input } = fixture();
  const timer = store.create(
    { ...input, maxRuns: 1, startImmediately: true },
    auth,
    'user',
    null,
    1000,
  );
  const delivery = store.due(1000)[0];
  store.claim(delivery.id);
  store.finish(delivery.id, 'accepted', null, 1000);
  store.finish(delivery.id, 'accepted', null, 2000);
  expect(store.get(timer.id)).toMatchObject({
    status: 'completed',
    runCount: 1,
    lastRunAt: 1000,
    nextRunAt: null,
  });
  expect(store.due(5_000_000)).toEqual([]);
});
it('does not let a stale pending delivery block a timer after its prompt was edited', () => {
  const { store, input } = fixture();
  const timer = store.create({ ...input, startImmediately: true }, auth, 'user', null, 0);
  const pending = store.due(0)[0];
  const edited = store.change(
    timer.id,
    {
      requestId: randomUUID(),
      expectedRevision: timer.revision,
      action: 'update',
      prompt: 'Check PR #8',
    },
    auth,
    10,
  );
  store.finish(pending.id, 'failed', 'Stale delivery', 20);
  expect(store.get(timer.id)).toEqual(edited);
  expect(store.delivery(pending.id).state).toBe('cancelled');
});

it('preserves pause/cancel after a runtime acknowledgement races with a human action', () => {
  const { store, input } = fixture();
  const timer = store.create({ ...input, startImmediately: true }, auth, 'user', null, 0);
  const delivery = store.due(0)[0];
  store.claim(delivery.id);
  store.change(
    timer.id,
    { requestId: randomUUID(), expectedRevision: 1, action: 'pause' },
    auth,
    10,
  );
  store.finish(delivery.id, 'accepted', null, 20);
  expect(store.get(timer.id)).toMatchObject({ status: 'paused', nextRunAt: null, runCount: 1 });
});
it('rejects resuming an active timer without invalidating its pending check', () => {
  const { store, input } = fixture();
  const timer = store.create({ ...input, startImmediately: true }, auth, 'user', null, 0);
  const pending = store.due(0)[0];
  expect(() =>
    store.change(
      timer.id,
      { requestId: randomUUID(), expectedRevision: timer.revision, action: 'resume' },
      auth,
      10,
    ),
  ).toThrow(/already active/i);
  expect(store.get(timer.id)).toEqual(timer);
  expect(store.assertDeliveryCurrent(pending.id)).toEqual(pending);
});
it('ends a paused timer when Run now reaches its total prompt limit', () => {
  const { store, input } = fixture();
  const timer = store.create({ ...input, maxRuns: 1 }, auth, 'user', null, 0);
  const paused = store.change(
    timer.id,
    { requestId: randomUUID(), expectedRevision: timer.revision, action: 'pause' },
    auth,
    10,
  );
  store.change(
    timer.id,
    { requestId: randomUUID(), expectedRevision: paused.revision, action: 'run' },
    auth,
    20,
  );
  const delivery = store.due(20)[0];
  store.claim(delivery.id);
  store.finish(delivery.id, 'accepted', null, 30);
  const finished = store.get(timer.id);
  expect(finished).toMatchObject({ status: 'completed', runCount: 1, nextRunAt: null });
  expect(() =>
    store.change(
      timer.id,
      { requestId: randomUUID(), expectedRevision: finished.revision, action: 'resume' },
      auth,
      40,
    ),
  ).toThrow(/ended/i);
  expect(store.due(1_000_000)).toEqual([]);
});

it('blocks uncertain delivery and resumes with a fresh login only through an explicit revisioned command', () => {
  const { store, input } = fixture();
  const timer = store.create({ ...input, startImmediately: true }, auth, 'user', null, 0);
  const delivery = store.due(0)[0];
  store.claim(delivery.id);
  store.finish(delivery.id, 'uncertain', 'Check delivery before resuming.', 20);
  const blocked = store.get(timer.id);
  expect(blocked).toMatchObject({ status: 'blocked', nextRunAt: null, runCount: 0 });
  expect(() =>
    store.change(
      timer.id,
      { requestId: randomUUID(), expectedRevision: blocked.revision, action: 'resume' },
      auth,
      30,
    ),
  ).toThrow(/uncertain/i);
  store.finish(delivery.id, 'accepted', null, 40);
  const reconciled = store.get(timer.id);
  store.change(
    timer.id,
    { requestId: randomUUID(), expectedRevision: reconciled.revision, action: 'resume' },
    { id: 'new-login', expiresAt: 20_000_000 },
    50,
  );
  expect(store.get(timer.id)).toMatchObject({ status: 'active', nextRunAt: 600050, runCount: 1 });
});

it('maps session-prompt command ids to delivery kinds without throwing', () => {
  const { store } = fixture();
  const input = {
    requestId: randomUUID(),
    sessionId: 'coordinator',
    text: 'Task T is complete.',
    workId: 'T',
  };
  const delivery = store.message(input, auth, 'worker', 0);
  expect(store.deliveryKindForCommand(delivery.commandId)).toBe('agent');
  expect(store.deliveryKindForCommand('session-prompt:missing-delivery')).toBeUndefined();
  expect(store.deliveryKindForCommand('plain-command')).toBeUndefined();
});

it('retains agent callback identity and rejects changed recipients or source identity on retry', () => {
  const { store } = fixture();
  const input = {
    requestId: randomUUID(),
    sessionId: 'coordinator',
    text: 'Task T is complete.',
    workId: 'T',
  };
  const first = store.message(input, auth, 'worker', 0);
  expect(first).toMatchObject({
    kind: 'agent',
    senderSessionId: 'worker',
    recipientSessionId: 'coordinator',
    workId: 'T',
  });
  expect(store.message(input, auth, 'worker', 10)).toEqual(first);
  expect(() => store.message({ ...input, sessionId: 'someone-else' }, auth, 'worker', 10)).toThrow(
    /identity/i,
  );
  expect(() => store.message(input, auth, 'pretend-worker', 10)).toThrow(/identity/i);
  expect(() =>
    store.message({ ...input, requestId: randomUUID(), sessionId: 'worker' }, auth, 'worker', 10),
  ).toThrow(/another/i);
});

it('validates timer bounds and keeps run-now distinct from recurring schedule identity', () => {
  const { store, input } = fixture();
  expect(() => store.create({ ...input, intervalMinutes: 0 }, auth, 'user', null, 0)).toThrow();
  expect(() => store.create({ ...input, prompt: ' ' }, auth, 'user', null, 0)).toThrow();
  const timer = store.create(input, auth, 'user', null, 0);
  const request = {
    requestId: randomUUID(),
    expectedRevision: timer.revision,
    action: 'run' as const,
  };
  store.change(timer.id, request, auth, 1);
  const first = store.due(1)[0];
  store.change(timer.id, request, auth, 2);
  expect(store.due(2)).toEqual([first]);
});
