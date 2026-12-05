import type { MitzoNotification, NeedsYouItem, SeatSummary } from '@mitzo/protocol';

/** One `GET /api/seats` summary (docs/features/cos-seat.md): the Mitzo seat. */
export const seatSummaryFixture: SeatSummary = {
  seat: {
    id: 'mitzo',
    title: 'Mitzo',
    scope: 'Project owner: all Mitzo work and the merge queue',
    seatClass: 'work',
    permanent: true,
    telosItemId: '9023449ff7a06d01',
    charter: null,
    workerCharter: null,
    createdAt: 1,
    currentTerm: {
      term: 3,
      chatId: 'chat/16a7bade',
      startedAt: 1,
      endedAt: null,
      reason: 'manual',
      ledgerRevisions: null,
      snapshot: null,
    },
  },
  ledgerRevisions: { merge_queue: 41, workers: 7, decisions: 12, incidents: 9 },
  counts: { needsYou: 1, mergeQueue: 3, openIncidents: 1, workers: 5 },
  bindingRequests: [],
};

/** The other two permanent seats, without terms. */
export const workSeatFixture: SeatSummary = {
  seat: {
    id: 'work-cos',
    title: 'Work CoS',
    scope: 'Work: Telos, sessions, pull requests and the work calendar',
    seatClass: 'work',
    permanent: true,
    telosItemId: null,
    charter: null,
    workerCharter: null,
    createdAt: 1,
    currentTerm: null,
  },
  ledgerRevisions: { merge_queue: 0, workers: 0, decisions: 0, incidents: 0 },
  counts: { needsYou: 1, mergeQueue: 0, openIncidents: 0, workers: 0 },
  bindingRequests: [],
};
export const personalSeatFixture: SeatSummary = {
  ...workSeatFixture,
  seat: {
    ...workSeatFixture.seat,
    id: 'personal-cos',
    title: 'Personal CoS',
    scope: 'Personal life. Never reads work data',
    seatClass: 'personal',
  },
  counts: { needsYou: 0, mergeQueue: 0, openIncidents: 0, workers: 0 },
};

/** A pending session approval as the notifications feed returns it. */
export function approvalFixture(
  now: number,
  overrides: Partial<MitzoNotification> = {},
): MitzoNotification {
  return {
    id: 'permission:p1',
    kind: 'approval',
    title: 'Allow Bash?',
    body: 'Symposium PRs',
    sessionId: 's1',
    permId: 'p1',
    request: {
      permId: 'p1',
      toolName: 'Bash',
      toolInput: JSON.stringify({ command: 'npm test' }),
    },
    createdAt: now - 4 * 60_000,
    expiresAt: now + 6 * 60_000,
    readAt: null,
    resolution: null,
    resolvedAt: null,
    ...overrides,
  };
}

/** The same approval as the seat store's Needs you view projects it. */
export function seatItemFixture(now: number, overrides: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return {
    id: 'permission:p1',
    kind: 'approval',
    title: 'Approve Bash: npm test',
    detail: 'npm test',
    relation: 'worker',
    chat: { id: 's1', title: 'Deploy 2 worker', href: '/chat/s1' },
    createdAt: now - 4 * 60_000,
    ageMs: 4 * 60_000,
    expiresAt: now + 6.5 * 60_000,
    expiresInMs: 6.5 * 60_000,
    respond: {
      method: 'POST',
      path: '/api/notifications/permission%3Ap1/respond',
      sessionId: 's1',
      decisions: ['once', 'deny'],
    },
    inboxHref: null,
    ...overrides,
  };
}
