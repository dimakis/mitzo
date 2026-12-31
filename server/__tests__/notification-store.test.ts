import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DERIVED_DISMISSAL_MS,
  NotificationStore,
  rowFingerprint,
  UNANSWERED_TTL_MS,
  stoppedChatNotificationId,
  type ChatProgress,
} from '../notification-store.js';
import { InboxQuery } from '@mitzo/protocol';

const approval = {
  id: 'permission:p1',
  kind: 'approval' as const,
  title: 'Run tests?',
  body: 'npm test',
  sessionId: 's1',
  permId: 'p1',
  expiresAt: 2000,
};
describe('durable notification state', () => {
  it.each(['pending', 'expired', 'allowed', 'denied'] as const)(
    'keeps a new decision due after restart when an earlier unread alert is %s',
    (resolution) => {
      const dir = mkdtempSync(join(tmpdir(), 'approval-delivery-'));
      const path = join(dir, 'state.db');
      let store = new NotificationStore(path);
      try {
        store.record({ ...approval, expiresAt: undefined }, 1000);
        store.delivery(approval.id, 'accepted', undefined, ['synthetic-device']);
        if (resolution !== 'pending') store.resolvePermission('p1', resolution, 1200);
        store.close();
        store = new NotificationStore(path);
        for (const [id, permId] of [
          ['permission:p2', 'p2'],
          ['seat-access:request', undefined],
        ] as const) {
          store.record({ ...approval, id, permId, expiresAt: undefined }, 1300);
          store.queue(id, 1400);
        }
        // Ingestion/requeue of the same request must still be idempotent.
        expect(store.record({ ...approval, expiresAt: undefined }, 1500)).toBe(false);
        store.queue(approval.id, 1500);
        expect(store.due(1600).map((item) => item.id)).toEqual([
          'permission:p2',
          'seat-access:request',
        ]);
        expect(store.get(approval.id)?.readAt).toBeNull();
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it('deduplicates ingestion and keeps read separate from actionable state', () => {
    const store = new NotificationStore(':memory:');
    expect(store.record(approval, 1000)).toBe(true);
    expect(store.record(approval, 1001)).toBe(false);
    store.markRead(approval.id, 1100);
    expect(store.feed('all', 1200).needsYou).toBe(1);
    store.resolvePermission('p1', 'denied', 1300);
    expect(store.feed('needs', 1400).items).toEqual([]);
    expect(store.feed('history', 1400).items[0].resolution).toBe('denied');
    store.close();
  });
  it('expires old requests without granting them and survives reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notifications-'));
    const path = join(dir, 'state.db');
    let store = new NotificationStore(path);
    store.record(approval, 1000);
    store.record(
      { id: 'turn:1', kind: 'session', title: 'Done', body: 'Summary', sessionId: 's1' },
      1001,
    );
    store.markUpdatesRead(1500);
    store.setPreferences({ questions: false, completion: 'off' });
    store.close();
    store = new NotificationStore(path);
    expect(store.feed('all', 2100).needsYou).toBe(0);
    expect(store.feed('history', 2100).items[0].resolution).toBe('expired');
    expect(store.get('turn:1')?.readAt).toBe(1500);
    expect(store.preferences().questions).toBe(false);
    store.close();
    rmSync(dir, { recursive: true });
  });
  it('limits feeds and reconciles live requests after restart', () => {
    const store = new NotificationStore(':memory:');
    store.record(approval, 1000);
    store.reconcilePermissions(() => false, 1100);
    expect(store.feed('needs', 1100).needsYou).toBe(0);
    expect(store.get(approval.id)?.resolution).toBe('expired');
    for (let i = 0; i < 205; i++)
      store.record({ id: `u${i}`, kind: 'update', title: 'Update', body: '' }, 1200 + i);
    expect(store.feed('all', 1600).items).toHaveLength(100);
    expect(store.feed('all', 1600, 100, 100).items).toHaveLength(100);
    store.close();
  });
  it('queues at most one delivery and excludes resolved/expired requests', () => {
    const store = new NotificationStore(':memory:');
    store.record(approval, 1000);
    store.queue(approval.id, 1500);
    store.queue(approval.id, 1500);
    expect(store.due(1400)).toEqual([]);
    expect(store.due(1500)).toHaveLength(1);
    store.resolvePermission('p1', 'allowed', 1600);
    expect(store.due(1700)).toEqual([]);
    store.close();
  });
});

