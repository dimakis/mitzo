import { describe, expect, it } from 'vitest';
import {
  SEAT_WORKER_MIN_GENERATION_MS,
  SEAT_WORKER_RECENT_TURN_MS,
  SEAT_WORKER_ROTATION_HOLD_MS,
  SEAT_STUCK_ROTATION_MS,
} from '@mitzo/protocol';
import { rotationDue, workerCompactionLimit, type SeatTermObservation } from '../seat-rotation.js';
import {
  buildWorkerFlushPrompt,
  workerEligibility,
  workerHoldDeferral,
} from '../worker-rotation.js';

// Worker rotation S3a (docs/features/worker-rotation.md): the pure rules.
const MIN = 60_000;
const start = 1_000_000;
const idle: SeatTermObservation = { context: 0.2, compacted: false, busy: false, stuckSince: null };
const due = (
  offset: number,
  o: Partial<SeatTermObservation>,
  opts: {
    landing?: boolean;
    contextPercent?: number;
    mode?: 'auto' | 'manual';
    compactions?: number;
  } = {},
) =>
  rotationDue({
    observation: { ...idle, ...o },
    termStartedAt: start,
    now: start + offset,
    policy: { mode: opts.mode ?? 'auto', contextPercent: opts.contextPercent ?? 65 },
    worker: { landing: opts.landing ?? false, compactionLimit: opts.compactions ?? 10 },
  });

