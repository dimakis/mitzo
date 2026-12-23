import { getTransportAttachmentIdentity, type SessionTransport } from './session-transport.js';
import {
  DETACHED_TTL_MS,
  CLOSEOUT_LEAD_MS,
  CLOSEOUT_TIMEOUT_MS,
  MAX_OBSERVERS_PER_SESSION,
  SUSPEND_GRACE_MS,
  SUSPEND_BUFFER_MAX,
} from './constants.js';
import { createLogger } from './logger.js';
import { randomUUID } from 'node:crypto';

const log = createLogger('session-registry');

export type {
  MitzoMode,
  SnapshotBlock,
  MessageSnapshot,
  RawToolInput,
  AgentDefinitionSource,
} from '@mitzo/protocol';
import type {
  AccountBinding,
  MitzoMode,
  MessageSnapshot,
  AgentDefinitionSource,
  AgentDefinition,
  OrdinaryTurnLifecycle,
  OrdinarySdkInterruptTarget,
  ContextSnapshotOwner,
} from '@mitzo/protocol';

export interface ManagedSession {
  /** Installed only by a qualified adapter for this exact native query/turn generation. */
  contextSnapshotOwner?: ContextSnapshotOwner;
  /** Attachment fence for read-only inspections; not a native query or usage identity. */
  contextSnapshotAttachment?: object;
  /** Trusted contributor driver owns exact terminal/drain; viewers only own attachment. */
  contributorExecutionOwner?: true;
  /** Existing permission queue owner only; never an SDK/model execution. */
  symposiumPublicationUsers?: number;
  /** Current event connection; the registry key remains stable for the query lifetime. */
  ownerConnectionId?: string;
  /** Trusted owned-local driver subject; attachment/takeover never replaces it. */
  ownedLocalAuthSessionId?: string;
  /** Guarded ordinary driver stays with the existing session lifetime and
   * attachment owner. It is never a separate account or runtime registry.
   */
  ordinaryRuntimeOwner?: {
    location: 'local' | 'openshell';
    authSessionId: string;
    /** Explicit same-operator sends can renew the retained login authority. */
    reauthorize?(operatorConnectionId: string): void;
    /** Diagnostic only: the admitting login expired or was signed out, when
     * that closed this owner. Used to name an interruption; grants nothing. */
    authorityFailure?(): 'auth_expired' | 'auth_revoked' | undefined;
    identity: object;
    initialCommandId: string;
    /** Frozen server entry identity; absent resume is the ordinary first-command path. */
    initialPreparationOperationId?: string;
    initialResume?: boolean;
    /** This live owner retains exact per-command dispatch/acceptance fences. */
    supportsTurnLifecycle?: true;
    admit(
      command: unknown,
      preparationSignal?: AbortSignal,
      assertAdmissionCurrent?: () => void,
      turnLifecycle?: OrdinaryTurnLifecycle,
      sdkRetrySourceCommandId?: string,
    ): Promise<{ dispatched: boolean }>;
    /** Existing owned SDK queue only; native query selection stays private. */
    sdkTurns?: {
      stop(requestId: string): Promise<void>;
      stopBeforeInput(commandId: string, requestId: string): Promise<boolean>;
      /** Close the native process of a turn still STOPPING and settle it stopped. */
      escalateStop?(): { commandId: string; inputAcknowledged: boolean } | undefined;
      resumeQueue(): Promise<void>;
      /** True only while this live owner will run its queued commands without
       * an explicit Continue (not paused after Stop/failure, not retired). */
      drainingQueue?(): boolean;
      captureInterruptTarget(): OrdinarySdkInterruptTarget | undefined;
      interruptIfCurrent(
        requestId: string,
        target: OrdinarySdkInterruptTarget,
      ): Promise<'requested' | 'uncertain' | 'stale_target'>;
    };
    /** Host-only private setup receipt; never an alternative public send route. */
    notifyCredentialSetup?(input: {
      messageId: string;
      prompt: string;
      assertCurrent(): void;
      signal: AbortSignal;
    }): Promise<boolean>;
    /** Host-only exact peer receipt; cannot be selected by a public command body. */
    admitAgentMessage?(
      messageId: string,
      assertSenderCurrent: () => void,
      signal: AbortSignal,
      assertPermissionCurrent?: () => void,
    ): Promise<{ dispatched: boolean }>;
    /** Synchronous, effect-free readiness for a peer message: null when it
     * could be delivered now, else the stable refusal code. `idle` adds the
     * entry conditions of a new admission; a busy recipient is steered. */
    agentMessageAdmissionBlocker?(options: { idle: boolean }): string | null;
    retryInitial(command: unknown): Promise<{ dispatched: boolean }>;
    close(): void;
  };
  transport: SessionTransport;
  abortController: AbortController;
  sessionId?: string;
  sessionAllowList: Set<string>;
  mode: MitzoMode;
  cwd?: string;
  /** Git branch at session start. */
  branch?: string;
  /** Model used for this session's SDK query. */
  model?: string;
  /** Immutable provider/account routing identity for validating live model changes. */
  accountBinding?: AccountBinding;
  /** Session-scoped worktree identifier, shared across all repos. */
  wtId?: string;
  worktreePath?: string;
  /** All worktrees created for this session, keyed by repo name. */
  worktreePaths: Map<string, { path: string; wtId: string }>;
  /** Requested transitions constrain tools immediately until runtime acknowledgment. */
  pendingPermissionModes?: Map<symbol, MitzoMode>;
  queryInstance?: {
    /** Apply the shared Mitzo mode to provider runtime controls, when required. */
    setPermissionMode?: (mode: MitzoMode) => Promise<void>;
    /** Apply explicit conversation-scoped native web-search consent. */
    setWebSearchGrant?: (
      expectedRevision: number,
      grant: 'allowed' | 'denied',
    ) => Promise<{
      grant: 'unresolved' | 'allowed' | 'denied';
      revision: number;
      updatedAt: number | null;
    }>;
    getWebSearchGrant?: () => {
      grant: 'unresolved' | 'allowed' | 'denied';
      revision: number;
      updatedAt: number | null;
    };
    interrupt: () => Promise<void>;
    close: () => void;
    stopTask: (taskId: string) => Promise<void>;
  };
  inputQueue?: {
    push: (msg: unknown) => void;
    close: () => void;
    /** True once closed: a later push would be silently dropped. */
    readonly isClosed?: boolean;
  };
  currentSnapshot: MessageSnapshot | null;
  /** Provider turn lifetime; message snapshots can be empty while tools run. */
  turnInProgress?: boolean;
  /**
   * The user stopped or steered the running turn. Runtimes report that turn's
   * end as an error result; the query loop consumes this at that result so it
   * is not shown as a model failure.
   */
  userInterruptRequested?: boolean;
  activeSkillPolicy: Set<string> | null;
  observers: Set<SessionTransport>;
  /** Accumulates token totals across multiple query() calls in a session */
  cumulativeSessionTokens: number;
  cumulativeCostUsd: number;
  taskContext: { currentTaskId: string; goalId: string; workerAllocationId?: string } | null;
  telosTaskId?: string;
  /** Active subagent task IDs — task_id → tool_use_id (parent_tool_use_id). */
  activeTaskIds: Map<string, string>;
  /** Agent name used for this session (e.g. 'mitzo-conversational'). */
  agentName?: string;
  /** Cached boot_context payload for replay on reconnect/switch. */
  bootContext?: Record<string, unknown>;
  /** Parsed agent definition (recipe). Populated asynchronously after session start. */
  agentDefinition?: AgentDefinition | null;
  /** Source of the agent definition: 'contexgin' | 'local' | 'fallback'. */
  agentDefinitionSource?: AgentDefinitionSource;
}

