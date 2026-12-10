import type { ExecutionToken, OrdinarySdkInterruptionCause, StoredEvent } from '@mitzo/protocol';
import type { UnsettledToolCall } from '@mitzo/protocol/event-store';
import type { EventStore } from './event-store.js';
import { randomUUID } from 'node:crypto';
import { createLogger } from './logger.js';

const log = createLogger('restart-interruption');

type InterruptionStore = Pick<
  EventStore,
  | 'settleUnacknowledgedOrdinarySdkCommand'
  | 'getExecutionCommandId'
  | 'getOrdinaryLocalVertexCommandAdmission'
  | 'getOrdinarySdkTurnEvents'
  | 'getUnsettledToolCalls'
  | 'getOpenSubagents'
  | 'append'
>;
type RestartStore = InterruptionStore &
  Pick<
    EventStore,
    | 'recoverStaleSessions'
    | 'recoverOrphanedExecutionTokens'
    | 'recoverPendingSendCommands'
    | 'settleRestartedOrdinarySdkCommands'
  >;
type LiveInterruptionStore = InterruptionStore &
  Pick<
    EventStore,
    | 'settleOrdinarySdkInterruption'
    | 'interruptExecution'
    | 'cancelUndispatchedOrdinarySdkCommand'
    | 'settleUncertainOrdinarySdkCommand'
    | 'getSessionPredecessorSeq'
    | 'getEventsAfter'
  >;

const MAX_LISTED_CALLS = 5;
const INTERRUPTION_HEADS: Record<OrdinarySdkInterruptionCause, string> = {
  server_restart:
    'Mitzo restarted while this turn was running, so the turn stopped. Nothing was re-run.',
  runtime_ended: 'The agent stopped unexpectedly before finishing this turn. Nothing was re-run.',
  startup_failed: 'Claude stopped while starting this turn. Nothing was re-run.',
  // Name only what settlement knows: the login this chat's runtime held
  // ended. Other chats may or may not have stopped with it.
  operator_login_expired:
    'This turn stopped because the Mitzo sign-in this chat was running under expired. Nothing was re-run.',
  operator_signed_out:
    'This turn stopped because the Mitzo sign-in this chat was running under was signed out. Nothing was re-run.',
};

/** User-facing notice for an interrupted turn. It names what may have run
 * and what to do next; nothing is replayed on the user's behalf. */
export function interruptionMessage(
  cause: OrdinarySdkInterruptionCause,
  calls: UnsettledToolCall[] | undefined,
): string {
  const head = INTERRUPTION_HEADS[cause];
  const next = 'Send a message to continue.';
  if (!calls) return `${head} Mitzo could not tell which tool calls were in progress. ${next}`;
  if (!calls.length) return `${head} No tool call was in progress. ${next}`;
  const listed = calls
    .slice(0, MAX_LISTED_CALLS)
    .map((call) => (call.input ? `${call.toolName} (${call.input})` : call.toolName));
  const more =
    calls.length > MAX_LISTED_CALLS ? ` and ${calls.length - MAX_LISTED_CALLS} more` : '';
  return `${head} These tool calls may or may not have taken effect: ${listed.join('; ')}${more}. Check them before relying on or repeating them. ${next}`;
}

export function restartInterruptionMessage(calls: UnsettledToolCall[] | undefined): string {
  return interruptionMessage('server_restart', calls);
}

/** The turn notice for one execution an interruption just terminalized.
 * Only a turn whose input the CLI acknowledged can have run tools; an input
 * pushed but never echoed is settled as unknown delivery instead. Returns
 * the settled outcome, or undefined when the execution is not an ordinary
 * SDK command. */
function settleInterruptedTurn(
  store: InterruptionStore,
  token: ExecutionToken,
  cause: OrdinarySdkInterruptionCause,
): { commandId: string; unknownDelivery: boolean } | undefined {
  const commandId = store.getExecutionCommandId(token);
  if (!commandId || !store.getOrdinaryLocalVertexCommandAdmission(commandId)) return;
  if (
    !store
      .getOrdinarySdkTurnEvents(token.sessionId, commandId)
      .some((event) => event.type === 'ordinary_sdk_turn_accepted')
  )
    // Input pushed (receipt consumed) but never echoed: delivery is unknown.
    // A still-uncertain claim was settled with its own notice already.
    return {
      commandId,
      unknownDelivery: store.settleUnacknowledgedOrdinarySdkCommand(
        token.sessionId,
        commandId,
        cause,
      ),
    };
  const calls = store.getUnsettledToolCalls(token);
  store.append(token.sessionId, 'error', {
    type: 'error',
    v: 2,
    sessionId: token.sessionId,
    error: interruptionMessage(cause, calls),
    interruption: {
      reason: cause,
      commandId,
      ...(calls ? { uncertainOperations: calls } : {}),
    },
  });
  const children = closeOpenSubagents(store, token, cause);
  log.info(
    cause === 'server_restart' ? 'Turn interrupted by server restart' : 'Turn interrupted live',
    {
      sessionId: token.sessionId,
      commandId,
      cause,
      uncertainOperations: calls?.length ?? 'unknown',
      closedSubagents: children,
    },
  );
  return { commandId, unknownDelivery: false };
}

/** The interrupted turn can no longer report on its sub-agents, so each one it
 * started without a recorded end is ended here with an unavailable outcome,
 * the same state the live query loop uses: a reopened chat never shows it as
 * still working. It is not claimed as stopped. The CLI runs in a detached
 * process group that a killed server cannot stop, so a sub-agent's command may
 * still be running; confirmed restart stops need producer evidence
 * (docs/features/background-task-ui.md). Returns how many were ended. */
