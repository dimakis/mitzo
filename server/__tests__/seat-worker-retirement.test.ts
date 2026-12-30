import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrMonitorObservation } from '@mitzo/protocol';
import { PR_WATCH_AUTHOR, ROTATION_AUTHOR, SeatStore } from '../seat-store.js';
import { createSeatPrFeed } from '../seat-pr-feed.js';
import {
  orphanedPrItems,
  SeatWorkerRetirementService,
  waitsOnOperator,
  type SeatWorkerRetirementPorts,
} from '../seat-worker-retirement.js';

/** A running PR Watch of an open PR, as PR Watch publishes it (seat-pr-feed.test.ts). */
const watchOf = (chatId: string, pr: number) =>
  ({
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
      head: { sha: 'c'.repeat(40), baseSha: 'd'.repeat(40), generation: 1 },
      watch: { id: '9c6bb0d4-081f-4f55-86f8-60c703452054', revision: 1, expiresAt: null },
      autoFix: null,
      merge: null,
      lifecycle: 'watching',
      lastSuccessfulRefreshAt: 1,
    },
    snapshot: {
      title: `PR ${pr}`,
      state: 'open',
      headSha: 'c'.repeat(40),
      baseSha: 'd'.repeat(40),
      complete: true,
      observedAt: 1,
      ci: 'pending',
      review: 'none',
      verdict: null,
      centaurIssues: 0,
      gate: 'pending',
      mergeable: true,
      threads: 0,
      openedAt: 1,
    },
  }) as unknown as PrMonitorObservation;

// Worker retirement (term 8 of the Mitzo seat, relaying Dimitri's 10 Dec 2026
// ask "get rid of superseded sessions from the workers list"). On 10 Dec about
// ten offline or finished workers were closed by hand, and about twelve
// offline workers still owned open PRs (6905cd36 with seven, cfce444d with four).
const MIN = 60_000;
const HOUR = 60 * MIN;
let dir: string;
let seats: SeatStore;
let clock: { value: number };
let runtime: Map<string, { state: 'busy' | 'idle' | 'offline'; lastActivityAt: number | null }>;
let watches: Map<string, string[]>;
let timers: Map<string, number>;
let needsYou: Set<string>;
let changed: ReturnType<typeof vi.fn<(seatId: string) => void>>;
let service: SeatWorkerRetirementService;
let ports: SeatWorkerRetirementPorts;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-worker-retirement-'));
  clock = { value: 1_000_000 };
  seats = new SeatStore(join(dir, 'seats.db'), () => clock.value);
  seats.createSeat({ id: 'cos', title: 'Mitzo', telosItemId: '9023449ff7a06d01' });
  seats.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first',
    expectedTerm: 0,
    requestId: randomUUID(),
  });
  for (const chatId of ['w1', 'w2', 'w3'])
    seats.registerWorker({
      seatId: 'cos',
      chatId,
      role: `role ${chatId}`,
      requestId: randomUUID(),
    });
  runtime = new Map();
  watches = new Map();
  timers = new Map();
  needsYou = new Set();
  changed = vi.fn<(seatId: string) => void>();
  ports = {
    seats,
    state: (chatId) => ({
      title: `chat ${chatId}`,
      ...(runtime.get(chatId) ?? { state: 'offline', lastActivityAt: null }),
    }),
    watches: (chatId) => watches.get(chatId) ?? [],
    liveTimers: (chatId) => timers.get(chatId) ?? 0,
    needsYouChats: () => needsYou,
    changed,
    now: () => clock.value,
  };
  service = new SeatWorkerRetirementService(ports);
});
afterEach(() => {
  service.close();
  seats.close();
  rmSync(dir, { recursive: true, force: true });
});

