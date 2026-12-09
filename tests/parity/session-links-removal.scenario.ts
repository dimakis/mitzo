import { describe, expect, it } from 'vitest';
import { sessionLaunchRoutes, sessionRoutes } from '@mitzo/client';
import {
  parityAvailable,
  tag,
  textTurn,
  useParityServer,
  type ParityDevice,
} from './support/scenario.js';
import { captureWireFixture } from './support/wire-capture.js';

// Linking chats and removing a chat are REST calls whose effect reaches the
// other devices as broadcasts. The routes are the ones the apps use, from
// @mitzo/client. Each broadcast is also kept as a captured wire fixture.
//
// Not driven here: starting a chat from another chat and deleting a stopped
// chat both need a Local Mac runtime owner, which the parity server does not
// run. Their broadcasts are the same two messages recorded below.

const CAPTURED_BY = 'tests/parity/session-links-removal.scenario.ts';
const FIRST_CHAT = '00000000-0000-4000-8000-00000000a001';

const json = (method: string, body: unknown = {}) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/** A finished chat with its generated title, so later reads of it are settled. */
async function finishedChat(device: ParityDevice) {
  const sessionId = await device.open(textTurn(tag()));
  await device.idle();
  await device.wireFrame('session_renamed', (m) => m.sessionId === sessionId);
  return sessionId;
}

const listedChats = async (device: ParityDevice) => {
  const response = await device.fetch(sessionRoutes.list());
  expect(response.status).toBe(200);
  const body = (await response.json()) as { sessions: Array<{ id: string }> };
  return body.sessions.map((session) => session.id);
};

const activityRows = (data: unknown) => data as Array<{ sessionId: string; clientId?: string }>;

describe.skipIf(!parityAvailable)('chat links and removal', () => {
  const parity = useParityServer();

  // First in the file: the overview it records lists every chat on the server.
  it('archiving a chat takes it off every device’s chat list', async () => {
    const acting = await parity.client();
    const kept = await finishedChat(acting);
    const archived = await finishedChat(acting);
    const watching = await parity.client({ ownLogin: true });
    await watching.listen();
    expect(await listedChats(watching)).toEqual(expect.arrayContaining([kept, archived]));
    const mark = watching.broadcasts.length;

    const response = await acting.fetch(
      sessionRoutes.remove(archived, { archive: true }),
      json('DELETE'),
    );
    expect(response.status).toBe(200);

    const changed = await watching.until(
      () => watching.broadcasts.slice(mark).find((b) => b.event === 'sessions_changed'),
      'the chat list change',
    );
    // The overview that follows no longer carries the archived chat.
    const overview = await watching.until(
      () =>
        watching.broadcasts
          .slice(mark)
          .find(
            (b) =>
              b.event === 'session_activity' &&
              !activityRows(b.data).some((row) => row.sessionId === archived),
          ),
      'an overview without the archived chat',
    );
    expect(activityRows(overview.data).map((row) => row.sessionId)).toEqual([kept]);
    expect(await listedChats(watching)).toEqual([kept]);

    const owner = activityRows(overview.data)[0].clientId;
    if (!owner) throw new Error('The activity overview no longer names the client of its chat.');

    await captureWireFixture({
      channel: 'events',
      direction: 'server-to-client',
      type: 'sessions_changed',
      name: 'chat-archived',
      description: 'Every device is told the chat list changed after one device archives a chat.',
      capturedBy: CAPTURED_BY,
      message: changed,
    });
    await captureWireFixture({
      channel: 'events',
      direction: 'server-to-client',
      type: 'session_activity',
      name: 'after-chat-archived',
      description:
        'The activity overview sent after a chat is archived: one finished chat remains.',
      capturedBy: CAPTURED_BY,
      message: overview,
      stableIds: {
        [kept]: FIRST_CHAT,
        [owner]: 'conn-fixture:new-0001',
      },
    });
  });

  it('linking and unlinking two chats tells every device which chats changed', async () => {
    const acting = await parity.client();
    const first = await finishedChat(acting);
    const second = await finishedChat(acting);
    const watching = await parity.client({ ownLogin: true });
    await watching.listen();
    const changedChats = (from: number) =>
      watching.broadcasts
        .slice(from)
        .filter((b) => b.event === 'session_launch_changed')
        .map((b) => (b.data as { sessionId: string }).sessionId);
    const links = async (sessionId: string) => {
      const response = await watching.fetch(sessionLaunchRoutes.requests(sessionId));
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        links: Array<{ sessionId: string; available: boolean }>;
      };
      return body.links;
    };

    let mark = watching.broadcasts.length;
    const linked = await acting.fetch(sessionLaunchRoutes.link(first, second), json('PUT'));
    expect(linked.status).toBe(200);
    await watching.until(() => changedChats(mark).length >= 2, 'both chats reported as changed');
    expect(changedChats(mark)).toEqual([first, second]);
    // A link is mutual: each chat lists the other.
    expect(await links(first)).toEqual([expect.objectContaining({ sessionId: second })]);
    expect(await links(second)).toEqual([expect.objectContaining({ sessionId: first })]);
    const aboutFirst = watching.broadcasts
      .slice(mark)
      .find((b) => b.event === 'session_launch_changed');

    mark = watching.broadcasts.length;
    const unlinked = await acting.fetch(sessionLaunchRoutes.link(first, second), json('DELETE'));
    expect(unlinked.status).toBe(200);
    await watching.until(() => changedChats(mark).length >= 2, 'both chats reported as changed');
    expect(changedChats(mark)).toEqual([first, second]);
    expect(await links(first)).toEqual([]);
    expect(await links(second)).toEqual([]);

    await captureWireFixture({
      channel: 'events',
      direction: 'server-to-client',
      type: 'session_launch_changed',
      name: 'chat-linked',
      description:
        'One of two chats that were just linked: its launch requests and links changed. ' +
        'The other chat gets the same broadcast with its own id.',
      capturedBy: CAPTURED_BY,
      message: aboutFirst,
      stableIds: { [first]: FIRST_CHAT },
    });
  });

  it('a chat that was not stopped and reviewed is not deleted', async () => {
    const device = await parity.client();
    const sessionId = await finishedChat(device);
    const response = await device.fetch(sessionRoutes.remove(sessionId), json('DELETE'));
    expect(response.status).toBe(409);
    expect(await listedChats(device)).toContain(sessionId);
  });
});
