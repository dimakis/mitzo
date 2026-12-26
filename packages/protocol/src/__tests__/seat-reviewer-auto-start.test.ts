import { describe, expect, it } from 'vitest';
import { SeatUpdateInput } from '../index.js';

/** Bounds the seat editor's Reviewer auto-start section relies on
 * (docs/features/cos-seat.md, "Read-only reviewer auto-start"). */
const policy = {
  account: {
    accountId: 'codex-main',
    provider: 'openai-codex' as const,
    profileRevision: '1',
    model: 'gpt-review',
  },
  maxConcurrent: 2,
  idleMinutes: 20,
  cardLapseMinutes: 45,
};

describe('Seat reviewer auto-start policy bounds', () => {
  it('accepts the policy and fills the documented defaults when omitted', () => {
    const parsed = SeatUpdateInput.parse({
      reviewerAutoStart: {
        account: policy.account,
      },
    }).reviewerAutoStart;
    expect(parsed).toEqual({
      account: policy.account,
      maxConcurrent: 3,
      idleMinutes: 30,
      cardLapseMinutes: 30,
    });
  });

  it('accepts null (off) and round-trips a fully specified policy', () => {
    expect(SeatUpdateInput.parse({ reviewerAutoStart: null }).reviewerAutoStart).toBeNull();
    expect(SeatUpdateInput.parse({ reviewerAutoStart: policy }).reviewerAutoStart).toEqual(policy);
  });

  it('refuses counts and minutes outside the bounds', () => {
    for (const patch of [
      { maxConcurrent: 0 },
      { maxConcurrent: 4 },
      { idleMinutes: 4 },
      { idleMinutes: 241 },
      { cardLapseMinutes: 4 },
      { cardLapseMinutes: 24 * 60 + 1 },
    ])
      expect(
        SeatUpdateInput.safeParse({ reviewerAutoStart: { ...policy, ...patch } }).success,
      ).toBe(false);
  });

  it('refuses blank or spaced account fields and extra keys', () => {
    for (const account of [
      { ...policy.account, accountId: '' },
      { ...policy.account, accountId: 'two words' },
      { ...policy.account, model: ' ' },
      { ...policy.account, profileRevision: '' },
    ])
      expect(SeatUpdateInput.safeParse({ reviewerAutoStart: { ...policy, account } }).success).toBe(
        false,
      );
    expect(SeatUpdateInput.safeParse({ reviewerAutoStart: { ...policy, extra: 1 } }).success).toBe(
      false,
    );
  });
});