/** Never expand permissions until a transition succeeds; apply downgrades immediately. */
export function effectivePermissionMode(
  session: Pick<ManagedSession, 'mode' | 'pendingPermissionModes'>,
): MitzoMode {
  const rank: Record<MitzoMode, number> = { ask: 0, agent: 1, auto: 2 };
  let mode = session.mode;
  for (const pending of session.pendingPermissionModes?.values() ?? []) {
    if (rank[pending] < rank[mode]) mode = pending;
  }
  return mode;
}

export interface ActiveSessionInfo {
  clientId: string;
  sessionId: string | undefined;
  mode: MitzoMode;
  model?: string;
  accountLabel?: string;
  cwd: string | undefined;
  attached: boolean;
  cumulativeSessionTokens: number;
  cumulativeCostUsd: number;
  hasSnapshot: boolean;
  turnInProgress?: boolean;
  taskContext: { currentTaskId: string; goalId: string; workerAllocationId?: string } | null;
  observerCount: number;
}

export interface CloseoutEpisode {
  id: string;
  source: 'automatic' | 'user';
}

export type CloseoutHandler = (clientId: string, episode: CloseoutEpisode) => void;

export class SessionRegistry {
  private startups = new Map<
    string,
    { sessionId?: string; abortController: AbortController; contributorExecution?: true }
  >();

