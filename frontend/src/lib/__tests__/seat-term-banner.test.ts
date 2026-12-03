import { describe, expect, it } from 'vitest';
import type { SeatRotation, SeatRotationStatus } from '@mitzo/protocol';
import { SETTLE_DISABLED_REASON, seatTermBannerModel } from '../seat-term-banner';

const role = {
  seat: 'cos',
  title: 'PR train',
  role: 'term' as const,
  term: 4,
  currentTerm: 4,
  currentChatId: 'fcc83bb0',
};
const status = (patch: Partial<SeatRotationStatus> = {}): SeatRotationStatus => ({
  seat: 'cos',
  term: 4,
  termChatId: 'fcc83bb0',
  context: 0.4,
  stuckSince: null,
  rotatesAt: null,
  waiting: null,
  rotation: null,
  settleAvailable: false,
  ...patch,
});
const rotation = (patch: Partial<SeatRotation> = {}): SeatRotation => ({
  id: 'r1',
  handoverId: 'h-1a2b3c4d',
  seat: 'cos',
  fromTerm: 4,
  fromChatId: 'fcc83bb0',
  trigger: 'context',
  reason: 'context 76% (rule: 75%)',
  state: 'launching',
  newChatId: null,
  attempts: 1,
  lastError: null,
  nextAttemptAt: null,
  createdAt: 0,
  updatedAt: 0,
  receipt: null,
  ...patch,
});

describe('seatTermBannerModel', () => {
  it('shows nothing for ordinary chats or a healthy term', () => {
    expect(seatTermBannerModel(null)).toBeNull();
    expect(seatTermBannerModel({ role: null, rotation: null })).toBeNull();
    expect(seatTermBannerModel({ role, rotation: status() })).toBeNull();
  });

  it('marks a former term read-only and links the current term', () => {
    expect(
      seatTermBannerModel({
        role: { ...role, role: 'former_term', term: 3, currentChatId: 'term 5' },
        rotation: null,
      }),
    ).toEqual({
      kind: 'former',
      tone: 'muted',
      title: 'Term 3 of PR train ended · read-only',
      detail: 'Messages to this chat go to Term 4.',
      href: '/chat/term%205',
    });
  });

  it('states when a stuck turn rotates, offers Start it now and keeps Settle disabled', () => {
    const stuckSince = Date.UTC(2026, 11, 3, 12, 0);
    const model = seatTermBannerModel(
      { role, rotation: status({ stuckSince, rotatesAt: stuckSince + 5 * 60_000 }) },
      stuckSince + 2 * 60_000,
    );
    expect(model).toMatchObject({
      kind: 'stuck',
      tone: 'danger',
      action: 'Start it now',
      settleDisabledReason: SETTLE_DISABLED_REASON,
    });
    expect(model && model.detail).toContain('Term 5 starts automatically at');
    expect(model && model.detail).toContain('(in 3 min)');
    expect(model && model.detail).toContain('The stuck turn is not retried.');
  });

  it('reports a failed rotation as retrying, never as done', () => {
    const model = seatTermBannerModel({
      role,
      rotation: status({
        rotation: rotation({
          lastError: { code: 'login_required', message: 'Sign in to Mitzo.', at: 1 },
          nextAttemptAt: Date.UTC(2026, 11, 3, 13),
        }),
      }),
    });
    expect(model).toMatchObject({
      kind: 'failed',
      title: 'New term failed · retrying',
      action: 'Retry now',
    });
    expect(model && model.detail).toContain(
      'This chat stays the seat holder until a receipt exists',
    );
  });

  it('shows a rotation in progress, and nothing once it completed', () => {
    expect(seatTermBannerModel({ role, rotation: status({ rotation: rotation() }) })).toMatchObject(
      {
        kind: 'rotating',
        title: 'Starting Term 5',
        detail: 'Handover h-1a2b3c4d · context 76% (rule: 75%)',
      },
    );
    expect(
      seatTermBannerModel({
        role,
        rotation: status({ rotation: rotation({ state: 'completed' }) }),
      }),
    ).toBeNull();
  });
});
