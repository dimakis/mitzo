import { describe, expect, it } from 'vitest';
import { cosLedgerPath, cosSeatChatPath, cosSeatReadFrom } from '../cos-seat';
import { seatSummaryFixture as summary } from '../../test-utils/cos-seat-fixtures';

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

  it('selects the oldest seat as the Chief of Staff seat', () => {
    const later = { ...summary, seat: { ...summary.seat, id: 'later', createdAt: 9 } };
    const read = cosSeatReadFrom(200, { seats: [later, summary] });
    expect(read.status === 'ready' && read.summary.seat.id).toBe('chief-of-staff');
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
