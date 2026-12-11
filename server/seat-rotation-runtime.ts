import { createHash, randomUUID } from 'node:crypto';
import {
  SessionLaunchConfigSchema,
  type AccountBinding,
  type NeedsYouScope,
  type NeedsYouView,
  type SessionLaunchConfig,
} from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import type { SessionRegistry } from './session-registry.js';
import type { AuthSession } from './interactive-auth-core.js';
import type { SeatStore } from './seat-store.js';
import { handoverSeat, type SeatSnapshotSink } from './seat-snapshot.js';
import type { SeatTelosItems } from './seat-telos-item.js';
import {
  derivedUuid,
  SeatRotationService,
  type SeatTermLaunch,
  type SeatTermLauncher,
  type SeatTermObservation,
  type SeatWorkerRotationPorts,
  type SeatWorkerWorkspacePorts,
} from './seat-rotation.js';
import type { RepositoryWorkspaces } from './repository-workspaces.js';
import { WorkspaceTransferError } from './workspace-transfer.js';
import { readWorkerGitState, type WorkerGitState } from './worker-workspace-git.js';
import { assertLocalChatStopped } from './repository-task-retirement.js';
import type { SessionPromptSeatHooks, SessionPromptService } from './session-prompt-service.js';
import { SessionPromptError, type SessionPromptDelivery } from './session-prompt-store.js';
import type { SessionLaunchAuthority, SessionLaunchPort } from './session-launch-service.js';
import type { RetainedSessionLaunch } from './session-launch-store.js';
import { readChatContext } from './chat-context-reading.js';
import { readPrMonitorExecution } from './pr-monitor-application.js';
import { createLogger } from './logger.js';

const log = createLogger('seat-rotation-runtime');

/** The current term's reusable configuration: the new term runs on the same
 * Local Mac account, model, thinking, agent profile, host and permission mode. */
export function seatTermLaunchConfig(
  events: Pick<EventStore, 'getSession' | 'getSessionRuntimeBinding'>,
  chatId: string,
): SessionLaunchConfig {
  const meta = events.getSession(chatId);
  const binding = events.getSessionRuntimeBinding(chatId);
  if (!meta || meta.isHidden) throw Error('The current term chat is unavailable.');
  if (!meta.accountBinding || binding?.version !== 2 || binding.execution.location !== 'local')
    throw Error(
      'The current term is not a Local Mac ordinary chat, so a new term cannot reuse its configuration.',
    );
  if (!meta.agentProfile)
    throw Error('The current term has no agent profile, so a new term cannot reuse it.');
  return SessionLaunchConfigSchema.parse({
    version: 1,
    runtime: {
      version: 1,
      account: {
        accountId: binding.account.accountId,
        model: meta.selectedModel ?? meta.accountBinding.model,
        reasoningEffort: meta.reasoningEffort ?? null,
      },
      accountReference: binding.account,
      agentProfile: {
        profileId: meta.agentProfile.profileId,
        revision: meta.agentProfile.revision,
        ...(meta.agentProfile.kind ? { kind: meta.agentProfile.kind } : {}),
      },
      execution: { location: 'local', targetId: binding.execution.targetId },
    },
    mode: meta.mode,
    isolation: true,
    repositoryWorkspaceId: null,
    contextBlocks: [],
    extraTools: [],
  });
}

/**
 * Observe the term without reading its transcript.
 *
 * - context: the latest reported usage over the current model limits (the same
 *   reading the context meters show).
 * - compacted: a completed context compaction since the term started.
 * - stuck: the turn's execution is not terminal and no live runtime can finish
 *   it (or a Stop has not ended it), or a command's dispatch is unconfirmed with
 *   no live owner. Since: the execution's last transition.
 * - busy: a turn is running or waiting for an approval.
 */
