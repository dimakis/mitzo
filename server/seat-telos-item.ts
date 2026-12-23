import { createHash } from 'node:crypto';
import type { SeatClass, SeatRecord, SeatSnapshotItem } from '@mitzo/protocol';
import type { TelosCreateFeatureInput } from '@mitzo/protocol';
import { SeatError, type SeatStore } from './seat-store.js';
import { TelosItemStore } from './telos-item-store.js';
import { createLogger } from './logger.js';

const log = createLogger('seat-telos-item');

/**
 * Each seat's own Telos item (Dimitri, 7 Dec 2026: binding a term must never
 * wait on a hand-linked Telos item). The item is created the first time a
 * handover snapshot or a compaction archive needs it, filed under the Telos
 * profile of the seat's class, and recorded on the seat. Creation is
 * idempotent: the request identity derives from the seat, and a committed
 * creation receipt is reused before anything new is written.
 */
export interface SeatTelosItems {
  /** Create, or return the already created, item for this request. Throws when Telos is unavailable. */
  provision(input: {
    sessionId: string;
    requestId: string;
    profile: string;
    feature: TelosCreateFeatureInput;
  }): string;
  /** The item's Telos profile, or null when it doesn't exist. */
  profile(itemId: string): string | null;
  /** The item as Seat info links it; null when it doesn't exist. */
  describe(itemId: string): SeatSnapshotItem | null;
  /** Open items the seat's label policy allows, matching `query`. */
  search(query: string, seatClass: SeatClass): SeatSnapshotItem[];
}

export class SeatTelosItemError extends Error {
  readonly code = 'telos_item_unavailable';
  constructor(
    readonly seat: string,
    cause: unknown,
  ) {
    super('The seat’s Telos item could not be created');
    this.name = 'SeatTelosItemError';
    Object.defineProperty(this, 'cause', { value: cause });
  }
  toJSON() {
    return { status: 'failed', code: this.code, seat: this.seat, message: this.message };
  }
}

/** The Telos profile a seat class files its items under. */
export function seatTelosProfile(seatClass: SeatClass): 'work' | 'personal' {
  if (seatClass === 'work') return 'work';
  if (seatClass === 'personal') return 'personal';
  // Confidential data has no grant record yet: nothing is filed for it.
  throw new SeatError('ledger_label_forbidden', 'This seat class has no Telos profile', {
    seatClass,
  });
}

/** May a seat of this class keep its history in an item of this Telos profile? */
export function seatMayUseProfile(seatClass: SeatClass, profile: string): boolean {
  // Personal history only in personal items; work history never in them.
  return seatClass === 'personal' ? profile === 'personal' : profile !== 'personal';
}

/** seatMayUseProfile as a store filter, so search applies it before its row limit. */
export function seatProfileFilter(seatClass: SeatClass): {
  profile?: string;
  excludeProfile?: string;
} {
  return seatClass === 'personal' ? { profile: 'personal' } : { excludeProfile: 'personal' };
}

export const SEAT_TELOS_SESSION_PREFIX = 'seat:';

/**
 * The stable creation request for a seat. A recreated seat id, or a seat whose
 * class changed before it had history, gets a new one (and so a new item filed
 * under its class).
 */
export function seatTelosRequestId(seat: Pick<SeatRecord, 'id' | 'createdAt' | 'seatClass'>) {
  const hex = createHash('sha256')
    .update(`seat-telos-item:${seat.id}:${seat.createdAt}:${seat.seatClass}`)
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function featureFor(seat: SeatRecord): TelosCreateFeatureInput {
  return {
    requestId: seatTelosRequestId(seat),
    summary: `CoS seat: ${seat.title} — term history`.slice(0, 240),
    intent: `Keep the handover snapshots and compacted ledger history of the Chief of Staff seat "${seat.title}" (seat id ${seat.id}). Mitzo adds a revision at each term handover and archives old ledger writes here before removing them from the seat store.`,
    rationale:
      'Created by Mitzo the first time the seat needed it, so starting a new term never waits on a hand-linked Telos item (Dimitri, 7 Dec 2026). Change it in Seat info.',
    acceptanceCriteria: [
      `Each term handover adds a retained revision of cos-seat-${seat.id}-ledgers.md.`,
      `Compacted ledger writes are archived as cos-seat-${seat.id}-ledger-history.jsonl before the seat store drops them.`,
    ],
    note: `Provisioned by Mitzo for seat ${seat.id}.`,
  };
}

/**
 * The seat's Telos item, creating it on first need. A seat that already has
 * one (set by the operator or provisioned earlier) keeps it. Throws
 * SeatTelosItemError when Telos can't create it; nothing on the seat changes.
 * `quiet` (a retry the caller reports itself) logs the failure at debug.
 */
export function ensureSeatTelosItem(
  seats: SeatStore,
  seatId: string,
  items: SeatTelosItems,
  options: { quiet?: boolean } = {},
) {
  const seat = seats.seat(seatId);
  if (seat.telosItemId) return seat.telosItemId;
  const profile = seatTelosProfile(seat.seatClass);
  const feature = featureFor(seat);
  let itemId: string;
  try {
    itemId = items.provision({
      sessionId: `${SEAT_TELOS_SESSION_PREFIX}${seat.id}`,
      requestId: feature.requestId,
      profile,
      feature,
    });
  } catch (cause) {
    log[options.quiet ? 'debug' : 'error']('Seat Telos item not created', {
      err: cause,
      stage: 'seat_telos_item',
      code: 'telos_item_unavailable',
      seatId,
      requestId: feature.requestId,
    });
    throw new SeatTelosItemError(seatId, cause);
  }
  // Compare-and-set: a concurrent choice (or provisioning) is kept.
  const stored = seats.claimSnapshotItem(seatId, itemId);
  if (stored === itemId)
    log.info('Seat Telos item provisioned', {
      stage: 'seat_telos_item',
      code: 'seat_telos_item_provisioned',
      seatId,
      itemId,
      profile,
    });
  return stored;
}

/** The host binding: the canonical Telos database at `path`. */
export function telosSeatItems(path: () => string): SeatTelosItems {
  const open = (readOnly: boolean) => new TelosItemStore(path(), readOnly ? { readOnly } : {});
  return {
    provision({ sessionId, requestId, profile, feature }) {
      const items = open(false);
      try {
        // Reuse a committed creation (the seat save may have been lost after it).
        const existing = items.createdItemId(sessionId, requestId);
        if (existing) return existing;
        // Mitzo's own seat bookkeeping: the operator's seat is the authority.
        return items.createFeatureGuarded(feature, sessionId, () => undefined, { profile }).item.id;
      } finally {
        items.close();
      }
    },
    profile(itemId) {
      const items = open(true);
      try {
        return items.itemProfile(itemId);
      } finally {
        items.close();
      }
    },
    describe(itemId) {
      const items = open(true);
      try {
        const item = items.read(itemId);
        return { id: item.id, summary: item.summary, status: item.status };
      } catch (error) {
        if (error instanceof Error && error.message === 'Telos item not found') return null;
        throw error;
      } finally {
        items.close();
      }
    },
    search(query, seatClass) {
      const items = open(true);
      try {
        return items
          .searchOpen(query, seatProfileFilter(seatClass))
          .map((row) => ({ id: row.id, summary: row.summary, status: row.status }));
      } finally {
        items.close();
      }
    },
  };
}
