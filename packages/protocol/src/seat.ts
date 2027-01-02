import { z } from 'zod';
import type { ChatContextReading } from './context-usage.js';
import { AccountProviderSchema } from './account-binding.js';

/**
 * Chief of Staff seat contract (slice 1).
 *
 * A seat is a durable Mitzo object that owns five ledgers and a term history.
 * Each term is an ordinary chat bound to the seat. Four ledgers are stored as
 * append-only, revision-checked writes; "Needs you" is derived from the
 * notification Inbox at read time and is never stored.
 *
 * See docs/features/cos-seat.md for the HTTP API, Ledger tool and Needs you
 * aggregation contract consumed by the Today card and seat chat UI.
 */
export const SEAT_LEDGERS = [
  'needs_you',
  'merge_queue',
  'workers',
  'decisions',
  'incidents',
] as const;
export const SeatLedgerName = z.enum(SEAT_LEDGERS);
export type SeatLedgerName = z.infer<typeof SeatLedgerName>;
/** Ledgers with stored entries. Needs you is a derived Inbox view. */
export const STORED_SEAT_LEDGERS = [
  'merge_queue',
  'workers',
  'decisions',
  'incidents',
] as const satisfies readonly SeatLedgerName[];
export const StoredSeatLedgerName = z.enum(STORED_SEAT_LEDGERS);
export type StoredSeatLedgerName = z.infer<typeof StoredSeatLedgerName>;

/**
 * Data labels (permanent-seats.md, 28 Nov). Every ledger entry carries one;
 * it defaults to the seat's class. `confidential` needs a per-grant record
 * that does not exist yet, so every seat refuses it today.
 */
export const SEAT_LABELS = ['work', 'personal', 'confidential'] as const;
export const SeatLabel = z.enum(SEAT_LABELS);
export type SeatLabel = z.infer<typeof SeatLabel>;
/** The account class a seat serves. Work may read personal; personal never reads work. */
export const SeatClass = z.enum(['work', 'personal']);
export type SeatClass = z.infer<typeof SeatClass>;
export function seatReadableLabels(seatClass: SeatClass): SeatLabel[] {
  return seatClass === 'work' ? ['work', 'personal'] : ['personal'];
}

/**
 * Default seats (Dimitri, 28 Nov 2026), seeded once into an empty store. They
 * are ordinary seats: the operator can rename, edit, archive, delete or reorder
 * them, and a deleted default is never recreated (Dimitri, 5 Dec 2026: "we
 * should be able to add or remove as many CoS seats as we want").
 */
export const DEFAULT_SEAT_SEEDS = [
  {
    id: 'mitzo',
    title: 'Mitzo',
    scope: 'Project owner: all Mitzo work and the merge queue',
    seatClass: 'work',
    // Today the Mitzo seat sequences landing turns in dimakis/mitzo (7 Dec 2026).
    repositories: [{ repo: 'dimakis/mitzo', mergeOrder: true }],
  },
  {
    id: 'work-cos',
    title: 'Work CoS',
    scope: 'Work: Telos, sessions, pull requests and the work calendar',
    seatClass: 'work',
    repositories: [],
  },
  {
    id: 'personal-cos',
    title: 'Personal CoS',
    scope: 'Personal life. Never reads work data',
    seatClass: 'personal',
    repositories: [],
  },
] as const satisfies ReadonlyArray<{
  id: string;
  title: string;
  scope: string;
  seatClass: SeatClass;
  repositories: ReadonlyArray<{ repo: string; mergeOrder?: boolean }>;
}>;
/**
 * New term at this share of the chat's context limit (`effectiveContextLimit`:
 * where its runtime compacts, else the model window), between turns (slice 4
 * automates it). 65% since 7 Dec 2026 (structured handoff, Dimitri: "Let's do
 * it"; was 75%): an earlier rotation leaves room for a clean handover. Seats
 * that stored their own `contextPercent` keep it.
 */
export const SEAT_ROTATION_CONTEXT_PERCENT = 65;

const text = (max: number) => z.string().trim().min(1).max(max);

/**
 * Label policy: the labels a seat reads and holds. It may narrow the class
 * ceiling (a work seat that holds work data only) but never widen it, and it
 * always includes the seat's own class, the default label of every entry.
 * Returns null when the requested set breaks either rule.
 */
export function seatLabelPolicy(
  seatClass: SeatClass,
  labels?: readonly SeatLabel[] | null,
): SeatLabel[] | null {
  const ceiling = seatReadableLabels(seatClass);
  if (!labels) return ceiling;
  if (!labels.includes(seatClass) || labels.some((label) => !ceiling.includes(label))) return null;
  return SEAT_LABELS.filter((label) => labels.includes(label));
}

/**
 * Rotation policy (slice 6). `auto`: a new term starts at `contextPercent` of
 * the chat's context limit or after a stuck turn (slice 4). `manual`: Mitzo shows the
 * rotation as due and the operator starts the new term.
 */
export const SeatRotationPolicy = z.strictObject({
  mode: z.enum(['auto', 'manual']),
  contextPercent: z.number().int().min(50).max(90),
});
export type SeatRotationPolicy = z.infer<typeof SeatRotationPolicy>;
export const DEFAULT_SEAT_ROTATION_POLICY: SeatRotationPolicy = {
  mode: 'auto',
  contextPercent: SEAT_ROTATION_CONTEXT_PERCENT,
};

/**
 * Worker rotation policy (docs/features/worker-rotation.md). A separate schema
 * from the term policy, because only workers can be switched `off`. The
 * operator picks any whole percentage (decision 9, Dimitri 9 Dec 2026: "at 60
 * or 70 or 85, whatever I choose"); 50–90 bounds as proposed by the CoS. The
 * editor warns above 80% (the flush itself uses context) and from 85% (the
 * guard is max(threshold, 85%), so a called landing no longer delays rotation).
 */
export const SEAT_WORKER_ROTATION_COMPACTIONS_MIN = 1;
export const SEAT_WORKER_ROTATION_COMPACTIONS_MAX = 50;
/**
 * Completed compactions in one worker generation that rotate an open-model
 * worker at its next idle boundary. Open models misreport their context window
 * (Telos S9), so they compact repeatedly while the meter reads 56-82% and the
 * context trigger never fires; the count catches them. 10 is the seat's interim
 * rule (decision compaction-rotation-symposium-cap-2026-12-18, Dimitri 18 Dec 2026).
 */
export const SEAT_WORKER_ROTATION_COMPACTIONS = 10;
/**
 * A Claude worker rotates after its first compaction, whatever the seat's
 * open-model limit: its runtime reports where it compacts, so rotation normally
 * runs before that, and a compaction means one long turn got there first
 * (Dimitri, 14 Dec 2026, relayed by the Mitzo seat on 26 Dec: "Even with one
 * compaction we'll start new ones").
 */