export function observeSeatTerm(
  events: EventStore,
  registry: Pick<SessionRegistry, 'findBySessionId'>,
  chatId: string,
  termStartedAt: number,
): SeatTermObservation {
  const meta = events.getSession(chatId);
  const reading = meta && readChatContext(events, chatId);
  if (!meta || !reading) throw Error('term_chat_unavailable');
  const context = reading.fraction;
  const compacted = reading.lastCompactedAt !== null && reading.lastCompactedAt >= termStartedAt;
  const live = !!registry.findBySessionId(chatId);
  const phase = meta.executionPhase;
  const since = meta.executionUpdatedAt ?? meta.updatedAt;
  const unconfirmed =
    ((phase === 'RUNNING' || phase === 'STOPPING') && !live) ||
    (phase === 'STOPPING' && live) ||
    (!live && events.hasUncertainOrdinaryCommand(chatId));
  return {
    context,
    compacted,
    busy: !unconfirmed && !!phase && phase !== 'TERMINAL',
    stuckSince: unconfirmed ? since : null,
  };
}

/**
 * A worker held for its rotation runs no new turn except its flush prompt:
 * PR Watch wakes, timers and queued messages wait, and move to the successor
 * at commit (docs/features/worker-rotation.md, "Hold from flush to commit").
 */
export function seatWorkerHeld(
  seats: Pick<SeatStore, 'workerHold'>,
  delivery: { id: string; recipientSessionId: string },
): boolean {
  const hold = seats.workerHold(delivery.recipientSessionId);
  return !!hold && hold.flushDeliveryId !== delivery.id;
}

/**
 * The production worker rotation port (docs/features/worker-rotation.md).
 * The flush prompt is a host-only `rotation` delivery in the session prompt
 * queue whose id is exactly the rotation's deliveryId (the hold exempts that
 * id); its state maps to the flush outcome without reading a transcript. A
 * prepared successor that ran nothing is closed by stopping its runtime and
 * marking it abandoned (not removal, which would delete history).
 */
export function createSeatWorkerRotationPorts(deps: {
  prompts: Pick<
    SessionPromptService['store'],
    'enqueueRotation' | 'cancelRotation' | 'delivery' | 'list'
  >;
  getSession(chatId: string): { isHidden?: boolean; lastSpeakerAt?: number | null } | undefined;
  upsertSession(meta: { sessionId: string; isActive: boolean; closedBy: 'abandoned' }): void;
  /** Running PR Watch subscriptions of the chat. */
  prWatches(chatId: string): number;
  /** A turn is running or waiting for an approval in the chat. */
  busy(chatId: string): boolean;
  findLive(chatId: string): { clientId: string } | undefined;
  abort(clientId: string): void;
}): SeatWorkerRotationPorts {
  const deliveryOf = (id: string) => {
    try {
      return deps.prompts.delivery(id);
    } catch (error) {
      // Never enqueued: the flush state says absent. Anything else is unknown
      // state, which the rotation's own failure path reports and retries.
      if (error instanceof SessionPromptError && error.status === 404) return null;
      throw error;
    }
  };
  return {
    facts(chatId) {
      const meta = deps.getSession(chatId);
      return {
        chatExists: !!meta && !meta.isHidden,
        prWatch: deps.prWatches(chatId),
        liveTimers: deps.prompts
          .list(chatId)
          .filter((timer) => ['active', 'paused', 'blocked'].includes(timer.status)).length,
        lastTurnAt: meta?.lastSpeakerAt ?? null,
      };
    },
    deliverFlush: ({ chatId, deliveryId, prompt, auth }) => {
      deps.prompts.enqueueRotation({
        id: deliveryId,
        recipientSessionId: chatId,
        text: prompt,
        auth,
      });
    },
    flushState(deliveryId) {
      const delivery = deliveryOf(deliveryId);
      if (!delivery) return 'absent';
      switch (delivery.state) {
        case 'pending':
          return 'pending';
        case 'dispatching':
          return 'running';
        case 'accepted':
          // Admitted: its turn settles when the chat is no longer busy.
          return deps.busy(delivery.recipientSessionId) ? 'running' : 'settled';
        case 'uncertain':
          return 'uncertain';
        default:
          // failed, cancelled or blocked: the worker did not run the turn.
          return 'refused';
      }
    },
    cancelFlush(deliveryId) {
      deps.prompts.cancelRotation(
        deliveryId,
        'The worker rotation no longer needs this flush prompt.',
      );
    },
    stopChat(chatId) {
      // Step 1 of a refused successor's give-back: its runtime only. The chat
      // is marked closed (closeChat) only after custody returned.
      const live = deps.findLive(chatId);
      if (live) deps.abort(live.clientId);
    },
    closeChat(chatId, reason) {
      const live = deps.findLive(chatId);
      if (live) deps.abort(live.clientId);
      deps.upsertSession({ sessionId: chatId, isActive: false, closedBy: 'abandoned' });
      log.info('Prepared successor chat closed; it ran nothing', {
        stage: 'worker_rotation_commit',
        code: 'worker_successor_closed',
        chatId,
        reason,
        stoppedRuntime: !!live,
      });
    },
  };
}

