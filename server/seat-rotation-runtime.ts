import { createHash, randomUUID } from 'node:crypto';
import {
  diskFloorTitle,
  SessionLaunchConfigSchema,
  type AccountBinding,
  type DiskFloorReading,
  type NeedsYouScope,
  type NeedsYouView,
  type SessionLaunchConfig,
} from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import type { SessionRegistry } from './session-registry.js';
import type { AuthSession } from './interactive-auth-core.js';
import type { SeatStore } from './seat-store.js';
import { handoverSeat, type SeatSnapshotSink } from './seat-snapshot.js';
import { resolveSeatAuthority, seatAuthorityPorts, seatOwnsTimer } from './seat-authority.js';
import type { SeatTelosItems } from './seat-telos-item.js';
import {
  derivedUuid,
  SeatRotationFailure,
  SeatRotationService,
  type SeatTermLaunch,
  type SeatTermLauncher,
  type SeatTermObservation,
  type SeatWorkerRotationPorts,
  workerTurnSettled,
} from './seat-rotation.js';
import type { SessionPromptSeatHooks, SessionPromptService } from './session-prompt-service.js';
import { SessionPromptError, type SessionPromptDelivery } from './session-prompt-store.js';
import type { SessionLaunchAuthority, SessionLaunchPort } from './session-launch-service.js';
import { DiskSpaceFloorError } from './disk-guard.js';
import type { RetainedSessionLaunch } from './session-launch-store.js';
import { readChatContextSince } from './chat-context-reading.js';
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
 * - context: the latest reported usage over the point where the chat's runtime
 *   compacts, else the model limits (the same reading the context meters show).
 * - compacted: a completed context compaction since the term started.
 * - compactions: how many completed since then (null when not reported).
 * - stuck: the turn's execution is not terminal and no live runtime can finish
 *   it (or a Stop has not ended it), or a command's dispatch is unconfirmed with
 *   no live owner. Since: the execution's last transition.
 * - busy: a turn is running or waiting for an approval.
 * - commandPending: a command's dispatch is unconfirmed, live owner or not, or
 *   the Claude queue took it and its turn has not begun (its delivery already
 *   reads accepted, while the phase still shows the previous turn as ended).
 */
export function observeSeatTerm(
  events: EventStore,
  registry: Pick<SessionRegistry, 'findBySessionId'>,
  chatId: string,
  termStartedAt: number,
): SeatTermObservation {
  const meta = events.getSession(chatId);
  const reading = meta && readChatContextSince(events, chatId, termStartedAt);
  if (!meta || !reading) throw Error('term_chat_unavailable');
  const context = reading.fraction;
  const compacted = reading.lastCompactedAt !== null && reading.lastCompactedAt >= termStartedAt;
  // Workers rotate by this count (the seat's compaction limit).
  const compactions = reading.compactionsSince;
  const live = !!registry.findBySessionId(chatId);
  const phase = meta.executionPhase;
  const since = meta.executionUpdatedAt ?? meta.updatedAt;
  const commandUncertain = events.hasUncertainOrdinaryCommand(chatId);
  const unconfirmed =
    ((phase === 'RUNNING' || phase === 'STOPPING') && !live) ||
    (phase === 'STOPPING' && live) ||
    (!live && commandUncertain);
  return {
    context,
    claude: events.getSessionRuntimeBinding(chatId)?.harness.implementation === 'claude-sdk',
    compacted,
    compactions,
    busy: !unconfirmed && !!phase && phase !== 'TERMINAL',
    stuckSince: unconfirmed ? since : null,
    commandPending: commandUncertain || events.hasPendingOrdinaryLocalVertexCommand(chatId),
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
  /** `SeatStore.workerRotationActivatedAt`: compactions before it never count. */
  activatedAt?: number;
  prompts: Pick<
    SessionPromptService['store'],
    'enqueueRotation' | 'cancelRotation' | 'delivery' | 'list'
  >;
  getSession(chatId: string): { isHidden?: boolean; lastSpeakerAt?: number | null } | undefined;
  upsertSession(meta: {
    sessionId: string;
    isActive: boolean;
    closedBy: 'abandoned' | 'auto';
  }): void;
  /** Running PR Watch subscriptions of the chat. */
  prWatches(chatId: string): number;
  /** The chat's last turn has not provably ended (running, waiting for an
   * approval, stuck, or a command unconfirmed). */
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
    activatedAt: deps.activatedAt,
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
          // Admitted: its turn settles when the chat provably runs nothing.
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
    closePredecessor(chatId, reason) {
      // Its turn has provably ended (the service checks); stopping the
      // runtime frees its memory and the chat stays readable, routed to its successor.
      const live = deps.findLive(chatId);
      if (live) deps.abort(live.clientId);
      // Never insert: an upsert for a chat with no row would create a stub session.
      if (deps.getSession(chatId))
        deps.upsertSession({ sessionId: chatId, isActive: false, closedBy: 'auto' });
      log.info('Retired worker chat closed', {
        stage: 'worker_rotation_retire',
        code: 'worker_predecessor_runtime_closed',
        chatId,
        reason,
        stoppedRuntime: !!live,
      });
    },
  };
}

const noSpaceMessage = (reading: Pick<DiskFloorReading, 'freeBytes' | 'floorBytes'>) =>
  `${diskFloorTitle(reading)}. Nothing was started. Free space (see the Disk page); the rotation retries by itself.`;

