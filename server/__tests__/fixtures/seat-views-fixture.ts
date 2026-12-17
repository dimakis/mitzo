import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type { ActiveSessionInfo } from '@mitzo/harness';
import type { NeedsYouScope, SessionActivity } from '@mitzo/protocol';
import { EventStore } from '@mitzo/protocol/event-store';
import { SessionOverviewEmitter, type SessionOverviewDeps } from '../../session-overview.js';
import { needsYouView } from '../../seat-needs-you.js';
import { chatRuntimeState, mergeReadyItems, withWorkerRuntime } from '../../seat-pr-feed.js';
import { heldWorkerItems } from '../../seat-rotation.js';
import { seatRouter } from '../../seat-routes.js';
import { createSeatRuntimeViews } from '../../seat-runtime-views.js';
import type { SeatRuntimeSource } from '../../seat-runtime-snapshot.js';
import { PR_WATCH_AUTHOR, SeatStore } from '../../seat-store.js';
import {
  orphanedPrItems,
  SeatWorkerRetirementService,
  type SeatWorkerRetirementPorts,
} from '../../seat-worker-retirement.js';
import { fakeSeatTelosItems } from '../seat-telos-items-fixture.js';

/**
 * A seat deployment at the scale of 16 Dec 2026 (investigator cb4913d2):
 * the Mitzo seat with about 30 workers, a dozen of them offline past the idle
 * period while still owning open Merge queue rows nobody live watches, two
 * smaller seats, and a real session overview (EventStore + SessionOverviewEmitter)
 * over ~1,500 stored chats and ~120 registered ones.
 *
 * `legacy` wires the seat views as before this fix (each state read recomputes
 * the overview); otherwise through createSeatRuntimeViews, as app.ts does.
 */
export interface SeatViewsFixtureOptions {
  legacy?: boolean;
  sessions?: number;
  active?: number;
  workers?: number;
  /** Offline Mitzo workers past the idle period that own open, unwatched rows. */
  orphanOwners?: number;
  rowsPerOwner?: number;
}

const HOUR = 60 * 60_000;
const SEATS = [
  { id: 'mitzo', title: 'Mitzo', telosItemId: '9023449ff7a06d01' },
  { id: 'work', title: 'Work CoS', telosItemId: 'a1b2c3d4e5f60718' },
  { id: 'home', title: 'Personal CoS', telosItemId: 'b2c3d4e5f6071829' },
] as const;

