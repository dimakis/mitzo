import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MessageReactionsStore, ReactionError } from '../message-reactions-store.js';

const work = { label: 'work' as const, seatId: 'mitzo' };
const personal = { label: 'personal' as const, seatId: 'home' };
const trace = 'a'.repeat(32);
let directory: string;
let store: MessageReactionsStore;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'mitzo-reactions-'));
  store = new MessageReactionsStore(join(directory, 'reactions.db'));
  store.recordTurn({
    conversationId: 'c1',
    messageId: 'm1',
    traceId: trace,
    model: 'claude-opus-5-5',
    accountId: 'acct-1',
    agentProfile: 'cos@3',
    at: 10,
  });
});
afterEach(() => {
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

const react = (requestId: string, level: 2 | 1 | -1 | -2 | null, at: number, extra = {}) =>
  store.react({
    requestId,
    conversationId: 'c1',
    messageId: 'm1',
    operatorId: 'operator',
    level,
    context: work,
    at,
    ...extra,
  });

describe('MessageReactionsStore', () => {
  it('binds each reaction event to the message turn and keeps set, change and clear', () => {
    react('r1', 2, 100);
    react('r2', 1, 200, { tags: ['concise', 'insight'] });
    react('r3', null, 300);
    const { reactions } = store.window({ label: 'work', from: 0, to: 1000 });
    expect(reactions.map((r) => [r.action, r.level])).toEqual([
      ['set', 2],
      ['set', 1],
      ['clear', null],
    ]);
    expect(reactions[1]).toMatchObject({
      conversationId: 'c1',
      messageId: 'm1',
      seatId: 'mitzo',
      agentProfile: 'cos@3',
      model: 'claude-opus-5-5',
      accountId: 'acct-1',
      traceId: trace,
      label: 'work',
      tags: ['concise', 'insight'],
      why: null,
      messageAt: 10,
      createdAt: 200,
    });
    expect(store.current('c1', 'operator')).toEqual({});
  });

  it('keeps one active reaction per message per operator', () => {
    react('r1', -1, 100, { why: 'missed the point', tags: ['wrong'] });
    react('r2', -2, 200, { why: 'ignored the brief' });
    expect(store.current('c1', 'operator')).toEqual({
      m1: { level: -2, tags: [], why: 'ignored the brief', at: 200 },
    });
  });

  it('is append-only at the storage layer', () => {
    react('r1', 2, 100);
    expect(() => store.unsafeDatabaseForTest().exec('UPDATE reaction_events SET level=-2')).toThrow(
      /append-only/,
    );
    expect(() => store.unsafeDatabaseForTest().exec('DELETE FROM reaction_events')).toThrow(
      /append-only/,
    );
  });

  it('replays an exact retry and refuses a changed payload under the same request', () => {
    const first = react('r1', 2, 100);
    expect(react('r1', 2, 999)).toEqual(first);
    expect(() => react('r1', 1, 100)).toThrow(ReactionError);
    expect(store.window({ label: 'work', from: 0, to: 2000 }).reactions).toHaveLength(1);
  });

  it('validates levels, tags and the one-line why', () => {
    expect(() => react('r1', 3 as never, 1)).toThrow(/level/);
    expect(() => react('r2', 1, 1, { tags: ['flattering'] })).toThrow(/tag/);
    expect(() => react('r3', 1, 1, { why: 'positive why' })).toThrow(/why/);
    expect(() => react('r4', -1, 1, { why: 'two\nlines' })).toThrow(/why/);
    expect(() => react('r5', -1, 1, { why: 'x'.repeat(281) })).toThrow(/why/);
    expect(() => react('r6', null, 1, { tags: ['wrong'] })).toThrow(/clear/);
  });

  it('never returns personal reactions or views in a work-labelled read', () => {
    react('r1', 2, 100);
    store.react({
      requestId: 'p1',
      conversationId: 'c2',
      messageId: 'm9',
      operatorId: 'operator',
      level: -2,
      context: personal,
      at: 100,
    });
    store.recordViews({
      conversationId: 'c1',
      operatorId: 'operator',
      messageIds: ['m1'],
      context: work,
      at: 50,
    });
    store.recordViews({
      conversationId: 'c2',
      operatorId: 'operator',
      messageIds: ['m9'],
      context: personal,
      at: 50,
    });
    const workRead = store.window({ label: 'work', from: 0, to: 1000 });
    expect(workRead.reactions.map((r) => r.conversationId)).toEqual(['c1']);
    expect(workRead.views.map((v) => v.conversationId)).toEqual(['c1']);
    const personalRead = store.window({ label: 'personal', from: 0, to: 1000 });
    expect(personalRead.reactions.map((r) => r.conversationId)).toEqual(['c2']);
    expect(personalRead.views.map((v) => v.conversationId)).toEqual(['c2']);
  });

  it('records only the first view of each message, with its turn attribution', () => {
    expect(
      store.recordViews({
        conversationId: 'c1',
        operatorId: 'operator',
        messageIds: ['m1', 'm1', 'm2'],
        context: work,
        at: 50,
      }),
    ).toBe(2);
    expect(
      store.recordViews({
        conversationId: 'c1',
        operatorId: 'operator',
        messageIds: ['m1'],
        context: work,
        at: 90,
      }),
    ).toBe(0);
    const { views } = store.window({ label: 'work', from: 0, to: 1000 });
    expect(views).toEqual([
      expect.objectContaining({
        messageId: 'm1',
        firstViewedAt: 50,
        traceId: trace,
        model: 'claude-opus-5-5',
        seatId: 'mitzo',
      }),
      expect.objectContaining({ messageId: 'm2', firstViewedAt: 50, traceId: null, model: null }),
    ]);
  });

  it('keeps the first turn binding of a message', () => {
    store.recordTurn({
      conversationId: 'c1',
      messageId: 'm1',
      traceId: 'b'.repeat(32),
      model: 'other',
      accountId: null,
      agentProfile: null,
      at: 20,
    });
    react('r1', 1, 100);
    expect(store.window({ label: 'work', from: 0, to: 1000 }).reactions[0]).toMatchObject({
      traceId: trace,
      model: 'claude-opus-5-5',
    });
    expect(store.hasTurn('c1', 'm1')).toBe(true);
    expect(store.hasTurn('c1', 'nope')).toBe(false);
  });

  it('filters by the requested time window', () => {
    react('r1', 2, 100);
    react('r2', 1, 500);
    expect(
      store.window({ label: 'work', from: 200, to: 600 }).reactions.map((r) => r.requestId),
    ).toEqual(['r2']);
  });
});
