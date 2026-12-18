import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionRegistry, type ManagedSession } from '@mitzo/harness';
import type { PrMonitorObservation, PrMonitorSnapshot, SessionActivity } from '@mitzo/protocol';
import { bindAgentLibraryTransport } from '../agent-library-transport.js';
import { createSeatLandingTrain, type SeatLandingTrain } from '../seat-landing-train.js';
import { createSeatPrFeed, type SeatPrFeed } from '../seat-pr-feed.js';
import { LANDING_AUTHOR, SeatError, SeatStore } from '../seat-store.js';
import { sessionCredentialTools } from '../session-credential-tools.js';
import { installSeatLedgerRuntime } from '../session-ledger-tools.js';
import { sessionPromptText } from '../session-prompt-dispatch.js';
import { SessionPromptStore } from '../session-prompt-store.js';
import { SessionPromptService, type SessionPromptPort } from '../session-prompt-service.js';

/**
 * The landing train through its owning adapters: real seat and prompt
 * stores, the PR Watch feed that observes merges, and the Ledger tool that
 * carries typed reports and term commands. Only chat liveness and the
 * operator login are stubbed.
 */
const HEAD = (n: number) => String(n).repeat(40).slice(0, 40);
const MERGE = 'e'.repeat(40);
const KEY = (n: number) => `dimakis/mitzo#${n}`;
const AUTH = { id: 'login', expiresAt: Date.now() + 3_600_000 };

let dir: string;
let seats: SeatStore;
let prompts: SessionPromptStore;
let feed: SeatPrFeed;
let train: SeatLandingTrain;
let clock = 1_000_000;
let live: Set<string>;
let authority: typeof AUTH | null;
let promptsStarted: boolean;
const uuid = () => crypto.randomUUID();

/** The real prompt dispatcher over the same store, with the train's admission fence. */
function dispatcher() {
  const port = {
    authorized: vi.fn(() => true),
    inspect: vi.fn<SessionPromptPort['inspect']>(async () => ({ busy: false })),
    deliver: vi.fn<SessionPromptPort['deliver']>(async (_delivery, _signal, current) => {
      current();
    }),
    receipt: vi.fn(() => 'absent' as 'absent' | 'accepted' | 'uncertain'),
    close: vi.fn(),
  };
  const service = new SessionPromptService(prompts, port);
  service.setSeatPromptFence((delivery) => train.promptFence(delivery));
  services.push(service);
  return { service, port };
}
const services: SessionPromptService[] = [];

/** A published PR Watch observation of `chatId`'s PR, gate-ready unless overridden. */
function observation(
  chatId: string,
  pr: number,
  snapshot: Partial<PrMonitorSnapshot> = {},
): PrMonitorObservation {
  return {
    compactedEvents: 0,
    baselinePending: false,
    failureCount: 0,
    events: [],
    outbox: null,
    refreshState: 'current',
    diagnostic: null,
    counters: { observations: 1, distinctEvents: 0, modelTurns: 0 },
    subscription: {
      id: `sub-${chatId}-${pr}`,
      conversationId: chatId,
      github: { owner: 'dimakis', name: 'mitzo', pr },
      head: { sha: HEAD(pr), baseSha: 'd'.repeat(40), generation: 1 },
      watch: { id: '9c6bb0d4-081f-4f55-86f8-60c703452054', revision: 1, expiresAt: null },
      autoFix: null,
      merge: null,
      lifecycle: 'watching',
      lastSuccessfulRefreshAt: clock,
    },
    snapshot: {
      title: `PR ${pr}`,
      state: 'open',
      headSha: HEAD(pr),
      baseSha: 'd'.repeat(40),
      complete: true,
      observedAt: clock,
      ci: 'passed',
      review: 'none',
      verdict: 'merge',
      centaurIssues: 0,
      gate: 'success',
      mergeable: true,
      threads: 0,
      openedAt: 900_000,
      ...snapshot,
    },
  } as unknown as PrMonitorObservation;
}
const merged = (chatId: string, pr: number) =>
  observation(chatId, pr, { state: 'merged', mergeCommit: MERGE });

const seatPrompts = (to?: string) =>
  prompts.deliveries().filter((d) => d.kind === 'seat' && (!to || d.recipientSessionId === to));
const workerRow = (chatId: string) =>
  seats.ledger('mitzo', 'workers').entries.find((row) => row.key === chatId)!;
const order = (pr: number, value: number) => {
  const view = seats.ledger('mitzo', 'merge_queue');
  const row = view.entries.find((entry) => entry.key === KEY(pr))!;
  seats.append({
    seatId: 'mitzo',
    ledger: 'merge_queue',
    chatId: 'term-1',
    expectedRevision: view.revision,
    requestId: uuid(),
    source: 'term order',
    entries: [{ key: row.key, data: { ...row.data, order: value } }],
  });
};

