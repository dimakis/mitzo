import { describe, expect, it } from 'vitest';
import {
  authorLabel,
  cosLedgerPath,
  cosSeatChatPath,
  nextSeatTerm,
  cosSeatReadFrom,
  isSeatLedgerName,
  seatErrorMessage,
} from '../cos-seat';
import {
  personalSeatFixture,
  seatSummaryFixture as summary,
  workSeatFixture,
} from '../../test-utils/cos-seat-fixtures';

describe('cosSeatReadFrom', () => {
  it('reports a missing or failing seat store as unavailable, never as no seat', () => {
    expect(cosSeatReadFrom(404, undefined)).toEqual({
      status: 'unavailable',
      reason: 'store_missing',
    });
    expect(cosSeatReadFrom(503, { code: 'seat_store_unavailable' })).toEqual({
      status: 'unavailable',
      reason: 'store_error',
    });
  });

  it('distinguishes an empty store from a malformed reply', () => {
    expect(cosSeatReadFrom(200, { seats: [] })).toEqual({ status: 'not_set_up' });
    expect(cosSeatReadFrom(200, {})).toEqual({ status: 'unavailable', reason: 'invalid_response' });
    for (const broken of [
      { ...summary, counts: { ...summary.counts, mergeQueue: -1 } },
      { ...summary, counts: { ...summary.counts, openIncidents: undefined } },
      { ...summary, seat: { ...summary.seat, currentTerm: { term: 3 } } },
    ])
      expect(cosSeatReadFrom(200, { seats: [broken] })).toEqual({
        status: 'unavailable',
        reason: 'invalid_response',
      });
  });

  it('keeps every seat in the store’s order (Mitzo, Work CoS, Personal CoS)', () => {
    const read = cosSeatReadFrom(200, {
      seats: [summary, workSeatFixture, personalSeatFixture],
    });
    expect(read.status === 'ready' && read.summaries.map((entry) => entry.seat.id)).toEqual([
      'mitzo',
      'work-cos',
      'personal-cos',
    ]);
  });

  it('accepts a seat without a snapshot item and names ledger params strictly', () => {
    expect(cosSeatReadFrom(200, { seats: [workSeatFixture] }).status).toBe('ready');
    expect(isSeatLedgerName('merge_queue')).toBe(true);
    expect(isSeatLedgerName('health')).toBe(false);
  });

  it('explains seat refusals and labels authors', () => {
    // The class rule runs both ways: the server's message names the direction.
    expect(
      seatErrorMessage(
        {
          code: 'seat_label_conflict',
          message: 'A chat that has been part of a personal seat cannot join a work seat',
        },
        409,
      ),
    ).toBe('A chat that has been part of a personal seat cannot join a work seat.');
    expect(
      seatErrorMessage(
        {
          code: 'seat_label_conflict',
          message: 'A chat that has seen work data cannot join a personal seat',
        },
        409,
      ),
    ).toBe('A chat that has seen work data cannot join a personal seat.');
    expect(seatErrorMessage({ code: 'seat_label_conflict' }, 409)).toMatch(/other class/);
    expect(seatErrorMessage({ code: 'other', message: 'Specific' }, 409)).toBe('Specific');
    expect(seatErrorMessage(undefined, 502)).toMatch(/Nothing was confirmed/);
    const titles = new Map([['abc', 'Frank']]);
    expect(authorLabel('abc', titles)).toBe('Frank');
    expect(authorLabel('operator', titles)).toBe('you (Mitzo)');
    expect(authorLabel('0123456789abcdef', titles)).toBe('chat 01234567');
    expect(authorLabel(null, titles)).toBe('nobody yet');
  });

  it('opens the term chat and a named ledger with an encoded chat id', () => {
    expect(cosSeatChatPath(summary)).toBe('/chat/chat%2F16a7bade');
    expect(cosLedgerPath(summary, 'incidents')).toBe('/chat/chat%2F16a7bade?ledgers=incidents');
    expect(cosLedgerPath(summary)).toBe('/chat/chat%2F16a7bade?ledgers=needs_you');
    const vacant = { ...summary, seat: { ...summary.seat, currentTerm: null } };
    expect(cosSeatChatPath(vacant)).toBeNull();
    expect(cosLedgerPath(vacant, 'merge_queue')).toBeNull();
  });
});

describe('nextSeatTerm', () => {
  it('continues after the last term ever held, including a restored seat with none current', () => {
    expect(nextSeatTerm(summary)).toBe(4);
    const restored = {
      ...summary,
      seat: { ...summary.seat, currentTerm: null },
      formerTerms: [
        { chatId: 'a', term: 1 },
        { chatId: 'b', term: 2 },
      ],
    };
    expect(nextSeatTerm(restored)).toBe(3);
    expect(nextSeatTerm({ ...restored, formerTerms: [] })).toBe(1);
  });
});
