import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  CHAT_MAX_ATTACHMENT_BYTES,
  CHAT_MAX_TEXT_BYTES,
  CHAT_MAX_WS_FRAME_BYTES,
} from '@mitzo/protocol';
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
    vi.useRealTimers();
    // Upgraded sockets are no longer tracked by the HTTP server.
    for (const socket of opened.splice(0)) socket.destroy();
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
    server = undefined;
  });
  const opened: Duplex[] = [];

  async function listen(intervalMs: number, sendOnOpen?: Buffer) {
    const wss = createChatWebSocketServer();
    const log = { info: vi.fn(), warn: vi.fn() };
    const serverClosed = vi.fn();
    const sockets: Array<Duplex & { _handle?: { writeQueueSize?: number } | null }> = [];
    const received = vi.fn<(byteLength: number) => void>();
    server = createServer();
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        sockets.push(socket);
        opened.push(socket);
        ws.on('close', serverClosed);
        ws.on('message', (data: Buffer) => received(data.byteLength));
        // As during the hello handshake: no protocol handler is attached yet.
        superviseChatSocket(ws, socket, { connectionId: 'conn-loop', intervalMs, log });
        if (sendOnOpen) ws.send(sendOnOpen);
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return { port: (server.address() as AddressInfo).port, log, serverClosed, sockets, received };
  }

  /** A raw client that never answers pings, so only the transport shows it is alive. */
  function rawUpgrade(port: number): Promise<Socket> {
    const client = connect(port, '127.0.0.1');
    opened.push(client);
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

  /** A masked frame header (mask key 0, so the payload is sent as is). */
  function frameHeader(opcode: number, length: number): Buffer {
    const header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
    return header;
  }

  it('caps chat frames at the protocol limit the client enforces', () => {
    expect(CHAT_WS_MAX_PAYLOAD_BYTES).toBe(CHAT_MAX_WS_FRAME_BYTES);
    expect(createChatWebSocketServer().options.maxPayload).toBe(CHAT_WS_MAX_PAYLOAD_BYTES);
  });

  it('accepts a frame as large as the composer maximum send', async () => {
    // Full attachment budget as base64 plus the full text budget JSON-escaped worst case.
    const composerMaximum = 4 * Math.ceil(CHAT_MAX_ATTACHMENT_BYTES / 3) + 6 * CHAT_MAX_TEXT_BYTES;
    expect(composerMaximum).toBeLessThan(CHAT_WS_MAX_PAYLOAD_BYTES);
    const { port, received, log } = await listen(60_000);
    const client = await rawUpgrade(port);
    // Settle on the first outcome, so a refused frame fails at once instead of
    // waiting on a drain that never comes.
    const outcome = new Promise<string>((resolve) => {
      received.mockImplementation((byteLength) => resolve(`message ${byteLength}`));
      client.on('data', (chunk) => {
        if (chunk[0] === 0x88) resolve(`closed ${chunk.readUInt16BE(2)}`);
      });
      client.once('close', () => resolve('socket closed'));
      client.once('error', (error) => resolve(`socket error ${error.message}`));
    });
    let settled = false;
    void outcome.then(() => (settled = true));
    // Stream the payload in chunks so the test holds one MiB, not the whole frame.
    client.write(frameHeader(0x2, composerMaximum));
    const chunk = Buffer.alloc(1024 * 1024);
    for (let sent = 0; sent < composerMaximum && !settled; sent += chunk.length) {
      const part = chunk.subarray(0, Math.min(chunk.length, composerMaximum - sent));
      if (!client.write(part))
        await Promise.race([new Promise((resolve) => client.once('drain', resolve)), outcome]);
    }
    expect(await outcome).toBe(`message ${composerMaximum}`);
    expect(log.warn).not.toHaveBeenCalled();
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
    client.write(frameHeader(0x1, CHAT_WS_MAX_PAYLOAD_BYTES + 1));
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

  it('closes a real socket whose queued frame stops draining', async () => {
    // Only the heartbeat is driven by the test; the socket and its libuv
    // write queue are real. A paused reader never acknowledges more data.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const until = async (condition: () => boolean) => {
      for (let waited = 0; !condition(); waited += 5) {
        if (waited > 5_000) throw new Error('condition not reached');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    // Larger than loopback socket buffers, so part of the frame stays in libuv.
    const stalled = await listen(1_000, Buffer.alloc(24 * 1024 * 1024));
    const parked = await rawUpgrade(stalled.port);
    parked.pause();
    await until(() => (stalled.sockets[0]?._handle?.writeQueueSize ?? 0) > 0);
    vi.advanceTimersByTime(3_000);
    await until(() => stalled.serverClosed.mock.calls.length === 1);
    expect(stalled.log.info).toHaveBeenCalledOnce();
  });
});
