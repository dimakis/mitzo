import { createHash } from 'node:crypto';
import type { AuthSession } from './auth.js';
import { createLogger } from './logger.js';

const log = createLogger('stopped-chat-follow-up');

/** A live owned turn that settlement just recorded as interrupted. */
export interface StoppedTurn {
  sessionId: string;
  commandId: string;
  /** The settled interruption cause, for example runtime_ended. */
  cause: string;
  /** Tool calls whose effect is unknown; undefined when Mitzo could not tell. */
  uncertainOperations?: number;
  /** The ended runtime's operator login, if known. */
  authSessionId?: string;
}

export interface StoppedChatFollowUpDeps {
  sessionTitle(sessionId: string): string | undefined;
  /** Publish the Needs-you row and push it. */
  notify(input: {
    id: string;
    sessionId: string;
    relatedSessionId?: string;
    title: string;
    body: string;
  }): void;
  /** Resolve this chat's open stopped-chat rows. */
  resolve(sessionId: string): void;
  /** The chat whose approved StartSession proposal started this chat. */
  requester(sessionId: string): string | undefined;
  /** The login, only while it is still current. */
  currentLogin(authSessionId: string): AuthSession | undefined;
  /** Queue a session prompt to `recipient` from `sender` (SessionPromptStore.message). */
  wake(
    raw: { requestId: string; sessionId: string; text: string },
    auth: AuthSession,
    sender: string,
  ): void;
}

const CAUSES: Record<string, string> = {
  operator_login_expired: 'the Mitzo sign-in that started it expired',
  operator_signed_out: 'the operator signed out of Mitzo',
  runtime_ended: 'its agent process stopped unexpectedly',
  server_restart: 'Mitzo restarted',
  startup_failed: 'Claude stopped while starting the turn',
};

/** Stable request ID per stopped command, so a repeated settlement never wakes twice. */
export function stoppedTurnRequestId(sessionId: string, commandId: string): string {
  const h = createHash('sha256').update(`stopped-chat:${sessionId}:${commandId}`).digest('hex');
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** 9 Dec 2026, 00:39: a login expired and stopped the chats a seat had started.
 * The notice was written only into each stopped chat, so nobody noticed for 13
 * hours. Make every interrupted turn visible to the operator (Needs you and a
 * push, which need no login) and to the chat that requested it (a wake, only
 * while a login is current). Nothing is re-run and no authority is granted. A
 * failure here is logged and never affects settlement. */
export function createStoppedChatFollowUp(deps: StoppedChatFollowUpDeps) {
  return {
    stopped(turn: StoppedTurn): void {
      const { sessionId, commandId } = turn;
      const title = safe(() => deps.sessionTitle(sessionId)) ?? 'A chat';
      const why = CAUSES[turn.cause] ?? 'its turn was interrupted';
      const uncertain =
        turn.uncertainOperations === undefined
          ? ' Mitzo could not tell which tool calls were in progress; check them before repeating anything.'
          : turn.uncertainOperations > 0
            ? ` ${turn.uncertainOperations} tool call${turn.uncertainOperations === 1 ? '' : 's'} may or may not have taken effect; check before repeating.`
            : '';
      const requester = safe(() => deps.requester(sessionId));
      const fields = { sessionId, commandId, cause: turn.cause };
      try {
        deps.notify({
          id: `stopped:${sessionId}:${commandId}`,
          sessionId,
          ...(requester ? { relatedSessionId: requester } : {}),
          title: `${title} stopped`,
          body: `It stopped mid-turn because ${why}. Nothing was re-run.${uncertain} Open it and send a message to continue.`,
        });
      } catch (err) {
        log.warn('Stopped chat could not be raised in Needs you', {
          code: 'stopped_chat_notice_failed',
          stage: 'stopped_chat_follow_up',
          ...fields,
          err,
        });
      }
      if (!requester || requester === sessionId) return;
      const login = turn.authSessionId
        ? safe(() => deps.currentLogin(turn.authSessionId!))
        : undefined;
      if (!login) {
        // As at 00:39: the login itself ended. Nothing can run until the operator
        // signs in again; Needs you and the push carry the stop until then.
        log.info('Requester wake deferred: no current operator login', {
          code: 'interruption_wake_deferred',
          stage: 'stopped_chat_follow_up',
          requesterSessionId: requester,
          ...fields,
        });
        return;
      }
      try {
        deps.wake(
          {
            requestId: stoppedTurnRequestId(sessionId, commandId),
            sessionId: requester,
            text: `The chat you started, "${title}" (${sessionId}), stopped mid-turn because ${why}. Nothing was re-run.${uncertain} It continues only when someone sends it a message.`,
          },
          login,
          sessionId,
        );
        log.info('Requester woken about a stopped chat', {
          code: 'interruption_requester_woken',
          stage: 'stopped_chat_follow_up',
          requesterSessionId: requester,
          ...fields,
        });
      } catch (err) {
        log.warn('Requester could not be woken about a stopped chat', {
          code: 'interruption_wake_failed',
          stage: 'stopped_chat_follow_up',
          requesterSessionId: requester,
          ...fields,
          err,
        });
      }
    },
    /** The chat started a new turn: its stop no longer needs the operator. */
    resumed(sessionId: string): void {
      try {
        deps.resolve(sessionId);
      } catch (err) {
        log.warn('Stopped chat notice could not be resolved', {
          code: 'stopped_chat_resolve_failed',
          stage: 'stopped_chat_follow_up',
          sessionId,
          err,
        });
      }
    },
  };
}

function safe<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (err) {
    log.warn('Stopped chat follow-up lookup failed', {
      code: 'stopped_chat_lookup_failed',
      stage: 'stopped_chat_follow_up',
      err,
    });
    return undefined;
  }
}
