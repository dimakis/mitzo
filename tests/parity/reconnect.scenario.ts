import { describe, expect, it } from 'vitest';
import {
  bashTurn,
  deliveries,
  eventIdentity,
  parityAvailable,
  pause,
  sequenced,
  tag,
  textTurn,
  useParityServer,
  type ParityDevice,
} from './support/scenario.js';

// The phone loses its connection and gets it back. The client must end with
// every event of the chat exactly once: nothing missing, nothing doubled, and
// the same transcript a device that never lost the connection shows.

/** Session seqs that were neither delivered nor covered by a reconnect snapshot. */
function gaps(device: ParityDevice, sessionId: string) {
  const delivered = new Set(sequenced(device, sessionId).map((m) => m.seq as number));
  const covered = Math.max(
    0,
    ...device
      .frames(sessionId)
      .filter((m) => m.type === 'session_reconnect_snapshot')
      .map((m) => m.cursor as number),
  );
  const missing: number[] = [];
  for (let seq = Math.min(...delivered); seq <= Math.max(...delivered); seq++)
    if (!delivered.has(seq) && seq > covered) missing.push(seq);
  return missing;
}

const answered = (device: ParityDevice, t: string) =>
  device.transcript().filter((m) => m.text.includes(`Parity answer ${t}.`));

describe.skipIf(!parityAvailable)('connection drop and reconnect', () => {
  const parity = useParityServer();

  /**
   * A chat opened on another device, then shown on the device under test and
   * on an undisturbed watcher. (A chat's first prompt can show twice on the
   * device that opened it; that is a separate known divergence in lifecycle.)
   */
  async function sharedChat() {
    const opener = await parity.client();
    const sessionId = await opener.open(textTurn(tag()), 'auto');
    await opener.idle();
    const device = await parity.client();
    const watcher = await parity.client();
    await device.select(sessionId);
    await watcher.select(sessionId);
    await device.idle();
    await watcher.idle();
    return { sessionId, device, watcher };
  }

  it('a drop mid-answer ends with the complete answer once, as an undisturbed device shows it', async () => {
    const { sessionId, device, watcher } = await sharedChat();
    const t = tag();
    device.send(textTurn(t, 4_000));
    await device.wireFrame('block_delta', (m) => m.sessionId === sessionId);
    device.dropStream();
    await device.until(() => answered(device, t).length > 0, 'answer after reconnection', 30_000);
    await device.idle(20_000);
    await watcher.until(() => answered(watcher, t).length > 0, 'watcher answer');
    await watcher.idle(20_000);
    expect(device.streamCount).toBeGreaterThanOrEqual(2);
    expect(answered(device, t)).toHaveLength(1);
    expect(device.transcript()).toEqual(watcher.transcript());
    expect(gaps(device, sessionId)).toEqual([]);
  });

  it('a turn that completes during an outage is replayed in full on reconnection', async () => {
    const { sessionId, device, watcher } = await sharedChat();
    const t = tag();
    const witness = `${parity.server.dirs.workspace}/outage-${t}`;
    // The network goes for 6 s; a whole tool turn happens meanwhile.
    device.dropStream(6_000);
    await pause(300);
    watcher.send(bashTurn(t, witness));
    await watcher.until(() => answered(watcher, t).length > 0, 'watcher sees the answer');
    await watcher.idle();
    await device.until(() => answered(device, t).length > 0, 'replayed answer', 30_000);
    await device.idle();
    await pause(1_000);
    expect(device.transcript()).toEqual(watcher.transcript());
    expect(answered(device, t)).toHaveLength(1);
    expect(gaps(device, sessionId)).toEqual([]);
  });

  it('repeated drops during one turn neither lose nor double events', async () => {
    const { sessionId, device, watcher } = await sharedChat();
    const t = tag();
    device.send(textTurn(t, 5_000));
    await device.wireFrame('block_delta', (m) => m.sessionId === sessionId);
    for (let drop = 0; drop < 3; drop++) {
      device.dropStream(300);
      await pause(900);
    }
    await device.until(() => answered(device, t).length > 0, 'answer', 30_000);
    await device.idle(30_000);
    await watcher.until(() => answered(watcher, t).length > 0, 'watcher answer', 30_000);
    await watcher.idle(30_000);
    await pause(1_000);
    expect(device.transcript()).toEqual(watcher.transcript());
    expect(answered(device, t)).toHaveLength(1);
    expect(gaps(device, sessionId)).toEqual([]);
  });

  // The server delivers at least once: every 5 s it re-sends events after the
  // client's last acknowledged one. A phone that acknowledges slowly therefore
  // receives events again, possibly after later ones. Seen intermittently in
  // CI (seq 51 again after 52). Holding the acknowledgements for 8 s makes it
  // certain: longer than the 5 s retry interval, shorter than the client's
  // 10 s acknowledgement timeout, after which it would reconnect instead.
  it('re-delivered events before a slow acknowledgement are applied once', async () => {
    const { sessionId, device, watcher } = await sharedChat();
    const t = tag();
    const witness = `${parity.server.dirs.workspace}/redelivery-${t}`;
    const streams = device.streamCount;
    const mark = device.wire.length;
    const held = Date.now() + 8_000;
    device.holdAcks(8_000);
    device.send(bashTurn(t, witness));
    await device.until(() => answered(device, t).length > 0, 'answer', 30_000);
    // The re-delivery arrives while acknowledgements are still held, so it
    // comes from the server's periodic retry, not from a later reconnect.
    await device.until(
      () => deliveries(device, sessionId).repeats.length > 0,
      'a delivery retry while acknowledgements are held',
      Math.max(1, held - Date.now()),
    );
    await device.idle();
    // Same stream throughout: no reconnect, no reconnect snapshot.
    expect(device.streamCount).toBe(streams);
    expect(device.streamEnds).toEqual([]);
    expect(
      device.wire
        .slice(mark)
        .some((m) => m.type === 'session_reconnect_snapshot' || m.type === 'welcome'),
    ).toBe(false);
    await watcher.until(() => answered(watcher, t).length > 0, 'watcher answer');
    await watcher.idle();
    await pause(1_000);

    const { first, repeats, firstOf } = deliveries(device, sessionId);
    const seqs = first.map((m) => m.seq as number);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    for (const repeat of repeats)
      expect(eventIdentity(repeat)).toEqual(eventIdentity(firstOf(repeat.seq as number)!));
    expect(answered(device, t)).toHaveLength(1);
    expect(device.transcript()).toEqual(watcher.transcript());
    expect(gaps(device, sessionId)).toEqual([]);
  });
});
