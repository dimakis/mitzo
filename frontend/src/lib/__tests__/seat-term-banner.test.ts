import { describe, expect, it } from 'vitest';
import type { SeatRotation, SeatRotationStatus } from '@mitzo/protocol';
import { SETTLE_DISABLED_REASON, seatTermBannerModel } from '../seat-term-banner';

const status = (patch: Partial<SeatRotationStatus> = {}): SeatRotationStatus => ({
  seat: 'mitzo',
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
  seat: 'mitzo',
  subject: 'term',
  subjectChatId: null,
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
  it('shows nothing without rotation state or for a healthy term', () => {
    expect(seatTermBannerModel(null)).toBeNull();
    expect(seatTermBannerModel({ rotation: null })).toBeNull();
    expect(seatTermBannerModel({ rotation: status() })).toBeNull();
  });

  it('states when a stuck turn rotates, offers Start it now and keeps Settle disabled', () => {
    const stuckSince = Date.UTC(2026, 11, 3, 12, 0);
    const model = seatTermBannerModel(
      { rotation: status({ stuckSince, rotatesAt: stuckSince + 5 * 60_000 }) },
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

  it('reports a failed rotation as retrying, never as done, with who holds the seat', () => {
    const failed = (state: SeatRotation['state']) =>
      seatTermBannerModel({
        rotation: status({
          rotation: rotation({
            state,
            lastError: { code: 'login_required', message: 'Sign in to Mitzo.', at: 1 },
            nextAttemptAt: Date.UTC(2026, 11, 3, 13),
          }),
        }),
      });
    expect(failed('launching')).toMatchObject({
      kind: 'failed',
      title: 'New term failed · retrying',
      action: 'Retry now',
    });
    expect(failed('launching')?.detail).toContain(
      'This chat stays the seat holder until a receipt exists',
    );
    expect(failed('term_committed')?.detail).toContain('Term 5 already holds the seat');
  });

  it('shows a rotation in progress (including a starting chat), and nothing once completed', () => {
    expect(seatTermBannerModel({ rotation: status({ rotation: rotation() }) })).toMatchObject({
      kind: 'rotating',
      title: 'Starting Term 5',
      detail: 'Handover h-1a2b3c4d · context 76% (rule: 75%)',
    });
    expect(
      seatTermBannerModel({
        rotation: status({
          rotation: rotation({
            lastError: { code: 'launch_in_flight', message: 'Still starting.', at: 1 },
          }),
        }),
      })?.kind,
    ).toBe('rotating');
    expect(
      seatTermBannerModel({ rotation: status({ rotation: rotation({ state: 'completed' }) }) }),
    ).toBeNull();
  });

  it('shows a manual seat’s rotation as due, never as automatic', () => {
    expect(
      seatTermBannerModel({ rotation: status({ waiting: 'manual', context: 0.8 }) }),
    ).toMatchObject({
      kind: 'due',
      tone: 'warning',
      title: 'New term due',
      action: 'Start Term 5',
    });
    // Even if a rotation time were reported, a manual seat never shows one.
    const stuck = seatTermBannerModel({
      rotation: status({ waiting: 'manual', stuckSince: 1, rotatesAt: 5 * 60_000 + 1 }),
    });
    expect(stuck).toMatchObject({
      kind: 'due',
      tone: 'danger',
      settleDisabledReason: SETTLE_DISABLED_REASON,
    });
    expect(stuck && stuck.detail).not.toMatch(/automatically/);
  });
});
