import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { PermissionRequest } from '@mitzo/protocol';
import { NotificationStore } from '../notification-store.js';
import { SeatStore } from '../seat-store.js';
import { seatAuthorityItems } from '../seat-authority.js';
import { needsYouView } from '../seat-needs-you.js';

let dir: string;
let notifications: NotificationStore;
let seats: SeatStore;
let reconciled = 0;
const NOW = 10_000_000;

const approval = (
  id: string,
  sessionId: string,
  request: Partial<PermissionRequest> = {},
  at = NOW - 60_000,
) =>
  notifications.record(
    {
      id: `permission:${id}`,
      kind: request.questions ? 'question' : 'approval',
      title: request.title ?? `Allow Bash?`,
      body: 'worker chat',
      sessionId,
      permId: id,
      expiresAt: request.expiresAt,
      request: {
        permId: id,
        sessionId,
        toolName: 'Bash',
        toolInput: 'gh pr merge 1496',
        ...request,
      },
    },
    at,
  );
const view = (scope: 'all' | 'seat' = 'all') =>
  needsYouView({
    seatId: 'cos',
    seats,
    inbox: { reconcile: () => void reconciled++, store: notifications },
    sessionTitle: (id) => ({ 'worker-a': 'Slice 2 worker', e109a6fa: 'Merge train' })[id],
    scope,
    now: NOW,
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-needs-you-'));
  notifications = new NotificationStore(join(dir, 'notifications.db'));
  seats = new SeatStore(join(dir, 'seats.db'));
  seats.createSeat({ id: 'cos', title: 'Chief of Staff', telosItemId: '9023449ff7a06d01' });
  seats.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first',
    expectedTerm: 0,
    requestId: crypto.randomUUID(),
  });
  seats.append({
    seatId: 'cos',
    ledger: 'workers',
    chatId: 'term-1',
    expectedRevision: 0,
    requestId: '11111111-1111-4111-8111-111111111111',
    source: 'roster',
    entries: [{ key: 'worker-a', data: { chatId: 'worker-a', role: 'slice 2', state: 'busy' } }],
  });
});
afterEach(() => {
  notifications.close();
  seats.close();
  rmSync(dir, { recursive: true, force: true });
});

it('aggregates pending approvals across chats with title, ask, age, expiry, deep link and in-place respond', () => {
  approval('merge', 'e109a6fa', { title: 'Merge #1496', expiresAt: NOW + 120_000 }, NOW - 600_000);
  approval('report', 'worker-a', {}, NOW - 30_000);
  approval('scoped', 'term-1', { approvalScope: 'conversation' }, NOW - 10_000);
  approval(
    'question',
    'worker-a',
    {
      questions: [
        { id: 'q', question: 'Ship to main?', header: 'Ship', options: [], multiSelect: false },
      ],
    },
    NOW - 5_000,
  );
  const result = view();
  expect(reconciled).toBe(1);
  expect(result).toMatchObject({ ledger: 'needs_you', seat: 'cos', scope: 'all', count: 4 });
  const merge = result.items[0];
  expect(merge).toEqual({
    id: 'permission:merge',
    kind: 'approval',
    title: 'Merge #1496',
    detail: 'gh pr merge 1496',
    fingerprint: expect.stringMatching(/^row:[0-9a-f]{16}$/),
    relation: 'unlinked',
    chat: { id: 'e109a6fa', title: 'Merge train', href: '/chat/e109a6fa' },
    createdAt: NOW - 600_000,
    ageMs: 600_000,
    expiresAt: NOW + 120_000,
    expiresInMs: 120_000,
    respond: {
      method: 'POST',
      path: '/api/notifications/permission%3Amerge/respond',
      sessionId: 'e109a6fa',
      decisions: ['once', 'deny'],
    },
    inboxHref: null,
  });
  const byId = Object.fromEntries(result.items.map((item) => [item.id, item]));
  expect(byId['permission:report'].relation).toBe('worker');
  expect(byId['permission:scoped']).toMatchObject({ relation: 'seat', respond: null });
  expect(byId['permission:question']).toMatchObject({
    kind: 'question',
    detail: 'Ship to main?',
    respond: null,
  });
  // Soonest expiry first, then oldest first.
  expect(result.items.map((item) => item.id)).toEqual([
    'permission:merge',
    'permission:report',
    'permission:scoped',
    'permission:question',
  ]);
  expect(view('seat').items.map((item) => item.id)).toEqual([
    'permission:report',
    'permission:scoped',
    'permission:question',
  ]);
});

