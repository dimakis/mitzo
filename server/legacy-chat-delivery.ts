import type { SessionTransport } from '@mitzo/harness';
import type { Logger } from './logger.js';
import {
  SessionControlRejected,
  assertOrdinaryContributorControlAllowed,
} from './ordinary-contributor-execution.js';

/** The existing legacy router chooses the active driver first, then its explicit resume. */
export function routeLegacyChatSend<T>(
  store: Parameters<typeof assertOrdinaryContributorControlAllowed>[0],
  sessionId: string | undefined,
  route: () => T,
): T {
  if (sessionId) assertOrdinaryContributorControlAllowed(store, sessionId, 'send');
  return route();
}

/** Preserve the legacy asynchronous Send error contract without booting the server. */
export async function deliverLegacyChatMessage(
  transport: SessionTransport,
  send: () => boolean | Promise<boolean>,
  clientMsgId: string | undefined,
  report: (error: unknown) => void,
  reportDeliveryError: (error: unknown) => void = report,
): Promise<boolean | undefined> {
  try {
    return await send();
  } catch (error) {
    report(error);
    try {
      transport.send(
        error instanceof SessionControlRejected
          ? error.toMessage(clientMsgId)
          : { type: 'error', error: error instanceof Error ? error.message : 'Send failed' },
      );
    } catch (deliveryError) {
      reportDeliveryError(deliveryError);
    }
  }
}

/**
 * Start a legacy (v1) chat without letting its asynchronous rejection escape
 * the WebSocket handler. The cause is logged with its stage and the client
 * receives an error correlated to the submitted message.
 */
export async function startLegacyChat(
  transport: SessionTransport,
  start: () => Promise<unknown>,
  identity: { clientId: string; clientMsgId?: string },
  log: Pick<Logger, 'error' | 'warn'>,
): Promise<void> {
  try {
    await start();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Session startup failed';
    const code = (error as { code?: unknown } | null)?.code;
    log.error('legacy chat startup failed', {
      stage: 'legacy_start_chat',
      code: typeof code === 'string' ? code : 'LEGACY_START_CHAT_FAILED',
      ...identity,
      error: message,
      stack: error instanceof Error ? error.stack : undefined,
    });
    try {
      transport.send(
        error instanceof SessionControlRejected
          ? error.toMessage(identity.clientMsgId)
          : {
              type: 'error',
              error: message,
              ...(identity.clientMsgId ? { clientMsgId: identity.clientMsgId } : {}),
            },
      );
    } catch (deliveryError) {
      log.warn('legacy chat startup error delivery failed', {
        stage: 'legacy_start_chat_error_delivery',
        clientId: identity.clientId,
        error: deliveryError instanceof Error ? deliveryError.message : String(deliveryError),
      });
    }
  }
}