export function createSeatViewsFixture(options: SeatViewsFixtureOptions = {}) {
  const sessions = options.sessions ?? 1500;
  const activeCount = options.active ?? 120;
  const workerCount = options.workers ?? 30;
  const orphanOwners = options.orphanOwners ?? 12;
  const rowsPerOwner = options.rowsPerOwner ?? 2;
  const dir = mkdtempSync(join(tmpdir(), 'seat-views-'));
  const now = Date.now();
  let clock = now - 3 * HOUR;
  const seats = new SeatStore(join(dir, 'seats.db'), () => clock);
  const events = new EventStore(join(dir, 'events.db'));

  // Stored chats: each worker chat, then the rest of the history.
  const workerIds = (seat: string, n: number) =>
    Array.from({ length: n }, (_, i) => `${seat}-worker-${String(i).padStart(3, '0')}`);
  const mitzoWorkers = workerIds('mitzo', workerCount);
  const smallWorkers = { work: workerIds('work', 6), home: workerIds('home', 3) };
  const chatIds = [
    ...SEATS.map((seat) => `${seat.id}-term`),
    ...mitzoWorkers,
    ...smallWorkers.work,
    ...smallWorkers.home,
  ];
  for (let i = chatIds.length; i < sessions; i++) chatIds.push(`history-${i}`);
  for (const [i, sessionId] of chatIds.entries()) {
    events.upsertSession({
      sessionId,
      conversationSource: 'mitzo',
      summary: `Chat ${i}: ${sessionId}`,
      cwd: join(dir, 'no-such-repo', 'mitzo'),
      numTurns: 3,
      updatedAt: now - (sessions - i) * 60_000,
    });
    if (i % 7 === 0) events.updateLastSpeaker(sessionId, 'assistant');
  }

  // Registered (live) chats: the terms, the live workers, and other chats.
  const offline = new Set(mitzoWorkers.slice(0, orphanOwners + 6));
  const live = chatIds.filter((id) => !offline.has(id) && !id.startsWith('history-'));
  for (let i = 0; live.length < activeCount; i++) live.push(`history-${chatIds.length - 1 - i}`);
  const active: ActiveSessionInfo[] = live.map((sessionId, i) => ({
    clientId: `client-${i}`,
    sessionId,
    mode: 'auto',
    cwd: join(dir, 'no-such-repo', 'mitzo'),
    attached: i % 3 === 0,
    cumulativeSessionTokens: 0,
    cumulativeCostUsd: 0,
    hasSnapshot: false,
    taskContext: null,
    observerCount: 0,
  }));
  const byClient = new Map(active.map((session) => [session.clientId, session]));
  const emitter = new SessionOverviewEmitter({
    registry: {
      getActiveSessions: () => active,
      get: (clientId: string) => byClient.get(clientId),
    } as unknown as SessionOverviewDeps['registry'],
    sseRegistry: { broadcast() {}, sendTo() {} } as unknown as SessionOverviewDeps['sseRegistry'],
    getLoopStatus: () => ({
      state: 'idle',
      goalId: null,
      activeTaskId: null,
      progress: null,
      specMode: false,
      awaitingApproval: false,
      spawnEnabled: false,
    }),
    taskStore: { getTree: () => [] } as unknown as SessionOverviewDeps['taskStore'],
    eventStore: events,
    getSessionTitle: (id) => events.getSession(id)?.summary ?? undefined,
    isSessionHidden: (id) => events.getSession(id)?.isHidden ?? false,
  });

  // Seats, terms and workers, registered three hours ago.
  for (const seat of SEATS) {
    seats.createSeat({ ...seat });
    seats.startTerm({
      seatId: seat.id,
      chatId: `${seat.id}-term`,
      reason: 'first',
      expectedTerm: 0,
      requestId: randomUUID(),
    });
  }
  const register = (seatId: string, ids: readonly string[]) => {
    for (const chatId of ids)
      seats.registerWorker({ seatId, chatId, role: `role ${chatId}`, requestId: randomUUID() });
  };
  register('mitzo', mitzoWorkers);
  register('work', smallWorkers.work);
  register('home', smallWorkers.home);

  // Merge queue: orphaned rows of offline owners, plus rows live workers own.
  const watches = new Map<string, string[]>();
  let pr = 1500;
  const row = (ownerChatId: string, extra: Record<string, unknown> = {}) => {
    const number = pr++;
    seats.append({
      seatId: 'mitzo',
      ledger: 'merge_queue',
      chatId: PR_WATCH_AUTHOR,
      system: PR_WATCH_AUTHOR,
      expectedRevision: seats.ledger('mitzo', 'merge_queue').revision,
      requestId: randomUUID(),
      source: 'PR Watch: waiting',
      entries: [
        {
          key: `dimakis/mitzo#${number}`,
          data: {
            pr: { repo: 'dimakis/mitzo', number },
            title: `PR ${number}`,
            gate: 'waiting',
            gateReady: false,
            ownerChatId,
            ...extra,
          },
        },
      ],
    });
    return `dimakis/mitzo#${number}`;
  };
  for (const owner of mitzoWorkers.slice(0, orphanOwners))
    for (let i = 0; i < rowsPerOwner; i++) row(owner);
  for (const owner of mitzoWorkers.slice(orphanOwners + 6, orphanOwners + 16))
    watches.set(owner, [row(owner), row(owner, { gate: 'merged' })]);
  clock = now;

  // The live overview, counted: one compute per call, as in production.
  let overviewBuilds = 0;
  const overview = (): SessionActivity[] => {
    overviewBuilds += 1;
    return emitter.getSnapshot();
  };
  const runtime: SeatRuntimeSource = {
    activity: (chatId) => overview().find((activity) => activity.sessionId === chatId),
    activities: overview,
    session: (chatId) => {
      const meta = events.getSession(chatId);
      return meta
        ? {
            title: meta.summary,
            telosItemId: meta.telosTaskId,
            lastActivityAt: meta.lastSpeakerAt ?? meta.lastStateChange,
          }
        : undefined;
    },
    context: () => null,
  };
  const inbox = {
    reconcile() {},
    store: { inboxFeed: () => ({ items: [], total: 0 }) },
  };
  const ports = {
    watches: (chatId: string) => watches.get(chatId) ?? [],
    // A live timer on every worker keeps the benchmark sweep from writing.
    liveTimers: () => 1,
  };
  const views = createSeatRuntimeViews({
    seats,
    runtime,
    inbox,
    sessionTitle: (id) => events.getSession(id)?.summary ?? undefined,
    watchCurrent: () => true,
    ...ports,
  });

  // Before this fix: every state read recomputed the overview.
  const legacyPorts: SeatWorkerRetirementPorts = {
    seats,
    state: (chatId) => chatRuntimeState(runtime, chatId),
    ...ports,
  };
  const legacyNeedsYou = (seatId: string, scope: NeedsYouScope) =>
    needsYouView({
      seatId,
      seats,
      inbox,
      sessionTitle: (id) => events.getSession(id)?.summary ?? undefined,
      seatItems: ({ termChats, workerChats, now: at }) =>
        mergeReadyItems({
          seatId,
          seats,
          runtime,
          watchCurrent: () => true,
          termChats,
          workerChats,
          now: at,
        }),
      orphanedItems: (at) => orphanedPrItems({ seatId, ports: legacyPorts, now: at }),
      heldItems: (at) => heldWorkerItems({ seats, seatId, now: at }),
      scope,
    });
  const legacy = options.legacy ?? false;
  const needsYou = legacy ? legacyNeedsYou : views.needsYou;
  const retirementPorts = legacy ? legacyPorts : views.retirementPorts;
  const app = express();
  app.use(
    '/api/seats',
    seatRouter({
      seats,
      sink: () => ({ id: 'b'.repeat(32), revision: 1, sha256: 'c'.repeat(64) }),
      needsYou,
      operatorAuth: (_req, _res, next) => next(),
      items: fakeSeatTelosItems({
        '9023449ff7a06d01': { profile: 'work', summary: 'Mitzo seat' },
        a1b2c3d4e5f60718: { profile: 'work', summary: 'Work seat' },
        b2c3d4e5f6071829: { profile: 'personal', summary: 'Personal seat' },
      }),
      ledgerView: legacy
        ? (seatId, ledger) =>
            withWorkerRuntime(seats, runtime, seatId, seats.ledger(seatId, ledger))
        : views.ledgerView,
      ...(legacy ? {} : { runtimeScope: views.runtimeScope }),
    }),
  );
  return {
    app,
    seats,
    events,
    needsYou,
    retirement: new SeatWorkerRetirementService(retirementPorts),
    retirementPorts,
    views,
    mitzoWorkers,
    /** Overviews computed so far. */
    overviewBuilds: () => overviewBuilds,
    close() {
      emitter.destroy();
      events.close();
      seats.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