export const SEAT_CLAUDE_WORKER_COMPACTIONS = 1;
export const SeatWorkerRotationPolicy = z.strictObject({
  mode: z.enum(['auto', 'manual', 'off']),
  contextPercent: z.number().int().min(50).max(90),
  /** Open-model workers only (Claude: SEAT_CLAUDE_WORKER_COMPACTIONS). A policy
   * stored before the limit existed reads as the default. */
  compactions: z
    .number()
    .int()
    .min(SEAT_WORKER_ROTATION_COMPACTIONS_MIN)
    .max(SEAT_WORKER_ROTATION_COMPACTIONS_MAX)
    .default(SEAT_WORKER_ROTATION_COMPACTIONS),
});
export type SeatWorkerRotationPolicy = z.infer<typeof SeatWorkerRotationPolicy>;
/** What a client may send: `compactions` may be omitted (the default). */
export type SeatWorkerRotationPolicyInput = z.input<typeof SeatWorkerRotationPolicy>;
/** The worker default (decision 9), separate from the term default: a seat
 * that never chose follows it, so a term-default change must not move it. */
export const SEAT_WORKER_ROTATION_CONTEXT_PERCENT = 65;
export const DEFAULT_SEAT_WORKER_ROTATION_POLICY: SeatWorkerRotationPolicy = {
  mode: 'auto',
  contextPercent: SEAT_WORKER_ROTATION_CONTEXT_PERCENT,
  compactions: SEAT_WORKER_ROTATION_COMPACTIONS,
};

/**
 * Worker retirement policy (term 8 of the Mitzo seat, relaying Dimitri's
 * 10 Dec 2026 ask to "get rid of superseded sessions from the workers list").
 * `auto`: a worker that is not running a turn, owns no open PR (no merge-queue
 * row, no running PR Watch), has no live timer and has been quiet for
 * `idleMinutes` leaves the Workers ledger with a lineage record. An offline
 * worker that still owns open PRs after that long hands each to a live member
 * watching it, or is named in Needs you. `off`: workers stay until removed.
 */
export const SeatWorkerRetirementPolicy = z.strictObject({
  mode: z.enum(['auto', 'off']),
  idleMinutes: z
    .number()
    .int()
    .min(30)
    .max(7 * 24 * 60),
  /**
   * Names the operator goes by in Workers rows (for example a first name). A
   * worker whose `nextStep.who` is exactly one of these, or "operator",
   * "user" or "you", waits on the operator and is never retired.
   */
  operatorNames: z.array(z.string().trim().min(1).max(80)).max(10).optional(),
});
export type SeatWorkerRetirementPolicy = z.infer<typeof SeatWorkerRetirementPolicy>;
export const DEFAULT_SEAT_WORKER_RETIREMENT_POLICY: SeatWorkerRetirementPolicy = {
  mode: 'auto',
  idleMinutes: 120,
};

/**
 * Read-only reviewer auto-start (Dimitri, 17 Dec 2026, about 22:53Z). A
 * registered worker of this seat that proposes a reviewer with
 * `StartSession.review` for a pull request in this seat's Merge queue (or one
 * listed in its own Workers row) starts it without an approval card when the
 * configured reviewer is of a different model family from the PR's author. The
 * reviewer always uses this account and model, the built-in read-only reviewer
 * profile and Auto mode; the caller's runtime choices are ignored. Null: off
 * (every reviewer proposal is an ordinary approval card).
 *
 * `maxConcurrent` bounds live auto-started reviewers in the seat (one per PR
 * regardless). `idleMinutes` stops a reviewer quiet that long, and one that has
 * sent its proposer a verdict once it is idle. `cardLapseMinutes` cancels a
 * reviewer proposal that fell back to a card and was not approved in time, and
 * tells the proposer.
 */
export const SeatReviewerAutoStartPolicy = z.strictObject({
  account: z.strictObject({
    accountId: z.string().min(1).max(200).regex(/^\S+$/),
    provider: AccountProviderSchema,
    profileRevision: z.string().min(1).max(200).regex(/^\S+$/),
    model: z.string().min(1).max(200).regex(/^\S+$/),
    reasoningEffort: z.string().min(1).max(200).regex(/^\S+$/).nullable().optional(),
  }),
  maxConcurrent: z.number().int().min(1).max(3).default(3),
  idleMinutes: z.number().int().min(5).max(240).default(30),
  cardLapseMinutes: z
    .number()
    .int()
    .min(5)
    .max(24 * 60)
    .default(30),
});
export type SeatReviewerAutoStartPolicy = z.infer<typeof SeatReviewerAutoStartPolicy>;

export const SEAT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;
const seatIdInput = z.string().regex(SEAT_ID_PATTERN);
// Telos ids: 16-hex feature and child ids, and UUID outcome ids.
const telosItemIdInput = z.string().regex(/^[a-z0-9][a-z0-9-]{7,63}$/);
const profileIdInput = z.string().regex(/^[A-Za-z0-9][\w.:-]{0,127}$/);
/** Seat charters (seat-charter.ts): operator instructions; null restores the default. */
export const SEAT_CHARTER_MAX_CHARS = 8000;
export const SeatCharterText = z.string().trim().min(1).max(SEAT_CHARTER_MAX_CHARS);
export const SEAT_TITLE_MAX = 80;
export const SEAT_SCOPE_MAX = 500;

/**
 * A repository a seat owns, optionally narrowed to paths. `mergeOrder`: this
 * seat sequences landing turns in the repository; at most one active seat
 * holds it per repository (refused with `seat_merge_order_conflict`). The
 * seat context tells every seat that works in a shared repository which seat
 * calls its landing order.
 */
export const SeatRepository = z.strictObject({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  paths: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  mergeOrder: z.boolean().optional(),
});
export type SeatRepository = z.infer<typeof SeatRepository>;
export const SEAT_REPOSITORIES_MAX = 20;
export const SeatRepositories = z
  .array(SeatRepository)
  .max(SEAT_REPOSITORIES_MAX)
  .refine(
    (list) => new Set(list.map((entry) => entry.repo.toLowerCase())).size === list.length,
    'Each repository appears once',
  );

/** `POST /api/seats`: an operator-created seat. The id derives from the title when omitted. */
export const SeatCreateInput = z.strictObject({
  id: seatIdInput.optional(),
  title: text(SEAT_TITLE_MAX),
  scope: z.string().trim().max(SEAT_SCOPE_MAX).optional(),
  seatClass: SeatClass,
  readableLabels: z.array(SeatLabel).min(1).max(SEAT_LABELS.length).optional(),
  rotation: SeatRotationPolicy.optional(),
  workerRotation: SeatWorkerRotationPolicy.optional(),
  workerRetirement: SeatWorkerRetirementPolicy.optional(),
  reviewerAutoStart: SeatReviewerAutoStartPolicy.nullable().optional(),
  symposiumProfileId: profileIdInput.nullable().optional(),
  telosItemId: telosItemIdInput.nullable().optional(),
  charter: SeatCharterText.nullable().optional(),
  workerCharter: SeatCharterText.nullable().optional(),
  repositories: SeatRepositories.optional(),
});
export type SeatCreateInput = z.infer<typeof SeatCreateInput>;
/**
 * `PATCH /api/seats/:id`: rename or edit. `expectedRevision` (from the last
 * read) refuses a stale edit. The class changes only while the seat has no
 * history, so data never crosses the work/personal boundary.
 */
