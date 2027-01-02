import { describe, expect, it } from 'vitest';
import type { MitzoNotification } from '@mitzo/protocol';
import {
  entryFromNotification,
  entryFromSeatItem,
  formatAge,
  formatExpiry,
  needsYouType,
  rotateFailure,
  respondFailureCopy,
  resumeOutcomeCopy,
  sortNeedsYou,
  withDiskEntry,
} from '../needs-you';
import { approvalFixture as fixture, seatItemFixture } from '../../test-utils/cos-seat-fixtures';

const now = 1_000_000_000;

describe('not enough disk', () => {
  const GiB = 1024 ** 3;
  const below = { freeBytes: 19.1 * GiB, floorBytes: 20 * GiB, belowFloor: true };
  const approval = () => entryFromSeatItem(seatItemFixture(now), new Map());

  it('leads with one disk row from the live reading, linking to the Disk page', () => {
    const entries = withDiskEntry([approval()], below, now);
    expect(entries[0]).toMatchObject({
      id: 'disk:below-floor',
      kind: 'disk',
      asked: 'Not enough disk: 19.1 GB free, need 20 GB',
      where: 'Mitzo',
      target: '/disk',
      targetLabel: 'See what can be reclaimed',
      respond: null,
    });
    expect(entries).toHaveLength(2);
    expect(withDiskEntry([approval()], { ...below, belowFloor: false }, now)).toHaveLength(1);
    expect(withDiskEntry([approval()], null, now)).toHaveLength(1);
    const low = { ...below, freeBytes: 31 * GiB, belowFloor: false, warnBytes: 40 * GiB };
    expect(withDiskEntry([approval()], low, now)[0]).toMatchObject({
      id: 'disk:low',
      asked: 'Disk space is low: 31 GB free',
      target: '/disk',
    });
  });

  it('keeps the seat view’s own disk row first and never adds a second', () => {
    const seatDisk = entryFromSeatItem(
      seatItemFixture(now, {
        id: 'disk:below-floor',
        kind: 'disk',
        title: 'Not enough disk: 19.1 GB free, need 20 GB',
        chat: null,
        respond: null,
        // Only the same-origin Disk page is followed, whatever the item carries.
        disk: { freeBytes: below.freeBytes, floorBytes: below.floorBytes, href: 'https://x' },
      }),
      new Map(),
    );
    expect(seatDisk).toMatchObject({ kind: 'disk', target: '/disk', where: 'Mitzo' });
    const entries = withDiskEntry([approval(), seatDisk], below, now);
    expect(entries.map((entry) => entry.kind)).toEqual(['disk', 'approval']);
  });
});
const approvalFixture = (overrides: Partial<MitzoNotification> = {}) => fixture(now, overrides);

describe('entryFromSeatItem', () => {
  it('keeps the seat view’s wording, chat link and in-place decisions', () => {
    expect(entryFromSeatItem(seatItemFixture(now), new Map())).toMatchObject({
      id: 'permission:p1',
      asked: 'Approve Bash: npm test',
      excerpt: 'npm test',
      where: 'Deploy 2 worker',
      relation: 'worker',
      target: '/chat/s1',
      targetLabel: 'Open chat',
      respond: { sessionId: 's1', decisions: ['once', 'deny'] },
    });
  });

  it('falls back to the session title and never follows off-app links', () => {
    const entry = entryFromSeatItem(
      seatItemFixture(now, {
        chat: { id: 's1', title: null, href: 'https://example.invalid/phish' },
        respond: null,
      }),
      new Map([['s1', 'Telos worker']]),
    );
    expect(entry).toMatchObject({
      where: 'Telos worker',
      target: '/inbox?notice=permission%3Ap1',
      respond: null,
    });
  });

  it('shows the seat sign-in warning as a Sign-in row with its deadline and term chat', () => {
    const entry = entryFromSeatItem(
      seatItemFixture(now, {
        id: 'seat-authority:cos',
        kind: 'seat_authority',
        title: 'Seat automation stops in 5 h unless you sign in',
        relation: 'seat',
        chat: { id: 'term-1', title: 'Mitzo seat', href: '/chat/term-1' },
        expiresAt: now + 5 * 3_600_000,
        respond: null,
      }),
      new Map(),
    );
    expect(entry).toMatchObject({
      kind: 'seat_authority',
      asked: 'Seat automation stops in 5 h unless you sign in',
      expiresAt: now + 5 * 3_600_000,
      target: '/chat/term-1',
      respond: null,
    });
    expect(needsYouType(entry)).toBe('Sign-in');
  });
});