// The Ledger tool, as each chat calls it.
let registry: SessionRegistry;
let unbind: () => void;
let release: () => void;
const sessions: Record<string, ManagedSession> = {};
async function ledger(chatId: string, input: Record<string, unknown>) {
  const session = sessions[chatId]!;
  const result = await sessionCredentialTools(chatId, session, registry).execute(
    'Ledger',
    input,
    session.abortController.signal,
  );
  return { isError: result?.isError, body: JSON.parse(String(result?.content)) };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'landing-train-'));
  seats = new SeatStore(join(dir, 'seats.db'), () => ++clock);
  seats.seedDefaultSeats();
  prompts = new SessionPromptStore(join(dir, 'prompts.db'));
  live = new Set(['term-1', 'w-a', 'w-b', 'w-c']);
  authority = AUTH;
  promptsStarted = true;
  seats.startTerm({
    seatId: 'mitzo',
    chatId: 'term-1',
    reason: 'bound',
    expectedTerm: 0,
    requestId: uuid(),
  });
  for (const chat of ['w-a', 'w-b', 'w-c'])
    seats.registerWorker({ seatId: 'mitzo', chatId: chat, role: 'implementer', requestId: uuid() });
  train = createSeatLandingTrain({
    seats,
    runtime: {
      activity: (chatId) =>
        live.has(chatId)
          ? ({ sessionId: chatId, state: 'idle', lastEventAt: clock } as unknown as SessionActivity)
          : undefined,
      session: () => undefined,
      context: () => null,
    },
    prompts: () => (promptsStarted ? prompts : undefined),
    authority: () => authority,
    now: () => clock,
  });
  feed = createSeatPrFeed({
    seats,
    queueChanged: (repo, cause) => train.queueChanged(repo, cause),
    now: () => clock,
  });
  registry = new SessionRegistry();
  for (const chat of ['term-1', 'w-a', 'w-b', 'w-c']) {
    registry.register(`client-${chat}`, {
      sessionId: chat,
      cwd: '/offline',
      mode: 'auto',
      abortController: new AbortController(),
      sessionAllowList: new Set(),
      ownerConnectionId: 'operator',
      transport: { send: () => {}, isOpen: () => true },
    });
    sessions[chat] = registry.get(`client-${chat}`)!;
  }
  unbind = bindAgentLibraryTransport('operator', AUTH);
  release = installSeatLedgerRuntime({
    seats,
    needsYou: (seat, scope) => ({
      ledger: 'needs_you',
      seat,
      scope,
      generatedAt: 1,
      count: 0,
      items: [],
    }),
    landing: train,
  });
});
afterEach(() => {
  for (const service of services.splice(0)) service.close();
  release();
  unbind();
  registry.dispose();
  prompts.close();
  seats.close();
  rmSync(dir, { recursive: true, force: true });
});

/** w-a holds #1's turn; #2 (w-b) and #3 (w-c) are gate-ready, #2 first in order. */
function openTrain() {
  feed.observed(observation('w-a', 1));
  expect(train.status('mitzo').turn).toMatchObject({ pr: KEY(1), ownerChatId: 'w-a' });
  feed.observed(observation('w-b', 2));
  feed.observed(observation('w-c', 3));
  order(3, 2);
  order(2, 1);
  // One turn at a time: the later ready PRs were not called.
  expect(seatPrompts().map((d) => d.recipientSessionId)).toEqual(['w-a']);
}