const workers = () => seats.ledger('cos', 'workers').entries.map((row) => row.key);
const queueRow = (number: number, ownerChatId: string, extra: Record<string, unknown> = {}) =>
  seats.append({
    seatId: 'cos',
    ledger: 'merge_queue',
    chatId: PR_WATCH_AUTHOR,
    system: PR_WATCH_AUTHOR,
    expectedRevision: seats.ledger('cos', 'merge_queue').revision,
    requestId: randomUUID(),
    source: 'PR Watch: waiting',
    entries: [
      {
        key: `dimakis/mitzo#${number}`,
        data: {
          pr: { repo: 'dimakis/mitzo', number },
          gate: 'waiting',
          gateReady: false,
          ownerChatId,
          ...extra,
        },
      },
    ],
  });
const owner = (number: number) =>
  seats.ledger('cos', 'merge_queue').entries.find((row) => row.key === `dimakis/mitzo#${number}`)
    ?.data;
const quiet = (chatId: string, state: 'idle' | 'offline' = 'offline') =>
  runtime.set(chatId, { state, lastActivityAt: clock.value });
const items = () => orphanedPrItems({ seatId: 'cos', ports, now: clock.value });

describe('idle retirement sweep', () => {
  it('retires a worker quiet past the idle period with nothing pending, and keeps the rest', () => {
    quiet('w1');
    quiet('w2', 'idle');
    clock.value += 2 * HOUR - MIN;
    service.sweep();
    expect(workers()).toEqual(['w1', 'w2', 'w3']);
    clock.value += MIN;
    runtime.set('w3', { state: 'busy', lastActivityAt: 0 });
    service.sweep();
    // Idle or offline both count; a running turn never does.
    expect(workers()).toEqual(['w3']);
    expect(seats.retiredWorker('w1')).toMatchObject({ reason: 'idle', successorChatId: null });
    expect(seats.history('cos', 'workers').writes.at(-1)?.updatedBy).toBe(ROTATION_AUTHOR);
    expect(changed).toHaveBeenCalledWith('cos');
  });

  it('counts a fresh registration as activity, so a new worker is never retired at once', () => {
    clock.value += 3 * HOUR;
    seats.registerWorker({ seatId: 'cos', chatId: 'w4', role: 'new', requestId: randomUUID() });
    service.sweep();
    expect(workers()).toContain('w4');
    expect(workers()).not.toContain('w1');
  });

  it('keeps workers with a running PR Watch, a live timer, an open owned row or an open rotation', () => {
    watches.set('w1', ['dimakis/mitzo#1700']);
    timers.set('w2', 1);
    queueRow(1701, 'w3');
    runtime.set('w3', { state: 'idle', lastActivityAt: 0 });
    seats.registerWorker({ seatId: 'cos', chatId: 'w4', role: 'r', requestId: randomUUID() });
    seats.planWorkerRotation({
      id: randomUUID(),
      seatId: 'cos',
      chatId: 'w4',
      generation: 1,
      trigger: 'context',
      reason: 'context 70%',
      requestId: randomUUID(),
      plan: {},
    });
    clock.value += 3 * HOUR;
    service.sweep();
    expect(workers()).toEqual(['w1', 'w2', 'w3', 'w4']);
  });

  it('retires a finished worker whose PR merged and waits for deploy; the term keeps the row', () => {
    queueRow(1637, 'w1', { gate: 'merged', mergedAt: 1, deploy: 'Deploy 9' });
    clock.value += 3 * HOUR;
    service.sweep();
    expect(workers()).not.toContain('w1');
    expect(owner(1637)).toMatchObject({ ownerChatId: 'term-1', deploy: 'Deploy 9' });
  });

  it('does nothing for a seat whose retirement policy is off', () => {
    seats.updateSeat('cos', { workerRetirement: { mode: 'off', idleMinutes: 120 } });
    clock.value += 3 * HOUR;
    service.sweep();
    expect(workers()).toEqual(['w1', 'w2', 'w3']);
    queueRow(1702, 'w1');
    expect(items()).toEqual([]);
  });

  it('honours a configured idle period', () => {
    seats.updateSeat('cos', { workerRetirement: { mode: 'auto', idleMinutes: 30 } });
    clock.value += 31 * MIN;
    service.sweep();
    expect(workers()).toEqual([]);
  });

  it('keeps sweeping the other workers when one cannot be retired', () => {
    clock.value += 3 * HOUR;
    const retire = vi.spyOn(seats, 'retireWorker');
    retire.mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });
    service.sweep();
    expect(retire).toHaveBeenCalledTimes(3);
    expect(workers()).toEqual(['w1']);
  });
});