it('expires a seat access notice without a local permission-queue entry', () => {
  const store = new NotificationStore(':memory:');
  try {
    store.record(
      {
        id: 'seat-access:request',
        kind: 'approval',
        title: 'Read site?',
        body: 'Open conversation',
        sessionId: 's1',
        expiresAt: 2000,
      },
      1000,
    );
    expect(store.feed('needs', 1500).needsYou).toBe(1);
    store.expire(2001);
    expect(store.feed('needs', 2001).needsYou).toBe(0);
  } finally {
    store.close();
  }
});

describe('notification archive', () => {
  it('archives resolved requests and read updates while preserving live requests and unread updates', () => {
    const store = new NotificationStore(':memory:');
    try {
      store.record(approval, 1000);
      store.record({ ...approval, id: 'resolved', permId: 'p2' }, 1000);
      store.resolvePermission('p2', 'allowed', 1100);
      store.record({ id: 'read', kind: 'session', title: 'Done', body: '' }, 1000);
      store.record({ id: 'unread', kind: 'update', title: 'New', body: '' }, 1000);
      store.markRead('read', 1100);
      store.queue('read', 1200);
      expect(store.archive(approval.id, 1200)).toBe(false);
      expect(store.archiveResolved(1200)).toBe(2);
      expect(
        store
          .feed('all', 1200)
          .items.map((i) => i.id)
          .sort(),
      ).toEqual([approval.id, 'unread'].sort());
      expect(store.feed('archived', 1200).total).toBe(2);
      expect(store.feed('all', 1200).needsYou).toBe(1);
      expect(store.get('resolved')?.resolution).toBe('allowed');
      expect(store.due(1300)).toEqual([]);
      expect(store.archive('unread', 1300)).toBe(true);
      expect(store.restore('read')).toBe(true);
      expect(store.get('read')?.archivedAt).toBeNull();
      expect(store.due(1400)).toEqual([]);
      expect(store.archiveResolved(1400)).toBe(1);
    } finally {
      store.close();
    }
  });
  it('migrates an existing database and keeps archived records across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notification-archive-'));
    const path = join(dir, 'state.db');
    const legacy = new Database(path);
    legacy.exec(`CREATE TABLE notifications (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, perm_id TEXT, created_at INTEGER NOT NULL,
      expires_at INTEGER, data TEXT NOT NULL, read_at INTEGER, resolved_at INTEGER, resolution TEXT,
      delivery_at INTEGER, delivery_status TEXT, delivery_attempts INTEGER NOT NULL DEFAULT 0
    )`);
    legacy.close();
    let store = new NotificationStore(path);
    try {
      store.record({ id: 'done', kind: 'session', title: 'Done', body: '' }, 1000);
      expect(store.archive('done', 1100)).toBe(true);
      store.close();
      store = new NotificationStore(path);
      expect(store.feed('all', 1200).total).toBe(0);
      expect(store.feed('archived', 1200).items[0].archivedAt).toBe(1100);
      expect(store.record({ id: 'done', kind: 'session', title: 'Replay', body: '' }, 1300)).toBe(
        false,
      );
      expect(store.get('done')?.archivedAt).toBe(1100);
    } finally {
      store.close();
      rmSync(dir, { recursive: true });
    }
  });
});

