import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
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
  // As on net.Socket: one in-flight write stays in libuv's queue until the
  // kernel has taken all of it; a small ping to an idle peer never queues.
  const socket = Object.assign(new EventEmitter(), { _handle: { writeQueueSize: 0 } });
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    ping: vi.fn(),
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

  it('keeps one large frame that is still draining, but not a stalled one', () => {
    vi.useFakeTimers();
    const { ws, socket } = fakeSocketPair();
    const log = { info: vi.fn(), warn: vi.fn() };
    superviseChatSocket(ws as never, socket as never, {
      connectionId: 'conn-3',
      intervalMs: 1_000,
      log,
    });
    // One 13 MiB restore frame is a single write request; the phone sends nothing.
    socket._handle.writeQueueSize = 13 * 1024 * 1024;
    for (let tick = 0; tick < 6; tick++) {
      vi.advanceTimersByTime(1_000);
      socket._handle.writeQueueSize -= 500_000; // the kernel took more: the peer is acking
    }
    expect(ws.terminate).not.toHaveBeenCalled();

    // The peer vanishes mid-frame: the queue stops shrinking.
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

  async function listen(intervalMs: number, sendOnOpen?: Buffer) {
    const wss = createChatWebSocketServer();
    const log = { info: vi.fn(), warn: vi.fn() };
    const serverClosed = vi.fn();
    const sockets: Array<Duplex & { _handle?: { writeQueueSize?: number } | null }> = [];
    server = createServer();
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        sockets.push(socket);
        ws.on('close', serverClosed);
        // As during the hello handshake: no protocol handler is attached yet.
        superviseChatSocket(ws, socket, { connectionId: 'conn-loop', intervalMs, log });
        if (sendOnOpen) ws.send(sendOnOpen);
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return { port: (server.address() as AddressInfo).port, log, serverClosed, sockets };
  }

  /** A raw client that never answers pings, so only the transport shows it is alive. */
  function rawUpgrade(port: number): Promise<Socket> {
    const client = connect(port, '127.0.0.1');
    client.write(
      'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
    return new Promise((resolve, reject) => {
      client.once('error', reject);
      client.once('data', () => resolve(client));
    });
  }

  it('accepts the same encoded command size as the REST chat routes', () => {
    expect(CHAT_WS_MAX_PAYLOAD_BYTES).toBe(CHAT_MAX_COMMAND_BYTES);
    expect(createChatWebSocketServer().options.maxPayload).toBe(CHAT_WS_MAX_PAYLOAD_BYTES);
  });

  it('closes an oversize frame with 1009 and logs it instead of crashing', async () => {
    const { port, log } = await listen(60_000);
    const client = await rawUpgrade(port);
    const closeCode = new Promise<number>((resolve) =>
      client.on('data', (chunk) => {
        if (chunk[0] === 0x88) resolve(chunk.readUInt16BE(2));
      }),
    );
    // A masked text frame header only: the length alone must be refused.
    const header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(CHAT_WS_MAX_PAYLOAD_BYTES + 1), 2);
    client.write(header);
    expect(await closeCode).toBe(1009);
    client.destroy();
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

  it('keeps a slow download of one large frame alive and closes a stalled one', async () => {
    // Larger than loopback socket buffers, so most of the frame waits in libuv.
    const frame = Buffer.alloc(24 * 1024 * 1024);
    const slow = await listen(20, frame);
    let queuedAtTermination: number | undefined;
    slow.log.info.mockImplementation(() => {
      queuedAtTermination = slow.sockets[0]._handle?.writeQueueSize;
    });
    const reader = await rawUpgrade(slow.port);
    const startedAt = Date.now();
    reader.on('data', () => {
      reader.pause();
      setTimeout(() => reader.resume(), 2); // a slow reader spanning many intervals
    });
    await vi.waitFor(() => expect(slow.serverClosed).toHaveBeenCalledOnce(), { timeout: 10_000 });
    // The silent reader is closed only after the whole frame left libuv, which
    // took many silence windows. (Its last bytes may still sit in kernel
    // buffers: the window after hand-off covers those, measured separately.)
    expect(queuedAtTermination).toBe(0);
    expect(Date.now() - startedAt).toBeGreaterThan(200);
    reader.destroy();
    server!.closeAllConnections();
    await new Promise((resolve) => server!.close(resolve));

    const stalled = await listen(20, frame);
    const parked = await rawUpgrade(stalled.port);
    parked.pause();
    await vi.waitFor(() => expect(stalled.serverClosed).toHaveBeenCalledOnce(), {
      timeout: 2_000,
    });
    expect(stalled.log.info).toHaveBeenCalledOnce();
    parked.destroy();
  });
});
