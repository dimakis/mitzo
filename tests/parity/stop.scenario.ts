import { describe, expect, it } from 'vitest';
import {
  parityAvailable,
  pause,
  slowBashTurn,
  tag,
  textTurn,
  knownDivergence,
  toolAllowed,
  toolOutcomes,
  toolUseIdFor,
  transcriptTool,
  useParityServer,
  witnessRuns,
} from './support/scenario.js';

// Stop, as the phone's Stop button sends it: during the model's answer and
// during a running tool. kernel-v1 §3.2 rows 14-16a, §3.5 (turn ends cancelled).

describe.skipIf(!parityAvailable)('stop', () => {
  const parity = useParityServer();

  it('stops a turn while the model is answering, and the chat continues', async () => {
    const device = await parity.client();
    const t = tag();
    const sessionId = await device.open(textTurn(t, 20_000));
    await device.wireFrame('block_delta', (m) => m.sessionId === sessionId);
    device.state().stopGeneration();
    await device.idle(15_000);
    // The cut answer never completes.
    const texts = device.state().messages.messages.flatMap((m) => m.blocks.map((b) => b.content));
    expect(texts.some((text) => text.includes(`Parity answer ${t}.`))).toBe(false);
    // A Stop is the user's choice, not a failure: no error is sent or shown.
    expect(device.frames(sessionId).filter((m) => m.type === 'error')).toEqual([]);
    expect(texts.some((text) => text.startsWith('**Error:**'))).toBe(false);
    await parity.survivors('after stop while answering');

    const next = tag();
    device.send(textTurn(next));
    await device.until(
      () =>
        device
          .state()
          .messages.messages.some((m) =>
            m.blocks.some((b) => b.content === `Parity answer ${next}.`),
          ),
      'answer after stop',
    );
  });

  it('stops a running tool: it does not finish, and nothing re-runs it', async () => {
    const device = await parity.client();
    const t = tag();
    const witness = `${parity.server.dirs.workspace}/stop-${t}`;
    const sessionId = await device.open(slowBashTurn(t, witness, 20), 'auto');
    const toolUseId = await toolUseIdFor(parity.model, t);
    await toolAllowed(device, toolUseId);
    device.state().stopGeneration();
    await device.idle(15_000);
    // No model-failure error for a Stop (a tool outcome notice is separate).
    expect(
      device
        .frames(sessionId)
        .filter((m) => m.type === 'error' && m.code === 'provider_turn_failed'),
    ).toEqual([]);
    await parity.survivors('after stop during a tool');
    // Long enough for the command to have finished had it kept running.
    await pause(20_000);
    expect(witnessRuns(witness)).toEqual({ started: 1, finished: 0 });
    expect(toolOutcomes(device, toolUseId).some((m) => m.isError === false)).toBe(false);
    expect(parity.model.requests.filter((r) => r.tag === t && r.kind === 'tool_call')).toHaveLength(
      1,
    );
  }, 60_000);

  // kernel-v1 rows 16/16a: a native tool stopped by Stop ends `interrupted`,
  // or `outcome_unknown` when the harness does not report.
  knownDivergence(
    'a tool stopped by Stop shows an interrupted or unknown outcome',
    'the call is left with no outcome at all',
    async () => {
      const device = await parity.client();
      const t = tag();
      const witness = `${parity.server.dirs.workspace}/stop-outcome-${t}`;
      await device.open(slowBashTurn(t, witness, 20), 'auto');
      const toolUseId = await toolUseIdFor(parity.model, t);
      await toolAllowed(device, toolUseId);
      device.state().stopGeneration();
      await device.idle(15_000);
      await pause(1_000);
      return () => {
        expect(toolOutcomes(device, toolUseId)).toHaveLength(1);
        expect(transcriptTool(device, toolUseId)?.toolResult).toBeTruthy();
      };
    },
  );
});