describe('who is never retired', () => {
  it('never touches the seat term, idle for hours between check-ins', () => {
    runtime.set('term-1', { state: 'idle', lastActivityAt: clock.value });
    clock.value += 10 * HOUR;
    service.sweep();
    expect(seats.seat('cos').currentTerm?.chatId).toBe('term-1');
    expect(seats.chatRole('term-1')?.role).toBe('term');
    expect(seats.retiredWorker('term-1')).toBeNull();
  });

  it('names the operator only exactly: a role word or a configured name', () => {
    for (const who of [
      'operator',
      'The operator',
      'user',
      'you',
      'Dimitri',
      'dimitri:',
      'Dimitri (CoS)',
    ])
      expect(waitsOnOperator(who, ['Dimitri'])).toBe(true);
    for (const who of ['user-research worker', 'your term', 'term', 'w2', 'Dimitri'])
      expect(waitsOnOperator(who, who === 'Dimitri' ? [] : ['Dimitri'])).toBe(false);
  });

  it('keeps a worker waiting on the operator, or with an open Needs you item', () => {
    // Design worker 515598c2 on 10 Dec: idle, no PRs, waiting for a decision.
    seats.updateSeat('cos', {
      workerRetirement: { mode: 'auto', idleMinutes: 120, operatorNames: ['Dimitri'] },
    });
    seats.append({
      seatId: 'cos',
      ledger: 'workers',
      chatId: 'w1',
      expectedRevision: seats.ledger('cos', 'workers').revision,
      requestId: randomUUID(),
      source: 'worker report',
      entries: [
        {
          key: 'w1',
          data: {
            chatId: 'w1',
            role: 'Design',
            state: 'idle',
            nextStep: { who: 'Dimitri', what: 'review mockups and pick a direction' },
          },
        },
      ],
    });
    seats.append({
      seatId: 'cos',
      ledger: 'workers',
      chatId: 'w2',
      expectedRevision: seats.ledger('cos', 'workers').revision,
      requestId: randomUUID(),
      source: 'worker report',
      entries: [
        {
          key: 'w2',
          data: {
            chatId: 'w2',
            role: 'Spec',
            state: 'idle',
            nextStep: { who: 'operator', what: 'approve the spec' },
          },
        },
      ],
    });
    needsYou.add('w3');
    clock.value += 3 * HOUR;
    service.sweep();
    expect(workers()).toEqual(['w1', 'w2', 'w3']);
    // Once the decision is made and nothing waits, the next sweep retires them.
    needsYou.clear();
    for (const chatId of ['w1', 'w2'])
      seats.append({
        seatId: 'cos',
        ledger: 'workers',
        chatId,
        expectedRevision: seats.ledger('cos', 'workers').revision,
        requestId: randomUUID(),
        source: 'worker report',
        entries: [{ key: chatId, data: { chatId, role: 'done', state: 'idle' } }],
      });
    clock.value += 3 * HOUR;
    service.sweep();
    expect(workers()).toEqual([]);
  });
});

