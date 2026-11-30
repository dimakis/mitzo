import { STORED_SEAT_LEDGERS, type NeedsYouView, type SeatSnapshotReceipt } from '@mitzo/protocol';
import type { LedgerRevisions, SeatStore } from './seat-store.js';
import { createLogger } from './logger.js';

const log = createLogger('seat-snapshot');

/** Narrow Telos artifact writer; the host binds it to TelosArtifactStore.save. */
export type SeatSnapshotSink = (input: {
  itemId: string;
  filename: string;
  title: string;
  bytes: Buffer;
  sessionId: string;
  requestId: string;
}) => { id: string; revision: number; sha256: string };

export class SeatSnapshotError extends Error {
  readonly code = 'seat_snapshot_failed';
  constructor(
    readonly seat: string,
    readonly stage: 'render' | 'save',
    cause: unknown,
  ) {
    super('The ledger snapshot was not saved to Telos');
    this.name = 'SeatSnapshotError';
    Object.defineProperty(this, 'cause', { value: cause });
  }
  toJSON() {
    return {
      status: 'failed',
      code: this.code,
      seat: this.seat,
      stage: this.stage,
      message: this.message,
    };
  }
}

export function seatSnapshotFilename(seatId: string) {
  return `cos-seat-${seatId}-ledgers.md`;
}

/** Human-readable record with the complete structured state embedded as JSON. */
export function renderSeatSnapshot(input: {
  seats: SeatStore;
  seatId: string;
  needsYou?: NeedsYouView;
  reason: string;
  at: number;
}): { markdown: string; ledgerRevisions: LedgerRevisions } {
  const seat = input.seats.seat(input.seatId);
  const ledgerRevisions = input.seats.ledgerRevisions(seat.id);
  const ledgers = Object.fromEntries(
    STORED_SEAT_LEDGERS.map((name) => [name, input.seats.ledger(seat.id, name)]),
  );
  const lines = [
    `# ${seat.title}: ledger snapshot`,
    '',
    `- Seat: \`${seat.id}\``,
    `- Term: ${seat.currentTerm ? `${seat.currentTerm.term} (chat ${seat.currentTerm.chatId})` : 'none'}`,
    `- Taken: ${new Date(input.at).toISOString()}`,
    `- Reason: ${input.reason}`,
    `- Ledger revisions: ${STORED_SEAT_LEDGERS.map((name) => `${name} r${ledgerRevisions[name]}`).join(', ')}`,
    '',
  ];
  if (input.needsYou) {
    lines.push(`## Needs you (derived from Inbox, ${input.needsYou.count} pending)`, '');
    for (const item of input.needsYou.items)
      lines.push(
        `- ${item.kind}: ${item.title}${item.chat ? ` (chat ${item.chat.title ?? item.chat.id})` : ''}`,
      );
    lines.push('');
  }
  for (const name of STORED_SEAT_LEDGERS) {
    const view = ledgers[name];
    lines.push(
      `## ${name} (r${view.revision}, ${view.entries.length} open)`,
      '',
      ...(view.entries.length
        ? view.entries.map((entry) => `- \`${entry.key}\` r${entry.revision} by ${entry.updatedBy}`)
        : ['- (empty)']),
      '',
    );
  }
  const state = {
    seat: { id: seat.id, title: seat.title, telosItemId: seat.telosItemId },
    term: seat.currentTerm,
    takenAt: input.at,
    reason: input.reason,
    ledgerRevisions,
    ledgers,
    needsYou: input.needsYou ?? null,
  };
  lines.push('## Structured state', '', '```json', JSON.stringify(state, null, 2), '```', '');
  return { markdown: lines.join('\n'), ledgerRevisions };
}

/**
 * Save all ledgers as one Telos artifact revision on the seat's item. Each
 * handover adds a retained revision to the same file. Failure is logged with
 * a stable code and rethrown; callers must not treat it as saved.
 */
export function snapshotSeat(input: {
  seats: SeatStore;
  seatId: string;
  sink: SeatSnapshotSink;
  sessionId: string;
  requestId: string;
  reason: string;
  needsYou?: NeedsYouView;
  now?: number;
}): SeatSnapshotReceipt & { ledgerRevisions: LedgerRevisions } {
  const at = input.now ?? Date.now();
  let rendered: ReturnType<typeof renderSeatSnapshot>;
  let itemId: string;
  try {
    itemId = input.seats.seat(input.seatId).telosItemId;
    rendered = renderSeatSnapshot({ ...input, at });
  } catch (cause) {
    log.error('Seat snapshot render failed', {
      err: cause,
      stage: 'seat_snapshot_render',
      code: 'seat_snapshot_failed',
      seatId: input.seatId,
      requestId: input.requestId,
    });
    throw new SeatSnapshotError(input.seatId, 'render', cause);
  }
  try {
    const saved = input.sink({
      itemId,
      filename: seatSnapshotFilename(input.seatId),
      title: `CoS seat ${input.seatId} ledger snapshot`,
      bytes: Buffer.from(rendered.markdown, 'utf8'),
      sessionId: input.sessionId,
      requestId: input.requestId,
    });
    return {
      artifactId: saved.id,
      revision: saved.revision,
      sha256: saved.sha256,
      itemId,
      savedAt: at,
      ledgerRevisions: rendered.ledgerRevisions,
    };
  } catch (cause) {
    log.error('Seat snapshot save failed', {
      err: cause,
      stage: 'seat_snapshot_save',
      code: 'seat_snapshot_failed',
      seatId: input.seatId,
      itemId,
      requestId: input.requestId,
    });
    throw new SeatSnapshotError(input.seatId, 'save', cause);
  }
}

/**
 * Handover primitive for term rotation: snapshot first; the old term stays the
 * holder unless the snapshot is saved and the term commit succeeds against the
 * same ledger revisions.
 */
export function handoverSeat(input: {
  seats: SeatStore;
  seatId: string;
  sink: SeatSnapshotSink;
  newChatId: string;
  expectedTerm: number;
  reason: string;
  requestId: string;
  needsYou?: NeedsYouView;
  now?: number;
}) {
  const seat = input.seats.seat(input.seatId);
  const snapshot = snapshotSeat({
    ...input,
    sessionId: seat.currentTerm?.chatId ?? input.newChatId,
  });
  const { ledgerRevisions, ...receipt } = snapshot;
  const term = input.seats.startTerm({
    seatId: input.seatId,
    chatId: input.newChatId,
    reason: input.reason,
    expectedTerm: input.expectedTerm,
    expectedRevisions: ledgerRevisions,
    snapshot: receipt,
  });
  return { term, snapshot: receipt, ledgerRevisions };
}
