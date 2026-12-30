import { isAbsolute } from 'node:path';
import type { EventStore, StoredEvent } from './event-store.js';
import {
  reconstructMessages,
  replayEventsToMessages,
  replayEventsToTranscript,
  type RawSdkMessage,
  type ReplayInitialCommand,
  type RestoredMessage,
} from './conversation-transcript.js';
import { restoreOwnedVertexInitialPrompt } from './ordinary-local-vertex-replay.js';
import { createSessionEventCache } from './session-event-cache.js';
import { selectTranscriptPage, type TranscriptPageBounds } from './transcript-page.js';
import {
  annotateTranscriptAge,
  observeTranscriptAsync,
  observeTranscriptSync,
} from './transcript-observation.js';

/** Providers whose first command may be restored from retained custody. */
const OWNED_REPLAY_PROVIDERS: readonly string[] = [
  'anthropic-vertex',
  'anthropic-claude',
  'anthropic-api',
];

interface Dependencies {
  store: Pick<
    EventStore,
    | 'getSession'
    | 'getInitialCommand'
    | 'getSessionEventCursor'
    | 'getSessionEventsInRange'
    | 'getOrdinaryLocalVertexCustody'
    | 'getOrdinaryInitialCommandId'
    | 'getSendCommand'
    | 'upsertSession'
  >;
  eventCache?: Parameters<typeof createSessionEventCache>[1];
  getSessionDirs(): Promise<string[]>;
  getSessionInfo(sessionId: string, dir: string): Promise<{ cwd?: string } | null | undefined>;
  getLegacyMessages(sessionId: string, dir: string): Promise<RawSdkMessage[]>;
  getAccountMessages(
    sessionId: string,
    cwd: string,
    configDirectory: string,
  ): Promise<RawSdkMessage[]>;
  onLegacyParseError(sessionId: string, error: unknown): void;
  /** Prompts the server still holds; undefined when its queue cannot tell. */
  heldPrompts?(sessionId: string): ReadonlySet<string> | undefined;
}

