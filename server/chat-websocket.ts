import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { CHAT_MAX_COMMAND_BYTES } from '@mitzo/protocol';
import type { Logger } from './logger.js';

/**
 * A chat frame carries the same encoded command that the REST chat send
 * routes accept: up to 64 MiB of base64 images, 8 MiB of JSON-escaped text and
 * source metadata. A smaller cap would refuse sends the composer allows.
 */
export const CHAT_WS_MAX_PAYLOAD_BYTES = CHAT_MAX_COMMAND_BYTES;

/** Heartbeat intervals with neither a pong nor inbound bytes before a socket is dead. */
const SILENT_INTERVALS_LIMIT = 2;

export function createChatWebSocketServer(): WebSocketServer {
  return new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: CHAT_WS_MAX_PAYLOAD_BYTES,
  });
}

/**
 * Own a chat socket's transport lifetime from upgrade to close: log protocol
 * errors (an unlistened 'error' event would crash the server) and terminate a
 * half-open socket so the existing close path detaches its sessions.
 *
 * Any inbound bytes count as liveness as well as pongs: a phone uploading a
 * large frame cannot send its pong until that frame has been written.
 */
export function superviseChatSocket(
  ws: WebSocket,
  socket: Duplex,
  options: { connectionId: string; intervalMs: number; log: Pick<Logger, 'info' | 'warn'> },
): void {
  const { connectionId, intervalMs, log } = options;
  let silentIntervals = 0;
  const heard = () => {
    silentIntervals = 0;
  };
  ws.on('pong', heard);
  socket.on('data', heard);
  ws.on('error', (error: Error & { code?: string }) => {
    log.warn('chat socket error', {
      stage: 'ws_transport',
      code: error.code ?? 'WS_ERROR',
      connectionId,
      error: error.message,
    });
  });
  const heartbeat = setInterval(() => {
    if (ws.readyState !== ws.OPEN) return;
    if (silentIntervals >= SILENT_INTERVALS_LIMIT) {
      log.info('chat socket silent, terminating', {
        stage: 'ws_liveness',
        code: 'WS_PEER_SILENT',
        connectionId,
        silentIntervals,
      });
      ws.terminate();
      return;
    }
    silentIntervals += 1;
    ws.ping();
  }, intervalMs);
  ws.once('close', () => {
    clearInterval(heartbeat);
    socket.off('data', heard);
  });
}
