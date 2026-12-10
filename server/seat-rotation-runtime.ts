import { createHash, randomUUID } from 'node:crypto';
import {
  readContextUsage,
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
} from './seat-rotation.js';
import type { SessionPromptSeatHooks, SessionPromptService } from './session-prompt-service.js';
import type { SessionPromptDelivery } from './session-prompt-store.js';
import type { SessionLaunchAuthority, SessionLaunchPort } from './session-launch-service.js';
import type { RetainedSessionLaunch } from './session-launch-store.js';
import { sessionListMetadata } from './session-list-metadata.js';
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
  if (!meta) throw Error('term_chat_unavailable');
  const usage = sessionListMetadata(
    meta,
    events.getLatestEvent(chatId, 'token_update'),
  ).contextUsage;
  const context = readContextUsage(usage)?.fraction ?? null;
  const compaction = events.getLatestEvent(chatId, 'context_compaction');
  const compacted =
    !!compaction &&
    compaction.createdAt >= termStartedAt &&
    (compaction.payload.phase === 'completed' || compaction.payload.phase === undefined);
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