it('is a view of Inbox: resolving or expiring the Inbox item removes it, and nothing is copied', () => {
  notifications.syncInbox(
    {
      id: 'inbox:proposal.md',
      kind: 'update',
      inboxFilename: 'proposal.md',
      title: 'Approve the dream proposal',
      body: 'preview',
      inbox: {
        agent: 'dream',
        tags: [],
        category: 'proposal',
        severity: 'info',
        needsAttention: true,
        status: 'pending',
      },
    },
    NOW - 1000,
  );
  approval('merge', 'e109a6fa', { expiresAt: NOW - 1 });
  approval('live', 'worker-a');
  let result = view();
  expect(result.items.map((item) => item.id)).toEqual(['permission:live', 'inbox:proposal.md']);
  expect(result.items[1]).toMatchObject({
    kind: 'inbox',
    chat: null,
    inboxHref: '/inbox?item=proposal.md',
  });

  notifications.resolveInbox('inbox:proposal.md');
  notifications.resolvePermission('live', 'allowed');
  result = view();
  expect(result.count).toBe(0);
  expect(seats.ledgerRevisions('cos')).toEqual({
    merge_queue: 0,
    workers: 1,
    decisions: 0,
    incidents: 0,
  });
});

it('keeps an expired question as an unanswered item, after live requests, until dismissed', () => {
  approval(
    'ask',
    'worker-a',
    {
      toolName: 'AskUserQuestion',
      toolInput: '',
      expiresAt: NOW - 1,
      questions: [
        {
          id: 'q',
          header: 'Chats',
          question: 'What do you look for first in Chats?',
          options: [],
          multiSelect: false,
        },
      ],
    },
    NOW - 600_000,
  );
  approval('live', 'e109a6fa', { expiresAt: NOW + 60_000 });
  let result = view('seat');
  expect(result.items.map((item) => item.id)).toEqual(['permission:ask']);
  expect(view().items.map((item) => item.id)).toEqual(['permission:live', 'permission:ask']);
  expect(result.items[0]).toMatchObject({
    kind: 'question',
    unanswered: true,
    detail: 'What do you look for first in Chats?',
    relation: 'worker',
    chat: { id: 'worker-a', title: 'Slice 2 worker', href: '/chat/worker-a' },
    expiresAt: null,
    expiresInMs: null,
    respond: null,
  });
  notifications.archive('permission:ask', NOW);
  result = view('seat');
  expect(result.count).toBe(0);
});

const blockedTimer = (id: string, sessionId: string, updatedAt = NOW - 120_000) => ({
  id,
  sessionId,
  prompt: 'Check-in',
  intervalMinutes: 30,
  maxRuns: null,
  revision: 9,
  status: 'blocked' as const,
  createdBy: 'agent' as const,
  sourceSessionId: sessionId,
  createdAt: NOW - 3_600_000,
  updatedAt,
  nextRunAt: null,
  lastRunAt: null,
  runCount: 3,
  lastError: 'Open this ordinary session and send a message before scheduling work in it.',
});

