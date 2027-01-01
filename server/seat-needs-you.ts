import {
  DISK_PAGE_PATH,
  diskNotice,
  type DiskFloorReading,
  type InboxQuery,
  type MitzoNotification,
  type NeedsYouItem,
  type NeedsYouScope,
  type NeedsYouView,
  type SessionTimer,
} from '@mitzo/protocol';
import { createHash } from 'node:crypto';
import type { SeatStore } from './seat-store.js';
import type { NeedsYouDismissal } from './notification-store.js';
import { createLogger } from './logger.js';

const log = createLogger('needs-you');

/** A derived item's dismiss identity: a change to what it says, or a new
 * occurrence (its start, `createdAt`), shows it again. */
export function derivedFingerprint(
  item: Pick<NeedsYouItem, 'kind' | 'title' | 'detail' | 'createdAt'>,
): string {
  return createHash('sha256')
    .update(JSON.stringify([item.kind, item.title, item.detail, item.createdAt]))
    .digest('hex')
    .slice(0, 16);
}

/** Seat items that show live state (time left, context use) and clear by
 * themselves. Their text changes between reads, so a dismissal could never
 * hold: like the disk item they get no fingerprint, and the dismiss route
 * refuses their ids. */
const LIVE_STATE_KINDS: ReadonlySet<NeedsYouItem['kind']> = new Set([
  'seat_authority',
  'worker_rotation_due',
]);

/** One disk item: a warning while space is low, then "Not enough disk" below the
 * floor. It is not tied to a chat: it concerns every new chat and sub-agent. */
function diskItem(reading: DiskFloorReading | undefined, now: number): NeedsYouItem[] {
  const notice = reading && diskNotice(reading);
  if (!notice) return [];
  return [
    {
      id: notice.id,
      kind: 'disk',
      title: notice.title,
      detail: notice.detail,
      relation: 'unlinked',
      chat: null,
      createdAt: now,
      ageMs: 0,
      expiresAt: null,
      expiresInMs: null,
      respond: null,
      inboxHref: null,
      disk: { freeBytes: reading.freeBytes, floorBytes: reading.floorBytes, href: DISK_PAGE_PATH },
    },
  ];
}

/** The Inbox surface this view reads. It never writes or copies Inbox rows. */
export interface NeedsYouInboxSource {
  reconcile(): void;
  store: {
    inboxFeed(query: InboxQuery, now?: number): { items: MitzoNotification[]; total: number };
    /** Dismissed items; the Inbox feed already leaves out dismissed rows. */
    needsYouDismissals?(): NeedsYouDismissal[];
    /** Rows a dismissal hides now (in Needs you, visible under Inbox policy). */
    dismissedNeedsRows?(now?: number): MitzoNotification[];
    /** Drop a derived item's dismissal that no longer matches it. */
    forgetNeedsYouDismissal?(itemId: string): boolean;
  };
}
const PAGE = 100;
/** Bound one read; the Inbox count stays authoritative beyond it. */
const MAX_ITEMS = 500;

function inPlaceDecisions(item: MitzoNotification): NeedsYouItem['respond'] {
  const request = item.request;
  if (
    item.kind !== 'approval' ||
    !item.permId ||
    !item.sessionId ||
    !request ||
    request.questions?.length ||
    request.approvalScope === 'conversation' ||
    request.reviewKind ||
    request.recoveryOnly
  )
    return null;
  return {
    method: 'POST',
    path: `/api/notifications/${encodeURIComponent(item.id)}/respond`,
    sessionId: item.sessionId,
    decisions: ['once', 'deny'],
  };
}

function detail(item: MitzoNotification): string {
  const request = item.request;
  if (request?.questions?.length) return request.questions[0]?.question ?? item.body;
  if (request) return request.description || request.toolInput.slice(0, 280) || item.body;
  return item.body;
}