/** A prepared successor that ran nothing: no live runtime, no command, no SDK custody. */
export function assertSuccessorUnused(
  events: Pick<
    EventStore,
    | 'getSession'
    | 'hasUncertainOrdinaryCommand'
    | 'getPendingOrdinaryLocalVertexCommandIds'
    | 'getOrdinaryLocalVertexCustody'
    | 'getOrdinarySessionPreparationForConversation'
  >,
  registry: Pick<SessionRegistry, 'findBySessionId'>,
  chatId: string,
) {
  const phase = events.getSession(chatId)?.executionPhase;
  if (
    registry.findBySessionId(chatId) ||
    (phase && phase !== 'TERMINAL') ||
    events.hasUncertainOrdinaryCommand(chatId) ||
    events.getPendingOrdinaryLocalVertexCommandIds(chatId).length ||
    events.getOrdinaryLocalVertexCustody(chatId) ||
    events.getOrdinarySessionPreparationForConversation(chatId)?.firstCommandId
  )
    throw Error('The successor already ran a command');
}

/**
 * Workspace transfer for worker rotations (docs/features/worker-rotation.md,
 * "Workspace transfer"). Only a Local Mac Claude predecessor with a claimed
 * repository task transfers; anything else is a fresh fallback with a stable
 * reason. The predecessor is stopped through the ordinary close path (never
 * removal) only when it is idle, and the release runs the stopped-owner proof
 * inside its custody transaction.
 */