/** One durable prefix per read. The store retains ownership, decoding and cursor semantics. */
export function createSessionTranscriptReader(read: Dependencies) {
  const { store } = read;
  const sessionFor = (sessionId: string) => {
    const session = store.getSession(sessionId);
    annotateTranscriptAge(session?.createdAt);
    return session;
  };
  const cache = createSessionEventCache(store, read.eventCache);
  const eventsFor = (sessionId: string, cursor?: number) =>
    observeTranscriptAsync('events_read', async (observation) => {
      const events = await cache.read(sessionId, cursor);
      observation.annotate({ 'transcript.events_count': events.length });
      return events;
    });
  const recoverWorkspace = async (sessionId: string, dirs?: string[]) => {
    const session = store.getSession(sessionId);
    if (session?.cwd) return;
    const provider = session?.accountBinding?.provider;
    if (provider && provider !== 'anthropic-vertex') return;
    for (const dir of dirs ?? (await read.getSessionDirs())) {
      try {
        const info = await read.getSessionInfo(sessionId, dir);
        if (typeof info?.cwd !== 'string' || !isAbsolute(info.cwd)) continue;
        const current = store.getSession(sessionId);
        if (!current?.cwd)
          store.upsertSession({
            sessionId,
            cwd: info.cwd,
            ...(current?.updatedAt !== undefined ? { updatedAt: current.updatedAt } : {}),
          });
        return;
      } catch {
        /* A missing legacy workspace must not prevent history reads. */
      }
    }
  };
  const projection = (
    sessionId: string,
    events: StoredEvent[],
  ): { events: StoredEvent[]; initialPrompt?: ReplayInitialCommand } => {
    const session = store.getSession(sessionId);
    // The canonical first command. A recorded or receipt-repaired identity is
    // exact; otherwise replay keeps the legacy stored text.
    const initial = store.getInitialCommand(sessionId);
    const identified = initial?.messageId ? initial : undefined;
    if (
      !session?.accountBinding ||
      !OWNED_REPLAY_PROVIDERS.includes(session.accountBinding.provider)
    )
      return { events, initialPrompt: identified ?? initial?.text ?? undefined };
    const custody = store.getOrdinaryLocalVertexCustody(sessionId);
    const command = custody ? store.getSendCommand(custody.initialCommandId) : undefined;
    const restored = restoreOwnedVertexInitialPrompt(
      events,
      session?.initialPrompt ?? undefined,
      custody && command?.sessionId === sessionId && typeof command.payload.text === 'string'
        ? {
            sessionId,
            commandId: custody.initialCommandId,
            text: command.editedText ?? command.payload.text,
          }
        : undefined,
    );
    return { events: restored.events, initialPrompt: identified ?? restored.initialPrompt };
  };
  /** Everything outside the event prefix that can change its projection. */
  const projectionInputs = (sessionId: string) => {
    const session = store.getSession(sessionId);
    // Only these providers consult custody during projection (see `projection`).
    const custody = OWNED_REPLAY_PROVIDERS.includes(session?.accountBinding?.provider ?? '')
      ? store.getOrdinaryLocalVertexCustody(sessionId)
      : undefined;
    const command = custody ? store.getSendCommand(custody.initialCommandId) : undefined;
    return JSON.stringify([
      store.getInitialCommand(sessionId) ?? null,
      session?.accountBinding?.provider ?? null,
      session?.initialPrompt ?? null,
      custody?.initialCommandId ?? null,
      command?.sessionId ?? null,
      command?.payload.text ?? null,
    ]);
  };
  const project = <T>(
    sessionId: string,
    events: StoredEvent[],
    work: (events: StoredEvent[], initialPrompt?: ReplayInitialCommand) => T,
  ) =>
    observeTranscriptSync('projection', (observation) => {
      // Each projected transcript is serialized, never mutated, so an
      // identical prefix and identical metadata can share one projection.
      const through = events.length ? events[events.length - 1].seq : 0;
      let computed = false;
      const value = cache.memo(
        sessionId,
        through,
        JSON.stringify([
          work === replayEventsToMessages ? 'messages' : 'transcript',
          events.length,
          projectionInputs(sessionId),
        ]),
        () => {
          computed = true;
          const selected = projection(sessionId, events);
          return work(selected.events, selected.initialPrompt);
        },
      );
      observation.annotate({ 'transcript.projection_cached': !computed });
      return value;
    });
  const legacyMessages = (sessionId: string) =>
    observeTranscriptAsync('legacy_read', async () => {
      const session = store.getSession(sessionId);
      if (session?.accountBinding?.provider === 'anthropic-claude') {
        const custody = store.getOrdinaryLocalVertexCustody(sessionId);
        // A chat Mitzo created whose first command never reached Claude (for
        // example its workspace was refused below the free-space floor) has no
        // account history yet. It reads as empty, so the chat shows its retained
        // send failure instead of "Could not load this conversation".
        if (!custody && store.getOrdinaryInitialCommandId(sessionId)) return [];
        if (
          !custody ||
          !('kind' in custody.credentialAuthority) ||
          custody.credentialAuthority.kind !== 'claude-host-login' ||
          !session.cwd
        )
          throw Error('Claude account history unavailable');
        const messages = await read.getAccountMessages(
          custody.sdkSessionId,
          session.cwd,
          custody.credentialAuthority.config.path,
        );
        return observeTranscriptSync('projection', () => reconstructMessages(messages));
      }
      let messages: RawSdkMessage[] = [];
      const directories = [
        ...new Set(
          [store.getSession(sessionId)?.cwd, ...(await read.getSessionDirs())].filter(
            (dir): dir is string => Boolean(dir),
          ),
        ),
      ];
      for (const dir of directories) {
        try {
          messages = await read.getLegacyMessages(sessionId, dir);
          if (messages.length) {
            await recoverWorkspace(sessionId, [dir]);
            break;
          }
        } catch {
          /* Preserve the existing legacy search across configured projects. */
        }
      }
      try {
        return observeTranscriptSync('projection', () => reconstructMessages(messages));
      } catch (error) {
        read.onLegacyParseError(sessionId, error);
        return [];
      }
    });
  const paged = <T extends { messages: RestoredMessage[] }>(
    sessionId: string,
    value: T,
    page?: TranscriptPageBounds,
  ) =>
    page
      ? {
          ...value,
          ...selectTranscriptPage(value.messages, page, () => read.heldPrompts?.(sessionId)),
        }
      : value;
  return {
    async getMessages(sessionId: string, cursor?: number) {
      if (!sessionFor(sessionId)) return [];
      const events = await eventsFor(sessionId, cursor);
      if (!events.length) return cursor === undefined ? legacyMessages(sessionId) : [];
      if (cursor === undefined)
        await observeTranscriptAsync('workspace_recovery', () => recoverWorkspace(sessionId));
      return project(sessionId, events, replayEventsToMessages);
    },
    async getReconnectTranscript(sessionId: string, cursor: number, page?: TranscriptPageBounds) {
      if (!sessionFor(sessionId)) return { messages: [], current: null, currents: [] };
      return paged(
        sessionId,
        project(sessionId, await eventsFor(sessionId, cursor), replayEventsToTranscript),
        page,
      );
    },
    async getSessionTranscript(sessionId: string, page?: TranscriptPageBounds) {
      if (!sessionFor(sessionId)) return { messages: [], current: null, currents: [], cursor: 0 };
      const events = await eventsFor(sessionId);
      // Already observed an empty prefix: do not call getMessages and query it again.
      if (!events.length)
        return paged(
          sessionId,
          { messages: await legacyMessages(sessionId), current: null, currents: [], cursor: 0 },
          page,
        );
      await observeTranscriptAsync('workspace_recovery', () => recoverWorkspace(sessionId));
      return paged(
        sessionId,
        {
          ...project(sessionId, events, replayEventsToTranscript),
          cursor: events[events.length - 1].seq,
        },
        page,
      );
    },
  };
}
