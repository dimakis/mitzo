import { describe, expect, it } from 'vitest';
import {
  bashTurn,
  parityAvailable,
  pause,
  readWitness,
  tag,
  toolUseIdFor,
  transcriptTool,
  useParityServer,
} from './support/scenario.js';

// An approval card nobody answers expires and refuses the tool
// (kernel-v1 row 9, then row 11 for the late answer). The server's expiry
// is fixed at two minutes with no test setting, so this file takes that long
// and runs in parallel with the others.

describe.skipIf(!parityAvailable)('approval expiry', () => {
  const parity = useParityServer();

  it('an unanswered card expires, refuses the tool, and a late answer runs nothing', async () => {
    const device = await parity.client();
    const t = tag();
    const witness = `${parity.server.dirs.workspace}/expiry-${t}`;
    await device.open(bashTurn(t, witness), 'agent');
    const card = await device.pendingPermission();
    const toolUseId = await toolUseIdFor(parity.model, t);
    // The card carries its expiry; the client relies on it for the countdown.
    const expiresAt = card.expiresAt!;
    expect(expiresAt - Date.now()).toBeGreaterThan(0);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(120_000);

    await device.wireFrame(
      'permission_timeout',
      (m) => m.permId === card.permId,
      expiresAt - Date.now() + 15_000,
    );
    await device.idle(20_000);
    expect(Date.now()).toBeGreaterThanOrEqual(expiresAt);
    expect(device.state().messages.permission).toBeNull();
    expect(transcriptTool(device, toolUseId)?.toolError).toBe(true);

    device.state().respondToPermission(card.permId, 'once');
    await device.wireFrame('permission_response_rejected', (m) => m.permId === card.permId);
    await pause(1_000);
    expect(readWitness(witness)).toBeNull();
  }, 180_000);
});