  /** Cancellation ownership only; preparation is not a routable query or tool authority.
   * A contributor startup is drained by its Symposium owner, not by shutdown. */
  registerStartup(
    clientId: string,
    sessionId: string | undefined,
    abortController: AbortController,
    options: { contributorExecution?: boolean } = {},
  ): () => void {
    if (this.startups.has(clientId)) throw Error('Session startup already in progress');
    const owner = {
      sessionId,
      abortController,
      ...(options.contributorExecution ? { contributorExecution: true as const } : {}),
    };
    this.startups.set(clientId, owner);
    return () => {
      if (this.startups.get(clientId) === owner) this.startups.delete(clientId);
    };
  }

  /** Stop only the preparations present at this conversation's control boundary. */
  abortStartup(sessionId: string): boolean {
    const owners = [...this.startups].filter(([, owner]) => owner.sessionId === sessionId);
    let aborted = false;
    for (const [clientId, owner] of owners) {
      if (this.startups.get(clientId) !== owner) continue;
      this.startups.delete(clientId);
      owner.abortController.abort();
      aborted = true;
    }
    return aborted;
  }

  private sessions = new Map<string, ManagedSession>();
  private attached = new Set<string>();
  private detachTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closeoutTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closingOut = new Set<string>();
  private userClosing = new Set<string>();
  private closeoutEpisodes = new Map<string, CloseoutEpisode>();
  private closeoutHandler: CloseoutHandler | null = null;
  private suspended = new Set<string>();
  private suspendBuffers = new Map<string, Record<string, unknown>[]>();
  private suspendTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly permissionSubscribers?: (sessionId: string) => Iterable<SessionTransport>,
  ) {}

  /** Resolve live approval recipients at delivery time, including after handoff. */
  getPermissionTransports(session: ManagedSession): SessionTransport[] {
    const transports = new Map<object, SessionTransport>();
    const subscribers = session.sessionId
      ? (this.permissionSubscribers?.(session.sessionId) ?? [])
      : [];
    for (const transport of [session.transport, ...session.observers, ...subscribers]) {
      const identity = getTransportAttachmentIdentity(transport);
      if (!transports.has(identity)) transports.set(identity, transport);
    }
    return [...transports.values()];
  }

  /** Register a handler called when a session enters closeout. */
  setCloseoutHandler(handler: CloseoutHandler): void {
    this.closeoutHandler = handler;
  }

  /** Check if a session is currently in the closeout phase. */
  isClosingOut(clientId: string): boolean {
    return this.closingOut.has(clientId);
  }

  /** Mark a session as being closed by the user. */
  markUserClose(clientId: string): CloseoutEpisode {
    this.userClosing.add(clientId);
    this.closingOut.add(clientId);
    const episode = this.closeoutEpisodes.get(clientId) ?? {
      id: randomUUID(),
      source: 'user' as const,
    };
    this.closeoutEpisodes.set(clientId, episode);
    return episode;
  }

  getCloseoutEpisode(clientId: string): CloseoutEpisode | undefined {
    return this.closeoutEpisodes.get(clientId);
  }

  /** Check if a session close was user-initiated. */
  isUserClose(clientId: string): boolean {
    return this.userClosing.has(clientId);
  }

  register(
    clientId: string,
    init: Omit<
      ManagedSession,
      | 'queryInstance'
      | 'inputQueue'
      | 'currentSnapshot'
      | 'worktreePaths'
      | 'activeSkillPolicy'
      | 'observers'
      | 'cumulativeSessionTokens'
      | 'cumulativeCostUsd'
      | 'taskContext'
      | 'activeTaskIds'
      | 'agentDefinition'
      | 'agentDefinitionSource'
    > & {
      sessionId?: string;
    },
  ): void {
    const startup = this.startups.get(clientId);
    this.startups.delete(clientId);
    if (startup && startup.abortController !== init.abortController)
      startup.abortController.abort();
    this.sessions.set(clientId, {
      ...init,
      contextSnapshotAttachment: {},
      worktreePaths: new Map(),
      currentSnapshot: null,
      activeSkillPolicy: null,
      observers: new Set(),
      cumulativeSessionTokens: 0,
      cumulativeCostUsd: 0,
      taskContext: null,
      activeTaskIds: new Map(),
      agentDefinition: null,
      agentDefinitionSource: undefined,
    });
    this.attached.add(clientId);
  }

  get(clientId: string): ManagedSession | undefined {
    return this.sessions.get(clientId);
  }

  *entries(includePublicationOwners = false): IterableIterator<[string, ManagedSession]> {
    for (const entry of this.sessions) {
      if (includePublicationOwners || entry[1].symposiumPublicationUsers === undefined) yield entry;
    }
  }

  isActive(clientId: string): boolean {
    const session = this.sessions.get(clientId);
    return Boolean(session && session.symposiumPublicationUsers === undefined);
  }

  isAttached(clientId: string): boolean {
    return this.isActive(clientId) && this.attached.has(clientId);
  }

  /**
   * Detach the transport from a session without killing the SDK query.
   * Starts a two-phase timer:
   * 1. At TTL - CLOSEOUT_LEAD_MS: start graceful closeout (if handler set)
   * 2. At TTL (or CLOSEOUT_TIMEOUT_MS after closeout start): abort
   */
  detach(clientId: string): void {
    const session = this.sessions.get(clientId);
    if (!session) return;

    // Suspend takes precedence — don't transition to detach while suspended.
    if (this.suspended.has(clientId)) return;

    this.attached.delete(clientId);
    session.contextSnapshotAttachment = {};
    this.clearDetachTimer(clientId);
    this.clearCloseoutTimer(clientId);

    // A validated contributor start has an independent cancellation owner.
    // Viewer expiry must not enqueue ordinary closeout or abort its query
    // before that owner observes the exact provider terminal and closure.
    if (session.contributorExecutionOwner) return;

    if (this.closeoutHandler) {
      // Phase 1: fire closeout at TTL - CLOSEOUT_LEAD_MS
      const closeoutDelay = DETACHED_TTL_MS - CLOSEOUT_LEAD_MS;
      const timer = setTimeout(() => {
        this.detachTimers.delete(clientId);
        if (!this.sessions.has(clientId) || this.attached.has(clientId)) return;
        log.info(`detach closeout starting for ${clientId}`);
        this.closingOut.add(clientId);
        const episode = this.closeoutEpisodes.get(clientId) ?? {
          id: randomUUID(),
          source: 'automatic' as const,
        };
        this.closeoutEpisodes.set(clientId, episode);
        this.closeoutHandler!(clientId, episode);
        // Phase 2: hard abort after CLOSEOUT_TIMEOUT_MS
        const abortTimer = setTimeout(() => {
          this.closeoutTimers.delete(clientId);
          // Don't delete closingOut here — abort() will do it AFTER
          // firing the abort signal, so listeners can check isClosingOut().
          if (this.sessions.has(clientId) && !this.attached.has(clientId)) {
            log.info(`closeout timeout for ${clientId}, aborting`);
            this.abort(clientId);
          }
        }, CLOSEOUT_TIMEOUT_MS);
        this.closeoutTimers.set(clientId, abortTimer);
      }, closeoutDelay);
      this.detachTimers.set(clientId, timer);
    } else {
      // No closeout handler — fall back to direct abort at full TTL
      const timer = setTimeout(() => {
        this.detachTimers.delete(clientId);
        if (this.sessions.has(clientId) && !this.attached.has(clientId)) {
          log.info(`detach TTL expired for ${clientId}, aborting`);
          this.abort(clientId);
        }
      }, DETACHED_TTL_MS);
      this.detachTimers.set(clientId, timer);
    }
  }

  /**
   * Reattach a new transport to an existing session.
   * Cancels any pending closeout. Returns true if reattached.
   */
  reattach(clientId: string, transport: SessionTransport): boolean {
    const session = this.sessions.get(clientId);
    if (!session) return false;

    session.transport = transport;
    session.contextSnapshotAttachment = {};
    this.attached.add(clientId);
    this.clearDetachTimer(clientId);
    this.clearCloseoutTimer(clientId);
    this.closingOut.delete(clientId);
    this.userClosing.delete(clientId);
    this.closeoutEpisodes.delete(clientId);
    this.clearSuspendState(clientId);
    return true;
  }

  /**
   * Re-key a session from oldId to newId. Moves all state (session data,
   * attached flag, detach timer) atomically. Used after transport reattach so
   * that the new connection's clientId becomes the canonical key, preventing
   * split-brain where isActive/stop/send target a stale key.
   */
  rekey(oldId: string, newId: string): boolean {
    const session = this.sessions.get(oldId);
    if (!session) return false;

    this.sessions.delete(oldId);
    this.sessions.set(newId, session);

    if (this.attached.has(oldId)) {
      this.attached.delete(oldId);
      this.attached.add(newId);
    }

    const timer = this.detachTimers.get(oldId);
    if (timer) {
      this.detachTimers.delete(oldId);
      this.detachTimers.set(newId, timer);
    }

    const closeoutEpisode = this.closeoutEpisodes.get(oldId);
    if (closeoutEpisode) {
      this.closeoutEpisodes.delete(oldId);
      this.closeoutEpisodes.set(newId, closeoutEpisode);
    }

    return true;
  }

  /**
   * Find a session by its SDK session ID (for reconnection by session ID).
   */
  findBySessionId(
    sessionId: string,
    includePublicationOwners = false,
  ): { clientId: string; session: ManagedSession } | null {
    for (const [clientId, session] of this.sessions) {
      if (
        session.sessionId === sessionId &&
        (includePublicationOwners || session.symposiumPublicationUsers === undefined)
      ) {
        return { clientId, session };
      }
    }
    return null;
  }

  /**
   * Add an observer transport to the session identified by sessionId.
   * Returns the clientId of the driver if successful, null otherwise.
   * Deduplicates (same transport is a no-op) and caps at MAX_OBSERVERS_PER_SESSION.
   */
  addObserver(sessionId: string, transport: SessionTransport): string | null {
    const found = this.findBySessionId(sessionId);
    if (!found) return null;
    // Already observing — idempotent no-op
    if (found.session.observers.has(transport)) return found.clientId;
    if (found.session.observers.size >= MAX_OBSERVERS_PER_SESSION) {
      log.warn('observer cap reached', { sessionId, max: MAX_OBSERVERS_PER_SESSION });
      return null;
    }
    found.session.observers.add(transport);
    // An active observer means someone is listening — don't let the detach
    // TTL kill the session out from under them.
    this.clearDetachTimer(found.clientId);
    log.info('observer added', { sessionId, observers: found.session.observers.size });
    return found.clientId;
  }

  /**
   * Remove a transport from all observer sets (cleanup on disconnect).
   * If the last observer leaves a detached session, restart the detach timer
   * so the session doesn't leak indefinitely.
   */
  removeObserver(transport: SessionTransport): void {
    for (const [clientId, session] of this.sessions) {
      if (!session.observers.delete(transport)) continue;
      if (session.observers.size === 0 && !this.attached.has(clientId)) {
        log.info('last observer left detached session, restarting detach timer', { clientId });
        this.detach(clientId);
      }
    }
  }

  setSessionId(clientId: string, sessionId: string): void {
    const session = this.sessions.get(clientId);
    if (session) session.sessionId = sessionId;
  }

  setMode(clientId: string, mode: MitzoMode): void {
    const session = this.sessions.get(clientId);
    if (session) session.mode = mode;
  }

  /**
   * Abort the SDK query and remove the session entirely.
   */
  abort(clientId: string): void {
    const session = this.sessions.get(clientId);
    const startup = this.startups.get(clientId);
    this.startups.delete(clientId);
    startup?.abortController.abort();
    if (!session || this.sessions.get(clientId) !== session) return;

    this.clearDetachTimer(clientId);
    this.clearCloseoutTimer(clientId);
    this.clearSuspendState(clientId);
    // Fire abort signal BEFORE clearing closingOut — abort listeners
    // check isClosingOut() to distinguish 'abandoned' vs 'closed' status.
    session.abortController.abort();
    session.observers.clear();
    if (this.sessions.get(clientId) !== session) return;
    this.sessions.delete(clientId);
    this.attached.delete(clientId);
    this.closingOut.delete(clientId);
    this.userClosing.delete(clientId);
    this.closeoutEpisodes.delete(clientId);
  }

  /**
   * Remove a session from the registry without aborting.
   * Used when the SDK query finishes naturally.
   */
  remove(clientId: string): void {
    const session = this.sessions.get(clientId);
    if (session) session.observers.clear();
    this.clearDetachTimer(clientId);
    this.clearCloseoutTimer(clientId);
    this.clearSuspendState(clientId);
    this.sessions.delete(clientId);
    this.attached.delete(clientId);
    this.closingOut.delete(clientId);
    this.userClosing.delete(clientId);
    this.closeoutEpisodes.delete(clientId);
  }

  /**
   * Shutdown's first step: end ordinary drivers and pending startups before any
   * slower cleanup, so a supervisor kill cannot leave their native CLI process
   * groups running without the server. Contributor drivers and publication
   * queues keep their own drain. Returns the number of owners aborted.
   */
  abortOrdinaryRuntimeOwners(): number {
    let aborted = 0;
    for (const [clientId, startup] of [...this.startups]) {
      if (startup.contributorExecution) continue;
      this.abort(clientId);
      aborted++;
    }
    for (const [clientId, session] of [...this.sessions]) {
      if (!session.ordinaryRuntimeOwner || session.contributorExecutionOwner) continue;
      this.abort(clientId);
      aborted++;
    }
    return aborted;
  }

  /**
   * Clean up all sessions and timers. Used for graceful shutdown.
   */
  dispose(): void {
    for (const clientId of this.startups.keys()) this.abort(clientId);
    for (const timer of this.detachTimers.values()) {
      clearTimeout(timer);
    }
    this.detachTimers.clear();

    for (const timer of this.closeoutTimers.values()) {
      clearTimeout(timer);
    }
    this.closeoutTimers.clear();
    this.closingOut.clear();
    this.userClosing.clear();
    this.closeoutEpisodes.clear();

    for (const timer of this.suspendTimers.values()) {
      clearTimeout(timer);
    }
    this.suspendTimers.clear();
    this.suspended.clear();
    this.suspendBuffers.clear();

    for (const [clientId] of this.sessions) {
      this.abort(clientId);
    }
  }

  // ─── Suspend (proactive iOS backgrounding) ───────────────────────────────

  /**
   * Suspend a session. The client signals this BEFORE iOS kills the WebSocket,
   * enabling event buffering and instant resume. Starts a grace timer — if
   * the client doesn't resume within SUSPEND_GRACE_MS, the session transitions
   * to the normal detach flow.
   *
   * @param _lastClientSeq Reserved for future seq-based replay optimisation.
   *   Currently unused — reconnect replays from EventStore using the client's
   *   lastSeq, making this parameter redundant. Kept in the API so callers
   *   don't need changing when the optimisation lands.
   */
  suspend(clientId: string, _lastClientSeq: number): void {
    const session = this.sessions.get(clientId);
    if (!session) return;

    // Idempotent: if already suspended, only refresh the grace timer —
    // don't reset the buffer (visibilitychange + pagehide can fire twice).
    if (!this.suspended.has(clientId)) {
      session.contextSnapshotAttachment = {};
      this.suspended.add(clientId);
      this.suspendBuffers.set(clientId, []);
    }
    this.clearDetachTimer(clientId);
    this.clearSuspendTimer(clientId);

    const timer = setTimeout(() => {
      this.suspendTimers.delete(clientId);
      if (!this.sessions.has(clientId) || !this.suspended.has(clientId)) return;
      log.info('suspend grace expired, transitioning to detach', { clientId });
      this.suspended.delete(clientId);
      this.suspendBuffers.delete(clientId);
      this.detach(clientId);
    }, SUSPEND_GRACE_MS);
    this.suspendTimers.set(clientId, timer);
  }

  isSuspended(clientId: string): boolean {
    return this.suspended.has(clientId);
  }

  /**
   * Buffer an event for a suspended session. Returns false if the buffer
   * is full or the session is not suspended.
   */
  bufferEvent(clientId: string, event: Record<string, unknown>): boolean {
    if (!this.suspended.has(clientId)) return false;
    const buffer = this.suspendBuffers.get(clientId);
    if (!buffer) return false;
    if (buffer.length >= SUSPEND_BUFFER_MAX) {
      log.warn('suspend buffer full, dropping event', {
        clientId,
        bufferSize: buffer.length,
        droppedType: event.type,
      });
      return false;
    }
    buffer.push(event);
    return true;
  }

  /**
   * Resume a suspended session. Returns buffered events and clears suspend state.
   */
  resume(clientId: string): Record<string, unknown>[] {
    if (!this.suspended.has(clientId)) return [];
    const session = this.sessions.get(clientId);
    if (session) session.contextSnapshotAttachment = {};
    const buffer = this.suspendBuffers.get(clientId) ?? [];
    this.clearSuspendState(clientId);
    return buffer;
  }

  /**
   * Return a serializable snapshot of all active sessions.
   */
  getActiveSessions(): ActiveSessionInfo[] {
    const result: ActiveSessionInfo[] = [];
    for (const [clientId, session] of this.sessions) {
      if (session.symposiumPublicationUsers !== undefined) continue;
      result.push({
        clientId,
        sessionId: session.sessionId,
        mode: session.mode,
        model: session.model ?? session.accountBinding?.model,
        accountLabel: session.accountBinding?.accountLabel,
        cwd: session.cwd,
        attached: this.attached.has(clientId),
        cumulativeSessionTokens: session.cumulativeSessionTokens,
        cumulativeCostUsd: session.cumulativeCostUsd,
        hasSnapshot: session.currentSnapshot !== null,
        turnInProgress: session.turnInProgress,
        taskContext: session.taskContext,
        observerCount: session.observers.size,
      });
    }
    return result;
  }

  private clearSuspendState(clientId: string): void {
    this.suspended.delete(clientId);
    this.suspendBuffers.delete(clientId);
    this.clearSuspendTimer(clientId);
  }

  private clearSuspendTimer(clientId: string): void {
    const existing = this.suspendTimers.get(clientId);
    if (existing) {
      clearTimeout(existing);
      this.suspendTimers.delete(clientId);
    }
  }

  private clearDetachTimer(clientId: string): void {
    const existing = this.detachTimers.get(clientId);
    if (existing) {
      clearTimeout(existing);
      this.detachTimers.delete(clientId);
    }
  }

  private clearCloseoutTimer(clientId: string): void {
    const existing = this.closeoutTimers.get(clientId);
    if (existing) {
      clearTimeout(existing);
      this.closeoutTimers.delete(clientId);
    }
  }
}