export const SeatUpdateInput = z.strictObject({
  expectedRevision: z.number().int().nonnegative().optional(),
  title: text(SEAT_TITLE_MAX).optional(),
  scope: z.string().trim().max(SEAT_SCOPE_MAX).optional(),
  seatClass: SeatClass.optional(),
  readableLabels: z.array(SeatLabel).min(1).max(SEAT_LABELS.length).optional(),
  rotation: SeatRotationPolicy.optional(),
  /** Worker rotation policy; choosing the default goes back to following it. */
  workerRotation: SeatWorkerRotationPolicy.optional(),
  /** Worker retirement policy; choosing the default goes back to following it. */
  workerRetirement: SeatWorkerRetirementPolicy.optional(),
  /** Read-only reviewer auto-start; null turns it off. */
  reviewerAutoStart: SeatReviewerAutoStartPolicy.nullable().optional(),
  symposiumProfileId: profileIdInput.nullable().optional(),
  telosItemId: telosItemIdInput.nullable().optional(),
  /** Term charter; null restores the built-in default. */
  charter: SeatCharterText.nullable().optional(),
  /** Worker charter; null restores the built-in default. */
  workerCharter: SeatCharterText.nullable().optional(),
  /** Owned repositories and merge-order ownership; replaces the list. */
  repositories: SeatRepositories.optional(),
});
/** Input type: a worker policy may omit `compactions`; the store parses it. */
export type SeatUpdateInput = z.input<typeof SeatUpdateInput>;
/** `POST /api/seats/order`: every active seat id, in the new order. */
export const SeatOrderInput = z.strictObject({
  order: z.array(seatIdInput).max(200),
});
const sha = z.string().regex(/^[a-f0-9]{7,64}$/);
const pr = z.strictObject({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  number: z.number().int().positive(),
});

/**
 * The next concrete step on an open item: who acts, and what they do. Shown in
 * the per-turn snapshot and the handover, so a new term starts from actions,
 * not from a reread of history (structured handoff, 7 Dec 2026).
 */
export const SeatNextStep = z.strictObject({
  who: text(200),
  what: text(500),
});
export type SeatNextStep = z.infer<typeof SeatNextStep>;