describe('coming back after an idle retirement', () => {
  it('reopens the row once the chat ran a turn after its retirement, under any policy', () => {
    clock.value += 3 * HOUR;
    service.sweep();
    expect(workers()).toEqual([]);
    const at = seats.retiredWorker('w1')!.at;
    seats.updateSeat('cos', { workerRetirement: { mode: 'off', idleMinutes: 120 } });
    changed.mockClear();
    // A message that never ran a turn changes nothing.
    runtime.set('w1', { state: 'offline', lastActivityAt: at });
    service.sweep();
    expect(workers()).toEqual([]);
    runtime.set('w1', { state: 'idle', lastActivityAt: at + MIN });
    service.sweep();
    expect(workers()).toEqual(['w1']);
    expect(seats.workerLineage('w1')?.resumedBy).toBe('activity');
    expect(changed).toHaveBeenCalledWith('cos');
  });

  it('keeps a worker whose merged rows have no term to go to, without retrying each sweep', () => {
    queueRow(1637, 'w1', { gate: 'merged', mergedAt: 1 });
    seats.archiveSeat('cos');
    seats.unarchiveSeat('cos');
    const retire = vi.spyOn(seats, 'retireWorker');
    clock.value += 3 * HOUR;
    service.sweep();
    service.sweep();
    expect(retire.mock.calls.map(([input]) => input.chatId)).not.toContain('w1');
    expect(workers()).toContain('w1');
  });
});

describe('orphaned PRs of an offline worker', () => {
  it('hands each open row to a live worker watching the PR, keeping its hand fields; never the term', () => {
    queueRow(1627, 'w1', { order: 2, note: 'CI flake B' });
    queueRow(1628, 'w1');
    quiet('w1');
    runtime.set('w2', { state: 'idle', lastActivityAt: clock.value + 3 * HOUR });
    watches.set('w2', ['dimakis/mitzo#1627']);
    // The term watches both, but would lose a row to the owner's own Watch.
    runtime.set('term-1', { state: 'idle', lastActivityAt: clock.value });
    watches.set('term-1', ['dimakis/mitzo#1627', 'dimakis/mitzo#1628']);
    clock.value += 2 * HOUR;
    service.sweep();
    expect(owner(1627)).toMatchObject({ ownerChatId: 'w2', order: 2, note: 'CI flake B' });
    expect(owner(1628)?.ownerChatId).toBe('w1');
    expect(items()[0]?.detail).toContain('#1628');
  });

  it('a hand-over holds through a PR Watch sync while the old owner still watches the PR', () => {
    const feed = createSeatPrFeed({ seats, now: () => clock.value });
    const watching = [
      watchOf('w1', 1627),
      watchOf('w2', 1627),
      watchOf('w1', 1628),
      watchOf('term-1', 1628),
    ];
    for (const view of watching) feed.observed(view);
    expect([owner(1627)?.ownerChatId, owner(1628)?.ownerChatId]).toEqual(['w1', 'w1']);
    quiet('w1');
    runtime.set('w2', { state: 'idle', lastActivityAt: clock.value + 3 * HOUR });
    runtime.set('term-1', { state: 'idle', lastActivityAt: clock.value + 3 * HOUR });
    watches.set('w2', ['dimakis/mitzo#1627']);
    watches.set('term-1', ['dimakis/mitzo#1628']);
    clock.value += 2 * HOUR;
    service.sweep();
    const revision = seats.ledger('cos', 'merge_queue').revision;
    feed.sync(watching);
    service.sweep();
    feed.sync(watching);
    expect([owner(1627)?.ownerChatId, owner(1628)?.ownerChatId]).toEqual(['w2', 'w1']);
    // No flapping: nothing more was written after the one hand-over.
    expect(seats.ledger('cos', 'merge_queue').revision).toBe(revision);
  });

  it('never re-owns a row to an offline member, and does not act on a live owner', () => {
    queueRow(1629, 'w1');
    quiet('w1', 'idle');
    watches.set('w2', ['dimakis/mitzo#1629']);
    clock.value += 3 * HOUR;
    service.sweep();
    expect(owner(1629)?.ownerChatId).toBe('w1');
    expect(items()).toEqual([]);
    runtime.set('w1', { state: 'offline', lastActivityAt: 0 });
    service.sweep();
    // w2 is offline (no runtime): no live recipient, so the PR stays put.
    expect(owner(1629)?.ownerChatId).toBe('w1');
    expect(items().map((item) => item.id)).toEqual(['orphaned-prs:cos:w1']);
  });

  it('drops a PR from the item once a live worker claims it, without handing the row over', () => {
    // mitzo-core#102, 22 Dec: reassigned to a new worker that had no Watch yet.
    queueRow(102, 'w1');
    queueRow(103, 'w1');
    quiet('w1');
    clock.value += 2 * HOUR;
    expect(items()[0]?.detail).toContain('#102');
    seats.append({
      seatId: 'cos',
      ledger: 'workers',
      chatId: 'w2',
      expectedRevision: seats.ledger('cos', 'workers').revision,
      requestId: randomUUID(),
      source: 'worker report',
      entries: [
        {
          key: 'w2',
          data: { chatId: 'w2', role: 'Owner', state: 'busy', prs: ['DIMAKIS/mitzo#102'] },
        },
      ],
    });
    // A claimant offline and quiet past the idle period is no owner...
    expect(items()[0]?.detail).toContain('#102');
    // ...but offline only means no runtime is loaded: a recent one still owns it.
    runtime.set('w2', { state: 'offline', lastActivityAt: clock.value - MIN });
    expect(items()[0]?.detail).not.toContain('#102');
    expect(items()[0]?.detail).toContain('#103');
    service.sweep();
    expect(owner(102)?.ownerChatId).toBe('w1');
    runtime.set('w2', { state: 'busy', lastActivityAt: clock.value });
    seats.append({
      seatId: 'cos',
      ledger: 'workers',
      chatId: 'w2',
      expectedRevision: seats.ledger('cos', 'workers').revision,
      requestId: randomUUID(),
      source: 'worker report',
      entries: [
        {
          key: 'w2',
          data: {
            chatId: 'w2',
            role: 'Owner',
            state: 'busy',
            owns: ['dimakis/mitzo#103'],
            prs: ['dimakis/mitzo#102'],
          },
        },
      ],
    });
    expect(items()).toEqual([]);
  });

  it('names an offline worker and its PRs in one Needs you item after the idle period', () => {
    // 6905cd36 on 10 Dec: offline, seven open PRs, nobody else watching them.
    for (const number of [1601, 1602, 1603, 1604, 1605, 1606, 1607]) queueRow(number, 'w1');
    quiet('w1');
    clock.value += HOUR;
    expect(items()).toEqual([]);
    clock.value += HOUR;
    const [item] = items();
    expect(item).toMatchObject({
      id: 'orphaned-prs:cos:w1',
      kind: 'orphaned_prs',
      relation: 'worker',
      title: 'Worker offline: 7 PRs without a live owner',
      chat: { id: 'w1', href: '/chat/w1' },
    });
    expect(item!.detail).toContain('#1601');
    expect(item!.detail).toContain('and 2 more');
    expect(items()).toHaveLength(1);
  });
});