it('adds one "Resume N timers" item for blocked timers with the exact one-tap request', () => {
  const result = needsYouView({
    seatId: 'cos',
    seats,
    inbox: { reconcile: () => void reconciled++, store: notifications },
    sessionTitle: (id) => ({ 'worker-a': 'Slice 2 worker' })[id],
    blockedTimers: () => [
      blockedTimer('t1', 'worker-a'),
      blockedTimer('t2', 'other', NOW - 300_000),
    ],
    scope: 'all',
    now: NOW,
  });
  const resume = result.items.filter((item) => item.kind === 'resume');
  expect(resume).toHaveLength(1);
  expect(result.count).toBe(result.items.length);
  expect(resume[0]).toMatchObject({
    id: 'session-timers:resume-blocked',
    title: 'Resume 2 timers in 2 chats',
    relation: 'worker',
    chat: null,
    createdAt: NOW - 300_000,
    respond: null,
    resume: {
      method: 'POST',
      path: '/api/session-timers/resume-blocked',
      timers: [
        { id: 't1', expectedRevision: 9, sessionId: 'worker-a' },
        { id: 't2', expectedRevision: 9, sessionId: 'other' },
      ],
    },
  });
  expect(resume[0]!.detail).toContain('Slice 2 worker, Untitled chat.');
  expect(resume[0]!.detail).toContain('Last error: Open this ordinary session');
});

it('omits the resume item when no timer is blocked and scopes unlinked timers out of the seat view', () => {
  const base = {
    seatId: 'cos',
    seats,
    inbox: { reconcile: () => undefined, store: notifications },
    sessionTitle: () => undefined,
    now: NOW,
  };
  const none = needsYouView({ ...base, blockedTimers: () => [] });
  expect(none.items.some((item) => item.kind === 'resume')).toBe(false);
  const seatOnly = needsYouView({
    ...base,
    blockedTimers: () => [blockedTimer('t3', 'unrelated')],
    scope: 'seat',
  });
  expect(seatOnly.items.some((item) => item.kind === 'resume')).toBe(false);
  // Mixed: the seat view's one tap carries only the seat's own chats.
  const mixed = needsYouView({
    ...base,
    blockedTimers: () => [blockedTimer('t5', 'worker-a'), blockedTimer('t6', 'unrelated')],
    scope: 'seat',
  });
  expect(mixed.items.find((item) => item.kind === 'resume')).toMatchObject({
    title: 'Resume 1 timer in 1 chat',
    relation: 'worker',
    resume: { timers: [{ id: 't5', sessionId: 'worker-a' }] },
  });
  const single = needsYouView({ ...base, blockedTimers: () => [blockedTimer('t4', 'worker-a')] });
  expect(single.items.find((item) => item.kind === 'resume')).toMatchObject({
    title: 'Resume 1 timer in 1 chat',
    chat: { id: 'worker-a', href: '/chat/worker-a' },
  });
});

it('leads with one "Not enough disk" item below the floor, in both scopes, linking to the Disk page', () => {
  approval('p1', 'worker-a');
  const GiB = 1024 ** 3;
  const below = { freeBytes: 19.1 * GiB, floorBytes: 20 * GiB, belowFloor: true };
  const base = {
    seatId: 'cos',
    seats,
    inbox: { reconcile: () => void reconciled++, store: notifications },
    sessionTitle: () => undefined,
    now: NOW,
  };
  for (const scope of ['all', 'seat'] as const) {
    const result = needsYouView({ ...base, diskFloor: () => below, scope });
    expect(result.items[0]).toMatchObject({
      id: 'disk:below-floor',
      kind: 'disk',
      title: 'Not enough disk: 19.1 GB free, need 20 GB',
      chat: null,
      respond: null,
      disk: { freeBytes: below.freeBytes, floorBytes: below.floorBytes, href: '/disk' },
    });
    expect(result.items.filter((item) => item.kind === 'disk')).toHaveLength(1);
    expect(result.count).toBe(result.items.length);
  }
  // Low, but not refused yet: one warning with its own ID.
  const low = { freeBytes: 31 * GiB, floorBytes: 20 * GiB, belowFloor: false, warnBytes: 40 * GiB };
  expect(needsYouView({ ...base, diskFloor: () => low, scope: 'seat' }).items[0]).toMatchObject({
    id: 'disk:low',
    kind: 'disk',
    title: 'Disk space is low: 31 GB free',
    detail: expect.stringContaining('Below 20 GB'),
  });
  // With the floor off nothing is ever refused, so the warning must not say so.
  const off = { ...low, floorBytes: 0 };
  const [offItem] = needsYouView({ ...base, diskFloor: () => off, scope: 'seat' }).items;
  expect(offItem).toMatchObject({
    id: 'disk:low',
    detail: expect.stringContaining('floor is off'),
  });
  expect(offItem!.detail).not.toMatch(/refuses/);
  // With enough space, or when the volume cannot be read, there is no disk item.
  for (const diskFloor of [
    () => ({ ...below, freeBytes: 40 * GiB, belowFloor: false }),
    () => ({ ...low, freeBytes: 40 * GiB }),
    () => undefined,
  ])
    expect(needsYouView({ ...base, diskFloor }).items.some((item) => item.kind === 'disk')).toBe(
      false,
    );
});

