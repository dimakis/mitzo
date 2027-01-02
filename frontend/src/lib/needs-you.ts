import {
  DISK_PAGE_PATH,
  diskNotice,
  type DiskFloorReading,
  type MitzoNotification,
  type NeedsYouItem,
  type NeedsYouView,
} from '@mitzo/protocol';
import { approvalPresentation } from './approval-presentation';
import { inboxSource, inboxTitle } from './unified-inbox';

/** Under this many milliseconds left, an expiring request is shown as urgent. */
export const NEEDS_YOU_URGENT_MS = 2 * 60_000;

export type NeedsYouDecision = 'once' | 'deny';

export interface NeedsYouEntry {
  /** Notification id; decisions go to its existing respond route. */
  id: string;
  kind: NeedsYouItem['kind'];
  /** What is being asked, in the request's own words. */
  asked: string;
  /** Short context: the command, URL or path, or the request summary. */
  excerpt?: string;
  /** Readable name of the chat (or Inbox source) the request belongs to. */
  where: string;
  relation?: NeedsYouItem['relation'];
  createdAt: number;
  expiresAt?: number;
  /** Where one tap takes the user to answer in context. */
  target: string;
  targetLabel: string;
  /** Present only where the existing authority model allows answering outside the chat. */
  respond: { sessionId: string; decisions: NeedsYouDecision[] } | null;
  /** kind `resume`: the exact blocked timers one tap resumes. */
  resume?: { path: string; timers: Array<{ id: string; expectedRevision: number }> };
  /** kind `worker_rotation_due`: the seat route one tap starts the rotation with. */
  rotate?: { path: string };
  /** kind `question`: its card expired before anyone answered; answer it in the chat. */
  unanswered?: true;
  /** Dismiss identity (NeedsYouItem.fingerprint); absent when it cannot be dismissed. */
  fingerprint?: string;
}

type NeedsYouSource = NonNullable<NeedsYouView['unavailable']>[number];
/** Every seat-derived source that can fail; a new one fails to compile until it has copy. */
const UNAVAILABLE_COPY: Record<NeedsYouSource, string> = {
  merge_ready: 'ready PRs couldn’t be checked',
  orphaned_prs: 'offline workers’ PRs couldn’t be checked',
  worker_held: 'held workers couldn’t be checked',
  worker_rotation: 'worker rotations couldn’t be checked',
  seat_authority: 'seat sign-in couldn’t be checked',
};

/** The Needs you caption's missing sources, so a failed source never disappears silently. */
export function needsYouUnavailableCopy(unavailable: NeedsYouView['unavailable']): string {
  return (unavailable ?? []).map((source) => ` · ${UNAVAILABLE_COPY[source]}`).join('');
}

