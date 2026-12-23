import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  SESSION_PROMPT_RETRY_DELAYS_MS,
  SessionPromptError,
  SessionPromptStore,
} from '../session-prompt-store.js';
import { SessionPromptService, type SessionPromptPort } from '../session-prompt-service.js';

/**
 * Slice 3 of "One-tap operator actions": after a Mitzo restart (or while a
 * recipient is still settling/admitting another command), queued messages and
 * timers resume on their own. Only refusals that provably admitted nothing are
 * retried, under the original delivery identity and a bounded schedule.
 */
const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn());
});

const NOT_READY = () =>
  new SessionPromptError(
    'Open this ordinary session and send a message before scheduling work in it.',
    422,
    true,
  );

function fixture(root = mkdtempSync(join(tmpdir(), 'prompt-resume-'))) {
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new SessionPromptStore(join(root, 'events.db'));
  const auth = { id: 'login', expiresAt: Date.now() + 10 * 60 * 60_000 };
  const port = {
    authorized: vi.fn(() => true),
    inspect: vi.fn<SessionPromptPort['inspect']>(async () => ({ busy: false })),
    deliver: vi.fn<SessionPromptPort['deliver']>(async (_delivery, _signal, current) => {
      current();
    }),
    receipt: vi.fn(() => 'absent' as 'absent' | 'accepted' | 'uncertain'),
    close: vi.fn(),
  };
  const service = new SessionPromptService(store, port);
  const close = () => {
    service.close();
    store.close();
  };
  cleanup.push(close);
  const input = {
    requestId: randomUUID(),
    sessionId: 'worker',
    prompt: 'Check PR #7',
    intervalMinutes: 30,
    startImmediately: true,
    maxRuns: null,
  };
  return { root, store, service, port, auth, input, close };
}
function clock(start = Date.UTC(2026, 11, 2, 9, 29)) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  return (ms: number) => vi.setSystemTime(Date.now() + ms);
}

it('keeps a timer active and retries the same request when the recipient is not ready yet', async () => {
  const advance = clock();
  const f = fixture();
  const timer = await f.service.create(f.input, f.auth, 'agent', 'orchestrator');
  f.port.inspect.mockRejectedValueOnce(NOT_READY());
  await f.service.tick();
  const [delivery] = f.store.deliveries();
  expect(delivery).toMatchObject({ state: 'pending', refusals: 1 });
  expect(f.store.get(timer.id)).toMatchObject({
    status: 'active',
    nextRunAt: Date.now() + SESSION_PROMPT_RETRY_DELAYS_MS[0]!,
  });
  expect(f.store.get(timer.id).lastError).toContain('retries automatically (attempt 1 of 6)');

  // Not offered again before its retry time (create also inspected once).
  await f.service.tick();
  expect(f.port.inspect).toHaveBeenCalledTimes(2);

  advance(SESSION_PROMPT_RETRY_DELAYS_MS[0]!);
  await f.service.tick();
  expect(f.port.deliver).toHaveBeenCalledTimes(1);
  // Exactly the original delivery identity was admitted; no second intent exists.
  expect(f.port.deliver.mock.calls[0]![0]).toMatchObject({
    id: delivery!.id,
    commandId: delivery!.commandId,
  });
  expect(f.store.deliveries()).toHaveLength(1);
  expect(f.store.get(timer.id)).toMatchObject({ status: 'active', runCount: 1, lastError: null });
});

it('retries an admission refused after claim only when no command receipt exists', async () => {
  const advance = clock();
  const f = fixture();
  const timer = await f.service.create(f.input, f.auth, 'agent', 'orchestrator');
  // Seen on 2 Dec: the owned runtime refused while another command was admitted.
  f.port.deliver.mockRejectedValueOnce(Error('Owned Local Claude runtime unavailable'));
  await f.service.tick();
  expect(f.store.get(timer.id).status).toBe('active');
  expect(f.store.deliveries()[0]).toMatchObject({ state: 'pending', refusals: 1 });
  advance(SESSION_PROMPT_RETRY_DELAYS_MS[0]!);
  await f.service.tick();
  expect(f.port.deliver).toHaveBeenCalledTimes(2);
  expect(f.store.get(timer.id)).toMatchObject({ status: 'active', runCount: 1 });
});

