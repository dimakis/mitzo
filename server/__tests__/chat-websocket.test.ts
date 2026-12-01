import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { CHAT_MAX_COMMAND_BYTES } from '@mitzo/protocol';
import {
  CHAT_WS_MAX_PAYLOAD_BYTES,
  createChatWebSocketServer,
  superviseChatSocket,
} from '../chat-websocket.js';

function fakeSocketPair() {
  // bytesWritten includes queued bytes, as on net.Socket; writableLength is the queue.
  const socket = Object.assign(new EventEmitter(), { bytesWritten: 0, writableLength: 0 });
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    // An idle dead peer's kernel buffer still accepts each small ping;
    // behind a backlog the ping queues like any other write.
    ping: vi.fn(() => {
      socket.bytesWritten += 2;
      if (socket.writableLength > 0) socket.writableLength += 2;
    }),
    terminate: vi.fn(() => {
      ws.readyState = 3;
      ws.emit('close', 1006, Buffer.alloc(0));
    }),
  });
  return { ws, socket };
}

describe('chat socket liveness', () => {
  afterEach(() => vi.useRealTimers());

  it('terminates a socket that stays silent for two heartbeat intervals', () => {
    vi.useFakeTimers();
    const { ws, socket } = fakeSocketPair();
    const log = { info: vi.fn(), warn: vi.fn() };
    const closed = vi.fn();
    ws.on('close', closed);
    superviseChatSocket(ws as never, socket as never, {
      connectionId: 'conn-1',
      intervalMs: 1_000,
      log,
    });

    vi.advanceTimersByTime(2_000);
    expect(ws.ping).toHaveBeenCalledTimes(2);
    expect(ws.terminate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledWith('chat socket silent, terminating', {
      stage: 'ws_liveness',
      code: 'WS_PEER_SILENT',
      connectionId: 'conn-1',
      silentIntervals: 2,
    });

    vi.advanceTimersByTime(10_000);
    expect(ws.ping).toHaveBeenCalledTimes(2);
  });

  it('keeps a socket that answers pings or is still receiving a slow upload', () => {
    vi.useFakeTimers();
    const { ws, socket } = fakeSocketPair();
    superviseChatSocket(ws as never, socket as never, {
      connectionId: 'conn-2',
      intervalMs: 1_000,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    for (let tick = 0; tick < 5; tick++) {
      vi.advanceTimersByTime(1_000);
      ws.emit('pong');
    }
    // A large frame on a slow phone network delays the client's pong until
    // the frame is sent; its bytes are still arriving.
    for (let tick = 0; tick < 5; tick++) {
      vi.advanceTimersByTime(1_000);
      socket.emit('data', Buffer.alloc(1));
    }
    expect(ws.terminate).not.toHaveBeenCalled();
    expect(ws.ping).toHaveBeenCalledTimes(10);
  });

  it('keeps a socket whose large download is still draining, but not a stalled backlog', () => {
    vi.useFakeTimers();
    const { ws, socket } = fakeSocketPair();
    const log = { info: vi.fn(), warn: vi.fn() };
    superviseChatSocket(ws as never, socket as never, {
      connectionId: 'conn-3',
      intervalMs: 1_000,
      log,
    });
    // A restore with images is queued; pings wait behind it and the phone sends nothing.
    socket.bytesWritten = 8_000_000;
    socket.writableLength = 8_000_000;
    for (let tick = 0; tick < 6; tick++) {
      vi.advanceTimersByTime(1_000);
      socket.writableLength -= 500_000; // the kernel accepted more: the peer is acking
    }
    expect(ws.terminate).not.toHaveBeenCalled();

    // The peer vanishes mid-download: the backlog stops draining.
    vi.advanceTimersByTime(3_000);
    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledOnce();
  });
});

describe('chat WebSocket server', () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
    server = undefined;
  });

  async function listen(intervalMs: number) {
    const wss = createChatWebSocketServer();
    const log = { info: vi.fn(), warn: vi.fn() };
    const serverClosed = vi.fn();
    server = createServer();
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('close', serverClosed);
        // As during the hello handshake: no protocol handler is attached yet.
        superviseChatSocket(ws, socket, { connectionId: 'conn-loop', intervalMs, log });
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return { port: (server.address() as AddressInfo).port, log, serverClosed };
  }

  it('accepts the same encoded command size as the REST chat routes', () => {
    expect(CHAT_WS_MAX_PAYLOAD_BYTES).toBe(CHAT_MAX_COMMAND_BYTES);
    expect(createChatWebSocketServer().options.maxPayload).toBe(CHAT_WS_MAX_PAYLOAD_BYTES);
  });

  it('closes an oversize frame with 1009 and logs it instead of crashing', async () => {
    const { port, log } = await listen(60_000);
    const client = connect(port, '127.0.0.1');
    const closeCode = await new Promise<number>((resolve, reject) => {
      let upgraded = false;
      client.on('error', reject);
      client.write(
        'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n',
      );
      client.on('data', (chunk) => {
        if (!upgraded) {
          upgraded = true;
          // A masked text frame header only: the length alone must be refused.
          const header = Buffer.alloc(14);
          header[0] = 0x81;
          header[1] = 0x80 | 127;
          header.writeBigUInt64BE(BigInt(CHAT_WS_MAX_PAYLOAD_BYTES + 1), 2);
          client.write(header);
          return;
        }
        if (chunk[0] === 0x88) resolve(chunk.readUInt16BE(2));
      });
    });
    client.destroy();
    expect(closeCode).toBe(1009);
    expect(log.warn).toHaveBeenCalledWith(
      'chat socket error',
      expect.objectContaining({
        stage: 'ws_transport',
        code: 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH',
        connectionId: 'conn-loop',
      }),
    );
  });

  it('closes a real socket that stops answering pings and keeps one that answers', async () => {
    const { port, log, serverClosed } = await listen(20);
    const silent = new WebSocket(`ws://127.0.0.1:${port}`, { autoPong: false });
    const answering = new WebSocket(`ws://127.0.0.1:${port}`);
    await vi.waitFor(() => expect(serverClosed).toHaveBeenCalledOnce(), { timeout: 2_000 });
    expect(serverClosed.mock.calls[0][0]).toBe(1006);
    expect(log.info).toHaveBeenCalledOnce();
    expect(answering.readyState).toBe(WebSocket.OPEN);
    silent.terminate();
    answering.terminate();
  });
});
