import { rm } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  bashTurn,
  knownDivergence,
  parityAvailable,
  pause,
  readWitness,
  slowBashTurn,
  tag,
  textTurn,
  toolAllowed,
  toolOutcomes,
  toolUseIdFor,
  transcriptTool,
  useParityServer,
  witnessRuns,
  type ParityDevice,
} from './support/scenario.js';

// The server crashes (SIGKILL of its process group) in the middle of a turn,
// a running tool, or a pending approval, then starts again on the same data.
// The phone stays connected throughout and reconnects by itself.
// kernel-v1 §3.3 recovery rows R1-R6.

describe.skipIf(!parityAvailable)('server restart', () => {
  const parity = useParityServer();

  /** Crash and restart the server; resolve once the device has its post-restart snapshot. */
  async function crashAndRecover(device: ParityDevice, sessionId: string, label: string) {
    const mark = device.wire.length;
    await parity.server.kill();
    await parity.survivors(`after crash ${label}`);
    await parity.server.start();
    await device.until(
      () =>
        device.wire
          .slice(mark)
          .find((m) => m.type === 'session_reconnect_snapshot' && m.sessionId === sessionId),
      'post-restart snapshot',
      30_000,
    );
    await device.until(() => !device.state().messages.running, 'chat not running', 15_000);
    return mark;
  }

  /**
   * Claude Code resumes a session from the conversation it saved to disk.
   * Crashing before it has saved this turn races its first write; the
   * resumed turn then fails with "No conversation found". Scenarios that
   * assert the chat continues crash only after the save, and the missing
   * conversation case is its own scenario below.
   */
  async function untilAgentSaved(sessionId: string, t: string) {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const path = await parity.server.agentHistoryPath(sessionId);
      if (path && readWitness(path)?.includes(`PARITY_ID ${t}`)) return path;
      if (Date.now() > deadline)
        throw new Error(`Claude Code did not save session ${sessionId} within 20 s`);
      await pause(100);
    }
  }

  /** The chat works after the restart: a new message gets its answer. */
  async function expectChatContinues(device: ParityDevice) {
    const next = tag();
    device.send(textTurn(next));
    await device.until(
      () =>
        device
          .state()
          .messages.messages.some((m) =>
            m.blocks.some((b) => b.content === `Parity answer ${next}.`),
          ),
      'answer after restart',
    );
  }

  it('mid-answer: the chat is idle again, the cut answer is not completed, and it continues', async () => {
    const device = await parity.client();
    const t = tag();
    const sessionId = await device.open(textTurn(t, 30_000));
    await device.wireFrame('block_delta', (m) => m.sessionId === sessionId);
    await untilAgentSaved(sessionId, t);
    await crashAndRecover(device, sessionId, 'mid-answer');
    expect(device.state().messages.running).toBe(false);
    const texts = device.state().messages.messages.flatMap((m) => m.blocks.map((b) => b.content));
    expect(texts.some((text) => text.includes(`Parity answer ${t}.`))).toBe(false);
    await expectChatContinues(device);
  }, 90_000);

  it('mid-tool: the tool is not run again and the chat continues', async () => {
    const device = await parity.client();
    const t = tag();
    const witness = `${parity.server.dirs.workspace}/crash-tool-${t}`;
    const sessionId = await device.open(slowBashTurn(t, witness, 15), 'auto');
    const toolUseId = await toolUseIdFor(parity.model, t);
    await toolAllowed(device, toolUseId);
    await untilAgentSaved(sessionId, t);
    await crashAndRecover(device, sessionId, 'mid-tool');
    // Long enough for the command to have finished had it kept running or re-run.
    await pause(16_000);
    console.info(
      `[parity] mid-tool witness after restart: ${JSON.stringify(witnessRuns(witness))}`,
    );
    // R6: nothing is re-executed.
    expect(witnessRuns(witness).started).toBe(1);
    expect(parity.model.requests.filter((r) => r.tag === t && r.kind === 'tool_call')).toHaveLength(
      1,
    );
    // Whatever the outcome shows, the cut tool is never reported as a success.
    expect(toolOutcomes(device, toolUseId).some((m) => m.isError === false)).toBe(false);
    await expectChatContinues(device);
  }, 90_000);

  // kernel-v1 R1/R3: before the session takes new work, every process of the
  // crashed session is ended (quiesced), or the tool's outcome is reported.
  // The server's whole process group is killed here; the witness is a bounded
  // sleep under the test's temporary root, left to finish by itself.
  knownDivergence(
    'a tool cut by a server crash is ended, or its outcome is reported, before the session takes new work',
    'its command survives the crash and completes, and the session shows idle with no outcome for the tool. Observed with the outer macOS sandbox replaced by the test boundary',
    async () => {
      const device = await parity.client();
      const t = tag();
      const witness = `${parity.server.dirs.workspace}/crash-survivor-${t}`;
      const sessionId = await device.open(slowBashTurn(t, witness, 12), 'auto');
      const toolUseId = await toolUseIdFor(parity.model, t);
      await toolAllowed(device, toolUseId);
      await crashAndRecover(device, sessionId, 'mid-tool (survivor)');
      await pause(14_000);
      return () => {
        const ended = witnessRuns(witness).finished === 0;
        const reported = toolOutcomes(device, toolUseId).length > 0;
        expect(ended || reported).toBe(true);
      };
    },
    90_000,
  );

  it('mid-approval: the card is withdrawn and a late answer runs nothing', async () => {
    const device = await parity.client();
    const t = tag();
    const witness = `${parity.server.dirs.workspace}/crash-approval-${t}`;
    const sessionId = await device.open(bashTurn(t, witness), 'agent');
    const card = await device.pendingPermission();
    await crashAndRecover(device, sessionId, 'mid-approval');
    expect(device.state().messages.permission).toBeNull();
    device.state().respondToPermission(card.permId, 'once');
    await device.wireFrame('permission_response_rejected', (m) => m.permId === card.permId);
    await pause(1_000);
    expect(readWitness(witness)).toBeNull();
  }, 90_000);

  it('mid-approval: the chat continues after the restart', async () => {
    const device = await parity.client();
    const t = tag();
    const witness = `${parity.server.dirs.workspace}/crash-approval-next-${t}`;
    const sessionId = await device.open(bashTurn(t, witness), 'agent');
    await device.pendingPermission();
    await untilAgentSaved(sessionId, t);
    await crashAndRecover(device, sessionId, 'mid-approval (continue)');
    await expectChatContinues(device);
  }, 90_000);

  // A crash can land before Claude Code has saved the conversation (as on a
  // fast first turn), or its saved file can be lost. Removing the saved file
  // makes that case deterministic. The resumed turn cannot run ("No
  // conversation found"): the chat names that, and the next message starts a
  // fresh agent conversation and is answered.
  it('a chat whose saved agent conversation is missing names it, then answers the next message', async () => {
    const device = await parity.client();
    const t = tag();
    const sessionId = await device.open(textTurn(t));
    await device.idle();
    const saved = await untilAgentSaved(sessionId, t);
    await rm(saved);
    await crashAndRecover(device, sessionId, 'missing conversation');
    // Wait for the end of the follow-up turn itself: a session_end after the
    // follow-up's own user_message, so a session_end replayed during
    // recovery cannot end the wait early.
    const sent = device.wire.length;
    const next = tag();
    device.send(textTurn(next));
    await device.until(
      () => {
        const after = device.wire.slice(sent);
        const prompt = after.findIndex(
          (m) =>
            m.type === 'user_message' &&
            m.sessionId === sessionId &&
            String(m.text).includes(`PARITY_ID ${next}`),
        );
        return (
          prompt >= 0 &&
          after.slice(prompt + 1).find((m) => m.type === 'session_end' && m.sessionId === sessionId)
        );
      },
      'end of the follow-up turn',
      45_000,
    );
    await device.idle();
    // A named, session-scoped error the user sees in this chat.
    const notice = device.wire
      .slice(sent)
      .find(
        (m) =>
          m.type === 'error' &&
          m.sessionId === sessionId &&
          m.code === 'agent_conversation_missing',
      );
    expect(notice).toBeDefined();
    expect(String(notice!.error)).toMatch(
      /Send it again to continue in a fresh Claude conversation/,
    );
    expect(device.transcript().some((m) => m.text.includes(`Parity answer ${next}.`))).toBe(false);
    // The safe next action: sending again starts a fresh agent conversation.
    await expectChatContinues(device);
  }, 90_000);

  // kernel-v1 R5: open turns end `interrupted`, and the client is told.
  knownDivergence(
    'a turn cut by a restart ends visibly as interrupted',
    'the chat just returns to idle with no reason',
    async () => {
      const device = await parity.client();
      const t = tag();
      const sessionId = await device.open(textTurn(t, 30_000));
      await device.wireFrame('block_delta', (m) => m.sessionId === sessionId);
      const mark = await crashAndRecover(device, sessionId, 'mid-answer (reason)');
      return () =>
        expect(
          device.wire
            .slice(mark)
            .some((m) => m.sessionId === sessionId && /interrupt/i.test(JSON.stringify(m))),
        ).toBe(true);
    },
    90_000,
  );

  // After recovery the session is idle (R5), so no message of it is still
  // streaming. The client keeps the cut answer as the in-progress message.
  knownDivergence(
    'a message cut by a restart is no longer shown as streaming',
    'the cut message stays in progress on the client',
    async () => {
      const device = await parity.client();
      const t = tag();
      const sessionId = await device.open(textTurn(t, 30_000));
      await device.wireFrame('block_delta', (m) => m.sessionId === sessionId);
      await crashAndRecover(device, sessionId, 'mid-answer (streaming)');
      await pause(2_000);
      return () => expect(device.state().messages.current).toBeNull();
    },
    90_000,
  );

  // kernel-v1 R3: a native tool dispatched before the crash becomes
  // `outcome_unknown`, never failed, never re-run; the client shows it.
  knownDivergence(
    'a tool cut by a restart shows an unknown outcome',
    'the call is left with no outcome at all',
    async () => {
      const device = await parity.client();
      const t = tag();
      const witness = `${parity.server.dirs.workspace}/crash-unknown-${t}`;
      const sessionId = await device.open(slowBashTurn(t, witness, 15), 'auto');
      const toolUseId = await toolUseIdFor(parity.model, t);
      await toolAllowed(device, toolUseId);
      await crashAndRecover(device, sessionId, 'mid-tool (outcome)');
      return () => {
        expect(toolOutcomes(device, toolUseId)).toHaveLength(1);
        expect(transcriptTool(device, toolUseId)?.toolResult).toBeTruthy();
      };
    },
    90_000,
  );

  // kernel-v1 R2: an approval pending at the crash is `denied {kernel_restart}`;
  // nothing was sent, and the client is told rather than the card vanishing.
  knownDivergence(
    'an approval pending at a restart is reported as denied',
    'the card silently disappears',
    async () => {
      const device = await parity.client();
      const t = tag();
      const witness = `${parity.server.dirs.workspace}/crash-denied-${t}`;
      const sessionId = await device.open(bashTurn(t, witness), 'agent');
      const card = await device.pendingPermission();
      const toolUseId = await toolUseIdFor(parity.model, t);
      const mark = await crashAndRecover(device, sessionId, 'mid-approval (denial)');
      return () => {
        const after = device.wire.slice(mark);
        const reported =
          after.some(
            (m) =>
              ['permission_resolved', 'permission_timeout'].includes(m.type) &&
              m.permId === card.permId,
          ) || toolOutcomes(device, toolUseId).some((m) => m.isError === true);
        expect(reported).toBe(true);
      };
    },
    90_000,
  );
});