export const RESUME_TIMERS_ITEM_ID = 'session-timers:resume-blocked';
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The timers item's dismiss identity: its timer set at their revisions, not
 * its scope-dependent wording. A resumed and re-blocked timer has a new
 * revision, so it shows again. */
function timerSetFingerprint(timers: SessionTimer[]): string {
  const set = timers.map((timer) => `${timer.id}:${timer.revision}`).sort();
  return createHash('sha256')
    .update(JSON.stringify(['resume', set]))
    .digest('hex')
    .slice(0, 16);
}

/** One "Resume N timers" item for every timer Mitzo stopped retrying. */
function resumeItem(
  timers: SessionTimer[],
  termChats: ReadonlySet<string>,
  workerChats: ReadonlySet<string>,
  input: { sessionTitle: (sessionId: string) => string | undefined },
  now: number,
): NeedsYouItem[] {
  if (!timers.length) return [];
  const chats = [...new Set(timers.map((timer) => timer.sessionId))];
  const relation = chats.some((id) => termChats.has(id))
    ? 'seat'
    : chats.some((id) => workerChats.has(id))
      ? 'worker'
      : 'unlinked';
  const since = Math.min(...timers.map((timer) => timer.updatedAt));
  const names = chats.map((id) => input.sessionTitle(id) || 'Untitled chat');
  const reason = timers.find((timer) => timer.lastError)?.lastError;
  return [
    {
      id: RESUME_TIMERS_ITEM_ID,
      kind: 'resume',
      fingerprint: timerSetFingerprint(timers),
      title: `Resume ${plural(timers.length, 'timer')} in ${plural(chats.length, 'chat')}`,
      detail: `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}.${reason ? ` Last error: ${reason}` : ''}`,
      relation,
      chat:
        chats.length === 1
          ? {
              id: chats[0]!,
              title: input.sessionTitle(chats[0]!) ?? null,
              href: `/chat/${encodeURIComponent(chats[0]!)}`,
            }
          : null,
      createdAt: since,
      ageMs: Math.max(0, now - since),
      expiresAt: null,
      expiresInMs: null,
      respond: null,
      inboxHref: null,
      resume: {
        method: 'POST',
        path: '/api/session-timers/resume-blocked',
        timers: timers.map((timer) => ({
          id: timer.id,
          expectedRevision: timer.revision,
          sessionId: timer.sessionId,
        })),
      },
    },
  ];
}

/**
 * Needs you: every pending decision, question or actionable Inbox item, read
 * from the notification Inbox at call time. Resolving or expiring the Inbox row
 * removes it here; nothing is duplicated into the seat store.
 *
 * Scope `all` (default) answers "what is waiting on me anywhere"; each item is
 * labelled with its relation to the seat so a UI can filter. Scope `seat` keeps
 * only items from seat term chats and chats in the Workers ledger.
 */
