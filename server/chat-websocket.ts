import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { CHAT_MAX_WS_FRAME_BYTES } from '@mitzo/protocol';
import type { Logger } from './logger.js';

/**
 * Bounds what one authenticated frame can make the server buffer (ws defaults
 * to 100 MiB, below the composer's maximum send). The value is the product
 * decision recorded on `CHAT_MAX_WS_FRAME_BYTES`, derived from the composer
 * budgets; ws closes a larger frame with 1009, and the client refuses such a
 * command before sending it.
 */
export const CHAT_WS_MAX_PAYLOAD_BYTES = CHAT_MAX_WS_FRAME_BYTES;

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
 * Outbound progress counts too: a ping queued behind a large restore reaches a
 * slow phone late, but the kernel only accepts more of a stuck write once the
 * peer acknowledges data. A whole frame is one write request, so progress is
 * read from the handle's libuv write queue, which shrinks as the kernel takes
 * part of it; Node's own socket idle timeout uses the same signal. Writes that
 * never queue (such as our own pings to an idle dead peer) are not counted.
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
  const writeQueueSize = () =>
    (socket as Duplex & { _handle?: { writeQueueSize?: number } | null })._handle?.writeQueueSize ??
    0;
  let queuedAtLastTick = 0;
  const heartbeat = setInterval(() => {
    if (ws.readyState !== ws.OPEN) return;
    const queued = writeQueueSize();
    if (queuedAtLastTick > 0 && queued !== queuedAtLastTick) heard();
    queuedAtLastTick = queued;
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