export function createSeatWorkerWorkspacePorts(deps: {
  getSession(chatId: string): { repositoryWorkspaceId?: string | null } | undefined;
  runtimeBinding(chatId: string): {
    version: number;
    harness: { implementation: string };
    execution: { location: string };
  } | null;
  workspaces(): Pick<
    RepositoryWorkspaces,
    | 'preflightRotationRelease'
    | 'releaseForRotation'
    | 'returnFromRotation'
    | 'markRotationReturnPending'
    | 'rotationReturnsPending'
    | 'markRotationReturnEscalated'
    | 'rotationCustody'
    | 'get'
  >;
  /** A turn or approval is running (the flush observation). */
  busy(chatId: string): boolean;
  /** Abort the live runtime and mark the chat inactive (the ordinary close path). */
  stop(chatId: string): void;
  /** The stopped-owner proof (assertLocalChatStopped); throws when not stopped. */
  assertStopped(chatId: string): void;
  /** Throws unless a prepared successor ran nothing (no command, runtime or custody). */
  assertUnused(chatId: string): void;
  /** Return a given-back successor's prepared-session adoption (if it was recorded). */
  returnAdoption(chatId: string): void;
  gitState(directory: string): Promise<WorkerGitState>;
  now?: () => number;
}): SeatWorkerWorkspacePorts {
  const fresh = (reason: string, workspaceId: string | null = null) =>
    ({ mode: 'fresh', workspaceId, reason }) as const;
  return {
    async transfer({ rotationId, holder, chatId }) {
      let workspaceId: string | null = null;
      try {
        const held = deps.workspaces().rotationCustody(holder);
        if (held?.transfer && held.transfer.phase !== 'returned')
          return { mode: 'transferred', workspaceId: held.id };
        workspaceId = deps.getSession(chatId)?.repositoryWorkspaceId ?? null;
        if (!workspaceId) return fresh('no_workspace');
        const binding = deps.runtimeBinding(chatId);
        if (binding?.version !== 2) return fresh('runtime_not_supported', workspaceId);
        if (binding.execution.location !== 'local') return fresh('openshell', workspaceId);
        if (binding.harness.implementation !== 'claude-sdk')
          return fresh('runtime_not_supported', workspaceId);
        // Never interrupt a running turn: a busy predecessor keeps its tree.
        if (deps.busy(chatId)) return fresh('owner_running', workspaceId);
        // Every refusal that needs no stopped owner, before stopping it, so a
        // fallback leaves the predecessor exactly as it was.
        await deps
          .workspaces()
          .preflightRotationRelease({ workspaceId, fromConversationId: chatId, holder });
        deps.stop(chatId);
        await deps.workspaces().releaseForRotation({
          workspaceId,
          fromConversationId: chatId,
          holder,
          rotationId,
          assertStopped: () => deps.assertStopped(chatId),
          now: deps.now?.() ?? Date.now(),
        });
        log.info('Worker workspace moved to its rotation', {
          stage: 'worker_rotation_workspace',
          code: 'worker_workspace_released',
          rotationId,
          holder,
          chatId,
          workspaceId,
        });
        return { mode: 'transferred', workspaceId };
      } catch (error) {
        if (error instanceof WorkspaceTransferError) return fresh(error.code, workspaceId);
        log.error('Worker workspace transfer unavailable; the successor starts fresh', {
          stage: 'worker_rotation_workspace',
          code: 'worker_workspace_transfer_unavailable',
          rotationId,
          chatId,
          workspaceId,
          err: error,
        });
        return fresh('transfer_unavailable', workspaceId);
      }
    },
    async gitState(workspaceId) {
      const directory = deps.workspaces().get(workspaceId).directory;
      if (!directory) throw Error('The held workspace has no directory');
      return deps.gitState(directory);
    },
    pendingReturns() {
      return deps.workspaces().rotationReturnsPending();
    },
    markReturnEscalated(input) {
      return deps.workspaces().markRotationReturnEscalated(input);
    },
    giveBack({ holder, workspaceId }) {
      // The adopted successor, if any. Also when custody was already returned
      // (a retry after a crash), so its event-store adoption is repaired too.
      const child = deps.workspaces().rotationCustody(holder)?.transfer?.toConversationId ?? null;
      const now = deps.now?.() ?? Date.now();
      try {
        deps.workspaces().returnFromRotation({
          workspaceId,
          holder,
          assertChildUnused: (chatId) => deps.assertUnused(chatId),
          now,
        });
      } catch (error) {
        // The refused successor is not proven stopped: it keeps the tree,
        // runs nothing, and the give-back is retried (Workspace transfer, step 4).
        if (error instanceof WorkspaceTransferError && error.code === 'owner_running')
          deps.workspaces().markRotationReturnPending({
            workspaceId,
            holder,
            reason:
              error.cause instanceof Error ? error.cause.message : 'The successor is not stopped',
            now,
          });
        throw error;
      }
      // Custody first: a crash here leaves the event store's adoption active,
      // which refuses any other adoption of the tree (fail closed).
      if (child) deps.returnAdoption(child);
    },
  };
}

/** Launch the new term through the reviewed StartSession owner, under the
 * seat's operator login. The launch identity derives from the rotation id. */