describe('entryFromNotification (seat store unavailable)', () => {
  it('names the chat from the session list, falling back to the request body', () => {
    expect(
      entryFromNotification(approvalFixture(), new Map([['s1', 'Deploy 2 worker']])),
    ).toMatchObject({
      where: 'Deploy 2 worker',
      kind: 'approval',
      excerpt: 'npm test',
      target: '/chat/s1',
      respond: { sessionId: 's1', decisions: ['once', 'deny'] },
    });
    expect(entryFromNotification(approvalFixture(), new Map()).where).toBe('Symposium PRs');
  });

  it('applies the seat contract: questions, conversation access and host reviews stay in chat', () => {
    const base = approvalFixture();
    for (const item of [
      approvalFixture({ request: { ...base.request!, reviewKind: 'telos_source' } }),
      approvalFixture({ request: { ...base.request!, recoveryOnly: true } }),
      approvalFixture({ request: { ...base.request!, approvalScope: 'conversation' } }),
      approvalFixture({ permId: undefined, request: undefined }),
      approvalFixture({
        kind: 'question',
        request: {
          ...base.request!,
          questions: [
            { id: 'q', question: 'Ship it?', header: '', options: [], multiSelect: false },
          ],
        },
      }),
    ])
      expect(entryFromNotification(item, new Map()).respond).toBeNull();
  });

  it('shows the question itself and routes Inbox files to Inbox', () => {
    const base = approvalFixture();
    expect(
      entryFromNotification(
        approvalFixture({
          kind: 'question',
          request: {
            ...base.request!,
            questions: [
              { id: 'q', question: 'Ship Deploy 2?', header: '', options: [], multiSelect: false },
            ],
          },
        }),
        new Map(),
      ),
    ).toMatchObject({ kind: 'question', asked: 'Ship Deploy 2?' });
    const proposal = approvalFixture({
      id: 'inbox:proposal.md',
      kind: 'update',
      permId: undefined,
      request: undefined,
      sessionId: undefined,
      expiresAt: undefined,
      inboxFilename: 'proposal.md',
      inbox: {
        agent: 'health_monitor',
        tags: [],
        category: 'alert',
        severity: 'warning',
        needsAttention: true,
        status: 'pending',
      },
    });
    expect(entryFromNotification(proposal, new Map())).toMatchObject({
      kind: 'inbox',
      where: 'Workspace health',
      target: '/inbox?item=proposal.md',
      respond: null,
    });
  });

  it('keeps a question whose card expired as unanswered, without a deadline', () => {
    const base = approvalFixture();
    const question = approvalFixture({
      kind: 'question',
      resolvedAt: now - 1,
      resolution: 'expired',
      unanswered: true,
      request: {
        ...base.request!,
        questions: [
          { id: 'q', question: 'Who fixes it?', header: '', options: [], multiSelect: false },
        ],
      },
    });
    const entry = entryFromNotification(question, new Map());
    expect(entry).toMatchObject({ kind: 'question', asked: 'Who fixes it?', unanswered: true });
    expect(entry.expiresAt).toBeUndefined();
    expect(
      entryFromSeatItem(
        { ...seatItemFixture(now), kind: 'question', unanswered: true, expiresAt: null },
        new Map(),
      ),
    ).toMatchObject({ kind: 'question', unanswered: true });
  });

  it('excerpts the request input on one bounded line', () => {
    const base = approvalFixture();
    const long = approvalFixture({
      request: { ...base.request!, toolInput: JSON.stringify({ url: 'x'.repeat(200) }) },
    });
    expect(entryFromNotification(long, new Map()).excerpt).toHaveLength(120);
    const opaque = approvalFixture({ request: { ...base.request!, toolInput: 'not json' } });
    expect(entryFromNotification(opaque, new Map()).excerpt).toBeUndefined();
  });
});