describe('rotationDue for a worker', () => {
  it('fires at the seat threshold at an idle boundary once the generation has run 30 min', () => {
    expect(due(40 * MIN, { context: 0.64 }).trigger).toBeNull();
    expect(due(40 * MIN, { context: 0.65 })).toMatchObject({ trigger: 'context', waiting: null });
    expect(due(10 * MIN, { context: 0.7 })).toMatchObject({
      trigger: null,
      waiting: 'min_term',
      rotatesAt: start + SEAT_WORKER_MIN_GENERATION_MS,
    });
  });
  it('honours operator thresholds of 60, 70, 85 and 88', () => {
    expect(due(40 * MIN, { context: 0.6 }, { contextPercent: 60 }).trigger).toBe('context');
    expect(due(40 * MIN, { context: 0.69 }, { contextPercent: 70 }).trigger).toBeNull();
    expect(due(40 * MIN, { context: 0.7 }, { contextPercent: 70 }).trigger).toBe('context');
    expect(due(40 * MIN, { context: 0.84 }, { contextPercent: 85 }).trigger).toBeNull();
    expect(due(40 * MIN, { context: 0.85 }, { contextPercent: 85 }).trigger).toBe('context');
    expect(due(40 * MIN, { context: 0.87 }, { contextPercent: 88 }).trigger).toBeNull();
    expect(due(40 * MIN, { context: 0.88 }, { contextPercent: 88 }).trigger).toBe('context');
  });
  it('never starts while a command may still start a turn', () => {
    expect(due(40 * MIN, { context: 0.9, commandPending: true })).toMatchObject({
      trigger: null,
      waiting: 'busy',
    });
  });
  it('never starts mid-turn', () => {
    expect(due(40 * MIN, { context: 0.9, busy: true })).toMatchObject({
      trigger: null,
      waiting: 'busy',
    });
  });
  it('rotates once this generation reaches the seat compaction limit, at an idle boundary', () => {
    // Open models compact while the meter reads 56-82% (Telos S9): the count
    // rotates them although the context trigger never fires.
    expect(due(40 * MIN, { context: 0.6, compacted: true, compactions: 9 }).trigger).toBeNull();
    expect(due(40 * MIN, { context: 0.6, compacted: true, compactions: 10 })).toMatchObject({
      trigger: 'compaction',
      reason: '10 compactions in this generation (rule: 10)',
      waiting: null,
    });
    expect(
      due(40 * MIN, { context: 0.3, compacted: true, compactions: 3 }, { compactions: 3 }).trigger,
    ).toBe('compaction');
    // A limit of 1 is the original rule: the first compaction rotates.
    expect(
      due(40 * MIN, { context: 0.3, compacted: true, compactions: 1 }, { compactions: 1 }).trigger,
    ).toBe('compaction');
    expect(due(40 * MIN, { compacted: true, compactions: 12, busy: true })).toMatchObject({
      trigger: null,
      waiting: 'busy',
    });
    // Compactions not reported (Codex): only the context trigger applies.
    expect(due(40 * MIN, { context: 0.3, compacted: true, compactions: null }).trigger).toBeNull();
    // The minimum generation age still applies, so a fresh successor cannot flap.
    expect(due(10 * MIN, { context: 0.3, compacted: true, compactions: 10 })).toMatchObject({
      trigger: null,
      waiting: 'min_term',
    });
  });
  it('rotates a Claude worker after one compaction and an open model at the seat limit', () => {
    const seat = { workerRotation: { mode: 'auto' as const, contextPercent: 65, compactions: 10 } };
    expect(workerCompactionLimit(seat, { claude: true })).toBe(1);
    expect(workerCompactionLimit(seat, { claude: false })).toBe(10);
    expect(workerCompactionLimit(seat, null)).toBe(10);
    expect(
      due(40 * MIN, { context: 0.1, compacted: true, compactions: 1 }, { compactions: 1 }),
    ).toMatchObject({
      trigger: 'compaction',
      reason: '1 compaction in this generation (rule: 1)',
    });
  });
  it('a manual policy makes a compaction-limit rotation due for the operator', () => {
    expect(
      due(40 * MIN, { context: 0.3, compacted: true, compactions: 10 }, { mode: 'manual' }),
    ).toMatchObject({ trigger: null, waiting: 'manual' });
  });
  it('holds a called landing for the context trigger, up to the guard max(threshold, 85%)', () => {
    expect(due(40 * MIN, { context: 0.7 }, { landing: true })).toMatchObject({
      trigger: null,
      waiting: 'landing',
    });
    expect(due(40 * MIN, { context: 0.85 }, { landing: true }).trigger).toBe('context');
    // Compaction already loses landing detail: it rotates anyway.
    expect(
      due(40 * MIN, { context: 0.3, compacted: true, compactions: 10 }, { landing: true }).trigger,
    ).toBe('compaction');
    // At 88 the guard is the threshold itself: the landing hold has no effect.
    expect(due(40 * MIN, { context: 0.88 }, { landing: true, contextPercent: 88 }).trigger).toBe(
      'context',
    );
  });
  it('from the guard, the minimum generation age no longer holds it back', () => {
    expect(due(5 * MIN, { context: 0.86 }).trigger).toBe('context');
  });
  it('never rotates a stuck worker (decision 7): it is shown as stuck instead', () => {
    const stuck = { stuckSince: start, context: 0.9 };
    expect(due(40 * MIN + SEAT_STUCK_ROTATION_MS, stuck)).toMatchObject({
      trigger: null,
      waiting: 'stuck',
      rotatesAt: null,
    });
    expect(due(40 * MIN, stuck, { mode: 'manual' })).toMatchObject({
      trigger: null,
      waiting: 'stuck',
    });
  });
  it('a manual worker policy makes the rotation due for the operator to start', () => {
    expect(due(40 * MIN, { context: 0.7 }, { mode: 'manual' })).toMatchObject({
      trigger: null,
      waiting: 'manual',
    });
  });
  it('leaves term rotation unchanged when no worker options are given', () => {
    const term = rotationDue({
      observation: { ...idle, context: 0.7 },
      termStartedAt: start,
      now: start + 40 * MIN,
    });
    expect(term).toMatchObject({ trigger: null, waiting: 'min_term' });
  });
});

