import { describe, expect, it } from 'vitest';
import {
  bashTurn,
  parityAvailable,
  tag,
  textTurn,
  useParityServer,
  type ParityDevice,
} from './support/scenario.js';

// One chat's events never reach a device that is not showing it. Mitzo has a
// single owner, so this is isolation between chats and between devices, not
// between users.

const sessionIdsSeen = (device: ParityDevice) =>
  new Set(device.wire.filter((m) => typeof m.sessionId === 'string').map((m) => m.sessionId));
const mentions = (device: ParityDevice, text: string) =>
  device.wire.some((m) => JSON.stringify(m).includes(text));

describe.skipIf(!parityAvailable)('isolation between chats', () => {
  const parity = useParityServer();

  it('two devices running two chats at once each receive only their own chat', async () => {
    const left = await parity.client({ ownLogin: true });
    const right = await parity.client({ ownLogin: true });
    const a = tag();
    const b = tag();
    const [leftSession, rightSession] = await Promise.all([
      left.open(textTurn(a, 1_500)),
      right.open(bashTurn(b, `${parity.server.dirs.workspace}/isolation-${b}`), 'agent'),
    ]);
    // The right chat stops at an approval card: it must not appear on the left.
    const card = await right.pendingPermission();
    await left.idle();
    right.state().respondToPermission(card.permId, 'deny');
    await right.idle();

    expect([...sessionIdsSeen(left)]).toEqual([leftSession]);
    expect([...sessionIdsSeen(right)]).toEqual([rightSession]);
    expect(mentions(left, b)).toBe(false);
    expect(mentions(right, a)).toBe(false);
    expect(left.wire.some((m) => m.type === 'permission_request')).toBe(false);
    expect(left.state().messages.permission).toBeNull();
  });

  it('a connected device showing no chat receives no chat content', async () => {
    const idle = await parity.client({ ownLogin: true });
    const busy = await parity.client();
    const t = tag();
    const sessionId = await busy.open(textTurn(t));
    await busy.idle();
    expect(idle.wire.some((m) => m.sessionId === sessionId)).toBe(false);
    expect(mentions(idle, t)).toBe(false);
  });

  it('switching chats stops the previous chat’s events on that device', async () => {
    const device = await parity.client();
    const first = tag();
    const firstSession = await device.open(textTurn(first));
    await device.idle();
    const other = await parity.client();
    const second = tag();
    const secondSession = await other.open(textTurn(second));
    await other.idle();

    await device.select(secondSession);
    await device.idle();
    const mark = device.wire.length;
    // New activity in the first chat, from another device.
    await other.select(firstSession);
    const later = tag();
    other.send(textTurn(later));
    await other.until(
      () => other.transcript().some((m) => m.text.includes(`Parity answer ${later}.`)),
      'answer in the first chat',
    );
    await other.idle();
    // Leaving a chat may be acknowledged (`unwatched`), but none of its events follow.
    const leaked = device.wire
      .slice(mark)
      .filter((m) => m.sessionId === firstSession && m.type !== 'unwatched');
    expect(leaked).toEqual([]);
    expect(device.wire.slice(mark).some((m) => JSON.stringify(m).includes(later))).toBe(false);
    expect(device.transcript().some((m) => m.text.includes(later))).toBe(false);
  });
});
