import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
const uuid = () => crypto.randomUUID();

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
    prompts: () => prompts,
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