it('never retries an uncertain admission and keeps it out of the operator resume', async () => {
  clock();
  const f = fixture();
  const timer = await f.service.create(f.input, f.auth, 'agent', 'orchestrator');
  f.port.deliver.mockRejectedValueOnce(Error('connection reset'));
  f.port.receipt.mockReturnValue('uncertain');
  await f.service.tick();
  expect(f.store.deliveries()[0]!.state).toBe('uncertain');
  expect(f.store.get(timer.id).status).toBe('blocked');
  expect(f.service.resumableTimers()).toEqual([]);
  await f.service.tick();
  expect(f.port.deliver).toHaveBeenCalledTimes(1);
});

it('blocks at once for revoked authority, stopped chats and other final refusals', async () => {
  clock();
  const f = fixture();
  const timer = await f.service.create(f.input, f.auth, 'agent', 'orchestrator');
  f.port.inspect.mockRejectedValueOnce(
    new SessionPromptError('The session was stopped. Open it before resuming scheduled work.', 422),
  );
  await f.service.tick();
  expect(f.store.deliveries()[0]!.state).toBe('failed');
  expect(f.store.get(timer.id)).toMatchObject({ status: 'blocked', nextRunAt: null });
  // A final refusal needs its chat; it is not offered as a blind one-tap resume.
  expect(f.service.resumableTimers()).toEqual([]);
});

it('blocks after the bounded retries and offers one operator resume of exactly those timers', async () => {
  const advance = clock();
  const f = fixture();
  const timer = await f.service.create(f.input, f.auth, 'agent', 'orchestrator');
  f.port.inspect.mockRejectedValue(NOT_READY());
  await f.service.tick();
  for (const delay of SESSION_PROMPT_RETRY_DELAYS_MS) {
    advance(delay);
    await f.service.tick();
  }
  expect(f.port.inspect).toHaveBeenCalledTimes(SESSION_PROMPT_RETRY_DELAYS_MS.length + 2);
  expect(f.port.deliver).not.toHaveBeenCalled();
  const blocked = f.store.get(timer.id);
  expect(blocked.status).toBe('blocked');
  expect(f.service.resumableTimers().map((t) => t.id)).toEqual([timer.id]);

  const requestId = randomUUID();
  const request = [{ id: timer.id, expectedRevision: blocked.revision }];
  const [resumed] = f.service.resumeBlocked(f.auth, requestId, request);
  expect(resumed).toMatchObject({ id: timer.id, outcome: 'resumed' });
  expect(f.store.get(timer.id)).toMatchObject({ status: 'active', lastError: null });
  // The same operator request is idempotent per timer.
  expect(f.service.resumeBlocked(f.auth, requestId, request)[0]).toMatchObject({
    outcome: 'resumed',
  });
  expect(f.store.get(timer.id).revision).toBe(blocked.revision + 1);
  // A stale view is refused, never applied.
  expect(f.service.resumeBlocked(f.auth, randomUUID(), request)[0]).toMatchObject({
    outcome: 'refused',
  });
  // Resume grants nothing new and sends nothing now.
  expect(f.port.deliver).not.toHaveBeenCalled();
  f.port.inspect.mockResolvedValue({ busy: false });
  advance(f.input.intervalMinutes * 60_000);
  await f.service.tick();
  expect(f.port.deliver).toHaveBeenCalledTimes(1);
});

it('does not offer a one-tap resume when the last attempt after the retries was a final refusal', async () => {
  const advance = clock();
  const f = fixture();
  const timer = await f.service.create(f.input, f.auth, 'agent', 'orchestrator');
  f.port.inspect.mockRejectedValue(NOT_READY());
  await f.service.tick();
  for (const delay of SESSION_PROMPT_RETRY_DELAYS_MS.slice(0, -1)) {
    advance(delay);
    await f.service.tick();
  }
  // The attempt after the last retry hits a final refusal (chat stopped).
  f.port.inspect.mockRejectedValue(
    new SessionPromptError('The session was stopped. Open it before resuming scheduled work.', 422),
  );
  advance(SESSION_PROMPT_RETRY_DELAYS_MS.at(-1)!);
  await f.service.tick();
  expect(f.store.get(timer.id).status).toBe('blocked');
  expect(f.service.resumableTimers()).toEqual([]);
});

