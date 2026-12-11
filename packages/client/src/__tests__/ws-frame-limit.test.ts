// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { CHAT_MAX_WS_FRAME_BYTES, chatWsFrameExceedsLimit } from '@mitzo/protocol';
import { MitzoConnection } from '../connection.js';
import { createMitzoStore } from '../store.js';
import type { WebSocketLike } from '../ws-connection.js';

function connectedStore() {
  const send = vi.fn();
  const socket: WebSocketLike = {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send,
    close: vi.fn(),
  };
  const store = createMitzoStore({
    transport: { fetch: vi.fn() },
    wsConfig: { buildUrl: () => '/ws/chat', createWebSocket: () => socket },
  });
  socket.onopen?.({});
  socket.onmessage?.({
    data: JSON.stringify({ type: 'welcome', protocolVersion: 2, connectionId: 'c1' }),
  });
  const sentTypes = () => send.mock.calls.map(([data]) => JSON.parse(String(data)).type);
  return { store, sentTypes };
}

/** Canonical base64 for `bytes` decoded bytes, as the composer produces. */
const image = (bytes: number) => ({
  data: 'A'.repeat(4 * Math.ceil(bytes / 3)),
  mediaType: 'image/jpeg' as const,
  preview: '',
});

it('measures the frame in UTF-8 bytes against the 10 MiB cap', () => {
  expect(CHAT_MAX_WS_FRAME_BYTES).toBe(10 * 1024 * 1024);
  expect(chatWsFrameExceedsLimit('a'.repeat(CHAT_MAX_WS_FRAME_BYTES))).toBe(false);
  expect(chatWsFrameExceedsLimit('a'.repeat(CHAT_MAX_WS_FRAME_BYTES + 1))).toBe(true);
  // Three-byte characters cross the cap at a third of the code units.
  const third = Math.floor(CHAT_MAX_WS_FRAME_BYTES / 3);
  expect(chatWsFrameExceedsLimit('€'.repeat(third))).toBe(false);
  expect(chatWsFrameExceedsLimit('€'.repeat(third + 1))).toBe(true);
});

it('refuses an oversize send visibly instead of letting the server close the socket', () => {
  const { store, sentTypes } = connectedStore();
  const onDelivery = vi.fn();
  // One full-size 10 MiB image encodes to about 13.3 MiB of base64.
  store.getState().sendMessage('look', { images: [image(10 * 1024 * 1024)], onDelivery });

  expect(sentTypes()).not.toContain('send');
  expect(onDelivery).toHaveBeenLastCalledWith('failed');
  expect(store.getState().sendError).toMatch(/larger than the 10 MB send limit/);
});

it('still sends a command that fits the frame cap', () => {
  const { store, sentTypes } = connectedStore();
  store.getState().sendMessage('look', { images: [image(2 * 1024 * 1024)] });
  expect(sentTypes()).toContain('send');
  expect(store.getState().sendError).toBeNull();
});

it('refuses an oversize frame at the connection without sending or queueing it', () => {
  const send = vi.fn();
  const socket: WebSocketLike = {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send,
    close: vi.fn(),
  };
  const connection = new MitzoConnection({
    buildUrl: () => '/ws/chat',
    createWebSocket: () => socket,
  });
  connection.connect();
  socket.onopen?.({});
  socket.onmessage?.({
    data: JSON.stringify({ type: 'welcome', protocolVersion: 2, connectionId: 'c1' }),
  });
  send.mockClear();
  expect(
    connection.send({ type: 'send', prompt: 'x'.repeat(CHAT_MAX_WS_FRAME_BYTES), sessionId: null }),
  ).toBe(false);
  expect(send).not.toHaveBeenCalled();
});