/** Merge queue: one row per PR, keyed by the caller (for example "dimakis/mitzo#1496"). */
export const MergeQueueEntryData = z.strictObject({
  pr,
  title: text(240).optional(),
  deploy: text(80).optional(),
  nextStep: SeatNextStep.optional(),
  order: z.number().int().nonnegative().optional(),
  head: sha.optional(),
  ci: z.enum(['unknown', 'pending', 'green', 'red']).default('unknown'),
  centaurOnHead: z.enum(['none', 'pending', 'merge', 'fix', 'human_decision']).default('none'),
  gate: z.enum(['waiting', 'blocked', 'ready', 'merged', 'dropped']).default('waiting'),
  deployReadySha: sha.optional(),
  postDeployChecks: z.array(text(240)).max(20).optional(),
  note: text(1000).optional(),
  // Filled by the PR Watch feed (slice 5). Only PR Watch sets these; any
  // other writer's values are replaced by the row's current ones.
  /** Open review threads on the head (see docs: GitHub REST shows no resolution). */
  threads: z.number().int().nonnegative().optional(),
  mergeable: z.enum(['yes', 'no', 'unknown']).optional(),
  /** PR Watch's gate readiness for this head (describePrMonitor gateReady). */
  gateReady: z.boolean().optional(),
  /** PR Watch's readiness label: what is still missing, or the ready caveat. */
  gateLabel: text(240).optional(),
  /** When gateReady last became true (epoch ms); kept while it stays true. */
  readySince: z.number().int().nonnegative().optional(),
  /** The chat that pushed and watches this PR. */
  ownerChatId: text(200).optional(),
  /**
   * The seat worker that created this row: the PR's authoring chat. Set
   * once by PR Watch and kept when ownership is handed over (stopped Watch,
   * superseded or retired owner), so reviewer auto-start judges model family
   * against the author, never a later owner such as the term.
   */
  authorChatId: text(200).optional(),
  /** When the PR was opened on GitHub (epoch ms). */
  openedAt: z.number().int().nonnegative().optional(),
  /** The merge commit GitHub reported; the row closes at the deploy that contains it. */
  mergedSha: sha.optional(),
  /** When PR Watch first saw the PR merged (epoch ms). */
  mergedAt: z.number().int().nonnegative().optional(),
});
/** Workers roster. A worker's own report must use its own chat id. */
export const WorkerEntryData = z.strictObject({
  chatId: text(200),
  role: text(120),
  owns: z.array(text(200)).max(40).default([]),
  state: z.enum(['live', 'busy', 'idle', 'stuck', 'offline']),
  lastReport: text(2000).optional(),
  reportsTo: text(200).optional(),
  /** What the worker is doing now, in its own words. */
  task: text(240).optional(),
  /** The Telos slice or item the worker owns. */
  telosItemId: text(200).optional(),
  nextStep: SeatNextStep.optional(),
  /** Pull requests the worker reports, as `owner/name#number`. */
  prs: z
    .array(z.string().regex(/^[\w.-]+\/[\w.-]+#[1-9][0-9]*$/))
    .max(20)
    .optional(),
  // Handover state (docs/features/worker-rotation.md): what a successor needs
  // and compaction loses. Status, not a free-text handover note.
  /** Working branches and where unpushed work went at a rotation flush
   * (handover/<id>/<branch>, never a PR branch). */
  branches: z
    .array(
      z.strictObject({
        repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
        branch: text(200),
        head: sha,
        handoverBranch: text(240).optional(),
        handoverHead: sha.optional(),
      }),
    )
    .max(10)
    .optional(),
  /** A landing turn the term called: set when called, cleared on merge or
   * hand-back. Carries the single update-branch and the reruns used per head,
   * so a successor never repeats them. */
  landing: z
    .strictObject({
      pr: z.string().regex(/^[\w.-]+\/[\w.-]+#[1-9][0-9]*$/),
      calledAt: z.iso.datetime({ offset: true }),
      updateBranchHead: sha.optional(),
      rerunsUsed: z
        .array(z.strictObject({ head: sha, job: text(200) }))
        .max(10)
        .optional(),
    })
    .optional(),
  /** Found and not yet reported to the term. */
  openFindings: z.array(text(240)).max(10).optional(),
});
/** Merge queue row key for a pull request: `owner/name#number` (GitHub casing). */
export const mergeQueueKey = (repo: string, number: number) => `${repo}#${number}`;
/**
 * Live state of a worker chat, derived from the Mitzo runtime at read time and
 * never stored: busy (a turn is running or waiting on you), idle (open, no
 * turn), offline (no live session), and its context use and compactions. PRs
 * are the open merge-queue rows the chat owns.
 */
export interface SeatWorkerRuntime {
  chatId: string;
  title: string | null;
  state: 'busy' | 'idle' | 'offline';
  lastActivityAt: number | null;
  /** Context use and completed compactions (the meters' reading); null when
   * the chat is unknown. Changes every turn, so it is never stored. */
  context: ChatContextReading | null;
  telosItemId: string | null;
  prs: string[];
  /** Chats this worker continues, nearest first (its rotation lineage). */
  predecessors: string[];
}
/**
 * Decisions always link to the user's source message. `why` is the reason the
 * source stated, or "unknown"; never a rationale the agent inferred (an
 * invented why is worse than none). `outcome: rejected` records an approach
 * that was tried or proposed and turned down, so it is not retried; absent
 * means adopted. Lasting lessons are promoted to the charter.
 */
export const DecisionEntryData = z.strictObject({
  decision: text(2000),
  by: text(120),
  at: z.iso.datetime({ offset: true }),
  source: z.strictObject({ chatId: text(200), messageId: text(200).optional() }),
  supersedes: text(120).optional(),
  why: text(1000).optional(),
  outcome: z.enum(['adopted', 'rejected']).optional(),
});
export const IncidentEntryData = z.strictObject({
  incident: text(1000),
  cause: text(2000).optional(),
  action: text(2000).optional(),
  status: z.enum(['open', 'mitigated', 'resolved']),
  nextStep: SeatNextStep.optional(),
});

/**
 * Dated facts: hand-written rows older than this are flagged "re-verify" in the
 * per-turn snapshot and the handover. Rows PR Watch feeds (merge_queue rows
 * with `ownerChatId`) are observed state and never flagged.
 */
export const SEAT_REVERIFY_AFTER_MS: Readonly<Record<StoredSeatLedgerName, number | null>> = {
  merge_queue: 6 * 60 * 60_000,
  workers: 12 * 60 * 60_000,
  incidents: 24 * 60 * 60_000,
  // Decisions are dated by `at`; they are reviewed for promotion, not re-verified.
  decisions: null,
};
/** Does this row need re-verifying from its source before it is trusted? */
export function seatRowNeedsReverify(
  ledger: StoredSeatLedgerName,
  row: { data: unknown; updatedAt: number },
  now: number,
): boolean {
  const after = SEAT_REVERIFY_AFTER_MS[ledger];
  if (after === null) return false;
  if (ledger === 'merge_queue' && (row.data as { ownerChatId?: string }).ownerChatId) return false;
  return now - row.updatedAt >= after;
}
/** A short age for dated facts: "45m", "6h", "3d". */
export function seatRowAge(updatedAt: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - updatedAt) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
export const seatLedgerEntrySchemas = {
  merge_queue: MergeQueueEntryData,
  workers: WorkerEntryData,
  decisions: DecisionEntryData,
  incidents: IncidentEntryData,
} as const satisfies Record<StoredSeatLedgerName, z.ZodType>;
export type SeatLedgerEntryData = {
  merge_queue: z.infer<typeof MergeQueueEntryData>;
  workers: z.infer<typeof WorkerEntryData>;
  decisions: z.infer<typeof DecisionEntryData>;
  incidents: z.infer<typeof IncidentEntryData>;
};

/**
 * One entry in a write. `key` identifies the logical row ("dimakis/mitzo#12",
 * a worker chat id, "incident-disk-full"). `upsert` replaces that row's data in
 * the current view; `close` removes it from the current view. History retains both.
 */
export const SeatLedgerEntryInput = z.strictObject({
  key: z
    .string()
    .regex(/^[\w.:#/@-]{1,160}$/)
    .describe('Stable row identity, for example dimakis/mitzo#1496 or a worker chat id.'),
  op: z.enum(['upsert', 'close']).default('upsert'),
  data: z.record(z.string(), z.unknown()).optional(),
  label: SeatLabel.optional().describe(
    "Data label; defaults to the seat's class. A personal seat refuses work; confidential is refused until grants exist.",
  ),
});
export type SeatLedgerEntryInput = z.input<typeof SeatLedgerEntryInput>;

export interface SeatLedgerEntry<L extends StoredSeatLedgerName = StoredSeatLedgerName> {
  key: string;
  /** Ledger revision of the write that last set this row. */
  revision: number;
  /** Writing chat id, or `operator` for a change made in the Mitzo UI. */
  updatedBy: string;
  updatedAt: number;
  source: string;
  label: SeatLabel;
  data: SeatLedgerEntryData[L];
}
/** Spec record: `{ledger, seat, term, revision, updatedBy, updatedAt, entries[], source}`. */
export interface SeatLedgerWrite {
  ledger: StoredSeatLedgerName;
  seat: string;
  term: number;
  revision: number;
  updatedBy: string;
  updatedAt: number;
  source: string;
  entries: Array<{ key: string; op: 'upsert' | 'close'; data?: unknown; label?: SeatLabel }>;
}
export interface SeatLedgerView<L extends StoredSeatLedgerName = StoredSeatLedgerName> {
  ledger: L;
  seat: string;
  /** 0 before the first write. */
  revision: number;
  updatedBy: string | null;
  updatedAt: number | null;
  /** Current rows (latest upsert per key, closed rows removed), ordered by key. */
  entries: SeatLedgerEntry<L>[];
  /** Workers only: live runtime state per worker chat id (derived, never stored). */
  runtime?: Record<string, SeatWorkerRuntime>;
}

export interface SeatTerm {
  term: number;
  chatId: string;
  startedAt: number;
  endedAt: number | null;
  reason: string;
  /** Ledger revisions at handover (set when the term ends). */
  ledgerRevisions: Record<StoredSeatLedgerName, number> | null;
  snapshot: SeatSnapshotReceipt | null;
  /**
   * The handover snapshot is kept on this host and not yet in Telos (Telos was
   * unavailable at handover). Retried automatically; compaction of this term's
   * writes waits for it. Null once saved or when no snapshot was due.
   */
  snapshotPending?: SeatSnapshotPending | null;
}
export interface SeatSnapshotPending {
  since: number;
  attempts: number;
  lastAttemptAt: number;
  /** Stable code of the last failure: telos_item_unavailable or seat_snapshot_failed. */
  code: string;
}
export interface SeatSnapshotReceipt {
  artifactId: string;
  revision: number;
  sha256: string;
  itemId: string;
  savedAt: number;
}
export interface SeatRecord {
  id: string;
  title: string;
  /** What the seat owns, shown in Seat info. */
  scope: string;
  seatClass: SeatClass;
  /** Label policy: what the seat reads and holds (see seatLabelPolicy). */
  readableLabels: SeatLabel[];
  rotation: SeatRotationPolicy;
  /** How the seat rotates its workers (the default unless the operator chose). */
  workerRotation: SeatWorkerRotationPolicy;
  /** When idle workers leave the Workers ledger (the default unless the operator chose). */
  workerRetirement: SeatWorkerRetirementPolicy;
  /** Read-only reviewer auto-start; absent or null when off (the default). */
  reviewerAutoStart?: SeatReviewerAutoStartPolicy | null;
  /** Optional Symposium profile the seat's terms start with. */
  symposiumProfileId: string | null;
  /** Position in Today, Chats and the seat lists (0 first). */
  order: number;
  /**
   * Archived seats keep their terms and ledgers as read-only history. They
   * have no current term, take no writes or bindings, and leave Today and Chats.
   */
  archivedAt: number | null;
  /** Increments on every operator edit; PATCH may name it to refuse a stale edit. */
  revision: number;
  /**
   * Telos item that receives handover snapshots and compacted history. Null
   * until first needed: Mitzo then creates the seat's own item (a work or
   * personal item by seat class). The operator may choose another in Seat info.
   */
  telosItemId: string | null;
  /**
   * Operator-edited term charter (seat-charter.ts); null uses the built-in
   * default for this seat id, or the generic charter.
   */
  charter: string | null;
  /** Operator-edited charter for registered workers; null uses the default. */
  workerCharter: string | null;
  /** Repositories this seat owns, and where it sequences landing turns. */
  repositories: SeatRepository[];
  createdAt: number;
  currentTerm: SeatTerm | null;
}
/** A chat that held the role by hand before the seat existed (no receipt). */
export interface SeatPredecessor {
  chatId: string;
  name: string;
  note: string;
  recordedAt: number;
}
export const SeatPredecessorInput = z.strictObject({
  chatId: text(200),
  name: text(80),
  note: text(500).optional(),
});
export type SeatPredecessorInput = z.infer<typeof SeatPredecessorInput>;
/**
 * An agent's request to become a seat's term or worker. Nothing changes until
 * the operator approves it in Mitzo.
 */
export interface SeatBindingRequest {
  id: string;
  seat: string;
  chatId: string;
  role: 'term' | 'worker';
  workerRole: string | null;
  reason: string;
  predecessors: SeatPredecessorInput[];
  requestedAt: number;
  /**
   * `already_bound`: the chat already held the binding when it asked, or came
   * to hold it another way (a seat proposal, an operator registration, a
   * handover) while the request waited; no operator decision is needed.
   */
  status: 'pending' | 'approved' | 'declined' | 'already_bound';
  decidedAt: number | null;
  /** Term number or workers revision the approval created. */
  result: { term?: number; workersRevision?: number } | null;
}
/** A chat's relationship to every seat, for the seat row and ⋯ menu. */
export interface SeatChatMembership {
  chatId: string;
  memberships: Array<{ seat: string; role: 'term' | 'former_term' | 'worker'; term?: number }>;
  requests: SeatBindingRequest[];
}

/** Needs you: a read-time projection of pending Inbox notifications. */
export const NeedsYouScope = z.enum(['all', 'seat']);
export type NeedsYouScope = z.infer<typeof NeedsYouScope>;
export interface NeedsYouItem {
  /** Notification id (the Inbox row this view is derived from). */
  id: string;
  /**
   * resume: timers Mitzo stopped retrying, offered as one operator resume.
   * disk: free space is below the floor, so new chats, workspaces and sub-agents are refused.
   * merge_ready: gate-ready merge-queue PRs whose owner chat is offline or idle.
   * orphaned_prs: open PRs owned by a worker offline past the seat's idle
   *   period, with no live member watching them to take them over.
   * worker_held: a worker held for its rotation for 15 min or more while its
   *   successor cannot start; `cancel` ends the rotation and releases it.
   * worker_rotation_due: a worker due to rotate under a manual worker policy;
   *   `rotate` starts it.
   * worker_telos_reassign: a rotated worker's Telos item still names its
   *   predecessor (decision 6); reassign it with the reviewed replace-owner flow.
   * seat_authority: seat automation (rotation and check-in timers) stops
   *   within 12 h, or has stopped, because no newer operator login exists.
   */
  kind:
    | 'approval'
    | 'question'
    | 'inbox'
    | 'resume'
    | 'disk'
    | 'merge_ready'
    | 'orphaned_prs'
    | 'worker_held'
    | 'worker_rotation_due'
    | 'worker_telos_reassign'
    | 'seat_authority';
  /** What is being asked, e.g. "Approve Bash: gh pr merge 1496". */
  title: string;
  detail: string;
  /** Dismiss identity: a digest of what the item says (`row:` prefixed for a
   * notification row), so a dismissed item shows again when it changes.
   * Absent for disk and seat_authority items, which cannot be dismissed. */
  fingerprint?: string;
  /** seat: a seat term chat; worker: a chat in the Workers ledger; unlinked: anything else. */
  relation: 'seat' | 'worker' | 'unlinked';
  chat: { id: string; title: string | null; href: string } | null;
  createdAt: number;
  ageMs: number;
  expiresAt: number | null;
  /** Milliseconds left before the card expires; null when it does not expire. */
  expiresInMs: number | null;
  /**
   * Present only when the existing authority model permits answering outside
   * the chat: POST `path` with `{sessionId, decision: 'once' | 'deny', requestId}`.
   * Conversation-scoped approvals and questions must be answered in the chat.
   */
  respond: {
    method: 'POST';
    path: string;
    sessionId: string;
    decisions: Array<'once' | 'deny'>;
  } | null;
  /** Deep link for Inbox-file items without a chat. */
  inboxHref: string | null;
  /**
   * kind `resume` only: POST `path` with `{requestId, timers}` to resume exactly
   * these blocked timers (each an ordinary timer resume at its revision).
   */
  resume?: {
    method: 'POST';
    path: string;
    timers: Array<{ id: string; expectedRevision: number; sessionId: string }>;
  };
  /** kind `disk` only: the live reading and the page showing what can be reclaimed. */
  disk?: { freeBytes: number; floorBytes: number; href: string };
  /** kind `worker_held` only: POST `path` (operator) to cancel the rotation. */
  cancel?: { method: 'POST'; path: string };
  /** kind `worker_rotation_due` only: POST `path` (operator) to rotate the worker now. */
  rotate?: { method: 'POST'; path: string };
  /** kind `worker_telos_reassign` only: the item and the chats to swap. */
  telos?: { itemId: string; fromChatId: string; toChatId: string };
  /**
   * kind `question` only: its live card expired before anyone answered it.
   * Answer it in the chat; it stays here until dismissed in Inbox.
   */
  unanswered?: true;
}
export interface NeedsYouView {
  ledger: 'needs_you';
  seat: string;
  scope: NeedsYouScope;
  generatedAt: number;
  count: number;
  /** Soonest-expiring first, then oldest first. */
  items: NeedsYouItem[];
  /** Items present now but hidden by an operator dismissal (same scope as
   * `items`), for the reversible Dismissed list. */
  dismissed?: NeedsYouItem[];
  /** Seat-derived sources that failed for this read; their items are missing. */
  unavailable?: Array<
    'merge_ready' | 'orphaned_prs' | 'worker_held' | 'worker_rotation' | 'seat_authority'
  >;
}
export interface SeatSummary {
  seat: SeatRecord;
  ledgerRevisions: Record<StoredSeatLedgerName, number>;
  counts: { needsYou: number; mergeQueue: number; openIncidents: number; workers: number };
  /** Pending agent binding requests awaiting the operator. */
  bindingRequests?: SeatBindingRequest[];
  /** Registered worker chats and ended terms, so a chat finds its seat role from this list. */
  workerChatIds?: string[];
  formerTerms?: Array<{ chatId: string; term: number }>;
  /** Term rotation state (stuck turn, rotation in progress or retrying). */
  rotation?: SeatRotationStatus | null;
}
/** `GET /api/seats/:id`: the summary plus term history, predecessors and readable labels. */
export interface SeatDetail extends SeatSummary {
  terms: SeatTerm[];
  predecessors: SeatPredecessor[];
  readableLabels: SeatLabel[];
  /** Rows that make the seat's history. Any history: delete is refused and the class is fixed. */
  history?: SeatHistoryCounts;
  /** Ledger storage: open rows against caps, retained writes, last compaction. */
  storage?: SeatLedgerStorage;
  /** The seat's Telos item for Seat info's link; null before it exists. */
  snapshotItem?: SeatSnapshotItem | null;
}
/** A Telos item a seat keeps its snapshots in (Seat info link and picker). */
export interface SeatSnapshotItem {
  id: string;
  /** Null when the item can't be read right now (Telos unavailable). */
  summary: string | null;
  status?: string;
}
export interface SeatHistoryCounts {
  terms: number;
  ledgerWrites: number;
  chats: number;
  predecessors: number;
  bindingRequests: number;
}

/**
 * Ledger retention (Dimitri, 6 Dec 2026: "We don't want the ledger to grow
 * indefinitely"). Rows close by lifecycle rule, open rows are capped, and the
 * append-only write log is compacted into checkpoints once a Telos archive of
 * the compacted writes is confirmed.
 */
export const SEAT_LEDGER_ROW_CAPS: Readonly<Record<StoredSeatLedgerName, number>> = {
  merge_queue: 40,
  workers: 30,
  decisions: 25,
  incidents: 20,
};
const DAY_MS = 24 * 60 * 60_000;
export const SEAT_RETENTION = {
  /** Full writes are kept for the current and previous term, and at least this long. */
  writeRetentionMs: 14 * DAY_MS,
  /** Resolved incidents close this long after they were last written. */
  resolvedIncidentMs: 7 * DAY_MS,
  /** Merged rows close at the deploy that ships them; without a deploy signal, after this. */
  mergedWithoutDeployMs: DAY_MS,
  /** Merged rows of the deployed repo whose deploy is never confirmed close after this. */
  mergedUnconfirmedMs: 14 * DAY_MS,
  /** Hand-written dropped rows close after this (PR Watch closes its own at once). */
  droppedMs: DAY_MS,
  /** Decisions older than this are flagged: promote to the charter, or close. */
  decisionReviewMs: 7 * DAY_MS,
} as const;

/** The checkpoint that replaced a ledger's compacted writes. */
export interface SeatLedgerCheckpoint {
  ledger: StoredSeatLedgerName;
  /** Writes up to and including this revision were compacted. */
  throughRevision: number;
  /** The last term whose writes were compacted (its handover snapshot is in Telos). */
  throughTerm: number;
  compactedAt: number;
  /** Cumulative counts compacted for this ledger. */
  writes: number;
  bytes: number;
  /** The Telos artifact revision holding the compacted writes (JSONL). */
  archive: { itemId: string; artifactId: string; revision: number; sha256: string };
}
export interface SeatLedgerStorageLedger {
  ledger: StoredSeatLedgerName;
  revision: number;
  openRows: number;
  cap: number;
  /** Writes still held in full, and their entry bytes. */
  retainedWrites: number;
  retainedBytes: number;
  checkpoint: SeatLedgerCheckpoint | null;
}
/**
 * Health summary of one seat's ledgers (`/api/service-health`): counts and the
 * last compaction outcome only. Row keys and archive identifiers stay in the
 * operator-only Seat info (`SeatLedgerStorage`).
 */
export interface SeatLedgerHealth {
  seat: string;
  ledgers: Array<{
    ledger: StoredSeatLedgerName;
    openRows: number;
    cap: number;
    retainedWrites: number;
    retainedBytes: number;
    compactedWrites: number;
  }>;
  decisionsToReview: number;
  lastCompaction: { at: number; status: string; code?: string } | null;
}
export function seatLedgerHealth(storage: SeatLedgerStorage): SeatLedgerHealth {
  return {
    seat: storage.seat,
    ledgers: storage.ledgers.map((ledger) => ({
      ledger: ledger.ledger,
      openRows: ledger.openRows,
      cap: ledger.cap,
      retainedWrites: ledger.retainedWrites,
      retainedBytes: ledger.retainedBytes,
      compactedWrites: ledger.checkpoint?.writes ?? 0,
    })),
    decisionsToReview: storage.decisionsToReview.length,
    lastCompaction: storage.lastCompaction
      ? {
          at: storage.lastCompaction.at,
          status: storage.lastCompaction.status,
          ...(storage.lastCompaction.code ? { code: storage.lastCompaction.code } : {}),
        }
      : null,
  };
}
/** Ledger storage for Seat info (operator only): rows, retained writes, compaction. */
export interface SeatLedgerStorage {
  seat: string;
  ledgers: SeatLedgerStorageLedger[];
  /** Decisions older than SEAT_RETENTION.decisionReviewMs: promote or close. */
  decisionsToReview: string[];
  lastCompaction: {
    at: number;
    status: 'compacted' | 'nothing_due' | 'blocked' | 'failed';
    /** blocked/failed: a stable code, e.g. no_telos_item, no_snapshot, archive_unconfirmed. */
    code?: string;
    writes?: number;
  } | null;
}

/**
 * Ledger tool input (agent-facing). A flat object so every runtime can register
 * it; `parseLedgerToolInput` enforces the per-action requirements.
 */
export const LedgerToolInput = z.strictObject({
  action: z.enum(['read', 'append', 'request_binding']),
  seatId: text(80)
    .optional()
    .describe(
      'Omit when this chat belongs to exactly one seat. request_binding: required; seats are configured by the operator, and an unknown id is refused with the seats of your own class (the operator gives a new chat the id).',
    ),
  role: z
    .enum(['term', 'worker'])
    .optional()
    .describe('request_binding: become the current term, or register as a worker.'),
  workerRole: text(120).optional().describe('request_binding worker: what this worker does.'),
  reason: text(500).optional().describe('request_binding: why, shown to the operator.'),
  predecessors: z
    .array(SeatPredecessorInput)
    .max(10)
    .optional()
    .describe('request_binding term: chats that held the role by hand before the seat existed.'),
  ledger: z
    .union([SeatLedgerName, z.literal('all')])
    .optional()
    .describe('read: a ledger or all (default). append: a stored ledger (not needs_you).'),
  scope: NeedsYouScope.optional().describe(
    'Needs you (current term only): seat (default, seat-linked chats) or all chats.',
  ),
  historyAfterRevision: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('read a stored ledger: also return writes after this revision (max 50).'),
  expectedRevision: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      'append: revision from your latest read. A mismatch is rejected; reread and reapply.',
    ),
  requestId: z
    .uuid()
    .optional()
    .describe('append: new UUID per write; reuse unchanged only to retry this exact write.'),
  source: text(500)
    .optional()
    .describe('append: where this came from (PR Watch event, message link, check-in).'),
  entries: z.array(SeatLedgerEntryInput).min(1).max(50).optional(),
});
export type LedgerToolInput = z.infer<typeof LedgerToolInput>;
export type LedgerReadRequest = {
  action: 'read';
  seatId?: string;
  ledger: SeatLedgerName | 'all';
  /** Omitted means the tool's default (seat-linked chats for agents). */
  scope?: NeedsYouScope;
  historyAfterRevision?: number;
};
export type LedgerAppendRequest = {
  action: 'append';
  seatId?: string;
  ledger: StoredSeatLedgerName;
  expectedRevision: number;
  requestId: string;
  source: string;
  entries: Array<z.infer<typeof SeatLedgerEntryInput>>;
};
export type LedgerBindingRequest = {
  action: 'request_binding';
  seatId: string;
  role: 'term' | 'worker';
  workerRole?: string;
  reason: string;
  requestId: string;
  predecessors: SeatPredecessorInput[];
};
export function parseLedgerToolInput(
  input: unknown,
):
  | { ok: true; request: LedgerReadRequest | LedgerAppendRequest | LedgerBindingRequest }
  | { ok: false; issue: string } {
  const parsed = LedgerToolInput.safeParse(input);
  if (!parsed.success)
    return { ok: false, issue: parsed.error.issues[0]?.message ?? 'Invalid input' };
  const value = parsed.data;
  if (value.action !== 'request_binding' && (value.role || value.workerRole || value.predecessors))
    return { ok: false, issue: 'role, workerRole and predecessors belong to request_binding' };
  if (value.action === 'request_binding') {
    if (!value.seatId || !value.role || !value.reason || !value.requestId)
      return { ok: false, issue: 'request_binding needs seatId, role, reason and requestId' };
    if (value.ledger || value.entries || value.expectedRevision !== undefined)
      return { ok: false, issue: 'request_binding takes no ledger, entries or expectedRevision' };
    if (value.role === 'worker' && value.predecessors?.length)
      return { ok: false, issue: 'predecessors apply to a term request' };
    return {
      ok: true,
      request: {
        action: 'request_binding',
        seatId: value.seatId,
        role: value.role,
        workerRole: value.workerRole,
        reason: value.reason,
        requestId: value.requestId,
        predecessors: value.predecessors ?? [],
      },
    };
  }
  if (value.action === 'read') {
    if (value.expectedRevision !== undefined || value.entries || value.requestId)
      return { ok: false, issue: 'read takes no expectedRevision, requestId or entries' };
    return {
      ok: true,
      request: {
        action: 'read',
        seatId: value.seatId,
        ledger: value.ledger ?? 'all',
        scope: value.scope,
        historyAfterRevision: value.historyAfterRevision,
      },
    };
  }
  const ledger = StoredSeatLedgerName.safeParse(value.ledger);
  if (!ledger.success) return { ok: false, issue: 'append needs a stored ledger (not needs_you)' };
  if (value.expectedRevision === undefined || !value.requestId || !value.source || !value.entries)
    return { ok: false, issue: 'append needs expectedRevision, requestId, source and entries' };
  return {
    ok: true,
    request: {
      action: 'append',
      seatId: value.seatId,
      ledger: ledger.data,
      expectedRevision: value.expectedRevision,
      requestId: value.requestId,
      source: value.source,
      entries: value.entries,
    },
  };
}

/**
 * Term rotation contract (slice 4).
 *
 * A new term starts automatically, with no approval, when the current term
 * reaches SEAT_ROTATION_CONTEXT_THRESHOLD of its context limit (before any
 * compaction), or SEAT_STUCK_ROTATION_MS after its turn became stuck. The
 * threshold trigger waits for a check-in boundary (the term idle, no approval
 * pending) and a minimum term length, unless the context is already at the
 * compaction guard or a compaction has happened. Stuck turns rotate regardless.
 */
export const SEAT_ROTATION_CONTEXT_THRESHOLD = SEAT_ROTATION_CONTEXT_PERCENT / 100;
/** Rotate even inside the minimum term length from here: compaction is near. */
export const SEAT_ROTATION_COMPACTION_GUARD = 0.85;
export const SEAT_STUCK_ROTATION_MS = 5 * 60_000;
export const SEAT_MIN_TERM_MS = 2 * 60 * 60_000;
/** Waits between rotation attempts after a failure (the last one repeats). */
export const SEAT_ROTATION_RETRY_DELAYS_MS = [1, 2, 5, 10, 15, 30].map((m) => m * 60_000);

// Worker rotation (docs/features/worker-rotation.md).
/** A worker generation runs at least this long before context rotates it (no flapping). */
export const SEAT_WORKER_MIN_GENERATION_MS = 30 * 60_000;
/** Worker rotations in flight per seat at once; the rest wait for a later tick. */
export const SEAT_WORKER_ROTATIONS_IN_FLIGHT = 2;
/** The flush turn may run this long before its outcome is recorded as stale. */
export const SEAT_WORKER_FLUSH_LIMIT_MS = 20 * 60_000;
/** After this long on hold, a rotation that provably admitted nothing is deferred. */
export const SEAT_WORKER_ROTATION_HOLD_MS = 30 * 60_000;
/** A worker with no turn for this long and nothing pending is not rotated. */
export const SEAT_WORKER_RECENT_TURN_MS = 24 * 60 * 60_000;

export const SeatRotationTrigger = z.enum(['context', 'compaction', 'stuck', 'manual']);
export type SeatRotationTrigger = z.infer<typeof SeatRotationTrigger>;
/** How a worker's flush turn ended: it wrote its row during the turn
 * (`fresh`), settled without a row write, failed or timed out (`stale`), or
 * could not run a turn at all (`skipped`). */
export type SeatWorkerFlushOutcome = 'fresh' | 'stale' | 'skipped';
/**
 * flushing (workers only): the worker writes its row and pushes local work
 *   to a handover branch; it is held from the flush prompt's admission.
 * deferred (workers only): the hold was released because the launch provably
 *   admitted nothing; the next attempt starts again from flushing.
 * planned: handover built, nothing created yet.
 * launching: the new chat is being prepared (its launch identity is retained).
 * term_committed: the new chat holds the seat; check-ins may not have moved yet.
 * worker_committed (workers only): the successor is the worker (row, lineage and
 *   Merge queue owners moved in one transaction); moves may not have landed yet.
 * completed: check-ins, PR Watch and routing follow the new term.
 * superseded: another term took the seat first; this rotation holds nothing.
 */
export const SeatRotationState = z.enum([
  'flushing',
  'deferred',
  'planned',
  'launching',
  'term_committed',
  'worker_committed',
  'completed',
  'superseded',
]);
export type SeatRotationState = z.infer<typeof SeatRotationState>;

/** What moved with the seat. */
export interface SeatRotationMoves {
  timers: string[];
  queuedMessages: number;
  prSubscriptions: string[];
  /** Auto-fix runs commands in its chat; it is revoked, never carried silently. */
  autoFixRevoked: string[];
  /** Subscriptions left behind (for example the new chat already watches that PR). */
  prSkipped: Array<{ id: string; reason: string }>;
  /** PR Watch is waiting to bind the new chat since this time (retried). */
  prPendingSince?: number | null;
  /** An Incident is open for a PR Watch move that stayed pending. */
  prIncident?: boolean;
  /** Worker rotations: the flush Incident was resolved by the successor's first report. */
  flushResolved?: boolean;
  /** Worker rotations: when the retired predecessor's runtime was closed
   * (after every move landed and it was idle). */
  predecessorClosedAt?: number | null;
}
export interface SeatRotationReceipt {
  /** Handover id shown in the new chat: h-<first 8 hex of the rotation id>. */
  handoverId: string;
  rotationId: string;
  seat: string;
  fromTerm: number;
  toTerm: number;
  fromChatId: string;
  toChatId: string;
  trigger: SeatRotationTrigger;
  reason: string;
  startedAt: number;
  completedAt: number;
  ledgerRevisions: Record<StoredSeatLedgerName, number> | null;
  snapshot: SeatSnapshotReceipt | null;
  /** The handover command in the new chat: acknowledged by the provider,
   * admitted (its turn is the chat's own), or recorded with a failure. */
  handover: 'accepted' | 'admitted' | 'failed';
  moves: SeatRotationMoves;
  /** Absent on term receipts recorded before worker rotation. */
  subject?: 'term' | 'worker';
  /** Worker rotations: who handed over to whom, and how the flush went.
   * fromTerm/toTerm then hold the worker generations. */
  worker?: {
    fromChatId: string;
    toChatId: string;
    role: string;
    flush: SeatWorkerFlushOutcome;
  };
}
/** What a rotation replaces: the seat's term, or one registered worker chat. */
export type SeatRotationSubject = 'term' | 'worker';
export interface SeatRotation {
  id: string;
  handoverId: string;
  seat: string;
  subject: SeatRotationSubject;
  /** The worker chat a worker rotation replaces; null for a term rotation. */
  subjectChatId: string | null;
  /** Term rotations: the ending term. Worker rotations: the worker's
   * generation (1 for the first chat of a lineage, plus one per rotation). */
  fromTerm: number;
  fromChatId: string;
  trigger: SeatRotationTrigger;
  reason: string;
  state: SeatRotationState;
  newChatId: string | null;
  attempts: number;
  lastError: { code: string; message: string; at: number } | null;
  nextAttemptAt: number | null;
  createdAt: number;
  updatedAt: number;
  receipt: SeatRotationReceipt | null;
}
/** The seat's rotation state for the seat row, Today card and stuck banner. */
export interface SeatRotationStatus {
  seat: string;
  term: number | null;
  termChatId: string | null;
  /** Context use of the current term (0..1), null when not reported. */
  context: number | null;
  /** The current term's turn has had an unconfirmed outcome since this time. */
  stuckSince: number | null;
  /** When the automatic rotation will start (stuck: stuckSince + 5 min). */
  rotatesAt: number | null;
  /** Why a due rotation waits: min_term, busy, or manual (the seat's policy:
   * the operator starts it). */
  waiting: 'min_term' | 'busy' | 'manual' | null;
  /** The open rotation, or the latest one when none is open. */
  rotation: SeatRotation | null;
  /** "Settle and continue" stays disabled until settling a stuck seat turn is supported. */
  settleAvailable: false;
}
/**
 * One worker's rotation state (Seat info's Workers meters, the Rotate action
 * and the Needs you item for a due manual rotation). Derived at read time.
 */
export interface SeatWorkerRotationStatus {
  chatId: string;
  /** Context use (0..1), null when not reported. */
  context: number | null;
  /** Completed compactions in this generation (and since automatic worker
   * rotation was switched on); null when not reported. */
  compactions: number | null;
  /** How many of them rotate this worker: 1 for Claude, else the seat's limit. */
  compactionLimit?: number;
  /** Due now (automatic seats start it on the next tick). */
  trigger: SeatRotationTrigger | null;
  reason: string | null;
  /** Why a due rotation waits; ineligible: nothing for a successor to continue
   * (or not observable), so it is shown but never rotated automatically;
   * unavailable: this worker's state could not be read (logged). */
  waiting:
    'min_term' | 'busy' | 'manual' | 'landing' | 'stuck' | 'ineligible' | 'unavailable' | null;
  /** The open rotation, or the latest one when none is open. */
  rotation: SeatRotation | null;
}
/**
 * A chat's place in a seat: the current term, a former (read-only) term, or a
 * former worker that left the Workers ledger through a rotation (with its
 * successor) or retirement. Current workers have no chat role.
 */
export type SeatChatRole =
  | {
      seat: string;
      title: string;
      role: 'term' | 'former_term';
      term: number;
      currentTerm: number | null;
      currentChatId: string | null;
    }
  | {
      seat: string;
      title: string;
      role: 'former_worker';
      retirement: SeatWorkerRetirement;
      currentTerm: number | null;
      currentChatId: string | null;
    };
/** Why a worker left the Workers ledger: rotated to a successor, or retired idle. */
export type SeatWorkerRetirementReason = 'rotation' | 'idle';
/** A worker's lineage record: it left the seat at `at`, continued by `successorChatId`. */
export interface SeatWorkerRetirement {
  seat: string;
  chatId: string;
  successorChatId: string | null;
  rotationId: string | null;
  reason: SeatWorkerRetirementReason;
  at: number;
}
/**
 * A chat that left a seat's work: a former term or a retired worker. The
 * default chat list leaves these out behind "Show retired" (decision 3 of
 * docs/features/worker-rotation.md). An idle-retired worker used again after
 * its retirement is listed as usual.
 */
export interface SessionSeatRetired {
  seat: string;
  seatTitle: string;
  role: 'former_term' | 'former_worker';
  /** The chat that continues its work, when there is one. */
  successorChatId: string | null;
  at: number;
}
/** Peer address that names a seat rather than one chat: `seat:<id>`. */
export const SEAT_ADDRESS_PREFIX = 'seat:';
export function seatHandoverId(rotationId: string) {
  return `h-${rotationId.replace(/-/g, '').slice(0, 8)}`;
}