it('delivers a queued SendSessionMessage after a restart once the recipient is ready', async () => {
  const advance = clock();
  const before = fixture();
  const sent = await before.service.send(
    { requestId: randomUUID(), sessionId: 'worker', text: 'Rebase #1510 on main' },
    before.auth,
    'orchestrator',
  );
  expect(sent.state).toBe('pending');
  // Deploy: the server stops before the message is offered.
  const root = before.root;
  before.close();

  advance(30_000);
  const after = fixture(root);
  // The restarted recipient is still settling its interrupted turn.
  after.port.inspect.mockResolvedValueOnce({ busy: true, reason: 'recipient_executing' });
  await after.service.tick();
  expect(after.store.delivery(sent.id).state).toBe('pending');
  // Next, its latest admission is still held: refused, nothing admitted.
  after.port.inspect.mockRejectedValueOnce(NOT_READY());
  await after.service.tick();
  expect(after.store.delivery(sent.id)).toMatchObject({ state: 'pending', refusals: 1 });
  advance(SESSION_PROMPT_RETRY_DELAYS_MS[0]!);
  await after.service.tick();
  expect(after.port.deliver).toHaveBeenCalledTimes(1);
  expect(after.port.deliver.mock.calls[0]![0]).toMatchObject({
    id: sent.id,
    commandId: sent.commandId,
    text: 'Rebase #1510 on main',
  });
  expect(after.store.delivery(sent.id).state).toBe('accepted');
});

it('keeps an unadmitted check queued when a deploy stops the server mid-dispatch', async () => {
  const advance = clock();
  const before = fixture();
  const timer = await before.service.create(before.input, before.auth, 'agent', 'orchestrator');
  let started = () => {};
  const inDispatch = new Promise<void>((resolve) => (started = resolve));
  before.port.deliver.mockImplementationOnce(
    (_delivery, signal) =>
      new Promise((_resolve, reject) => {
        started();
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  );
  const tick = before.service.tick();
  await inDispatch;
  await before.service.drain();
  await tick;
  const [delivery] = before.store.deliveries();
  expect(delivery).toMatchObject({ state: 'pending' });
  expect(delivery!.refusals).toBeUndefined();
  expect(before.store.get(timer.id)).toMatchObject({ status: 'active', lastError: null });
  before.close();

  advance(10_000);
  const after = fixture(before.root);
  await after.service.tick();
  expect(after.port.deliver).toHaveBeenCalledTimes(1);
  expect(after.port.deliver.mock.calls[0]![0]).toMatchObject({ commandId: delivery!.commandId });
  expect(after.store.get(timer.id)).toMatchObject({ status: 'active', runCount: 1 });
});

it('fails a queued message after the bounded retries instead of waiting forever', async () => {
  const advance = clock();
  const f = fixture();
  const sent = await f.service.send(
    { requestId: randomUUID(), sessionId: 'worker', text: 'hello' },
    f.auth,
    'orchestrator',
  );
  f.port.inspect.mockImplementation(async (sessionId) => {
    if (sessionId === 'worker') throw NOT_READY();
    return { busy: false };
  });
  await f.service.tick();
  for (const delay of SESSION_PROMPT_RETRY_DELAYS_MS) {
    advance(delay);
    await f.service.tick();
  }
  expect(f.store.delivery(sent.id)).toMatchObject({
    state: 'failed',
    refusals: SESSION_PROMPT_RETRY_DELAYS_MS.length,
  });
  expect(f.port.deliver).not.toHaveBeenCalled();
});

it('does not retry when a paused or changed timer made the delivery stale', async () => {
  clock();
  const f = fixture();
  const timer = await f.service.create(f.input, f.auth, 'agent', 'orchestrator');
  f.port.inspect.mockImplementationOnce(async () => {
    f.service.change(
      timer.id,
      { requestId: randomUUID(), expectedRevision: timer.revision, action: 'pause' },
      f.auth,
    );
    return { busy: false };
  });
  await f.service.tick();
  expect(f.store.get(timer.id).status).toBe('paused');
  expect(f.store.deliveries()[0]!.state).not.toBe('pending');
  expect(f.port.deliver).not.toHaveBeenCalled();
});