describe('landing train', () => {
  it('hands the turn to the next PR in order once, when PR Watch observes the merge commit', () => {
    openTrain();
    expect(workerRow('w-a').data.landing).toMatchObject({ pr: KEY(1) });
    // The landing prompt to w-a is the host's, with the rules of the turn.
    const first = seatPrompts('w-a')[0]!;
    expect(sessionPromptText(first)).toContain('Mitzo seat · host prompt');
    expect(first.text).toContain('gh pr update-branch 1 -R dimakis/mitzo');

    feed.observed(merged('w-a', 1));
    const view = train.status('mitzo');
    expect(view.last).toMatchObject({ pr: KEY(1), outcome: 'merged', mergedSha: MERGE });
    expect(view.turn).toMatchObject({ pr: KEY(2), ownerChatId: 'w-b', calledBy: 'host' });
    expect(workerRow('w-a').data.landing).toBeUndefined();
    expect(workerRow('w-b').data.landing).toMatchObject({ pr: KEY(2) });
    expect(workerRow('w-b').updatedBy).toBe(LANDING_AUTHOR);
    const handed = seatPrompts('w-b');
    expect(handed).toHaveLength(1);
    expect(handed[0]!.text).toContain(`main ${MERGE.slice(0, 7)}`);
    expect(handed[0]!.text).toContain(`${KEY(1)} merged as ${MERGE.slice(0, 7)}`);
    expect(handed[0]!.text).toContain('python -m mgmt_lib.pr_merge_gate dimakis/mitzo 2 --merge');

    // Replays, ticks and a restart-style re-evaluation wake nobody again.
    feed.observed(merged('w-a', 1));
    train.tick();
    train.tick();
    expect(seatPrompts('w-b')).toHaveLength(1);
    expect(seatPrompts('w-c')).toHaveLength(0);
    // The term is not woken by a routine hand-off.
    expect(seatPrompts('term-1')).toHaveLength(0);
  });

  it('confirms delivery from the receipt and tells the term once when it failed', () => {
    openTrain();
    const id = seatPrompts('w-a')[0]!.id;
    prompts.claim(id);
    prompts.finish(id, 'accepted', null);
    train.tick();
    expect(train.status('mitzo').turn).toMatchObject({ delivery: 'delivered' });

    feed.observed(merged('w-a', 1));
    const next = seatPrompts('w-b')[0]!;
    prompts.claim(next.id);
    prompts.finish(next.id, 'failed', 'The session could not accept this prompt.');
    train.tick();
    train.tick();
    const view = train.status('mitzo');
    // The turn stays open (never resent); the term decides.
    expect(view.turn).toMatchObject({ pr: KEY(2), delivery: 'failed' });
    expect(view.waiting).toMatchObject({ pr: KEY(2), reason: 'delivery_failed' });
    const notices = seatPrompts('term-1');
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain('Landing train held · dimakis/mitzo · dimakis/mitzo#2');
    expect(train.needsYouItems('mitzo', clock)).toEqual([
      expect.objectContaining({
        kind: 'landing_turn',
        chat: expect.objectContaining({ id: 'w-b' }),
      }),
    ]);
  });

  it('waits for an offline next owner by default, tells the term once, and calls it when back', () => {
    openTrain();
    live.delete('w-b');
    feed.observed(merged('w-a', 1));
    let view = train.status('mitzo');
    expect(view.turn).toBeNull();
    expect(view.waiting).toMatchObject({ pr: KEY(2), reason: 'owner_offline' });
    expect(seatPrompts('w-b')).toHaveLength(0);
    expect(seatPrompts('w-c')).toHaveLength(0);
    train.tick();
    expect(seatPrompts('term-1')).toHaveLength(1);
    expect(seatPrompts('term-1')[0]!.text).toContain('owner chat w-b is offline');
    expect(train.needsYouItems('mitzo', clock)[0]).toMatchObject({
      kind: 'landing_turn',
      title: `Landing train waits: owner of ${KEY(2)} is offline`,
    });

    live.add('w-b');
    train.tick();
    view = train.status('mitzo');
    expect(view.waiting).toBeNull();
    expect(view.turn).toMatchObject({ pr: KEY(2), ownerChatId: 'w-b' });
    expect(train.needsYouItems('mitzo', clock)).toEqual([]);
  });

  it('skips an offline owner only when the seat policy says so', () => {
    seats.updateSeat('mitzo', {
      repositories: [
        {
          repo: 'dimakis/mitzo',
          mergeOrder: true,
          landingTrain: { mode: 'auto', ownerAway: 'skip' },
        },
      ],
    });
    openTrain();
    live.delete('w-b');
    feed.observed(merged('w-a', 1));
    const view = train.status('mitzo');
    expect(view.turn).toMatchObject({ pr: KEY(3), ownerChatId: 'w-c' });
    expect(view.skipped).toEqual([{ pr: KEY(2), head: HEAD(2) }]);
    expect(seatPrompts('term-1')).toHaveLength(0);
  });

  it('holds without a login and says so in Needs you, never sending a prompt', () => {
    authority = null;
    feed.observed(observation('w-a', 1));
    expect(train.status('mitzo')).toMatchObject({
      turn: null,
      waiting: { pr: KEY(1), reason: 'no_authority' },
    });
    expect(prompts.deliveries()).toHaveLength(0);
    expect(train.needsYouItems('mitzo', clock)[0]).toMatchObject({
      chat: expect.objectContaining({ id: 'term-1' }),
      relation: 'seat',
    });
  });

  it('lets the term pause, call out of order and release; only the term', async () => {
    openTrain();
    const pause = await ledger('term-1', { action: 'landing', landing: { op: 'pause' } });
    expect(pause.body.train.paused).toMatchObject({ by: 'term-1' });
    // A pause stops future calls only: the open turn and its prompt stay.
    expect(pause.body.train.turn).toMatchObject({ pr: KEY(1) });
    expect(seatPrompts('w-a')[0]!.state).toBe('pending');
    feed.observed(merged('w-a', 1));
    expect(train.status('mitzo').turn).toBeNull();
    expect(seatPrompts('w-b')).toHaveLength(0);

    // The term's override: #3 before #2.
    const call = await ledger('term-1', {
      action: 'landing',
      requestId: uuid(),
      landing: { op: 'call', pr: KEY(3) },
    });
    expect(call.body.train.turn).toMatchObject({ pr: KEY(3), calledBy: 'term' });
    expect(seatPrompts('w-c')[0]!.text).toContain('The seat term called this turn.');
    const busy = await ledger('term-1', {
      action: 'landing',
      requestId: uuid(),
      landing: { op: 'call', pr: KEY(2) },
    });
    expect(busy).toMatchObject({ isError: true, body: { code: 'landing_turn_open' } });
    const worker = await ledger('w-b', { action: 'landing', landing: { op: 'resume' } });
    expect(worker).toMatchObject({ isError: true, body: { code: 'landing_term_only' } });
    // Any member reads it.
    const status = await ledger('w-b', { action: 'landing', landing: { op: 'status' } });
    expect(status.body.train.turn.pr).toBe(KEY(3));

    await ledger('term-1', { action: 'landing', landing: { op: 'resume' } });
    const released = await ledger('term-1', {
      action: 'landing',
      requestId: uuid(),
      landing: { op: 'release', pr: KEY(3), reason: 'wrong order' },
    });
    expect(released.body.train.last).toMatchObject({ pr: KEY(3), outcome: 'released' });
    expect(workerRow('w-c').data.landing).toBeUndefined();
    // Released and resumed: the train calls the next in order.
    expect(released.body.train.turn).toMatchObject({ pr: KEY(2), ownerChatId: 'w-b' });
    // A released turn's unadmitted prompt is withdrawn.
    expect(seatPrompts('w-c')[0]!.state).toBe('cancelled');
  });

  it('respects a turn the term called by hand (a worker landing) and clears it on merge', () => {
    seats.updateSeat('mitzo', {
      repositories: [
        {
          repo: 'dimakis/mitzo',
          mergeOrder: true,
          landingTrain: { mode: 'auto', ownerAway: 'wait' },
        },
      ],
    });
    const row = workerRow('w-c');
    const view = seats.ledger('mitzo', 'workers');
    seats.append({
      seatId: 'mitzo',
      ledger: 'workers',
      chatId: 'w-c',
      expectedRevision: view.revision,
      requestId: uuid(),
      source: 'my landing turn',
      entries: [
        {
          key: 'w-c',
          data: { ...row.data, landing: { pr: KEY(3), calledAt: '2026-12-17T22:00:00Z' } },
        },
      ],
    });
    feed.observed(observation('w-c', 3));
    feed.observed(observation('w-a', 1));
    expect(train.status('mitzo')).toMatchObject({ turn: null, handCalled: { pr: KEY(3) } });
    expect(seatPrompts()).toHaveLength(0);
    feed.observed(merged('w-c', 3));
    expect(workerRow('w-c').data.landing).toBeUndefined();
    expect(train.status('mitzo').turn).toMatchObject({ pr: KEY(1), ownerChatId: 'w-a' });
  });
});