it('keys the timers dismissal by its timer set, so a full-set dismissal hides a seat subset', () => {
  // worker-a is in the Workers ledger (beforeEach); other-chat is unlinked.
  let timers = [blockedTimer('t1', 'worker-a'), blockedTimer('t2', 'other-chat')];
  const read = (scope: 'all' | 'seat') =>
    needsYouView({
      seatId: 'cos',
      seats,
      inbox: { reconcile: () => undefined, store: notifications },
      sessionTitle: () => undefined,
      blockedTimers: () => timers,
      scope,
      now: NOW,
    });
  const timersItem = (scope: 'all' | 'seat') =>
    read(scope).items.find((item) => item.kind === 'resume');
  const all = timersItem('all')!;
  expect(timersItem('seat')!.fingerprint).not.toBe(all.fingerprint);
  notifications.dismissNeedsYou({
    itemId: all.id,
    fingerprint: all.fingerprint!,
    title: all.title,
    actor: 'operator',
  });
  // Hidden in both scopes: the seat's timers are a subset of the dismissed set.
  expect(timersItem('all')).toBeUndefined();
  expect(timersItem('seat')).toBeUndefined();
  expect(read('seat').dismissed?.map((item) => item.id)).toEqual([all.id]);
  // A re-blocked timer has a new revision: the item shows again, and the
  // dismissal is kept (it may belong to another scope) until the 14-day prune.
  timers = [{ ...blockedTimer('t1', 'worker-a'), revision: 10 }, timers[1]!];
  expect(timersItem('all')).toBeDefined();
  expect(notifications.needsYouDismissals().map((d) => d.itemId)).toEqual([all.id]);
});