export function createSeatTermLauncher(deps: {
  events: Pick<EventStore, 'getSession' | 'getSessionRuntimeBinding' | 'getSendCommand'>;
  /** A live runtime owns this chat (its startup or a turn is running). */
  isLive(chatId: string): boolean;
  port: () => Promise<SessionLaunchPort>;
  bindOperator(connectionId: string, auth: AuthSession): () => void;
  isLoginCurrent(auth: AuthSession): boolean;
  now?: () => number;
}): SeatTermLauncher {
  /**
   * The retained launch record the reviewed owner reads. `starting` only while
   * this process runs the attempt; any later read is of an attempt that is no
   * longer running here (`failed`), so the owner's inspect does not report a
   * dead attempt as in flight.
   */
  const record = (
    launch: SeatTermLaunch,
    state: RetainedSessionLaunch['state'] = 'starting',
  ): RetainedSessionLaunch => {
    const at = deps.now?.() ?? Date.now();
    const proposalId = derivedUuid(`seat-rotation:${launch.rotationId}:proposal`);
    return {
      proposalId,
      requestId: proposalId,
      sourceSessionId: `seat-rotation:${launch.rotationId}`,
      title: launch.title,
      prompt: launch.prompt,
      configuration: SessionLaunchConfigSchema.parse(launch.config),
      revision: 1,
      state,
      childSessionId: launch.childSessionId,
      createdAt: at,
      updatedAt: at,
      allocationId: derivedUuid(`seat-rotation:${launch.rotationId}:allocation`),
      commandId: derivedUuid(`seat-rotation:${launch.rotationId}:command`),
      preparationId: null,
      // Host-only: the successor adopts the repository task its rotation holds.
      ...(launch.workspace ? { workspaceAdoption: { ...launch.workspace } } : {}),
    };
  };
  async function withAuthority<T>(
    launch: SeatTermLaunch,
    run: (authority: SessionLaunchAuthority) => Promise<T>,
  ): Promise<T> {
    const connectionId = `seat-rotation:${randomUUID()}`;
    const release = deps.bindOperator(connectionId, launch.auth);
    const controller = new AbortController();
    try {
      return await run({
        operatorConnectionId: connectionId,
        authSessionId: launch.auth.id,
        signal: controller.signal,
        assertCurrent() {
          if (!deps.isLoginCurrent(launch.auth))
            throw Error('Operator authorization expired or revoked');
        },
      });
    } finally {
      controller.abort();
      release();
    }
  }
  return {
    configure: (chatId) => seatTermLaunchConfig(deps.events, chatId),
    async start(launch) {
      const port = await deps.port();
      await withAuthority(launch, (authority) =>
        port.start(record(launch), authority, (child) => launch.onPrepared(child)),
      );
    },
    async inspect(launch) {
      const port = await deps.port();
      const retained = record(launch, 'failed');
      const commandId = retained.commandId!;
      return withAuthority(launch, async (authority) => {
        const seen = await port.inspect(retained, authority);
        const child = seen.childSessionId ?? launch.childSessionId ?? null;
        if (seen.accepted) return { childSessionId: child, state: 'accepted' as const };
        // The owner records the first command before any dispatch effect.
        const command = deps.events.getSendCommand(commandId);
        if (command && (!child || command.sessionId === child))
          return {
            childSessionId: command.sessionId ?? child,
            state: command.error ? ('admission_failed' as const) : ('admitted' as const),
          };
        if (child && deps.isLive(child))
          return { childSessionId: child, state: 'in_flight' as const };
        if (!port.canResume)
          return {
            childSessionId: child,
            state: 'blocked' as const,
            reason: 'This launch owner cannot prove a startup admitted nothing.',
          };
        try {
          // The owner's own proof: no live child, no native history, no command.
          await port.canResume(retained, authority);
          return { childSessionId: child, state: 'resumable' as const };
        } catch (error) {
          return {
            childSessionId: child,
            state: 'blocked' as const,
            reason: error instanceof Error ? error.message : 'The startup cannot be resumed.',
          };
        }
      });
    },
    async resume(launch) {
      const port = await deps.port();
      if (!port.resume) throw Error('This launch owner cannot resume a startup.');
      await withAuthority(launch, (authority) =>
        port.resume!(record(launch), authority, (child) => launch.onPrepared(child)),
      );
    },
  };
}

/**
 * A due check-in for a seat term is skipped (no model turn) when nothing it
 * could act on changed since the last delivered check-in: ledger writes by
 * anyone other than the term itself, and the seat's Needs you items. The
 * fingerprint is recorded once per delivery, so a retried delivery is never
 * mistaken for "already seen".
 */