function closeOpenSubagents(
  store: InterruptionStore,
  token: ExecutionToken,
  cause: OrdinarySdkInterruptionCause,
): number {
  const open = store.getOpenSubagents(token) ?? [];
  for (const child of open) {
    const diagnostic = {
      code: 'claude_child_outcome_unavailable' as const,
      correlationId: randomUUID(),
    };
    store.append(token.sessionId, 'subagent_end', {
      type: 'subagent_end',
      v: 2,
      sessionId: token.sessionId,
      ...child,
      status: 'unavailable',
      diagnostic,
    });
    log.warn('subagent outcome unavailable at turn settlement', {
      stage: cause === 'server_restart' ? 'startup_recovery' : 'runtime_end_settlement',
      sessionId: token.sessionId,
      toolId: child.parentToolId,
      ...diagnostic,
    });
  }
  return open.length;
}

/** Startup recovery for work a previous server process left in flight.
 * Claude SDK chats end the cut turn in a named, recoverable state and settle
 * any command whose delivery the restart left unconfirmed, so the next
 * explicit message is admitted. Codex keeps its own native recovery. */
export function recoverAfterRestart(
  store: RestartStore,
  options: { excludeSymposium?: boolean } = {},
): void {
  store.recoverStaleSessions(options);
  const interrupted = store.recoverOrphanedExecutionTokens(options);
  const { settled, unsettled } = store.settleRestartedOrdinarySdkCommands(options);
  for (const { sessionId, commandId, cause } of unsettled)
    log.warn('Restarted SDK command could not be settled', {
      code: 'restart_command_settlement_failed',
      stage: 'startup_recovery',
      sessionId,
      commandId,
      err: cause,
    });
  for (const token of interrupted) {
    try {
      const turn = settleInterruptedTurn(store, token, 'server_restart');
      if (turn?.unknownDelivery)
        settled.push({ sessionId: token.sessionId, commandId: turn.commandId, outcome: 'unknown' });
    } catch (cause) {
      log.warn('Restart interruption notice unavailable', {
        code: 'restart_interruption_notice_failed',
        stage: 'startup_recovery',
        sessionId: token.sessionId,
        err: cause,
      });
    }
  }
  if (settled.length)
    log.info('Restarted SDK commands settled', {
      commands: settled.map(({ sessionId, commandId, outcome }) => ({
        sessionId,
        commandId,
        outcome,
      })),
    });
  store.recoverPendingSendCommands(options);
}

/** An owned Claude SDK turn whose runtime ended without its correlated result
 * while this server kept running (CLI exit or crash, an owner abort after an
 * identity, authority or store failure, or a query loop that ended early). */
export interface EndedOrdinarySdkTurn {
  sessionId: string;
  commandId: string;
  /** Absent when the command was claimed but no execution began. */
  execution?: ExecutionToken;
  /** False when the owner proved the input never passed its final fence to
   * the CLI (for example, an input refused before release). */
  inputYielded: boolean;
  /** The classified reason, when the owner knows it. An ended operator login
   * names itself; anything else stays runtime_ended. */
  cause?: Extract<
    OrdinarySdkInterruptionCause,
    'runtime_ended' | 'operator_login_expired' | 'operator_signed_out'
  >;
}

/** Settle an ended turn immediately with the restart settlement and notice:
 * the execution becomes TERMINAL (interrupted), the command is settled from
 * durable evidence and unconfirmed tool calls are listed. An input proven
 * never yielded is cancelled positively instead (abandoned, not delivered).
 * Nothing is resent. Idempotent: a second call writes nothing. Returns the
 * durable notices it wrote, for live delivery. All writes form one
 * transaction: a store failure rolls back to the unsettled state and
 * propagates to the caller, which must report it; the chat then stays
 * visibly blocked until startup settlement settles it the same way. */
export function settleEndedOrdinarySdkTurn(
  store: LiveInterruptionStore,
  ended: EndedOrdinarySdkTurn,
): StoredEvent[] {
  const cause = ended.cause ?? 'runtime_ended';
  const before = store.getSessionPredecessorSeq(ended.sessionId, Number.MAX_SAFE_INTEGER);
  const { cancelled, interrupted, outcome } = store.settleOrdinarySdkInterruption(() => {
    const cancelled =
      !!ended.execution &&
      !ended.inputYielded &&
      store.cancelUndispatchedOrdinarySdkCommand(ended.execution, ended.commandId, cause);
    const interrupted =
      !!ended.execution && !cancelled && store.interruptExecution(ended.execution, 'interrupted');
    const outcome = store.settleUncertainOrdinarySdkCommand(
      ended.sessionId,
      ended.commandId,
      cause,
    );
    if (interrupted) settleInterruptedTurn(store, ended.execution!, cause);
    return { cancelled, interrupted, outcome };
  });
  if (cancelled || interrupted || outcome)
    // An ended login can stop several chats at once: warn so it is seen.
    log[cause === 'runtime_ended' ? 'info' : 'warn']('Ended SDK turn settled', {
      code: 'ordinary_sdk_turn_interrupted',
      stage: 'runtime_end_settlement',
      sessionId: ended.sessionId,
      commandId: ended.commandId,
      cause,
      settlement: cancelled ? 'cancelled_before_dispatch' : interrupted ? 'interrupted' : 'command',
      ...(outcome ? { commandOutcome: outcome } : {}),
    });
  return store
    .getEventsAfter(ended.sessionId, before)
    .filter((event) => event.type === 'error' || event.type === 'subagent_end');
}
