import { describe, expect, it } from 'vitest';
import {
  bashTurn,
  parityAvailable,
  sequenced,
  tag,
  textTurn,
  deliveries,
  eventIdentity,
  knownDivergence,
  toolUseIdFor,
  useParityServer,
  type ParityDevice,
} from './support/scenario.js';

// A chat's life as a client sees it: open, turn, completion, a follow-up turn,
// close. Also the event order and the identifiers the apps rely on.
// kernel-v1 §3.5 (one running turn; turn and session states).

const assistantTexts = (device: ParityDevice) =>
  device
    .state()
    .messages.messages.filter((message) => message.role === 'assistant')
    .flatMap((message) => message.blocks)
    .filter((block) => block.blockType === 'text')
    .map((block) => block.content);

describe.skipIf(!parityAvailable)('session lifecycle', () => {
  const parity = useParityServer();

  it('opens a chat, completes a turn and a follow-up, then closes it', async () => {
    const device = await parity.client();
    const first = tag();
    const sessionId = await device.open(textTurn(first));
    expect(device.state().sessions.active).toBe(sessionId);
    await device.idle();
    expect(assistantTexts(device)).toEqual([`Parity answer ${first}.`]);
    // The turn's completion is a session_end on the wire.
    await device.wireFrame('session_end', (m) => m.sessionId === sessionId);

    const second = tag();
    device.send(textTurn(second));
    await device.until(() => assistantTexts(device).length === 2, 'follow-up answer');
    await device.idle();
    expect(assistantTexts(device)).toEqual([`Parity answer ${first}.`, `Parity answer ${second}.`]);

    device.state().closeSession();
    const ack = await device.wireFrame('session_close_ack', (m) => m.sessionId === sessionId);
    expect(ack.accepted).toBe(true);
  });

  it('delivers one session’s events in order, with consistent identifiers', async () => {
    const device = await parity.client();
    const t = tag();
    const witness = `${parity.server.dirs.workspace}/order-${t}`;
    const sessionId = await device.open(bashTurn(t, witness), 'auto');
    await device.idle();
    await device.wireFrame('session_end', (m) => m.sessionId === sessionId);

    // Delivery is at least once (see `deliveries`): first deliveries arrive in
    // durable seq order, each chained event names the one before it (or the
    // snapshot cursor it continues from), and any re-delivery is the same
    // event again. reconnect.scenario.ts forces re-delivery deterministically.
    const { first: frames, repeats, firstOf } = deliveries(device, sessionId);
    const seqs = frames.map((m) => m.seq as number);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    for (const repeat of repeats)
      expect(eventIdentity(repeat)).toEqual(eventIdentity(firstOf(repeat.seq as number)!));
    const cursors = device
      .frames(sessionId)
      .filter((m) => m.type === 'session_reconnect_snapshot')
      .map((m) => m.cursor as number);
    for (const [index, frame] of frames.entries())
      if (typeof frame.prevSessionSeq === 'number')
        expect([frames[index - 1]?.seq, ...cursors]).toContain(frame.prevSessionSeq);
    // The client applied each event once.
    expect(
      device
        .transcript()
        .filter((m) => m.role === 'assistant')
        .map((m) => m.text),
    ).toEqual(['', `Parity answer ${t}.`]);

    // Stream order within each assistant message.
    const order = (type: string, messageId: string) =>
      frames.findIndex((m) => m.type === type && m.messageId === messageId);
    const messageIds = [
      ...new Set(
        frames.filter((m) => m.type === 'message_start').map((m) => m.messageId as string),
      ),
    ];
    expect(messageIds.length).toBeGreaterThanOrEqual(2);
    for (const messageId of messageIds) {
      expect(order('message_start', messageId)).toBeLessThan(order('block_start', messageId));
      expect(order('block_start', messageId)).toBeLessThan(order('block_end', messageId));
      expect(order('block_end', messageId)).toBeLessThan(order('message_end', messageId));
    }
    const end = frames.findIndex((m) => m.type === 'session_end');
    expect(end).toBeGreaterThan(Math.max(...messageIds.map((id) => order('message_end', id))));

    // The user's message is identified by the id the client chose for it, and
    // the new chat's id is assigned against that same command id.
    const user = frames.find((m) => m.type === 'user_message')!;
    const assigned = device.frames(sessionId).find((m) => m.type === 'session_id');
    expect(assigned?.clientMsgId).toBe(user.messageId);
    expect(user.text).toBe(bashTurn(t, witness));

    // One tool id, from the model, carried through call, policy and result.
    const toolUseId = await toolUseIdFor(parity.model, t);
    expect(frames.find((m) => m.type === 'block_end' && m.toolName === 'Bash')?.toolId).toBe(
      toolUseId,
    );
    expect(frames.some((m) => m.type === 'permission_audit' && m.toolUseID === toolUseId)).toBe(
      true,
    );
    expect(frames.filter((m) => m.type === 'tool_result').map((m) => m.toolId)).toEqual([
      toolUseId,
    ]);
    // Every event names its own session.
    expect(
      device.wire.filter((m) => typeof m.seq === 'number').every((m) => m.sessionId === sessionId),
    ).toBe(true);
  });

  // A prompt is sequenced before its answer and shown once (kernel-v1 §3: the
  // log is the order). With a fast model the first user_message is sequenced
  // after the answer's message_start; the client then shows the first prompt
  // from history and again below the answer. The ordering is a race inside
  // the server, so up to five fresh chats are tried before calling it fixed.
  knownDivergence(
    'a new chat sequences its prompt before the answer and shows it once',
    'the first prompt follows the answer and appears twice',
    async () => {
      const device = await parity.client();
      const t = tag();
      const sessionId = await device.open(textTurn(t));
      await device.idle();
      await device.wireFrame('session_end', (m) => m.sessionId === sessionId);
      return () => {
        const frames = sequenced(device, sessionId);
        const prompt = frames.findIndex((m) => m.type === 'user_message');
        const answer = frames.findIndex((m) => m.type === 'message_start');
        expect(prompt).toBeGreaterThanOrEqual(0);
        expect(prompt).toBeLessThan(answer);
        expect(device.state().messages.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
      };
    },
    60_000,
    5,
  );

  it('runs a message sent during a turn after it, never two turns at once', async () => {
    const device = await parity.client();
    const first = tag();
    const sessionId = await device.open(textTurn(first, 3_000));
    await device.wireFrame('message_start', (m) => m.sessionId === sessionId);
    const second = tag();
    device.send(textTurn(second));
    await device.until(() => assistantTexts(device).length === 2, 'both answers', 45_000);
    await device.idle();
    // The model saw the turns one after the other, never interleaved.
    const answers = parity.model.requests
      .filter((r) => r.kind === 'answer' && (r.tag === first || r.tag === second))
      .map((r) => r.tag);
    expect(answers).toEqual([first, second]);
    // The slow answer streams a first fragment, then the rest.
    expect(assistantTexts(device)).toEqual([
      `Thinking… Parity answer ${first}.`,
      `Parity answer ${second}.`,
    ]);
  });

  // Failures must be visible. Here the model refuses every request, so the
  // turn ends in an error result with no output; the same wire shape appears
  // when a resumed turn fails before any model request (seen on Linux CI).
  // The server sends a typed, durable error before session_end (terminalReason
  // "failed"), so the failure is shown live and to a device that opens the
  // chat later, with the next safe action.
  it('a turn that ends in an error result shows the user an error', async () => {
    const device = await parity.client();
    const t = tag();
    const sessionId = await device.open(`Parity refusal. PARITY_ID ${t} PARITY_REFUSE`);
    const end = await device.wireFrame('session_end', (m) => m.sessionId === sessionId, 45_000);
    await device.idle();
    expect(end.terminalReason).toBe('failed');
    expect(parity.model.requests.some((r) => r.tag === t && r.kind === 'answer')).toBe(false);

    const frames = sequenced(device, sessionId);
    const error = frames.findIndex((m) => m.type === 'error');
    expect(error).toBeGreaterThanOrEqual(0);
    expect(error).toBeLessThan(frames.findIndex((m) => m.type === 'session_end'));
    const failure = (d: ParityDevice) =>
      d
        .transcript()
        .filter((m) => m.role === 'assistant')
        .map((m) => m.text);
    const shown = failure(device);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatch(/^\*\*Error:\*\* .+/);

    // Another device opening the chat later shows the same failure.
    const later = await parity.client();
    await later.select(sessionId);
    await later.idle();
    expect(failure(later)).toEqual(shown);
  }, 90_000);
});