/** Only the same-origin Rotate worker route is followed. */
const ROTATE_PATH = /^\/api\/seats\/[^/?#]+\/workers\/[^/?#]+\/rotate$/;

const TYPE_LABELS: Record<NeedsYouItem['kind'], string> = {
  approval: 'Approval',
  question: 'Question',
  inbox: 'Inbox',
  resume: 'Timers',
  merge_ready: 'Merge queue',
  orphaned_prs: 'Workers',
  worker_held: 'Workers',
  worker_rotation_due: 'Workers',
  worker_telos_reassign: 'Workers',
  seat_authority: 'Sign-in',
  disk: 'Disk',
};

const DISK_TARGET_LABEL = 'See what can be reclaimed';

/** The disk row (low, or not enough): from the seat view, or from the live reading when
 * Needs you falls back to Inbox (no seat). One row either way. */
export function diskEntry(reading: DiskFloorReading, now: number): NeedsYouEntry | null {
  const notice = diskNotice(reading);
  if (!notice) return null;
  return {
    id: notice.id,
    kind: 'disk',
    asked: notice.title,
    excerpt: notice.detail,
    where: 'Mitzo',
    relation: 'unlinked',
    createdAt: now,
    target: DISK_PAGE_PATH,
    targetLabel: DISK_TARGET_LABEL,
    respond: null,
  };
}

/** Adds the live disk row unless the seat view already carries it; it always leads. */
export function withDiskEntry(
  entries: NeedsYouEntry[],
  reading: DiskFloorReading | null | undefined,
  now: number,
): NeedsYouEntry[] {
  if (entries.some((entry) => entry.kind === 'disk')) {
    const disk = entries.filter((entry) => entry.kind === 'disk');
    return [...disk, ...entries.filter((entry) => entry.kind !== 'disk')];
  }
  const entry = reading ? diskEntry(reading, now) : null;
  return entry ? [entry, ...entries] : entries;
}
export const needsYouType = (entry: NeedsYouEntry) => TYPE_LABELS[entry.kind];

const DECISIONS: readonly NeedsYouDecision[] = ['once', 'deny'];

/** From the seat store's Needs you view (slice 1), which owns in-place eligibility. */
export function entryFromSeatItem(
  item: NeedsYouItem,
  chatTitles: ReadonlyMap<string, string>,
): NeedsYouEntry {
  // Only the same-origin Disk page is followed.
  if (item.kind === 'disk')
    return {
      id: item.id,
      kind: 'disk',
      asked: item.title,
      ...(item.detail.trim() ? { excerpt: item.detail } : {}),
      where: 'Mitzo',
      relation: item.relation,
      createdAt: item.createdAt,
      target: DISK_PAGE_PATH,
      targetLabel: DISK_TARGET_LABEL,
      respond: null,
    };
  const where =
    item.chat?.title ||
    (item.chat && chatTitles.get(item.chat.id)) ||
    (item.kind === 'inbox' ? 'Inbox' : 'Untitled chat');
  const decisions = (item.respond?.decisions ?? []).filter((d) => DECISIONS.includes(d));
  // Only same-origin chat links are followed; anything else falls back to Inbox.
  const firstTimerChat = item.kind === 'resume' ? item.resume?.timers[0]?.sessionId : undefined;
  const chatHref = item.chat?.href.startsWith('/chat/')
    ? item.chat.href
    : firstTimerChat
      ? `/chat/${encodeURIComponent(firstTimerChat)}`
      : null;
  const inboxHref = item.inboxHref?.startsWith('/inbox') ? item.inboxHref : null;
  return {
    id: item.id,
    kind: item.kind,
    asked: item.title,
    ...(item.detail.trim() ? { excerpt: item.detail } : {}),
    where,
    relation: item.relation,
    createdAt: item.createdAt,
    ...(item.expiresAt === null ? {} : { expiresAt: item.expiresAt }),
    target: chatHref ?? inboxHref ?? `/inbox?notice=${encodeURIComponent(item.id)}`,
    targetLabel: chatHref ? 'Open chat' : 'Open in Inbox',
    respond:
      item.respond && decisions.length ? { sessionId: item.respond.sessionId, decisions } : null,
    // Only the same-origin timer route is followed.
    ...(item.kind === 'resume' &&
    item.resume?.path === '/api/session-timers/resume-blocked' &&
    item.resume.timers.length
      ? {
          resume: {
            path: item.resume.path,
            timers: item.resume.timers.map(({ id, expectedRevision }) => ({
              id,
              expectedRevision,
            })),
          },
        }
      : {}),
    ...(item.kind === 'worker_rotation_due' && item.rotate && ROTATE_PATH.test(item.rotate.path)
      ? { rotate: { path: item.rotate.path } }
      : {}),
    ...(item.kind === 'question' && item.unanswered ? { unanswered: true as const } : {}),
    ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
  };
}

export interface ResumeTimersResult {
  results?: Array<{ id: string; outcome: 'resumed' | 'refused'; error?: string }>;
}

const ROTATE_UNCERTAIN =
  'Mitzo couldn’t confirm the rotation started. Refresh before trying again.';

/**
 * Rotate now that did not succeed: the diagnostic code (the server's stable
 * code when it sent one) and the copy. A 4xx refusal with a stable code is
 * definite, so it says "Not started", as does seat_rotation_unavailable (the
 * route answers it before doing anything). A lost reply, a codeless error page
 * or any other 5xx (seat_store_unavailable may follow a planned rotation)
 * leaves the outcome unknown. A non-string message is never rendered.
 */
export function rotateFailure(status: number, body: unknown): { code: string; text: string } {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const serverCode = typeof record.code === 'string' ? record.code : null;
  const message = typeof record.message === 'string' ? record.message.trim() : '';
  const code = serverCode ?? (status ? `http_${status}` : 'no_response');
  if (status === 401 || status === 403)
    return { code, text: 'Sign in again to rotate this worker.' };
  const definite =
    !!serverCode && ((status >= 400 && status < 500) || serverCode === 'seat_rotation_unavailable');
  if (!definite) return { code, text: ROTATE_UNCERTAIN };
  if (message) return { code, text: `Not started: ${message}` };
  if (serverCode === 'seat_rotation_unavailable')
    return {
      code,
      text: `Not started: worker rotation isn’t available right now (${serverCode}).`,
    };
  return { code, text: `Not started (${serverCode}).` };
}

/** Stable copy after a one-tap resume; partial refusals name how many remain. */
export function resumeOutcomeCopy(result: ResumeTimersResult, requested: number): string {
  const results = result.results ?? [];
  const resumed = results.filter((r) => r.outcome === 'resumed').length;
  const refused = results.filter((r) => r.outcome === 'refused');
  if (!refused.length) return `Resumed ${resumed} of ${requested} timers.`;
  return `Resumed ${resumed} of ${requested} timers. ${refused.length} could not resume: ${refused[0]!.error ?? 'refused'}`;
}

const EXCERPT_FIELDS = ['command', 'url', 'file_path', 'path', 'query', 'description'] as const;
const EXCERPT_LENGTH = 120;

/** A one-line glance at the request input. The full input is reviewed before any decision. */
export function inputExcerpt(item: MitzoNotification): string | undefined {
  const request = item.request;
  if (!request || request.questions?.length) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(request.toolInput);
  } catch {
    return undefined; // Non-JSON input has no field to excerpt; the review shows it in full.
  }
  if (!data || typeof data !== 'object') return undefined;
  for (const field of EXCERPT_FIELDS) {
    const value = (data as Record<string, unknown>)[field];
    if (typeof value !== 'string' || !value.trim()) continue;
    const line = value.replace(/\s+/g, ' ').trim();
    return line.length > EXCERPT_LENGTH ? `${line.slice(0, EXCERPT_LENGTH - 1)}…` : line;
  }
  return undefined;
}