describe('stale prompts, hand-backs, replays and the term override', () => {
  it('withdraws a queued prompt whose PR merged or closed first; only the next turn is delivered', async () => {
    openTrain();
    const first = seatPrompts('w-a')[0]!;
    feed.observed(merged('w-a', 1));
    expect(prompts.delivery(first.id).state).toBe('cancelled');
    feed.observed(observation('w-b', 2, { state: 'closed' }));
    expect(prompts.delivery(seatPrompts('w-b')[0]!.id).state).toBe('cancelled');
    expect(train.status('mitzo')).toMatchObject({
      last: { pr: KEY(2), outcome: 'closed' },
      turn: { pr: KEY(3) },
    });
    const { service, port } = dispatcher();
    await service.tick();
    expect(port.deliver.mock.calls.map(([d]) => d.recipientSessionId)).toEqual(['w-c']);
  });

  it('withdraws a waiting prompt when the PR goes red while its owner is busy', async () => {
    openTrain();
    const { service, port } = dispatcher();
    port.inspect.mockResolvedValue({ busy: true });
    await service.tick();
    feed.observed(observation('w-a', 1, { ci: 'failed' }));
    expect(train.status('mitzo')).toMatchObject({
      last: { pr: KEY(1), outcome: 'withdrawn' },
      turn: { pr: KEY(2) },
    });
    port.inspect.mockResolvedValue({ busy: false });
    await service.tick();
    expect(port.deliver.mock.calls.map(([d]) => d.recipientSessionId)).toEqual(['w-b']);
    expect(workerRow('w-a').data.landing).toBeUndefined();
  });

  it('fences admission: a head change during inspect cancels the prompt before delivery', async () => {
    openTrain();
    // PR Watch's write lands between the train's last evaluation and admission.
    const unhooked = createSeatPrFeed({ seats, now: () => clock });
    const { service, port } = dispatcher();
    port.inspect.mockImplementation(async (sessionId) => {
      if (sessionId === 'w-a')
        unhooked.observed(observation('w-a', 1, { headSha: 'a'.repeat(40) }));
      return { busy: false };
    });
    await service.tick();
    expect(port.deliver).not.toHaveBeenCalled();
    expect(prompts.delivery(seatPrompts('w-a')[0]!.id)).toMatchObject({ state: 'cancelled' });
    train.tick();
    expect(train.status('mitzo')).toMatchObject({
      last: { pr: KEY(1), outcome: 'withdrawn' },
      turn: { pr: KEY(2), ownerChatId: 'w-b' },
    });
  });

  it('never admits a prompt whose fence becomes unreadable after inspect or after claim', async () => {
    openTrain();
    const id = seatPrompts('w-a')[0]!.id;
    const { service, port } = dispatcher();
    let calls = 0;
    let failAt = 3; // initial check, before inspect, then after inspect
    service.setSeatPromptFence((delivery) => {
      if (++calls === failAt) throw new Error('seat store unreadable after await');
      return train.promptFence(delivery);
    });
    await service.tick();
    expect(port.deliver).not.toHaveBeenCalled();
    expect(prompts.delivery(id).state).toBe('pending');
    // After the claim: the prompt returns to pending; nothing was admitted.
    calls = 0;
    failAt = 4;
    await service.tick();
    expect(port.deliver).not.toHaveBeenCalled();
    expect(prompts.delivery(id).state).toBe('pending');
    failAt = 0;
    await service.tick();
    expect(port.deliver).toHaveBeenCalledTimes(1);
    expect(prompts.delivery(id).state).toBe('accepted');
  });

  it("never lets a worker's own landing for another's PR stall the train or hold that PR", async () => {
    const selfLanding = (pr: string) => {
      const row = workerRow('w-c');
      return ledger('w-c', {
        action: 'append',
        ledger: 'workers',
        expectedRevision: seats.ledger('mitzo', 'workers').revision,
        requestId: uuid(),
        source: 'self landing',
        entries: [
          { key: 'w-c', data: { ...row.data, landing: { pr, calledAt: '2026-12-17T22:00:00Z' } } },
        ],
      });
    };
    openTrain();
    // While #1 holds the turn, no hand landing is accepted in the repository.
    expect(await selfLanding(KEY(2))).toMatchObject({
      isError: true,
      body: { code: 'landing_turn_open' },
    });
    await ledger('term-1', { action: 'landing', landing: { op: 'pause' } });
    feed.observed(merged('w-a', 1));
    // With no turn open, w-c may write a landing naming w-b's PR; it holds nothing.
    expect((await selfLanding(KEY(2))).isError).toBe(false);
    await ledger('term-1', { action: 'landing', landing: { op: 'resume' } });
    expect(train.status('mitzo').turn).toMatchObject({ pr: KEY(2), ownerChatId: 'w-b' });
    const foreign = await ledger('w-c', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'blocked', pr: KEY(2), reason: 'not mine' },
    });
    expect(foreign.body.turn).toBeUndefined();
    expect(train.status('mitzo')).toMatchObject({
      turn: { pr: KEY(2), ownerChatId: 'w-b' },
      held: [],
    });
    expect(workerRow('w-b').data.landing).toMatchObject({ pr: KEY(2) });
  });

  it('offers a lone skipped PR again once its owner is back (skip never stalls)', () => {
    seats.updateSeat('mitzo', {
      repositories: [
        {
          repo: 'dimakis/mitzo',
          mergeOrder: true,
          landingTrain: { mode: 'auto', ownerAway: 'skip' },
        },
      ],
    });
    live.delete('w-a');
    feed.observed(observation('w-a', 1));
    expect(train.status('mitzo')).toMatchObject({
      turn: null,
      skipped: [{ pr: KEY(1), head: HEAD(1) }],
    });
    live.add('w-a');
    train.tick();
    expect(train.status('mitzo')).toMatchObject({ turn: { pr: KEY(1) }, skipped: [] });
  });

  it('ends a turn PR Watch saw merge without a merge commit, and moves on', () => {
    openTrain();
    feed.observed(observation('w-a', 1, { state: 'merged' }));
    const view = train.status('mitzo');
    expect(view.last).toMatchObject({ pr: KEY(1), outcome: 'merged' });
    expect(view.last).not.toHaveProperty('mergedSha');
    expect(view.turn).toMatchObject({ pr: KEY(2) });
    expect(seatPrompts('w-b')[0]!.text).not.toContain('· main ');
  });

  it('moves on from a blocked PR in default order instead of calling it again', async () => {
    feed.observed(observation('w-a', 1));
    feed.observed(observation('w-b', 2));
    await ledger('w-a', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'blocked', pr: KEY(1), reason: 'Centaur asked for a fix' },
    });
    expect(train.status('mitzo')).toMatchObject({
      turn: { pr: KEY(2) },
      held: [{ pr: KEY(1), head: HEAD(1), outcome: 'blocked' }],
    });
    train.tick();
    expect(seatPrompts('w-a')).toHaveLength(1);
  });

  it('holds a lone blocked PR until a new head; a replayed report never ends the later turn', async () => {
    feed.observed(observation('w-a', 1));
    const blocked = {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'blocked', pr: KEY(1), reason: 'Centaur asked for a fix' },
    };
    await ledger('w-a', blocked);
    expect(train.status('mitzo').turn).toBeNull();
    const asked = await ledger('w-a', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'turn_request', pr: KEY(1), head: HEAD(1) },
    });
    expect(asked.body.turn).toBe('held_after_hand_back');
    expect(seatPrompts('w-a')).toHaveLength(1);

    // The fix is a new head: a fresh readiness, so the train calls it again.
    feed.observed(observation('w-a', 1, { headSha: 'a'.repeat(40) }));
    const second = train.status('mitzo').turn!;
    expect(second).toMatchObject({ pr: KEY(1), head: 'a'.repeat(40) });
    const replay = await ledger('w-a', blocked);
    expect(replay.body).toMatchObject({ status: 'replayed', turn: 'handed_back' });
    expect(train.status('mitzo').turn).toMatchObject({ deliveryId: second.deliveryId });
    expect(seatPrompts('w-a')).toHaveLength(2);
    // One blocker notice, however often the report is retried.
    expect(seatPrompts('term-1')).toHaveLength(1);
    const changed = await ledger('w-a', {
      ...blocked,
      report: { kind: 'blocked', pr: KEY(1), reason: 'something else' },
    });
    expect(changed).toMatchObject({ isError: true, body: { code: 'landing_request_conflict' } });
  });

  it('replays a term release without touching a later turn of the same PR', async () => {
    feed.observed(observation('w-a', 1));
    const release = {
      action: 'landing',
      requestId: uuid(),
      landing: { op: 'release', pr: KEY(1) },
    };
    await ledger('term-1', release);
    expect(train.status('mitzo')).toMatchObject({
      turn: null,
      held: [{ pr: KEY(1), outcome: 'released' }],
    });
    const call = await ledger('term-1', {
      action: 'landing',
      requestId: uuid(),
      landing: { op: 'call', pr: KEY(1) },
    });
    expect(call.body.train.turn).toMatchObject({ pr: KEY(1), calledBy: 'term' });
    const replay = await ledger('term-1', release);
    expect(replay.body.train).toMatchObject({
      replayed: true,
      turn: { pr: KEY(1), calledBy: 'term' },
    });
  });

  it('lets the term change the order, never the gate or the owner rules', async () => {
    feed.observed(observation('w-a', 1));
    feed.observed(observation('w-b', 2, { ci: 'failed' }));
    feed.observed(observation('w-c', 3));
    await ledger('term-1', { action: 'landing', landing: { op: 'pause' } });
    await ledger('term-1', {
      action: 'landing',
      requestId: uuid(),
      landing: { op: 'release', pr: KEY(1) },
    });
    const red = await ledger('term-1', {
      action: 'landing',
      requestId: uuid(),
      landing: { op: 'call', pr: KEY(2) },
    });
    expect(red).toMatchObject({ isError: true, body: { code: 'landing_pr_not_ready' } });
    live.delete('w-c');
    const offline = await ledger('term-1', {
      action: 'landing',
      requestId: uuid(),
      landing: { op: 'call', pr: KEY(3) },
    });
    expect(offline).toMatchObject({ isError: true, body: { code: 'landing_owner_offline' } });
    live.add('w-c');
    const ok = await ledger('term-1', {
      action: 'landing',
      requestId: uuid(),
      landing: { op: 'call', pr: KEY(3) },
    });
    expect(ok.body.train.turn).toMatchObject({ pr: KEY(3), calledBy: 'term' });
  });

  it('records the turn before its prompt and queues the prompt once the queue starts', () => {
    promptsStarted = false;
    feed.observed(observation('w-a', 1));
    expect(train.status('mitzo').turn).toMatchObject({ pr: KEY(1), delivery: 'none' });
    expect(workerRow('w-a').data.landing).toMatchObject({ pr: KEY(1) });
    expect(prompts.deliveries()).toHaveLength(0);
    promptsStarted = true;
    train.tick();
    train.tick();
    expect(seatPrompts('w-a')).toHaveLength(1);
    expect(train.status('mitzo').turn).toMatchObject({ delivery: 'queued' });
  });

  it('holds and tells the term when the prompt cannot be queued, then retries it', () => {
    const enqueue = prompts.enqueueSeat.bind(prompts);
    let failures = 1;
    vi.spyOn(prompts, 'enqueueSeat').mockImplementation((input, at) => {
      if (input.seat.purpose === 'landing' && failures-- > 0) throw new Error('disk I/O error');
      return enqueue(input, at);
    });
    feed.observed(observation('w-a', 1));
    expect(train.status('mitzo').turn).toMatchObject({
      delivery: 'failed',
      deliveryError: 'disk I/O error',
    });
    train.tick();
    expect(seatPrompts('term-1')).toHaveLength(1);
    expect(seatPrompts('w-a')).toHaveLength(1);
    train.tick();
    expect(train.status('mitzo')).toMatchObject({ waiting: null, turn: { delivery: 'queued' } });
  });
});