describe('ordering and time copy', () => {
  it('puts the soonest deadline first, then the oldest open request', () => {
    const entries = [
      approvalFixture({ id: 'late', expiresAt: now + 600_000 }),
      approvalFixture({ id: 'open-new', expiresAt: undefined, createdAt: 2 }),
      approvalFixture({ id: 'soon', expiresAt: now + 60_000 }),
      approvalFixture({ id: 'open-old', expiresAt: undefined, createdAt: 1 }),
    ].map((item) => entryFromNotification(item, new Map()));
    expect(sortNeedsYou(entries).map((entry) => entry.id)).toEqual([
      'soon',
      'late',
      'open-old',
      'open-new',
    ]);
  });

  it('formats age and expiry for a glance', () => {
    expect(formatAge(now - 30_000, now)).toBe('just now');
    expect(formatAge(now - 4 * 60_000, now)).toBe('4m ago');
    expect(formatAge(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatExpiry(now - 1, now)).toBe('Expired');
    expect(formatExpiry(now + 30_000, now)).toBe('Expires in under a minute');
    expect(formatExpiry(now + 6 * 60_000, now)).toBe('Expires in 6m');
    expect(formatExpiry(now + 2 * 3_600_000, now)).toMatch(/^Expires at /);
  });

  it('never claims an unconfirmed decision did or did not happen', () => {
    expect(respondFailureCopy('approval_not_pending', 409)).toMatch(/no longer waiting/);
    expect(respondFailureCopy(undefined, 0)).toMatch(/couldn’t confirm/);
    expect(respondFailureCopy(undefined, 500)).toMatch(/couldn’t save/);
  });
});

describe('rotateFailure', () => {
  it('says "not started" for every definite refusal, keeping the stable code', () => {
    expect(
      rotateFailure(409, { code: 'worker_rotation_conflict', message: 'No current login.' }),
    ).toEqual({ code: 'worker_rotation_conflict', text: 'Not started: No current login.' });
    expect(
      rotateFailure(404, {
        code: 'seat_not_found',
        message: 'This chat is not a worker of the seat',
      }),
    ).toEqual({
      code: 'seat_not_found',
      text: 'Not started: This chat is not a worker of the seat',
    });
    expect(rotateFailure(503, { status: 'failed', code: 'seat_rotation_unavailable' })).toEqual({
      code: 'seat_rotation_unavailable',
      text: 'Not started: worker rotation isn’t available right now (seat_rotation_unavailable).',
    });
  });

  it('never renders a non-string message, and keeps uncertainty only for a lost reply', () => {
    expect(rotateFailure(409, { code: 'seat_archived', message: { nested: true } }).text).toBe(
      'Not started (seat_archived).',
    );
    expect(rotateFailure(403, {})).toEqual({
      code: 'http_403',
      text: 'Sign in again to rotate this worker.',
    });
    expect(rotateFailure(0, undefined)).toEqual({
      code: 'no_response',
      text: 'Mitzo couldn’t confirm the rotation started. Refresh before trying again.',
    });
    // An error page without a stable code: the server's state is unknown.
    expect(rotateFailure(500, 'Internal Server Error')).toEqual({
      code: 'http_500',
      text: 'Mitzo couldn’t confirm the rotation started. Refresh before trying again.',
    });
    // The catch-all 503 may come after the rotation was planned: uncertain, not refused.
    expect(rotateFailure(503, { status: 'failed', code: 'seat_store_unavailable' })).toEqual({
      code: 'seat_store_unavailable',
      text: 'Mitzo couldn’t confirm the rotation started. Refresh before trying again.',
    });
    expect(rotateFailure(502, { code: 'telos_unavailable', message: 'Telos is down' }).text).toBe(
      'Mitzo couldn’t confirm the rotation started. Refresh before trying again.',
    );
  });
});

describe('worker rotation items', () => {
  const due = (path = '/api/seats/mitzo/workers/w1/rotate') =>
    seatItemFixture(now, {
      id: 'worker-rotation-due:mitzo:w1',
      kind: 'worker_rotation_due',
      title: 'Worker due to rotate',
      detail: 'context 68% (rule: 65%).',
      relation: 'worker',
      chat: { id: 'w1', title: 'Land #1518', href: '/chat/w1' },
      expiresAt: null,
      expiresInMs: null,
      respond: null,
      rotate: { method: 'POST', path },
    });

  it('offers Rotate now on the seat route only', () => {
    expect(entryFromSeatItem(due(), new Map())).toMatchObject({
      kind: 'worker_rotation_due',
      where: 'Land #1518',
      target: '/chat/w1',
      rotate: { path: '/api/seats/mitzo/workers/w1/rotate' },
    });
    expect(entryFromSeatItem(due('https://evil.example/rotate'), new Map()).rotate).toBe(undefined);
    expect(entryFromSeatItem(due('/api/seats/mitzo/remove'), new Map()).rotate).toBe(undefined);
  });

  it('shows a Telos reassignment as a Workers item without an action', () => {
    const entry = entryFromSeatItem(
      seatItemFixture(now, {
        id: 'worker-telos-reassign:mitzo:r1',
        kind: 'worker_telos_reassign',
        title: 'Reassign a rotated worker’s Telos item',
        detail: 'Rotation leaves Telos item 9023 with w1.',
        relation: 'worker',
        chat: { id: 'w2', title: null, href: '/chat/w2' },
        respond: null,
      }),
      new Map(),
    );
    expect(entry).toMatchObject({ kind: 'worker_telos_reassign', target: '/chat/w2' });
    expect(entry.rotate).toBe(undefined);
    expect(needsYouType(entry)).toBe('Workers');
  });
});

describe('resume timers item', () => {
  const resumeItem = (path = '/api/session-timers/resume-blocked') =>
    seatItemFixture(now, {
      id: 'session-timers:resume-blocked',
      kind: 'resume',
      title: 'Resume 2 timers in 2 chats',
      detail: 'Merge train, Slice 2 worker.',
      chat: null,
      expiresAt: null,
      expiresInMs: null,
      respond: null,
      resume: {
        method: 'POST',
        path,
        timers: [
          { id: 't1', expectedRevision: 4, sessionId: 'chat-a' },
          { id: 't2', expectedRevision: 7, sessionId: 'chat-b' },
        ],
      },
    });

  it('carries exactly the reviewed timers and links the first chat', () => {
    expect(entryFromSeatItem(resumeItem(), new Map())).toMatchObject({
      kind: 'resume',
      asked: 'Resume 2 timers in 2 chats',
      target: '/chat/chat-a',
      respond: null,
      resume: {
        path: '/api/session-timers/resume-blocked',
        timers: [
          { id: 't1', expectedRevision: 4 },
          { id: 't2', expectedRevision: 7 },
        ],
      },
    });
  });

  it('never follows another resume route', () => {
    expect(entryFromSeatItem(resumeItem('https://evil.example/x'), new Map()).resume).toBe(
      undefined,
    );
  });

  it('reports partial refusals without claiming success', () => {
    expect(
      resumeOutcomeCopy(
        {
          results: [
            { id: 't1', outcome: 'resumed' },
            { id: 't2', outcome: 'refused', error: 'Timer changed. Refresh before trying again.' },
          ],
        },
        2,
      ),
    ).toBe(
      'Resumed 1 of 2 timers. 1 could not resume: Timer changed. Refresh before trying again.',
    );
    expect(resumeOutcomeCopy({ results: [{ id: 't1', outcome: 'resumed' }] }, 1)).toBe(
      'Resumed 1 of 1 timers.',
    );
  });
});