/**
 * Fallback while the seat store is unavailable: the same Inbox requests, with
 * the seat contract's conservative rule. Only single-request approvals can be
 * answered (Allow once or Deny); questions, conversation access and host
 * reviews (Telos source, recovery-only saves) stay in their chat.
 */
export function entryFromNotification(
  item: MitzoNotification,
  chatTitles: ReadonlyMap<string, string>,
): NeedsYouEntry {
  if (item.inbox)
    return {
      id: item.id,
      kind: 'inbox',
      asked: inboxTitle(item),
      where: inboxSource(item.inbox.agent),
      createdAt: item.createdAt,
      target: item.inboxFilename
        ? `/inbox?item=${encodeURIComponent(item.inboxFilename)}`
        : `/inbox?notice=${encodeURIComponent(item.id)}`,
      targetLabel: 'Open in Inbox',
      respond: null,
      ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
    };
  const request = item.request;
  const question = item.kind === 'question' || !!request?.questions?.length;
  const answerable =
    !question &&
    !!item.permId &&
    !!item.sessionId &&
    !!request &&
    !request.reviewKind &&
    !request.recoveryOnly &&
    request.approvalScope !== 'conversation';
  const excerpt = inputExcerpt(item);
  return {
    id: item.id,
    kind: question ? 'question' : 'approval',
    asked: question
      ? request?.questions?.[0]?.question || item.title
      : (request && approvalPresentation(request.toolInput, request.toolName).heading) ||
        item.title,
    ...(excerpt ? { excerpt } : {}),
    where:
      (item.sessionId && chatTitles.get(item.sessionId)) ||
      // Session requests carry the chat title in their body when they are created.
      (item.permId && item.body) ||
      'Untitled chat',
    createdAt: item.createdAt,
    // An unanswered question has no deadline left; it waits for the operator.
    ...(item.unanswered
      ? { unanswered: true as const }
      : item.expiresAt === undefined
        ? {}
        : { expiresAt: item.expiresAt }),
    target: item.sessionId
      ? `/chat/${encodeURIComponent(item.sessionId)}`
      : `/inbox?notice=${encodeURIComponent(item.id)}`,
    targetLabel: item.sessionId ? 'Open chat' : 'Open in Inbox',
    respond: answerable ? { sessionId: item.sessionId!, decisions: [...DECISIONS] } : null,
    ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
  };
}

/** Requests that time out come first, soonest deadline first; then oldest (matches the seat view). */
export function sortNeedsYou(entries: NeedsYouEntry[]): NeedsYouEntry[] {
  return [...entries].sort((a, b) => {
    if (a.expiresAt !== undefined && b.expiresAt !== undefined) return a.expiresAt - b.expiresAt;
    if (a.expiresAt !== undefined) return -1;
    if (b.expiresAt !== undefined) return 1;
    return a.createdAt - b.createdAt;
  });
}

export function formatAge(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function formatExpiry(expiresAt: number, now: number): string {
  const left = expiresAt - now;
  if (left <= 0) return 'Expired';
  if (left < 60_000) return 'Expires in under a minute';
  const minutes = Math.floor(left / 60_000);
  if (minutes < 60) return `Expires in ${minutes}m`;
  return `Expires at ${new Date(expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

/** Stable, user-facing copy for refused or failed in-place decisions. */
export function respondFailureCopy(code: string | undefined, status: number): string {
  if (code === 'approval_not_pending' || status === 409)
    return 'This request is no longer waiting. It may have been answered in its chat or expired.';
  if (status === 401 || status === 403) return 'Sign in again to answer this request.';
  // No reply: the answer may or may not have reached Mitzo. Don't claim either outcome.
  if (status === 0)
    return 'Mitzo couldn’t confirm your answer arrived. Check the chat before answering again.';
  return 'Mitzo couldn’t save your answer. Try again or open the chat.';
}