export function needsYouView(input: {
  seatId: string;
  seats: SeatStore;
  inbox: NeedsYouInboxSource;
  sessionTitle: (sessionId: string) => string | undefined;
  /** Blocked timers the operator may resume (none, or unavailable, is fine). */
  blockedTimers?: () => SessionTimer[];
  /** Seat-derived items (merge-ready PRs whose owner is idle or offline). */
  seatItems?: (context: {
    termChats: ReadonlySet<string>;
    workerChats: ReadonlySet<string>;
    now: number;
  }) => NeedsYouItem[];
  /** Workers offline past the idle period whose open PRs no live worker
   * watches (seat-worker-retirement.ts); a separate source, so a failure here
   * never hides merge-ready items. */
  orphanedItems?: (now: number) => NeedsYouItem[];
  /** Workers held 15 min or more for a rotation whose successor cannot start
   * (seat-rotation.ts heldWorkerItems); its own source, like orphanedItems. */
  heldItems?: (now: number) => NeedsYouItem[];
  /** Workers due under a manual worker policy, and Telos items to reassign
   * after a rotation (SeatRotationService.dueWorkerItems); its own source.
   * `unavailable`: some worker could not be read, so its item may be missing. */
  rotationItems?: (now: number) => { items: NeedsYouItem[]; unavailable: boolean };
  /** Seat automation about to stop, or stopped, for want of a current
   * operator login (seat-authority.ts); its own source, like heldItems. */
  authorityItems?: (now: number) => NeedsYouItem[];
  /** Free space against the floor now; an unreadable volume adds no item. */
  diskFloor?: () => DiskFloorReading | undefined;
  scope?: NeedsYouScope;
  now?: number;
}): NeedsYouView {
  const now = input.now ?? Date.now();
  // Inbox spans work chats. A personal seat sees only its own chats' requests,
  // which the label policy keeps free of work data.
  const personal = input.seats.seat(input.seatId).seatClass === 'personal';
  const scope = personal ? 'seat' : (input.scope ?? 'all');
  const termChats = new Set(input.seats.terms(input.seatId).map((term) => term.chatId));
  const workerChats = new Set(
    input.seats.ledger(input.seatId, 'workers').entries.map((entry) => entry.data.chatId),
  );
  // A failing seat-derived source never hides Inbox requests: report it and
  // mark it unavailable in the view instead.
  const unavailable: NonNullable<NeedsYouView['unavailable']> = [];
  let seatItems: NeedsYouItem[] = [];
  try {
    seatItems = input.seatItems?.({ termChats, workerChats, now }) ?? [];
  } catch (error) {
    unavailable.push('merge_ready');
    log.error('Merge-ready items unavailable for Needs you', {
      stage: 'needs_you',
      code: 'merge_ready_unavailable',
      seatId: input.seatId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    seatItems = seatItems.concat(input.orphanedItems?.(now) ?? []);
  } catch (error) {
    unavailable.push('orphaned_prs');
    log.error('Orphaned-PR items unavailable for Needs you', {
      stage: 'needs_you',
      code: 'orphaned_prs_unavailable',
      seatId: input.seatId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    seatItems = seatItems.concat(input.heldItems?.(now) ?? []);
  } catch (error) {
    unavailable.push('worker_held');
    log.error('Held-worker items unavailable for Needs you', {
      stage: 'needs_you',
      code: 'worker_held_unavailable',
      seatId: input.seatId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    const rotation = input.rotationItems?.(now);
    seatItems = seatItems.concat(rotation?.items ?? []);
    // Partial: the readable workers' items stay; the source is still named
    // (each unreadable worker was logged where it failed).
    if (rotation?.unavailable) unavailable.push('worker_rotation');
  } catch (error) {
    unavailable.push('worker_rotation');
    log.error('Worker rotation items unavailable for Needs you', {
      stage: 'needs_you',
      code: 'worker_rotation_unavailable',
      seatId: input.seatId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    seatItems = seatItems.concat(input.authorityItems?.(now) ?? []);
  } catch (error) {
    unavailable.push('seat_authority');
    log.error('Seat authority item unavailable for Needs you', {
      stage: 'needs_you',
      code: 'seat_authority_unavailable',
      seatId: input.seatId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  input.inbox.reconcile();
  // Dismissal only hides: an item whose content changed shows again.
  const dismissed = new Map(
    (input.inbox.store.needsYouDismissals?.() ?? []).map((d) => [d.itemId, d.fingerprint]),
  );
  const pending: MitzoNotification[] = [];
  for (let offset = 0; offset < MAX_ITEMS; offset += PAGE) {
    const page = input.inbox.store.inboxFeed(
      {
        view: 'needs',
        query: '',
        source: '',
        type: '',
        status: '',
        age: 'any',
        limit: PAGE,
        offset,
      },
      now,
    );
    pending.push(...page.items);
    if (page.items.length < PAGE || offset + PAGE >= page.total) break;
  }
  const fromRow = (item: MitzoNotification): NeedsYouItem => {
    // An unanswered question no longer has a deadline: it waits for the operator.
    const expiresAt = item.unanswered ? undefined : item.expiresAt;
    const sessionId = item.sessionId;
    const related = item.relatedSessionId;
    // A chat the seat started but never registered belongs to the seat
    // through its requester (a stopped StartSession child, for example).
    const relation = !sessionId
      ? 'unlinked'
      : termChats.has(sessionId)
        ? 'seat'
        : workerChats.has(sessionId)
          ? 'worker'
          : related && (termChats.has(related) || workerChats.has(related))
            ? 'worker'
            : 'unlinked';
    return {
      id: item.id,
      kind: item.kind === 'approval' || item.kind === 'question' ? item.kind : 'inbox',
      title: item.title,
      detail: detail(item),
      fingerprint: item.fingerprint,
      relation,
      chat: sessionId
        ? {
            id: sessionId,
            title: input.sessionTitle(sessionId) ?? null,
            href: `/chat/${encodeURIComponent(sessionId)}`,
          }
        : null,
      createdAt: item.createdAt,
      ageMs: Math.max(0, now - item.createdAt),
      expiresAt: expiresAt ?? null,
      expiresInMs: expiresAt === undefined ? null : Math.max(0, expiresAt - now),
      respond: inPlaceDecisions(item),
      inboxHref: item.inboxFilename
        ? `/inbox?item=${encodeURIComponent(item.inboxFilename)}`
        : null,
      ...(item.unanswered ? { unanswered: true as const } : {}),
    };
  };
  const live = (item: MitzoNotification) =>
    item.unanswered ||
    (item.resolvedAt === null && (item.expiresAt === undefined || item.expiresAt > now));
  const inScope = (item: NeedsYouItem) => scope === 'all' || item.relation !== 'unlinked';
  const hidden: NeedsYouItem[] = (input.inbox.store.dismissedNeedsRows?.(now) ?? [])
    .filter(live)
    .map(fromRow);
  const blocked = input.blockedTimers?.() ?? [];
  const allTimers = blocked.length ? timerSetFingerprint(blocked) : undefined;
  const items = pending
    .filter(live)
    .map(fromRow)
    .concat(
      resumeItem(
        // Seat scope: one tap must never resume a timer outside the seat's chats.
        blocked.filter(
          (timer) =>
            scope === 'all' || termChats.has(timer.sessionId) || workerChats.has(timer.sessionId),
        ),
        termChats,
        workerChats,
        input,
        now,
      ),
    )
    .concat(
      seatItems.map((item) =>
        LIVE_STATE_KINDS.has(item.kind) ? item : { ...item, fingerprint: derivedFingerprint(item) },
      ),
    )
    .filter((item) => {
      const stored = dismissed.get(item.id);
      if (stored === undefined) return true;
      // The timers item is keyed by its timer set; a dismissal of the full set
      // also hides a seat's subset of it.
      const timers = item.id === RESUME_TIMERS_ITEM_ID;
      if (stored === item.fingerprint || (timers && stored === allTimers)) {
        hidden.push(item);
        return false;
      }
      // An item that changed or recurred: its dismissal hides nothing now.
      // The timers dismissal may come from another scope's subset, so it is
      // never forgotten here; old ones are pruned after 14 days.
      if (!timers) input.inbox.store.forgetNeedsYouDismissal?.(item.id);
      return true;
    })
    .filter(inScope)
    .sort(
      (a, b) =>
        (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id),
    );
  // A blocker for every new chat (the seat's own included), so it leads in both scopes.
  const all = [...diskItem(input.diskFloor?.(), now), ...items];
  const dismissedItems = hidden.filter(inScope);
  return {
    ledger: 'needs_you',
    seat: input.seatId,
    scope,
    generatedAt: now,
    count: all.length,
    items: all,
    ...(dismissedItems.length ? { dismissed: dismissedItems } : {}),
    ...(unavailable.length ? { unavailable } : {}),
  };
}