describe('shared repository: one landing turn across seats', () => {
  /** Mitzo Core works in dimakis/mitzo, which the Mitzo seat sequences; core-w owns #5. */
  function coreSeat() {
    seats.createSeat({
      id: 'core',
      title: 'Mitzo Core',
      seatClass: 'work',
      repositories: [{ repo: 'dimakis/mitzo', paths: ['server/'] }],
    });
    seats.startTerm({
      seatId: 'core',
      chatId: 'core-term',
      reason: 'bound',
      expectedTerm: 0,
      requestId: uuid(),
    });
    seats.registerWorker({ seatId: 'core', chatId: 'core-w', role: 'core', requestId: uuid() });
    live.add('core-w');
    feed.observed(observation('core-w', 5));
    expect(seats.ledger('core', 'merge_queue').entries.map((row) => row.key)).toEqual([KEY(5)]);
  }
  const coreRow = () =>
    seats.ledger('core', 'workers').entries.find((entry) => entry.key === 'core-w')!;
  /** core-w takes #5 by hand: its own landing, as a worker writes it. */
  const handLanding = () =>
    seats.append({
      seatId: 'core',
      ledger: 'workers',
      chatId: 'core-w',
      expectedRevision: seats.ledger('core', 'workers').revision,
      requestId: uuid(),
      source: 'my turn',
      entries: [
        {
          key: 'core-w',
          data: { ...coreRow().data, landing: { pr: KEY(5), calledAt: '2026-12-17T22:00:00Z' } },
        },
      ],
    });
  /** A landing written before the guard existed (a host write bypasses it). */
  const legacyLanding = () =>
    seats.append({
      seatId: 'core',
      ledger: 'workers',
      chatId: LANDING_AUTHOR,
      system: LANDING_AUTHOR,
      expectedRevision: seats.ledger('core', 'workers').revision,
      requestId: uuid(),
      source: 'legacy landing',
      entries: [
        {
          key: 'core-w',
          data: { ...coreRow().data, landing: { pr: KEY(5), calledAt: '2026-12-17T22:00:00Z' } },
        },
      ],
    });

  it('foreign hand-off first: the train sees it in any seat and calls nothing concurrent', () => {
    coreSeat();
    handLanding();
    feed.observed(observation('w-a', 1));
    expect(train.status('mitzo')).toMatchObject({
      turn: null,
      handCalled: { pr: KEY(5), ownerChatId: 'core-w', seatId: 'core' },
    });
    expect(seatPrompts()).toHaveLength(0);
    expect(
      train.report('core', 'core-w', uuid(), { kind: 'turn_request', pr: KEY(5), head: HEAD(5) }),
    ).toMatchObject({ turn: 'not_in_sequencer_queue' });
    feed.observed(merged('core-w', 5));
    expect(train.status('mitzo').turn).toMatchObject({ pr: KEY(1), ownerChatId: 'w-a' });
  });

  it('automatic turn first: a hand landing is refused atomically while it is open', () => {
    coreSeat();
    feed.observed(observation('w-a', 1));
    expect(train.status('mitzo').turn).toMatchObject({ pr: KEY(1) });
    expect(handLanding).toThrow(expect.objectContaining({ code: 'landing_turn_open' }));
    expect(coreRow().data.landing).toBeUndefined();
    // Once #1 merges, the Mitzo term reserves Core's PR through the train itself.
    feed.observed(merged('w-a', 1));
    // (nothing else is ready in Mitzo's queue, so no automatic turn is open)
    expect(train.status('mitzo').turn).toBeNull();
    const call = train.command('mitzo', 'term-1', { op: 'call', pr: KEY(5) }, uuid());
    expect(call.turn).toMatchObject({ pr: KEY(5), ownerChatId: 'core-w', calledBy: 'term' });
    expect(coreRow().data.landing).toMatchObject({ pr: KEY(5) });
    expect(seatPrompts('core-w')).toHaveLength(1);
    // While it holds, a Mitzo PR that becomes ready is not called.
    feed.observed(observation('w-b', 2));
    expect(train.status('mitzo').turn).toMatchObject({ pr: KEY(5) });
    // Its merge (observed in Core's queue) ends it and frees the train.
    feed.observed(merged('core-w', 5));
    expect(coreRow().data.landing).toBeUndefined();
    expect(train.status('mitzo')).toMatchObject({
      last: { pr: KEY(5), outcome: 'merged' },
      turn: { pr: KEY(2), ownerChatId: 'w-b' },
    });
  });

  it('a rival hand landing withdraws an unadmitted automatic prompt at the fence', async () => {
    coreSeat();
    feed.observed(observation('w-a', 1));
    legacyLanding();
    const { service, port } = dispatcher();
    await service.tick();
    expect(port.deliver).not.toHaveBeenCalled();
    expect(prompts.delivery(seatPrompts('w-a')[0]!.id).state).toBe('cancelled');
    train.tick();
    expect(train.status('mitzo')).toMatchObject({
      last: { pr: KEY(1), outcome: 'withdrawn' },
      turn: null,
      handCalled: { pr: KEY(5) },
    });
  });

  it('a rival after admission is never cancelled silently: the train holds and tells the term', () => {
    coreSeat();
    feed.observed(observation('w-a', 1));
    const id = seatPrompts('w-a')[0]!.id;
    prompts.claim(id);
    prompts.finish(id, 'accepted', null);
    legacyLanding();
    train.tick();
    train.tick();
    expect(train.status('mitzo')).toMatchObject({
      turn: { pr: KEY(1), delivery: 'delivered' },
      waiting: { reason: 'landing_conflict' },
    });
    expect(workerRow('w-a').data.landing).toMatchObject({ pr: KEY(1) });
    const notices = seatPrompts('term-1');
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain(KEY(5));
    expect(train.needsYouItems('mitzo', clock)[0]).toMatchObject({
      kind: 'landing_turn',
      title: 'Two landing turns are open in dimakis/mitzo',
    });
    // The term releases the hand landing; the conflict clears.
    train.command('mitzo', 'term-1', { op: 'release', pr: KEY(5) }, uuid());
    expect(coreRow().data.landing).toBeUndefined();
    expect(train.status('mitzo')).toMatchObject({ turn: { pr: KEY(1) }, waiting: null });
  });
});