export function seatCheckInVerdict(input: {
  seats: SeatStore;
  delivery: Pick<SessionPromptDelivery, 'id' | 'timerId' | 'recipientSessionId'>;
  needsYouIds(seatId: string): string[];
  deliveryAccepted(id: string): boolean;
}): 'deliver' | 'skip' {
  const { seats, delivery } = input;
  if (!delivery.timerId) return 'deliver';
  const role = seats.chatRole(delivery.recipientSessionId);
  if (!role || role.role !== 'term') return 'deliver';
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        term: role.term,
        ledgers: seats.externalRevisions(role.seat, delivery.recipientSessionId),
        needsYou: [...input.needsYouIds(role.seat)].sort(),
      }),
    )
    .digest('hex');
  const last = seats.checkIn(role.seat, delivery.timerId);
  if (
    last &&
    last.fingerprint === fingerprint &&
    last.deliveryId !== delivery.id &&
    input.deliveryAccepted(last.deliveryId)
  ) {
    seats.recordCheckInSkipped(role.seat, delivery.timerId);
    return 'skip';
  }
  seats.recordCheckIn(role.seat, delivery.timerId, fingerprint, delivery.id);
  return 'deliver';
}

export interface SeatRotationRuntimeDeps {
  seats: SeatStore;
  events: EventStore;
  registry: SessionRegistry;
  prompts: SessionPromptService;
  sink: SeatSnapshotSink;
  /** The seat's own Telos item, created at its first handover. */
  items: SeatTelosItems;
  needsYou(seatId: string, scope: NeedsYouScope): NeedsYouView;
  accounts(): { resume(binding: AccountBinding): AccountBinding };
  launchPort(): Promise<SessionLaunchPort>;
  bindOperator(connectionId: string, auth: AuthSession): () => void;
  isLoginCurrent(auth: AuthSession): boolean;
  changed(seatId: string): void;
  /**
   * Worker rotation (docs/features/worker-rotation.md). Off unless
   * composition turns it on: without it no worker is ever evaluated.
   */
  workerRotation?: boolean;
  /** The repository task owner a worker's successor inherits its workspace
   * through ("Workspace transfer"). Absent: successors start fresh. */
  repositoryWorkspaces?: () => RepositoryWorkspaces;
}

