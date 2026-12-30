import { isWaitingPrompt } from '@mitzo/protocol';

/** Largest page a client may request. */
export const MAX_TRANSCRIPT_PAGE = 500;

interface PagedMessage {
  messageId: string;
  role?: string;
  commandState?: string;
  queuedBehindTurn?: boolean;
  steersMessageId?: string;
  startedSeq?: number;
  replyToMessageId?: string;
  symposiumProvenance?: unknown;
  agentMessage?: { message?: { commandId?: string } };
}

export interface TranscriptPageBounds {
  limit: number;
  /** Return only messages that started before this sequence number. */
  before?: number;
}

/**
 * Select the newest `limit` messages of a projected transcript, which is
 * ordered by start sequence with unsequenced (hoisted) rows first. The page
 * boundary is the start sequence of its oldest row, so a later request for
 * older rows is stable while new turns append. Unsequenced rows and rows that
 * share the boundary sequence are never split across pages. Reply originals
 * outside the page are returned separately so quotes can still resolve.
 *
 * The newest page also reaches back to an operator prompt that is still
 * waiting, so a long turn cannot push it out of "Up next" after a reload.
 * `held` reports the prompts the server still holds, so a stale stored state
 * never enlarges the page; when it cannot tell, the page cap is the bound.
 */
export function selectTranscriptPage<T extends PagedMessage>(
  messages: T[],
  { limit, before }: TranscriptPageBounds,
  held?: () => ReadonlySet<string> | undefined,
): { messages: T[]; olderBefore?: number; replySources?: T[] } {
  let end = messages.length;
  if (before !== undefined) while (end > 0 && (messages[end - 1].startedSeq ?? -1) >= before) end--;
  let start = Math.max(0, end - limit);
  if (before === undefined && start > 0) {
    const from = Math.max(0, end - MAX_TRANSCRIPT_PAGE);
    const older = messages.slice(from, start);
    if (older.some(isWaitingPrompt)) {
      const ids = held?.();
      const waiting = older.findIndex(
        (message) => isWaitingPrompt(message) && (!ids || ids.has(message.messageId)),
      );
      if (waiting >= 0) start = from + waiting;
    }
  }
  const boundary = () => messages[start]?.startedSeq;
  while (start > 0 && messages[start - 1].startedSeq === boundary()) start--;
  if (start > 0 && boundary() === undefined) start = 0;
  const page = messages.slice(start, end);
  // Agent message rows are also addressed by their command identity.
  const identities = (message: T) => [
    message.messageId,
    ...(message.agentMessage?.message?.commandId ? [message.agentMessage.message.commandId] : []),
  ];
  const included = new Set(page.flatMap(identities));
  const wanted = new Set(
    page.flatMap((message) =>
      !message.symposiumProvenance &&
      message.replyToMessageId &&
      !included.has(message.replyToMessageId)
        ? [message.replyToMessageId]
        : [],
    ),
  );
  const replySources = wanted.size
    ? messages.filter(
        (message) =>
          !message.symposiumProvenance &&
          identities(message).some((id) => wanted.has(id)) &&
          !included.has(message.messageId),
      )
    : [];
  return {
    messages: page,
    ...(start > 0 ? { olderBefore: boundary() } : {}),
    ...(replySources.length ? { replySources } : {}),
  };
}

/** Parse optional `limit`/`before` query values; undefined means a full read. */
export function parseTranscriptPage(query: {
  limit?: unknown;
  before?: unknown;
}): TranscriptPageBounds | undefined | 'invalid' {
  if (query.limit === undefined && query.before === undefined) return undefined;
  const parse = (value: unknown) =>
    typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : NaN;
  const limit = parse(query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TRANSCRIPT_PAGE) return 'invalid';
  if (query.before === undefined) return { limit };
  const before = parse(query.before);
  return Number.isSafeInteger(before) && before > 0 ? { limit, before } : 'invalid';
}