describe('typed worker reports', () => {
  it('apply result to the worker row without waking the term', async () => {
    const report = await ledger('w-b', {
      action: 'report',
      requestId: '11111111-1111-4111-8111-111111111111',
      report: { kind: 'result', summary: 'Slice done: https://github.com/dimakis/mitzo/pull/2' },
    });
    expect(report.body).toMatchObject({ status: 'applied', kind: 'result', term: 'not_woken' });
    expect(workerRow('w-b')).toMatchObject({
      updatedBy: 'w-b',
      data: { lastReport: 'Slice done: https://github.com/dimakis/mitzo/pull/2' },
    });
    const revision = seats.ledger('mitzo', 'workers').revision;
    // A retry of the same report is not applied twice.
    const retry = await ledger('w-b', {
      action: 'report',
      requestId: '11111111-1111-4111-8111-111111111111',
      report: { kind: 'result', summary: 'Slice done: https://github.com/dimakis/mitzo/pull/2' },
    });
    expect(retry.body.status).toBe('replayed');
    expect(seats.ledger('mitzo', 'workers').revision).toBe(revision);
    expect(prompts.deliveries()).toHaveLength(0);
  });

  it('merged waits for PR Watch before the train moves on', async () => {
    openTrain();
    const early = await ledger('w-a', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'merged', pr: KEY(1), sha: MERGE },
    });
    expect(early.body).toMatchObject({ mergeObserved: 'pending_pr_watch', term: 'not_woken' });
    expect(workerRow('w-a').data.landing).toMatchObject({ pr: KEY(1) });
    expect(train.status('mitzo').turn?.pr).toBe(KEY(1));
    expect(seatPrompts('w-b')).toHaveLength(0);

    feed.observed(merged('w-a', 1));
    expect(train.status('mitzo').turn?.pr).toBe(KEY(2));
    const late = await ledger('w-a', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'merged', pr: KEY(1), sha: MERGE.slice(0, 7) },
    });
    expect(late.body.mergeObserved).toBe('confirmed');
    expect(seatPrompts('term-1')).toHaveLength(0);
  });

  it('turn_request reports where the PR stands; blocked hands the turn back and wakes the term', async () => {
    openTrain();
    const queued = await ledger('w-b', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'turn_request', pr: KEY(2), head: HEAD(2) },
    });
    expect(queued.body).toMatchObject({ turn: 'queued_behind_open_turn', term: 'not_woken' });
    const stranger = await ledger('w-c', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'turn_request', pr: KEY(2), head: HEAD(2) },
    });
    expect(stranger).toMatchObject({ isError: true, body: { code: 'report_not_owner' } });

    const blocked = await ledger('w-a', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'blocked', pr: KEY(1), reason: 'Centaur asked for a fix on the new head' },
    });
    expect(blocked.body).toMatchObject({ turn: 'handed_back', term: 'woken' });
    expect(workerRow('w-a').data.landing).toBeUndefined();
    expect(train.status('mitzo')).toMatchObject({
      last: { pr: KEY(1), outcome: 'blocked' },
      turn: { pr: KEY(2), ownerChatId: 'w-b' },
    });
    const notice = seatPrompts('term-1');
    expect(notice).toHaveLength(1);
    expect(notice[0]!.text).toContain('Centaur asked for a fix on the new head');
    expect(notice[0]!.text).toContain('handed its landing turn back');
  });

  it('blocked without a PR hands back the landing the worker holds', async () => {
    openTrain();
    const blocked = await ledger('w-a', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'blocked', reason: 'Main is red; cannot land' },
    });
    expect(blocked.body).toMatchObject({ turn: 'handed_back', term: 'woken' });
    expect(train.status('mitzo').turn).toMatchObject({ pr: KEY(2), ownerChatId: 'w-b' });
  });

  it('decision wakes the term; the term itself cannot report', async () => {
    const decision = await ledger('w-c', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'decision', reason: 'Split the PR in two?' },
    });
    expect(decision.body.term).toBe('woken');
    expect(seatPrompts('term-1')).toHaveLength(1);
    const term = await ledger('term-1', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'result', summary: 'x' },
    });
    expect(term).toMatchObject({ isError: true, body: { code: 'report_worker_only' } });
    const invalid = await ledger('w-c', {
      action: 'report',
      requestId: uuid(),
      report: { kind: 'merged', pr: KEY(1) },
    });
    expect(invalid).toMatchObject({ isError: true, body: { code: 'ledger_input_invalid' } });
  });
});

it('limits the landing-train author to the landing field of an existing Workers row', () => {
  const row = workerRow('w-a');
  const write =
    (data: Record<string, unknown>, key = 'w-a') =>
    () =>
      seats.append({
        seatId: 'mitzo',
        ledger: 'workers',
        chatId: LANDING_AUTHOR,
        system: LANDING_AUTHOR,
        expectedRevision: seats.ledger('mitzo', 'workers').revision,
        requestId: uuid(),
        source: 'train',
        entries: [{ key, data }],
      });
  expect(write({ ...row.data, lastReport: 'forged' })).toThrow(SeatError);
  expect(write({ chatId: 'w-z', role: 'x', state: 'busy' }, 'w-z')).toThrow(SeatError);
  expect(
    write({ ...row.data, landing: { pr: KEY(1), calledAt: '2026-12-17T22:00:00Z' } }),
  ).not.toThrow();
});