describe('Needs you dismissals', () => {
  const alert = (severity: 'warning' | 'critical', content: string) => ({
    id: 'inbox:disk.md',
    kind: 'update' as const,
    title: 'Disk',
    body: '',
    inboxFilename: 'disk.md',
    inbox: {
      agent: 'mitzo',
      tags: [],
      category: 'alert' as const,
      severity,
      needsAttention: true,
      status: 'pending',
      content,
    },
  });
  const ids = (store: NotificationStore) => store.feed('needs').items.map((i) => i.id);
  const seen = (store: NotificationStore, id: string) =>
    store.feed('needs').items.find((i) => i.id === id)!.fingerprint!;

  it('shows a dismissed Inbox row again when it is renewed (escalated to critical)', () => {
    const store = new NotificationStore(':memory:');
    try {
      store.syncInbox(alert('warning', 'low'), 1000);
      store.dismissNeedsYou({
        itemId: 'inbox:disk.md',
        fingerprint: seen(store, 'inbox:disk.md'),
        title: 'Disk',
        actor: 'op',
      });
      expect(ids(store)).toEqual([]);
      expect(store.dismissedNeedsRows().map((row) => row.id)).toEqual(['inbox:disk.md']);
      store.syncInbox(alert('critical', 'very low'), 2000);
      expect(ids(store)).toEqual(['inbox:disk.md']);
      expect(store.needsYouDismissals()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('identifies a row by what it asks, not by its timestamps or read state', () => {
    const request = { permId: 'p', toolName: 'Bash', toolInput: 'npm test', expiresAt: 1 };
    const row = { kind: 'approval' as const, title: 'Run?', body: 'chat', request };
    const same = rowFingerprint(row);
    expect(rowFingerprint({ ...row, request: { ...request, expiresAt: 2 } })).toBe(same);
    expect(rowFingerprint({ ...row, request: { ...request, responseError: 'late' } })).toBe(same);
    for (const changed of [
      { ...row, title: 'Run it?' },
      { ...row, body: 'another chat' },
      { ...row, request: { ...request, toolInput: 'rm -rf build' } },
      { ...row, request: { ...request, allowSessionGrant: true } },
    ])
      expect(rowFingerprint(changed)).not.toBe(same);
  });

  it('prunes dismissals that hide nothing: a row that left Needs you, an old derived item', () => {
    const store = new NotificationStore(':memory:');
    try {
      store.record({ ...approval, expiresAt: 9000 }, 1000);
      store.dismissNeedsYou(
        {
          itemId: approval.id,
          fingerprint: rowFingerprint(store.get(approval.id)!),
          title: 'x',
          actor: 'op',
        },
        1000,
      );
      store.dismissNeedsYou(
        { itemId: 'orphaned-prs:cos:w1', fingerprint: 'f1', title: 'y', actor: 'op' },
        1000,
      );
      expect(store.pruneNeedsYouDismissals(2000)).toBe(0);
      store.resolvePermission(approval.permId, 'allowed', 3000);
      expect(store.pruneNeedsYouDismissals(3000)).toBe(1);
      expect(store.dismissedNeedsRows()).toEqual([]);
      expect(store.pruneNeedsYouDismissals(1000 + DERIVED_DISMISSAL_MS)).toBe(1);
      expect(store.needsYouDismissals()).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe('unanswered questions', () => {
  const question = {
    ...approval,
    id: 'permission:q1',
    kind: 'question' as const,
    title: 'A session has a question',
    permId: 'q1',
  };
  const needsQuery = InboxQuery.parse({ view: 'needs', limit: 50 });

  it('keeps an expired question in Needs you until it is dismissed', () => {
    const store = new NotificationStore(':memory:');
    try {
      store.record(question, 1000);
      store.record(approval, 1000);
      store.expire(2001);
      // The live card is gone and grants nothing, but the question still waits.
      expect(store.get(question.id)).toMatchObject({ resolution: 'expired', unanswered: true });
      expect(store.get(approval.id)?.unanswered).toBeUndefined();
      expect(store.feed('needs', 2001).items.map((i) => i.id)).toEqual([question.id]);
      expect(store.needsAttentionCount(2001)).toBe(1);
      expect(store.inboxFeed(needsQuery, 2001).items.map((i) => i.id)).toEqual([question.id]);
      // Bulk clean-up keeps it; an explicit dismissal (archive) removes it.
      expect(store.archiveResolved(2100)).toBe(1);
      expect(store.needsAttentionCount(2100)).toBe(1);
      expect(store.archive(question.id, 2200)).toBe(true);
      expect(store.needsAttentionCount(2200)).toBe(0);
      expect(store.restore(question.id)).toBe(true);
      expect(store.needsAttentionCount(2300)).toBe(1);
    } finally {
      store.close();
    }
  });

  it('keeps a question lost at restart, but not a cancelled or answered one', () => {
    const store = new NotificationStore(':memory:');
    try {
      for (const id of ['q1', 'q2', 'q3'])
        store.record({ ...question, id: `permission:${id}`, permId: id, expiresAt: 9000 }, 1000);
      // The harness reports cancellation (stop, takeover) as expired + cancelled.
      store.resolvePermission('q2', 'expired', 1100, { cancelled: true });
      store.resolvePermission('q3', 'allowed', 1100);
      store.reconcilePermissions(() => false, 1200);
      expect(store.feed('needs', 1200).items.map((i) => i.id)).toEqual(['permission:q1']);
    } finally {
      store.close();
    }
  });

  it('retires a question once its chat is gone, a later prompt arrived, or after 72 hours', () => {
    // 22 Dec: Symposium authorize cards from 18 Dec and a timed-out
    // AskUserQuestion in a seat term that kept working stayed in Needs you.
    const store = new NotificationStore(':memory:');
    try {
      for (const s of ['s1', 's2', 's3', 's4'])
        store.record({ ...question, id: `permission:${s}`, permId: s, sessionId: s }, 1000);
      store.expire(2001);
      const chats: Record<string, ReturnType<ChatProgress>> = {
        s1: { gone: true },
        s2: { gone: false, lastMessageAt: 2500 },
        s3: { gone: false, lastMessageAt: 1500 },
        s4: { gone: false, lastMessageAt: null },
      };
      const chat: ChatProgress = (id) => chats[id]!;
      expect(store.retireStale(chat, 3000)).toEqual({
        chatGone: 1,
        superseded: 1,
        ttl: 0,
        unavailable: [],
      });
      expect(
        store
          .feed('needs', 3000)
          .items.map((i) => i.id)
          .sort(),
      ).toEqual(['permission:s3', 'permission:s4']);
      // A prompt before the card expired is the turn that asked: still waiting.
      expect(store.retireStale(chat, 2001 + UNANSWERED_TTL_MS - 1)).toMatchObject({ ttl: 0 });
      expect(store.retireStale(chat, 2001 + UNANSWERED_TTL_MS)).toMatchObject({ ttl: 2 });
      expect(store.needsAttentionCount(2001 + UNANSWERED_TTL_MS)).toBe(0);
      expect(store.get('permission:s2')).toMatchObject({ resolution: 'expired' });
    } finally {
      store.close();
    }
  });

  it('keeps the rows of a chat whose state cannot be read, and retires the rest', () => {
    const store = new NotificationStore(':memory:');
    try {
      for (const s of ['s1', 's2', 's3'])
        store.record({ ...question, id: `permission:${s}`, permId: s, sessionId: s }, 1000);
      store.expire(2001);
      const chat: ChatProgress = (id) => {
        if (id === 's1') throw new Error('metadata unreadable');
        return { gone: true };
      };
      expect(store.retireStale(chat, 3000)).toEqual({
        chatGone: 2,
        superseded: 0,
        ttl: 0,
        unavailable: ['s1'],
      });
      expect(store.feed('needs', 3000).items.map((i) => i.id)).toEqual(['permission:s1']);
      // Only the time limit applies to an unreadable chat.
      expect(store.retireStale(chat, 2001 + UNANSWERED_TTL_MS).ttl).toBe(1);
    } finally {
      store.close();
    }
  });

  it('resolves a stopped-chat notice once the chat resumed or is gone, never a live request', () => {
    const store = new NotificationStore(':memory:');
    const stopped = (sessionId: string) => ({
      id: stoppedChatNotificationId(sessionId, 'cmd-1'),
      kind: 'session' as const,
      title: 'A chat stopped mid-turn',
      body: 'Open it to continue.',
      sessionId,
      inbox: {
        agent: 'mitzo',
        tags: ['stopped-chat'],
        category: 'alert' as const,
        severity: 'warning' as const,
        needsAttention: true,
        status: 'open' as const,
      },
    });
    try {
      for (const s of ['s1', 's2', 's3']) store.record(stopped(s), 1000);
      store.record({ ...approval, sessionId: 's1', expiresAt: 9000 }, 1000);
      const chats: Record<string, ReturnType<ChatProgress>> = {
        s1: { gone: true },
        s2: { gone: false, lastMessageAt: 1200 },
        s3: { gone: false, lastMessageAt: 900 },
      };
      expect(store.retireStale((id) => chats[id]!, 2000)).toEqual({
        chatGone: 1,
        superseded: 1,
        ttl: 0,
        unavailable: [],
      });
      expect(
        store
          .feed('needs', 2000)
          .items.map((i) => i.id)
          .sort(),
      ).toEqual([approval.id, stoppedChatNotificationId('s3', 'cmd-1')]);
      // Superseded, not handled; a stop never ages out on its own.
      expect(store.get(stoppedChatNotificationId('s2', 'cmd-1'))?.resolution).toBe('expired');
      expect(store.retireStale((id) => chats[id]!, 2000 + UNANSWERED_TTL_MS).ttl).toBe(0);
      // A gone chat's pending approval is untouched: the harness owns it.
      expect(store.get(approval.id)?.resolvedAt).toBeNull();
    } finally {
      store.close();
    }
  });

  it('clears unanswered questions when their chat is archived or deleted', () => {
    const store = new NotificationStore(':memory:');
    try {
      store.record(question, 1000);
      store.record({ ...question, id: 'permission:q2', permId: 'q2', sessionId: 's2' }, 1000);
      store.record({ ...question, id: 'permission:q3', permId: 'q3', sessionId: 's3' }, 1000);
      store.expire(2001);
      expect(store.needsAttentionCount(2001)).toBe(3);
      expect(store.clearUnanswered('s1')).toBe(1);
      expect(store.feed('needs', 2001).items.map((i) => i.id)).toEqual([
        'permission:q2',
        'permission:q3',
      ]);
      // The record stays in history as an expired request.
      expect(store.get(question.id)).toMatchObject({ resolution: 'expired' });
      expect(store.get(question.id)?.unanswered).toBeUndefined();
      // Archiving every chat clears the rest.
      expect(store.clearUnanswered()).toBe(2);
      expect(store.needsAttentionCount(2001)).toBe(0);
    } finally {
      store.close();
    }
  });

  it('does not resurrect questions that expired before the upgrade', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notification-unanswered-'));
    const path = join(dir, 'state.db');
    const legacy = new Database(path);
    legacy.exec(`CREATE TABLE notifications (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, perm_id TEXT, created_at INTEGER NOT NULL,
      expires_at INTEGER, data TEXT NOT NULL, read_at INTEGER, resolved_at INTEGER, resolution TEXT,
      delivery_at INTEGER, delivery_status TEXT, delivery_attempts INTEGER NOT NULL DEFAULT 0
    )`);
    legacy
      .prepare(
        "INSERT INTO notifications (id, kind, perm_id, created_at, expires_at, data, resolved_at, resolution) VALUES (?, 'question', 'old', 1000, 2000, ?, 2000, 'expired')",
      )
      .run('permission:old', JSON.stringify({ ...question, id: 'permission:old', permId: 'old' }));
    legacy.close();
    const store = new NotificationStore(path);
    try {
      expect(store.needsAttentionCount(3000)).toBe(0);
      expect(store.get('permission:old')?.unanswered).toBeUndefined();
    } finally {
      store.close();
      rmSync(dir, { recursive: true });
    }
  });
});

describe('derived feed columns', () => {
  const query = (patch: Partial<InboxQuery>) =>
    InboxQuery.parse({ view: 'all', limit: 50, ...patch });
  const inbox = (agent: string, needsAttention: boolean) => ({
    agent,
    tags: [],
    category: 'alert' as const,
    severity: 'warning' as const,
    needsAttention,
    status: 'pending',
  });
  it('backfills existing records once and keeps every later write consistent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notification-derived-'));
    const path = join(dir, 'state.db');
    try {
      const old = new Database(path);
      old.exec(`CREATE TABLE notifications (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, perm_id TEXT, created_at INTEGER NOT NULL,
        expires_at INTEGER, data TEXT NOT NULL, read_at INTEGER, resolved_at INTEGER, resolution TEXT,
        delivery_at INTEGER, delivery_status TEXT, delivery_attempts INTEGER NOT NULL DEFAULT 0
      )`);
      const insert = old.prepare(
        'INSERT INTO notifications(id,kind,created_at,data) VALUES(?,?,?,?)',
      );
      const record = (id: string, inboxFilename: unknown, agent: string) =>
        JSON.stringify({
          id,
          kind: 'update',
          title: id,
          body: '',
          inboxFilename,
          inbox: inbox(agent, true),
          createdAt: 1,
        });
      insert.run('inbox:legacy.md', 'update', 1, record('inbox:legacy.md', 'legacy.md', 'legacy'));
      insert.run('malformed', 'update', 2, '{not json');
      insert.run('inbox:bad-name', 'update', 3, record('inbox:bad-name', 7, 'bad_name'));
      insert.run(
        'session:s1',
        'question',
        4,
        JSON.stringify({ id: 'session:s1', kind: 'question', title: 'Q', body: '', createdAt: 4 }),
      );
      old.close();
      const store = new NotificationStore(path);
      try {
        const needs = store.inboxFeed(query({ view: 'needs' }));
        // Malformed records and non-text source names stay hidden, as before.
        expect(needs.items.map((item) => item.id)).toEqual(['session:s1', 'inbox:legacy.md']);
        expect(needs.sources).toEqual(['legacy']);
        expect(needs.needsYou).toBe(2);
        // A later content update re-derives the columns through the trigger.
        store.syncInbox(
          {
            id: 'inbox:legacy.md',
            kind: 'update',
            title: 'Legacy',
            body: '',
            inboxFilename: 'legacy.md',
            inbox: inbox('renamed', false),
          },
          1,
        );
        const renamed = store.inboxFeed(query({ source: 'renamed' }));
        expect(renamed.items.map((item) => item.id)).toEqual(['inbox:legacy.md']);
        expect(renamed.needsYou).toBe(1);
        expect(renamed.sources).toEqual(['renamed']);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