// Deploy-10 (15 Dec 2026): each state read recomputed the full session
// overview, once per worker and per candidate recipient, so seat reads and the
// sweep took seconds. A pass now reads one snapshot; every write rechecks
// fresh state, so a change after the snapshot is never written over.
describe('one runtime snapshot per pass, rechecked fresh before every write', () => {
  let passes: number;
  let fresh: ReturnType<typeof vi.fn<SeatWorkerRetirementPorts['state']>>;
  beforeEach(() => {
    passes = 0;
    fresh = vi.fn(ports.state);
    ports = {
      ...ports,
      state: fresh,
      // The snapshot freezes runtime at the start of the pass.
      snapshot: (pass) => {
        passes += 1;
        const frozen = new Map(runtime);
        return pass({
          state: (chatId) => ({
            title: `chat ${chatId}`,
            ...(frozen.get(chatId) ?? { state: 'offline', lastActivityAt: null }),
          }),
        });
      },
    };
    service.close();
    service = new SeatWorkerRetirementService(ports);
  });

  it('reads one snapshot per sweep and per Needs you pass, and nothing fresh without a write', () => {
    queueRow(1627, 'w1');
    quiet('w1');
    for (const chatId of ['w2', 'w3']) runtime.set(chatId, { state: 'busy', lastActivityAt: 0 });
    watches.set('w2', ['dimakis/mitzo#1700']);
    clock.value += 3 * HOUR;
    service.sweep();
    expect(passes).toBe(1);
    expect(fresh).not.toHaveBeenCalled();
    expect(items().map((item) => item.id)).toEqual(['orphaned-prs:cos:w1']);
    expect(passes).toBe(2);
    expect(fresh).not.toHaveBeenCalled();
    expect(workers()).toEqual(['w1', 'w2', 'w3']);
  });

  it('keeps a worker whose turn started after the snapshot, and retires it once quiet again', () => {
    quiet('w1');
    for (const chatId of ['w2', 'w3']) runtime.set(chatId, { state: 'busy', lastActivityAt: 0 });
    clock.value += 3 * HOUR;
    // A turn starts between the sweep's snapshot and its retirement write.
    timers.set('w1', 0);
    ports.liveTimers = (chatId) => {
      if (chatId === 'w1') runtime.set('w1', { state: 'busy', lastActivityAt: clock.value });
      return 0;
    };
    const retire = vi.spyOn(seats, 'retireWorker');
    service.sweep();
    expect(fresh).toHaveBeenCalledWith('w1');
    expect(retire).not.toHaveBeenCalled();
    expect(workers()).toContain('w1');
    ports.liveTimers = () => 0;
    quiet('w1');
    clock.value += 3 * HOUR;
    service.sweep();
    expect(workers()).not.toContain('w1');
  });

  it('hands a row over only while the recipient is still live and the owner still offline', () => {
    queueRow(1627, 'w1');
    quiet('w1');
    runtime.set('w2', { state: 'idle', lastActivityAt: clock.value + 3 * HOUR });
    runtime.set('w3', { state: 'busy', lastActivityAt: 0 });
    watches.set('w2', ['dimakis/mitzo#1627']);
    clock.value += 2 * HOUR;
    // The recipient goes offline after the snapshot chose it.
    ports.watches = (chatId) => {
      if (chatId === 'w2') runtime.delete('w2');
      return watches.get(chatId) ?? [];
    };
    const handOver = vi.spyOn(seats, 'handOverWorkerPrs');
    service.sweep();
    expect(handOver).not.toHaveBeenCalled();
    expect(owner(1627)?.ownerChatId).toBe('w1');
    // Or the owner comes back after the snapshot found it offline.
    runtime.set('w2', { state: 'idle', lastActivityAt: clock.value });
    ports.watches = (chatId) => {
      if (chatId === 'w2') runtime.set('w1', { state: 'busy', lastActivityAt: clock.value });
      return watches.get(chatId) ?? [];
    };
    service.sweep();
    expect(handOver).not.toHaveBeenCalled();
    expect(owner(1627)?.ownerChatId).toBe('w1');
    // Unchanged state: the same pass hands it over.
    quiet('w1');
    clock.value += 2 * HOUR;
    runtime.set('w2', { state: 'idle', lastActivityAt: clock.value });
    ports.watches = (chatId) => watches.get(chatId) ?? [];
    service.sweep();
    expect(owner(1627)?.ownerChatId).toBe('w2');
  });

  it('reopens a retired worker only when fresh state still shows its new turn', () => {
    clock.value += 3 * HOUR;
    service.sweep();
    expect(workers()).toEqual([]);
    const at = seats.retiredWorker('w1')!.at;
    runtime.set('w1', { state: 'idle', lastActivityAt: at + MIN });
    // The snapshot saw the turn; fresh state no longer does (a stale reading).
    fresh.mockImplementation((chatId) => ({
      title: `chat ${chatId}`,
      state: 'offline',
      lastActivityAt: at,
    }));
    service.sweep();
    expect(workers()).toEqual([]);
    fresh.mockImplementation((chatId) => ({
      title: `chat ${chatId}`,
      ...(runtime.get(chatId) ?? { state: 'offline', lastActivityAt: null }),
    }));
    service.sweep();
    expect(workers()).toEqual(['w1']);
  });
});