/** Launch the new term through the reviewed StartSession owner, under the
 * seat's operator login. The launch identity derives from the rotation id. */
export function createSeatTermLauncher(deps: {
  events: Pick<EventStore, 'getSession' | 'getSessionRuntimeBinding' | 'getSendCommand'>;
  /** A live runtime owns this chat (its startup or a turn is running). */
  isLive(chatId: string): boolean;
  port: () => Promise<SessionLaunchPort>;
  bindOperator(connectionId: string, auth: AuthSession): () => void;
  isLoginCurrent(auth: AuthSession): boolean;
  diskFloor?: () => DiskFloorReading | undefined;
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
  /**
   * The successor is committed before its workspace is claimed, and the claim
   * refuses below the disk floor. So refuse here, while the old holder is still
   * in place and nothing is prepared; the rotation then retries.
   */
  async function assertSpace(port: SessionLaunchPort, launch: SeatTermLaunch) {
    try {
      await port.assertSpace(SessionLaunchConfigSchema.parse(launch.config));
    } catch (error) {
      if (!(error instanceof DiskSpaceFloorError)) throw error;
      throw Object.assign(new SeatRotationFailure('launch_no_space', noSpaceMessage(error)), {
        cause: error,
      });
    }
  }
  return {
    configure: (chatId) => seatTermLaunchConfig(deps.events, chatId),
    spaceRefusal() {
      const reading = deps.diskFloor?.();
      return reading?.belowFloor ? noSpaceMessage(reading) : null;
    },
    async start(launch) {
      const port = await deps.port();
      await assertSpace(port, launch);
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
        if (command && (!child || command.sessionId === child)) {
          // A recorded command is not a running one: the workspace claim comes
          // after it and can refuse (free disk fell since the check above).
          const stopped = !command.error && (await port.stoppedBeforeWork?.(retained)) === true;
          if (stopped)
            log.warn('Seat handover never ran: its chat stopped before work', {
              stage: 'seat_rotation_inspect',
              code: 'seat_handover_stopped_before_work',
              rotationId: launch.rotationId,
              chatId: command.sessionId ?? child,
            });
          return {
            childSessionId: command.sessionId ?? child,
            state: command.error || stopped ? ('admission_failed' as const) : ('admitted' as const),
          };
        }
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
      // `resumable` means no command was recorded, so no workspace is claimed yet.
      await assertSpace(port, launch);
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
  /** Free disk against the floor, for the check before a worker is flushed. */
  diskFloor(): DiskFloorReading | undefined;
  /** The operator's newest current login (`newestOperatorSession`): seat work
   * acts under it once the seat's consent login has ended (seat-authority.ts). */
  operatorLogin(): AuthSession | undefined;
  changed(seatId: string): void;
  /**
   * Worker rotation (docs/features/worker-rotation.md). Off unless
   * composition turns it on: without it no worker is ever evaluated.
   */
  workerRotation?: boolean;
}

/** Compose rotation, routing and the check-in gate for the running server. */
export function createSeatRotationRuntime(deps: SeatRotationRuntimeDeps) {
  const { seats, events, registry, prompts } = deps;
  const authorityPorts = seatAuthorityPorts({
    seats,
    timers: (chatId) => prompts.store.timerConsents(chatId),
    newest: () => deps.operatorLogin(),
    isCurrent: deps.isLoginCurrent,
  });
  const service = new SeatRotationService({
    seats,
    launcher: createSeatTermLauncher({
      events,
      isLive: (chatId) => !!registry.findBySessionId(chatId),
      port: deps.launchPort,
      bindOperator: deps.bindOperator,
      isLoginCurrent: deps.isLoginCurrent,
      diskFloor: () => deps.diskFloor(),
    }),
    observe: (chatId, startedAt) => observeSeatTerm(events, registry, chatId, startedAt),
    // Consent: the seat's pinned operator login or the logins behind its
    // check-in timers (in the old term, or the new one once they moved). Acts
    // under the newest current login of the operator (seat-authority.ts).
    authority: (seatId, chatIds) => resolveSeatAuthority(authorityPorts, seatId, chatIds).auth,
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
          workers: createSeatWorkerRotationPorts({
            activatedAt: seats.workerRotationActivatedAt(),
            prompts: prompts.store,
            getSession: (chatId) => events.getSession(chatId) ?? undefined,
            upsertSession: (meta) => events.upsertSession(meta),
            prWatches: (chatId) =>
              events.prMonitor
                .list('ordinary:user', chatId)
                .filter((view) => view.subscription.lifecycle === 'watching').length,
            busy: (chatId) => {
              try {
                return !workerTurnSettled(observeSeatTerm(events, registry, chatId, 0));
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
        }
      : {}),
  });
  const hooks: SessionPromptSeatHooks = {
    route: (address) => seats.routeRecipient(address),
    held: (delivery) => seatWorkerHeld(seats, delivery),
    prFollows: (subscriptionId, chatId) =>
      !!events.prMonitor.find('ordinary:user', chatId, subscriptionId),
    // Only the seat's own check-ins of its current term: the chats the
    // check-in gate covers, and timers the operator or a term chat created.
    checkInLogin: (timer) => {
      const role = seats.chatRole(timer.sessionId);
      if (!role || role.role !== 'term' || !seatOwnsTimer(seats, role.seat, timer))
        return undefined;
      return resolveSeatAuthority(authorityPorts, role.seat, [timer.sessionId]).auth ?? undefined;
    },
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
