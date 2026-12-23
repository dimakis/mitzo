import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  bashTurn,
  parityAvailable,
  pause,
  readWitness,
  tag,
  toolOutcomes,
  toolTurn,
  toolUseIdFor,
  transcriptTool,
  useParityServer,
  type ParityDevice,
} from './support/scenario.js';

// What each permission mode asks about, refuses and runs, and what an
// approval card does when it is approved, rejected or answered late. Every
// decision is observed through the client and a witness file the tool writes.
// kernel-v1 §3.2 rows 2-4 (policy deny/ask/allow), 6/8 (approve/reject), 11 (stale).

type Mode = 'ask' | 'agent' | 'auto';

describe.skipIf(!parityAvailable)('approvals', () => {
  const parity = useParityServer();
  const workspace = () => parity.server.dirs.workspace;

  /** Run one tool call in a new chat; resolve once the turn ends or a card appears. */
  async function runTool(device: ParityDevice, mode: Mode, tool: 'Read' | 'Write' | 'Bash') {
    const t = tag();
    const witness = `${workspace()}/witness-${t}`;
    const seed = `${workspace()}/seed-${t}.txt`;
    writeFileSync(seed, `seed ${t}\n`);
    const prompt =
      tool === 'Bash'
        ? bashTurn(t, witness)
        : tool === 'Write'
          ? toolTurn(t, 'Write', { file_path: witness, content: 'ran\n' })
          : toolTurn(t, 'Read', { file_path: seed });
    const sessionId = await device.open(prompt, mode);
    const outcome = await device.until(
      () =>
        device.state().messages.permission
          ? 'asked'
          : !device.state().messages.running &&
              device.frames(sessionId).some((m) => m.type === 'session_end')
            ? 'ended'
            : undefined,
      `${mode} ${tool} decision`,
    );
    const toolUseId = await toolUseIdFor(parity.model, t);
    return { t, sessionId, witness, seed, toolUseId, outcome };
  }

  const expectations: Array<[Mode, 'Read' | 'Write' | 'Bash', 'runs' | 'refused' | 'asks']> = [
    ['ask', 'Read', 'runs'],
    ['ask', 'Write', 'refused'],
    ['ask', 'Bash', 'refused'],
    ['agent', 'Read', 'runs'],
    ['agent', 'Write', 'runs'],
    ['agent', 'Bash', 'asks'],
    ['auto', 'Read', 'runs'],
    ['auto', 'Write', 'runs'],
    ['auto', 'Bash', 'runs'],
  ];

  it.each(expectations)('%s mode: %s %s', async (mode, tool, expected) => {
    const device = await parity.client();
    const run = await runTool(device, mode, tool);
    if (expected === 'asks') {
      expect(run.outcome).toBe('asked');
      const card = device.state().messages.permission!;
      expect(card).toMatchObject({ toolName: tool });
      expect(readWitness(run.witness)).toBeNull();
      // Leave nothing pending for the next case.
      device.state().respondToPermission(card.permId, 'deny');
      await device.idle();
      return;
    }
    expect(run.outcome).toBe('ended');
    expect(device.wire.some((m) => m.type === 'permission_request')).toBe(false);
    const block = transcriptTool(device, run.toolUseId);
    if (expected === 'refused') {
      expect(block?.toolError).toBe(true);
      expect(readWitness(run.witness)).toBeNull();
    } else if (tool === 'Read') {
      expect(block?.toolError).toBeFalsy();
      expect(block?.toolResult).toContain(`seed ${run.t}`);
    } else {
      expect(block?.toolError).toBeFalsy();
      expect(readWitness(run.witness)).toBe('ran\n');
    }
  });

  it('approving a card runs the tool once and closes the card', async () => {
    const device = await parity.client();
    const run = await runTool(device, 'agent', 'Bash');
    expect(run.outcome).toBe('asked');
    const card = device.state().messages.permission!;
    expect(card.expiresAt).toBeGreaterThan(Date.now());
    device.state().respondToPermission(card.permId, 'once');
    await device.wireFrame('permission_resolved', (m) => m.permId === card.permId);
    await device.idle();
    expect(device.state().messages.permission).toBeNull();
    expect(readWitness(run.witness)).toBe('ran\n');
    expect(toolOutcomes(device, run.toolUseId)).toHaveLength(1);
    expect(transcriptTool(device, run.toolUseId)?.toolError).toBeFalsy();
  });

  it('rejecting a card refuses the tool and the turn still completes', async () => {
    const device = await parity.client();
    const run = await runTool(device, 'agent', 'Bash');
    const card = device.state().messages.permission!;
    device.state().respondToPermission(card.permId, 'deny');
    await device.wireFrame('permission_resolved', (m) => m.permId === card.permId);
    await device.idle();
    expect(readWitness(run.witness)).toBeNull();
    expect(transcriptTool(device, run.toolUseId)?.toolError).toBe(true);
    expect(device.state().messages.messages.at(-1)?.role).toBe('assistant');
  });

  it('a second or late answer is refused as stale and starts nothing', async () => {
    const device = await parity.client();
    const run = await runTool(device, 'agent', 'Bash');
    const card = device.state().messages.permission!;
    device.state().respondToPermission(card.permId, 'deny');
    await device.idle();
    // Same card again, now with the opposite answer.
    device.state().respondToPermission(card.permId, 'once');
    await device.wireFrame('permission_response_rejected', (m) => m.permId === card.permId);
    await pause(1_000);
    expect(readWitness(run.witness)).toBeNull();
    expect(toolOutcomes(device, run.toolUseId)).toHaveLength(1);
  });

  it('an answer for a card that never existed is refused', async () => {
    const device = await parity.client();
    const run = await runTool(device, 'agent', 'Bash');
    const card = device.state().messages.permission!;
    device.state().respondToPermission(`perm-${card.permId}-unknown`, 'once');
    await device.wireFrame('permission_response_rejected');
    // The real card is unaffected and still pending.
    expect(device.state().messages.permission?.permId).toBe(card.permId);
    expect(readWitness(run.witness)).toBeNull();
    device.state().respondToPermission(card.permId, 'deny');
    await device.idle();
  });
});