describe('workerEligibility', () => {
  const now = start + 48 * 60 * MIN;
  const base = {
    chatExists: true,
    termAnywhere: false,
    retired: false,
    prWatch: 0,
    liveTimers: 0,
    ownedMergeQueueRows: 0,
    lastTurnAt: null as number | null,
    now,
  };
  it('needs something to continue: a Watch, a timer, an owned merge-queue row or a recent turn', () => {
    expect(workerEligibility(base)).toEqual({ eligible: false, reason: 'nothing_pending' });
    expect(workerEligibility({ ...base, prWatch: 1 }).eligible).toBe(true);
    expect(workerEligibility({ ...base, liveTimers: 1 }).eligible).toBe(true);
    expect(workerEligibility({ ...base, ownedMergeQueueRows: 1 }).eligible).toBe(true);
    expect(
      workerEligibility({ ...base, lastTurnAt: now - SEAT_WORKER_RECENT_TURN_MS }).eligible,
    ).toBe(true);
    expect(
      workerEligibility({ ...base, lastTurnAt: now - SEAT_WORKER_RECENT_TURN_MS - 1 }).eligible,
    ).toBe(false);
  });
  it('never rotates a missing chat, a term, or a retired worker', () => {
    const busy = { ...base, prWatch: 2 };
    expect(workerEligibility({ ...busy, chatExists: false })).toEqual({
      eligible: false,
      reason: 'chat_missing',
    });
    expect(workerEligibility({ ...busy, termAnywhere: true })).toEqual({
      eligible: false,
      reason: 'term',
    });
    expect(workerEligibility({ ...busy, retired: true })).toEqual({
      eligible: false,
      reason: 'retired',
    });
  });
});

describe('buildWorkerFlushPrompt', () => {
  const prompt = buildWorkerFlushPrompt({
    seatTitle: 'Mitzo',
    role: 'Land #1518',
    handoverId: 'h-1234abcd',
    reason: 'context 70% (rule: 65%)',
    landing: { pr: 'dimakis/mitzo#1518', calledAt: '2026-12-10T10:00:00Z' },
  });
  it('asks for the row and the pushes, and names the handover branch', () => {
    expect(prompt).toContain('Mitzo is rotating you');
    expect(prompt).toContain('context 70% (rule: 65%)');
    expect(prompt).toContain('handover/h-1234abcd/<branch>');
    for (const field of ['lastReport', 'nextStep', 'prs', 'branches', 'landing', 'openFindings'])
      expect(prompt).toContain(field);
    expect(prompt).toMatch(/End the turn/);
  });
  it('never sends local work to a PR branch, never force-pushes, and starts no landing step', () => {
    expect(prompt).toMatch(/Never push to a PR branch/);
    expect(prompt).toMatch(/never force/i);
    expect(prompt).toMatch(/Start no new work/);
    expect(prompt).toMatch(/no update-branch, rerun or merge/);
    // The recorded landing is carried as data, so the successor does not repeat it.
    expect(prompt).toContain('dimakis/mitzo#1518');
  });
});

describe('workerHoldDeferral', () => {
  const heldSince = start;
  const at = (offset: number, input: Parameters<typeof workerHoldDeferral>[0]['launch']) =>
    workerHoldDeferral({ heldSince, now: heldSince + offset, launch: input });
  it('keeps the hold before 30 min whatever the launch state', () => {
    expect(at(SEAT_WORKER_ROTATION_HOLD_MS - 1, { started: false })).toBe('hold');
  });
  it('defers after 30 min only on proof nothing was admitted', () => {
    expect(at(SEAT_WORKER_ROTATION_HOLD_MS, { started: false })).toBe('defer');
    expect(at(SEAT_WORKER_ROTATION_HOLD_MS, { started: true, inspection: 'resumable' })).toBe(
      'defer',
    );
  });
  it('never defers a launch that may still commit: in_flight, blocked, or any admitted state', () => {
    for (const inspection of [
      'in_flight',
      'blocked',
      'accepted',
      'admitted',
      'admission_failed',
    ] as const)
      expect(at(10 * SEAT_WORKER_ROTATION_HOLD_MS, { started: true, inspection })).toBe('hold');
    expect(at(10 * SEAT_WORKER_ROTATION_HOLD_MS, { started: true })).toBe('hold');
  });
});