/** Compose rotation, routing and the check-in gate for the running server. */
export function createSeatRotationRuntime(deps: SeatRotationRuntimeDeps) {
  const { seats, events, registry, prompts } = deps;
  const service = new SeatRotationService({
    seats,
    launcher: createSeatTermLauncher({
      events,
      isLive: (chatId) => !!registry.findBySessionId(chatId),
      port: deps.launchPort,
      bindOperator: deps.bindOperator,
      isLoginCurrent: deps.isLoginCurrent,
    }),
    observe: (chatId, startedAt) => observeSeatTerm(events, registry, chatId, startedAt),
    authority(seatId, chatIds) {
      // The seat's own operator consent first, then the logins behind its
      // check-in timers (in the old term, or the new one once they moved).
      // Only a current login; the most durable wins.
      const candidates = [
        seats.rotationAuthority(seatId),
        ...chatIds.flatMap((chatId) => prompts.store.timerAuths(chatId)),
      ].filter((auth): auth is AuthSession => !!auth && deps.isLoginCurrent(auth));
      return candidates.sort((a, b) => b.expiresAt - a.expiresAt)[0] ?? null;
    },
    handover: (input) =>
      handoverSeat({
        seats,
        sink: deps.sink,
        items: deps.items,
        ...input,
        needsYou: deps.needsYou(input.seatId, 'all'),
      }),
    moveCheckIns: (from, to) =>
      prompts.store.retargetSession(
        from,
        to,
        deps.isLoginCurrent,
        // Ordinary PR subscriptions belong to the 'ordinary:user' operator.
        (subscriptionId) => !!events.prMonitor.find('ordinary:user', to, subscriptionId),
      ),
    movePrWatch(from, to) {
      try {
        // Every operator's subscriptions in the old term follow the seat.
        const result = events.prMonitor.moveConversation({
          from,
          to,
          execution: () => readPrMonitorExecution(events, registry, deps.accounts(), to),
          now: Date.now(),
        });
        return { ...result, pending: false };
      } catch (error) {
        const code = error instanceof Error ? error.message : String(error);
        if (code === 'conversation_busy' || code === 'conversation_unavailable') {
          // The new chat's first command is not consumed yet (or still being
          // admitted): its execution cannot be bound. Retried shortly.
          return { moved: [], autoFixRevoked: [], skipped: [], pending: true };
        }
        throw error;
      }
    },
    needsYouCount: (seatId) => {
      try {
        return deps.needsYou(seatId, 'all').count;
      } catch (error) {
        log.warn('Needs you unavailable for the handover', {
          stage: 'seat_rotation_handover',
          code: 'needs_you_unavailable',
          seatId,
          err: error,
        });
        return null;
      }
    },
    changed: deps.changed,
    ...(deps.workerRotation
      ? {
          workers: {
            ...createSeatWorkerRotationPorts({
              prompts: prompts.store,
              getSession: (chatId) => events.getSession(chatId) ?? undefined,
              upsertSession: (meta) => events.upsertSession(meta),
              prWatches: (chatId) =>
                events.prMonitor
                  .list('ordinary:user', chatId)
                  .filter((view) => view.subscription.lifecycle === 'watching').length,
              busy: (chatId) => {
                try {
                  return observeSeatTerm(events, registry, chatId, 0).busy;
                } catch (error) {
                  // Unknown: treat as still running, so a flush is never settled by guess.
                  log.warn('Worker turn state unavailable', {
                    stage: 'worker_rotation_flush',
                    code: 'worker_turn_state_unavailable',
                    chatId,
                    err: error,
                  });
                  return true;
                }
              },
              findLive: (chatId) => {
                const live = registry.findBySessionId(chatId);
                return live ? { clientId: live.clientId } : undefined;
              },
              abort: (clientId) => registry.abort(clientId),
            }),
            ...(deps.repositoryWorkspaces
              ? {
                  workspace: createSeatWorkerWorkspacePorts({
                    getSession: (chatId) => events.getSession(chatId) ?? undefined,
                    runtimeBinding: (chatId) => events.getSessionRuntimeBinding(chatId) ?? null,
                    workspaces: deps.repositoryWorkspaces,
                    busy: (chatId) => observeSeatTerm(events, registry, chatId, 0).busy,
                    stop: (chatId) => {
                      const live = registry.findBySessionId(chatId);
                      if (live) registry.abort(live.clientId);
                      events.upsertSession({
                        sessionId: chatId,
                        isActive: false,
                        closedBy: 'abandoned',
                      });
                    },
                    assertStopped: (chatId) => {
                      assertLocalChatStopped(chatId, { events, registry });
                    },
                    assertUnused: (chatId) => assertSuccessorUnused(events, registry, chatId),
                    returnAdoption: (chatId) => {
                      // Absent when the launch stopped between the custody
                      // move and its prepared receipt: nothing to return.
                      if (events.getOrdinarySessionPreparationForConversation(chatId))
                        events.returnSessionAdoption(chatId);
                    },
                    gitState: readWorkerGitState,
                  }),
                }
              : {}),
          },
        }
      : {}),
  });
  const hooks: SessionPromptSeatHooks = {
    route: (address) => seats.routeRecipient(address),
    held: (delivery) => seatWorkerHeld(seats, delivery),
    prFollows: (subscriptionId, chatId) =>
      !!events.prMonitor.find('ordinary:user', chatId, subscriptionId),
    checkIn: (delivery) =>
      seatCheckInVerdict({
        seats,
        delivery,
        needsYouIds: (seatId) => deps.needsYou(seatId, 'seat').items.map((item) => item.id),
        deliveryAccepted: (id) => {
          try {
            return prompts.store.delivery(id).state === 'accepted';
          } catch {
            return false;
          }
        },
      }),
  };
  return { service, hooks };
}
