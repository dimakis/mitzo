import {
  seatRowAge,
  seatRowNeedsReverify,
  type SeatLedgerEntry,
  type SeatNextStep,
  type SeatRecord,
  type StoredSeatLedgerName,
} from '@mitzo/protocol';
import type { SeatStore } from './seat-store.js';

/**
 * Structured handoff (Dimitri, 7 Dec 2026: "I think this makes sense for ledger
 * design"; details agreed with the Mitzo CoS seat). One renderer for the new
 * term's handover prompt and the Telos snapshot, in a fixed order:
 * goal → open items with next steps → decisions with why → failed attempts →
 * dated facts.
 *
 * The handover is generated from the ledgers and is a cache of intent and
 * lessons, not the truth: it tells the new term to re-derive volatile state
 * from its sources before acting. There is deliberately no free-text "handover
 * note": that would recreate the hand-written state files the seat replaces.
 * Ledger text is quoted and truncated, and rendered as data.
 */

/** Rows listed per section before "…and N more (read the ledger)". */
export const HANDOFF_ROWS = 10;

function line(value: string, max = 160) {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
const quote = (value: string, max: number) => JSON.stringify(line(value, max));

function list<T>(rows: T[], render: (row: T) => string, empty: string, max = HANDOFF_ROWS) {
  return rows.length
    ? [
        ...rows.slice(0, max).map((row) => `  - ${render(row)}`),
        ...(rows.length > max ? [`  - …and ${rows.length - max} more (read the ledger)`] : []),
      ]
    : [`  - ${empty}`];
}

const next = (step: SeatNextStep | undefined) =>
  step
    ? ` → next: ${quote(step.who, 60)} ${quote(step.what, 160)}`
    : ' → next: (none recorded; set nextStep)';

/**
 * The seat's goal: the operator-written scope. Charter text is never restated
 * here; the charter arrives with every turn and stays the one rule source.
 */
export function seatGoal(seat: SeatRecord): string {
  return seat.scope.trim()
    ? line(seat.scope, 240)
    : `Run the ${line(seat.title, 80)} seat under its charter`;
}

/** The handoff sections, as markdown lines. */
export function renderSeatHandoff(input: {
  seats: SeatStore;
  seat: SeatRecord;
  now: number;
}): string[] {
  const { seats, seat, now } = input;
  const queue = seats
    .ledger(seat.id, 'merge_queue')
    .entries.filter((entry) => !['merged', 'dropped'].includes(entry.data.gate))
    .sort((a, b) => (a.data.order ?? 1e9) - (b.data.order ?? 1e9));
  const workers = seats.ledger(seat.id, 'workers').entries;
  const incidents = seats
    .ledger(seat.id, 'incidents')
    .entries.filter((entry) => entry.data.status !== 'resolved');
  const decisions = [...seats.ledger(seat.id, 'decisions').entries].sort(
    (a, b) => b.updatedAt - a.updatedAt,
  );
  const adopted = decisions.filter((entry) => entry.data.outcome !== 'rejected');
  const rejected = decisions.filter((entry) => entry.data.outcome === 'rejected');
  const decision = (entry: SeatLedgerEntry<'decisions'>) =>
    `${entry.data.at} · ${quote(entry.data.decision, 140)} · why: ${
      entry.data.why ? quote(entry.data.why, 160) : 'unknown'
    } (${entry.data.source.chatId})`;
  // Every open row is a dated fact: its age, its author, and whether to re-verify it.
  const facts = (
    [
      ['merge_queue', queue],
      ['workers', workers],
      ['incidents', incidents],
    ] as Array<[StoredSeatLedgerName, SeatLedgerEntry[]]>
  )
    .flatMap(([ledger, rows]) => rows.map((row) => ({ ledger, row })))
    .sort((a, b) => a.row.updatedAt - b.row.updatedAt);
  return [
    '## Before you act',
    'This handover is generated from the seat ledgers: a cache of intent and lessons, not the truth. Re-derive volatile state from its source before acting on it: pull requests from PR Watch or GitHub, workers from the chat list and their live state, Needs you from Inbox. Rows marked "re-verify" are hand-written facts older than their freshness window.',
    '',
    '## Goal',
    `- ${seatGoal(seat)} (the full charter arrives with every turn)`,
    '',
    '## Open items and next steps',
    `- Merge queue (${queue.length} open):`,
    ...list(
      queue,
      (entry) =>
        `\`${entry.key}\` gate ${entry.data.gate} · CI ${entry.data.ci} · Centaur ${entry.data.centaurOnHead}${entry.data.head ? ` · head ${entry.data.head.slice(0, 12)}` : ''}${entry.data.title ? ` · ${quote(entry.data.title, 100)}` : ''}${next(entry.data.nextStep)}`,
      'empty',
    ),
    `- Workers (${workers.length}):`,
    ...list(
      workers,
      (entry) =>
        `${entry.data.chatId} · ${line(entry.data.role, 60)} · ${entry.data.state}${entry.data.owns.length ? ` · owns ${entry.data.owns.slice(0, 5).join(', ')}` : ''}${next(entry.data.nextStep)}`,
      'none registered',
    ),
    `- Open incidents (${incidents.length}):`,
    ...list(
      incidents,
      (entry) =>
        `\`${entry.key}\` ${entry.data.status} · ${quote(entry.data.incident, 120)}${next(entry.data.nextStep)}`,
      'none',
    ),
    '',
    '## Decisions and why (adopted, newest first)',
    ...list(adopted, decision, 'none recorded'),
    '',
    '## Failed attempts (rejected; do not retry)',
    ...list(rejected, decision, 'none recorded'),
    '',
    '## Dated facts (oldest first)',
    ...list(
      facts,
      ({ ledger, row }) =>
        `${ledger} \`${row.key}\` · ${seatRowAge(row.updatedAt, now)} old · by ${row.updatedBy}${
          seatRowNeedsReverify(ledger, row, now)
            ? ' · re-verify'
            : ledger === 'merge_queue' && (row.data as { ownerChatId?: string }).ownerChatId
              ? ' · observed by PR Watch'
              : ''
        }`,
      'none',
    ),
    '',
  ];
}
