// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import {
  CHAT_MAX_ATTACHMENT_BYTES,
  CHAT_MAX_IMAGE_BYTES,
  CHAT_MAX_TEXT_BYTES,
  CHAT_MAX_WS_FRAME_BYTES,
  chatWsFrameExceedsLimit,
} from '@mitzo/protocol';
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
  return { store, sentTypes, send };
}

/** Canonical base64 for `bytes` decoded bytes, as the composer produces. */
const image = (bytes: number) => ({
  data: 'A'.repeat(4 * Math.ceil(bytes / 3)),
  mediaType: 'image/jpeg' as const,
  preview: '',
});

const MiB = 1024 * 1024;

/** The composer's largest attachment set: the full combined budget in full-size images. */
function maximumComposerImages() {
  const images = [];
  for (let left = CHAT_MAX_ATTACHMENT_BYTES; left > 0; left -= CHAT_MAX_IMAGE_BYTES)
    images.push(image(Math.min(left, CHAT_MAX_IMAGE_BYTES)));
  return images;
}
/** The composer's largest text in the JSON-escape worst case: one byte becomes six (\u0001). */
const maximumComposerText = () => '\u0001'.repeat(CHAT_MAX_TEXT_BYTES);

it('derives the cap from the composer maximum send plus headroom', () => {
  const attachmentsJson = 4 * Math.ceil(CHAT_MAX_ATTACHMENT_BYTES / 3);
  const textJsonWorstCase = 6 * CHAT_MAX_TEXT_BYTES;
  // 133.33 MiB of worst-case payload, plus headroom for the command envelope.
  expect(CHAT_MAX_WS_FRAME_BYTES).toBeGreaterThan(attachmentsJson + textJsonWorstCase);
  expect(CHAT_MAX_WS_FRAME_BYTES).toBeGreaterThanOrEqual(140 * MiB);
  expect(CHAT_MAX_WS_FRAME_BYTES).toBeLessThanOrEqual(160 * MiB);
});

it('measures the frame in UTF-8 bytes against the cap', () => {
  expect(chatWsFrameExceedsLimit('a'.repeat(CHAT_MAX_WS_FRAME_BYTES))).toBe(false);
  expect(chatWsFrameExceedsLimit('a'.repeat(CHAT_MAX_WS_FRAME_BYTES + 1))).toBe(true);
  // Three-byte characters cross the cap at a third of the code units.
  const third = Math.floor(CHAT_MAX_WS_FRAME_BYTES / 3);
  expect(chatWsFrameExceedsLimit('€'.repeat(third))).toBe(false);
  expect(chatWsFrameExceedsLimit('€'.repeat(third + 1))).toBe(true);
});

it('sends the composer maximum: full attachments and worst-case text', () => {
  const { store, send } = connectedStore();
  const onDelivery = vi.fn();
  store
    .getState()
    .sendMessage(maximumComposerText(), { images: maximumComposerImages(), onDelivery });

  expect(store.getState().sendError).toBeNull();
  expect(onDelivery).not.toHaveBeenCalledWith('failed');
  const frames = send.mock.calls.map(([data]) => String(data));
  const frame = frames.find((data) => data.startsWith('{"type":"send"'));
  // The frame really is the worst case, far over the old 10 MiB cap, and still fits.
  expect(frame!.length).toBeGreaterThan(133 * MiB);
  expect(chatWsFrameExceedsLimit(frame!)).toBe(false);
}, 60_000);

it('refuses an oversize send visibly instead of letting the server close the socket', () => {
  const { store, sentTypes } = connectedStore();
  const onDelivery = vi.fn();
  // Past the composer budget: enough full-size images that the base64 alone exceeds the cap.
  const images = maximumComposerImages();
  const base64Chars = () => images.reduce((total, { data }) => total + data.length, 0);
  while (base64Chars() <= CHAT_MAX_WS_FRAME_BYTES) images.push(image(CHAT_MAX_IMAGE_BYTES));
  store.getState().sendMessage('look', { images, onDelivery });

  expect(sentTypes()).not.toContain('send');
  expect(onDelivery).toHaveBeenLastCalledWith('failed');
  const limitMb = Math.floor(CHAT_MAX_WS_FRAME_BYTES / MiB);
  expect(store.getState().sendError).toContain(`larger than the ${limitMb} MB send limit`);
}, 60_000);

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