it('hides dismissed items until a derived item changes; the disk item has no dismissal', () => {
  approval('p1', 'worker-a');
  approval('p2', 'worker-a');
  let since = NOW - 1000;
  const orphan = (detail: string) => ({
    id: 'orphaned-prs:cos:w1',
    kind: 'orphaned_prs' as const,
    title: 'Worker offline: 1 PR without a live owner',
    detail,
    relation: 'worker' as const,
    chat: null,
    createdAt: since,
    ageMs: 1000,
    expiresAt: null,
    expiresInMs: null,
    respond: null,
    inboxHref: null,
  });
  let detail = '#102 Fix the lane.';
  const GiB = 1024 ** 3;
  const read = () =>
    needsYouView({
      seatId: 'cos',
      seats,
      inbox: { reconcile: () => undefined, store: notifications },
      sessionTitle: () => undefined,
      orphanedItems: () => [orphan(detail)],
      diskFloor: () => ({ freeBytes: 1 * GiB, floorBytes: 20 * GiB, belowFloor: true }),
      now: NOW,
    });
  const first = read();
  expect(first.items.find((item) => item.kind === 'disk')?.fingerprint).toBeUndefined();
  const item = first.items.find((entry) => entry.kind === 'orphaned_prs')!;
  notifications.dismissNeedsYou({
    itemId: 'permission:p1',
    fingerprint: first.items.find((entry) => entry.id === 'permission:p1')!.fingerprint!,
    title: 'x',
    actor: 'operator',
  });
  notifications.dismissNeedsYou({
    itemId: item.id,
    fingerprint: item.fingerprint!,
    title: item.title,
    actor: 'operator',
  });
  const hiddenView = read();
  expect(hiddenView.items.map((entry) => entry.id)).toEqual(['disk:below-floor', 'permission:p2']);
  expect(hiddenView.count).toBe(2);
  // The view lists what its dismissals hide now, titled from current state.
  expect(hiddenView.dismissed?.map((entry) => entry.id).sort()).toEqual([
    'orphaned-prs:cos:w1',
    'permission:p1',
  ]);
  // A new occurrence (same text, later start) shows again and its stale
  // dismissal is dropped.
  since = NOW - 500;
  expect(read().items.map((entry) => entry.id)).toContain('orphaned-prs:cos:w1');
  expect(notifications.needsYouDismissals().map((d) => d.itemId)).toEqual(['permission:p1']);
  // Changed content shows too, even after a fresh dismissal of the old text.
  const again = read().items.find((entry) => entry.kind === 'orphaned_prs')!;
  notifications.dismissNeedsYou({
    itemId: again.id,
    fingerprint: again.fingerprint!,
    title: again.title,
    actor: 'operator',
  });
  detail = '#102 Fix the lane, #103 Docs.';
  expect(read().items.map((entry) => entry.id)).toContain('orphaned-prs:cos:w1');
});

// Its time left (or, once stopped, its start) changes between reads, so a
// dismissal could never hold: it offers none and clears on the next sign-in.
it.each([
  ['stopped', null],
  ['ending in 90 minutes', { id: 'login-1', expiresAt: NOW + 90 * 60_000 }],
])('offers no dismissal for seat sign-in %s', (_state, auth) => {
  const { items } = needsYouView({
    seatId: 'cos',
    seats,
    inbox: { reconcile: () => undefined, store: notifications },
    sessionTitle: () => undefined,
    authorityItems: (now) =>
      seatAuthorityItems({ seats, seatId: 'cos', now, resolve: () => ({ consented: true, auth }) }),
    now: NOW,
  });
  expect(items.map((item) => item.id)).toEqual(['seat-authority:cos']);
  expect(items[0]!.fingerprint).toBeUndefined();
});

// 9 Dec 2026: three chats a seat started stopped at 00:39 and nobody knew.
it('shows a stopped chat in its requesting seat, and resolves it when the chat resumes', () => {
  const stopped = (id: string, sessionId: string, relatedSessionId?: string) =>
    notifications.record(
      {
        id: `stopped:${sessionId}:${id}`,
        kind: 'session',
        title: 'r17 author stopped',
        body: 'It stopped mid-turn because the Mitzo sign-in that started it expired.',
        sessionId,
        ...(relatedSessionId ? { relatedSessionId } : {}),
        inbox: {
          agent: 'mitzo',
          tags: ['stopped-chat'],
          category: 'alert',
          severity: 'warning',
          needsAttention: true,
          status: 'open',
        },
      },
      NOW - 1_000,
    );
  // Started by the seat term but never registered as a worker.
  stopped('cmd-1', 'unregistered-child', 'term-1');
  // Started by a chat with no seat at all.
  stopped('cmd-2', 'stranger-child', 'stranger');
  expect(view('seat').items.map((item) => [item.id, item.relation, item.kind])).toEqual([
    ['stopped:unregistered-child:cmd-1', 'worker', 'inbox'],
  ]);
  expect(view('all').items.map((item) => item.id)).toContain('stopped:stranger-child:cmd-2');
  // Only this chat's stopped rows resolve when it starts its next turn.
  expect(notifications.resolveStoppedChat('unregistered-child')).toBe(1);
  expect(notifications.resolveStoppedChat('unregistered-child')).toBe(0);
  expect(view('all').items.map((item) => item.id)).toEqual(['stopped:stranger-child:cmd-2']);
});
