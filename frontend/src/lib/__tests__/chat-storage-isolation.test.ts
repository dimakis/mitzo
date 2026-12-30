import { expect, it, vi } from 'vitest';
import { IndexedChatDisk, type ChatDiskRecord } from '../indexed-chat-disk';
import { LargeChatStorage } from '../large-chat-storage';
import { ChatStorageFailure } from '../chat-storage-lifecycle';
import { ChatStorageWriteTimeout } from '../chat-storage-write';
import { chatStorageScope } from '../chat-storage-scope';
import { createReviewedOutboxStorage } from '../reviewed-outbox-storage';
import { SendOutbox } from '../../../../packages/client/src/send-outbox';
import { localFirstCommandFixture as command } from '../../../../packages/client/src/__tests__/fixtures/local-first-command';

const conflict = () => new ChatStorageFailure('chat_storage_conflict', 'Changed in another tab');
/** A chat's saves fail while its id is in `failing`; everything else commits. */
async function setup() {
  const records = new Map<string, ChatDiskRecord>();
  const failing = new Map<string, () => unknown>();
  const commits: string[] = [];
  const backend = {
    read: async () => [...records.values()],
    write: vi.fn(async (record: ChatDiskRecord, expected: string | null) => {
      await Promise.resolve();
      for (const [part, error] of failing) if (record.key.includes(part)) throw error();
      if ((records.get(record.key)?.revision ?? null) !== expected) throw conflict();
      records.set(record.key, record);
      commits.push(`${record.key}=${record.value}`);
    }),
  };
  const legacy = { length: 0, key: () => null, getItem: () => null };
  const disk = new IndexedChatDisk(legacy, backend);
  await disk.ready();
  const saved = (key: string) => records.get(key)?.value ?? null;
  return { disk, failing, commits, saved, backend };
}

it.each([
  ['changed elsewhere', conflict],
  ['too large', () => new DOMException('Full', 'QuotaExceededError')],
])('saves other chats while one chat’s draft cannot be saved (%s)', async (_name, error) => {
  const { disk, failing, saved } = await setup();
  failing.set('chat-a', error);
  disk.setItem('mitzo-draft-chat-a', 'Draft A');
  disk.setItem('mitzo-draft-chat-a', 'Draft A, longer');
  await Promise.resolve();
  disk.setItem('mitzo-draft-chat-b', 'Draft B');
  await disk.flush('mitzo-draft-chat-b');
  expect(saved('mitzo-draft-chat-b')).toBe('Draft B');
  disk.setItem('mitzo-draft-chat-b', 'Draft B, edited');
  disk.setItem('mitzo-queue-chat-c', '["C"]');
  await disk.flush('mitzo-draft-chat-b', 'mitzo-queue-chat-c');
  expect(saved('mitzo-draft-chat-b')).toBe('Draft B, edited');
  expect(disk.failedFor('mitzo-draft-chat-b')).toBe(false);

  // The failing chat still says so, keeps its text, and saves once it can.
  expect(disk.failedFor('mitzo-draft-chat-a')).toBe(true);
  await expect(disk.flush('mitzo-draft-chat-a')).rejects.toBeTruthy();
  await expect(disk.flush()).rejects.toBeTruthy();
  expect(disk.getItem('mitzo-draft-chat-a')).toBe('Draft A, longer');
  failing.clear();
  disk.retryFailed();
  await disk.flush();
  expect(saved('mitzo-draft-chat-a')).toBe('Draft A, longer');
  expect(disk.failed).toBe(false);
});

it('accepts further typing in the failing chat while other chats are being saved', async () => {
  const { disk, failing, saved } = await setup();
  failing.set('chat-a', conflict);
  disk.setItem('mitzo-draft-chat-a', 'A');
  await expect(disk.flush()).rejects.toThrow();
  disk.setItem('mitzo-draft-chat-b', 'B');
  await Promise.resolve();
  disk.setItem('mitzo-draft-chat-a', 'A, still typing');
  expect(disk.getItem('mitzo-draft-chat-a')).toBe('A, still typing');
  failing.clear();
  disk.retryFailed();
  await disk.flush();
  expect(saved('mitzo-draft-chat-a')).toBe('A, still typing');
});

it('keeps proof, text and queue of one chat in order when its proof cannot be saved', async () => {
  const { disk, failing, commits } = await setup();
  failing.set('draft-revision', conflict);
  disk.setRevision('mitzo-draft-revision:mitzo-draft-chat-a', 'proof');
  disk.setItem('mitzo-draft-chat-a', 'Text');
  await Promise.resolve();
  await Promise.resolve();
  disk.setItem('mitzo-queue-chat-a', '["queued"]');
  await expect(disk.flush()).rejects.toThrow();
  expect(commits).toEqual([]);
  failing.clear();
  disk.retryFailed();
  await disk.flush();
  expect(commits).toEqual([
    'mitzo-draft-revision:mitzo-draft-chat-a=proof',
    'mitzo-draft-chat-a=Text',
    'mitzo-queue-chat-a=["queued"]',
  ]);
});

it('never deletes a draft in the same step as a copy that cannot be saved', async () => {
  const { disk, failing, saved } = await setup();
  disk.setItem('mitzo-draft-new', 'Only copy');
  await disk.flush();
  failing.set('chat-a', conflict);
  disk.setItem('mitzo-draft-chat-a', 'Only copy');
  disk.removeItem('mitzo-draft-new');
  await expect(disk.flush('mitzo-draft-new')).rejects.toThrow();
  expect(saved('mitzo-draft-new')).toBe('Only copy');
  expect(disk.getItem('mitzo-draft-new')).toBe('Only copy');
  failing.clear();
  disk.retryFailed();
  await disk.flush();
  expect(saved('mitzo-draft-chat-a')).toBe('Only copy');
  expect(saved('mitzo-draft-new')).toBeNull();
});

it.each([
  ['a plain draft', 'Say "hi"\nthere', null],
  ['a rich draft', JSON.stringify({ text: 'Say "hi"\nthere', images: [] }), null],
  ['an emptied draft', 'Say "hi"\nthere', ''],
  ['a draft with only images', JSON.stringify({ text: '', images: [{ data: 'aW1n' }] }), null],
  ['a draft with only context', JSON.stringify({ text: '', contextBlocks: ['Block'] }), null],
])(
  'never clears %s later while its only other copy is not saved',
  async (_name, value, cleared) => {
    const { disk, failing, saved } = await setup();
    const source = 'mitzo-chat-draft:draft-1';
    disk.setItem(source, value);
    await disk.flush();
    failing.set('mitzo-queue-chat-a', conflict);
    const copy = [
      { text: 'Say "hi"\nthere', images: [{ data: 'aW1n' }], contextBlocks: ['Block'] },
    ];
    disk.setItem('mitzo-queue-chat-a', JSON.stringify(copy));
    // Queued before the failure is known.
    await Promise.resolve();
    const clear = () =>
      cleared === null ? disk.removeItem(source) : disk.setItem(source, cleared);
    clear();
    await expect(disk.flush()).rejects.toThrow();
    expect(saved(source)).toBe(value);
    // Asked again after the failure is known.
    try {
      clear();
    } catch {
      // Refusing is as good as holding: the source must stay either way.
    }
    await disk.flush().catch(() => {});
    expect(saved(source)).toBe(value);
    failing.clear();
    disk.retryFailed();
    await disk.flush();
    expect(saved('mitzo-queue-chat-a')).toContain('there');
  },
);

it('refuses to split one step between a held chat and another', async () => {
  const { disk, failing, saved } = await setup();
  disk.setItem('mitzo-draft-chat-a', 'Source');
  await disk.flush();
  failing.set('chat-a', conflict);
  disk.setItem('mitzo-draft-chat-a', 'Source, edited');
  await expect(disk.flush()).rejects.toThrow();
  disk.setItem('mitzo-draft-chat-b', 'Source, edited');
  expect(() => disk.removeItem('mitzo-draft-chat-a')).toThrow('Changed in another tab');
  await disk.flush('mitzo-draft-chat-b');
  expect(saved('mitzo-draft-chat-b')).toBe('Source, edited');
  expect(disk.getItem('mitzo-draft-chat-a')).toBe('Source, edited');
});

it('refuses to retire a source in the step that copies it into a held chat', async () => {
  const { disk, failing, saved } = await setup();
  // Not a draft, so only the shared step says that the two saves belong together.
  disk.setItem('mitzo-agent-handoff:1', 'Handoff');
  await disk.flush();
  failing.set('chat-a', conflict);
  disk.setItem('mitzo-draft-chat-a', 'Draft');
  await expect(disk.flush()).rejects.toThrow();
  disk.setItem('mitzo-draft-chat-a', 'Draft with handoff');
  expect(() => disk.removeItem('mitzo-agent-handoff:1')).toThrow('still being retried');
  await disk.flush().catch(() => {});
  expect(saved('mitzo-agent-handoff:1')).toBe('Handoff');
});

it('refuses to clear a draft once its only other copy is known to be unsaved', async () => {
  const { disk, failing, saved } = await setup();
  disk.setItem('mitzo-chat-draft:draft-1', 'Only copy');
  disk.setItem('mitzo-chat-draft:draft-2', 'Something else');
  await disk.flush();
  failing.set('chat-a', conflict);
  disk.setItem('mitzo-queue-chat-a', JSON.stringify([{ text: 'Only copy' }]));
  await expect(disk.flush()).rejects.toThrow();
  expect(() => disk.removeItem('mitzo-chat-draft:draft-1')).toThrow('still being retried');
  await disk.flush().catch(() => {});
  expect(saved('mitzo-chat-draft:draft-1')).toBe('Only copy');
  // Text the held chat does not contain can be cleared as usual.
  await Promise.resolve();
  disk.removeItem('mitzo-chat-draft:draft-2');
  await disk.flush('mitzo-chat-draft:draft-2');
  expect(saved('mitzo-chat-draft:draft-2')).toBeNull();
});

const full = () => new DOMException('Full', 'QuotaExceededError');
function spillingView(disk: IndexedChatDisk) {
  const payloads = { get: async () => null, put: vi.fn(async () => {}), delete: async () => {} };
  return { payloads, view: new LargeChatStorage(disk, payloads, () => {}, Infinity) };
}

it('keeps a draft whose clear is refused because another chat hit a full storage', async () => {
  const { disk, failing, saved } = await setup();
  const { view, payloads } = spillingView(disk);
  view.setItem('mitzo-draft-chat-b', 'Only copy');
  await view.flush();
  failing.set('chat-a', full);
  view.setItem('mitzo-queue-chat-a', JSON.stringify([{ text: 'Only copy' }]));
  await expect(view.flush()).rejects.toThrow('Full');
  // The other chat's full storage must not look like this chat's own.
  let refusal: unknown;
  try {
    view.setItem('mitzo-draft-chat-b', '');
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toMatchObject({ code: 'chat_storage_busy', cause: { message: 'Full' } });
  await view.flush().catch(() => {});
  expect(payloads.put).not.toHaveBeenCalled();
  expect(view.getItem('mitzo-draft-chat-b')).toBe('Only copy');
  expect(saved('mitzo-draft-chat-b')).toBe('Only copy');
});

it('never saves a payload reference in place of the text when its own storage is full', async () => {
  const { disk, failing, saved } = await setup();
  const { view, payloads } = spillingView(disk);
  failing.set('chat-a', full);
  view.setItem('mitzo-draft-chat-a', 'Draft');
  await Promise.resolve();
  view.setItem('mitzo-queue-chat-a', '[]');
  await expect(view.flush()).rejects.toThrow('Full');
  expect(() => view.setItem('mitzo-draft-chat-a', 'Draft, edited')).toThrow('Full');
  failing.clear();
  await view.flush();
  expect(payloads.put).not.toHaveBeenCalled();
  expect(view.getItem('mitzo-draft-chat-a')).toBe('Draft');
  expect(saved('mitzo-draft-chat-a')).toBe('Draft');
});

const queue = (...texts: string[]) =>
  JSON.stringify(texts.map((text) => ({ text, contextBlocks: [], queueEntryId: `id-${text}` })));

it.each([
  ['its last queued message', 'mitzo-queue-chat-b', queue('Sent in B'), null],
  ['one of its queued messages', 'mitzo-queue-chat-b', queue('Sent in B', 'Next'), queue('Next')],
  ['its accepted proof', 'mitzo-draft-accepted:mitzo-draft-chat-b', '{"revisionToken":"b"}', null],
  ['its launch receipt', 'mitzo-launch-delivery:x:draft-b', '{"clientMsgId":"b"}', null],
  [
    'its draft with only images',
    'mitzo-chat-draft:draft-b',
    JSON.stringify({ text: '', images: [{ data: 'aW1n' }] }),
    null,
  ],
])('lets a chat remove %s while another chat is set aside', async (_name, key, value, next) => {
  const { disk, failing, saved } = await setup();
  disk.setItem(key, value);
  await disk.flush();
  failing.set('chat-a', conflict);
  disk.setItem('mitzo-draft-chat-a', 'Unrelated draft in A');
  await expect(disk.flush()).rejects.toThrow();
  if (next === null) disk.removeItem(key);
  else disk.setItem(key, next);
  await disk.flush(key);
  expect(saved(key)).toBe(next);
  expect(disk.failedFor('mitzo-draft-chat-a')).toBe(true);
});

it.each([
  ['known to be unsaved', true],
  ['still being tried', false],
])('keeps a queued message in the queue while its outgoing copy is %s', async (_name, known) => {
  const { disk, failing, saved } = await setup();
  const key = 'mitzo-queue-chat-b';
  disk.setItem(key, queue('Send me', 'Next'));
  await disk.flush();
  failing.set('outbox', conflict);
  disk.setItem('mitzo-local-first-command-outbox:x:1', '{"body":{"text":"Send me"}}');
  if (known) {
    await expect(disk.flush()).rejects.toThrow();
    expect(() => disk.setItem(key, queue('Next'))).toThrow('still being retried');
  } else {
    await Promise.resolve();
    disk.setItem(key, queue('Next'));
  }
  await disk.flush().catch(() => {});
  expect(saved(key)).toBe(queue('Send me', 'Next'));
  failing.clear();
  disk.retryFailed();
  await disk.flush();
  // Rewording a queued message in place is an edit, not a removal.
  disk.setItem(key, queue('Next').replace('"text":"Next"', '"text":"Next, reworded"'));
  await disk.flush();
  expect(saved(key)).toContain('Next, reworded');
});

it('protects one of two queued messages with the same text', async () => {
  const { disk, failing, saved } = await setup();
  const key = 'mitzo-queue-chat-b';
  const message = (id: string) => ({ text: 'Yes', contextBlocks: [], queueEntryId: id });
  const both = JSON.stringify([message('first'), message('second')]);
  disk.setItem(key, both);
  await disk.flush();
  failing.set('outbox', conflict);
  disk.setItem('mitzo-local-first-command-outbox:x:1', '{"body":{"text":"Yes"}}');
  await expect(disk.flush()).rejects.toThrow();
  expect(() => disk.setItem(key, JSON.stringify([message('second')]))).toThrow(
    'still being retried',
  );
  expect(saved(key)).toBe(both);
});

it('accepts a step across chats once the failed save commits, and keeps its order', async () => {
  const { disk, failing, commits, saved, backend } = await setup();
  const draft = 'mitzo-draft-chat-a';
  const outbox = 'mitzo-local-first-command-outbox:x:1';
  failing.set('chat-a', conflict);
  disk.setItem(draft, 'Send me');
  await Promise.resolve();
  disk.setItem('mitzo-queue-chat-a', queue('Later'));
  await expect(disk.flush()).rejects.toThrow();

  // Storage recovers: the failed save commits while the next one is still running.
  failing.clear();
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const write = backend.write.getMockImplementation()!;
  backend.write.mockImplementation(async (record, expected) => {
    if (record.key === 'mitzo-queue-chat-a') await gate;
    return write(record, expected);
  });
  disk.retryFailed();
  await vi.waitFor(() => expect(saved(draft)).toBe('Send me'));
  expect(disk.failed).toBe(false);
  await Promise.resolve();
  disk.setItem(outbox, '{"body":{"text":"Send me"}}');
  disk.removeItem(draft);
  release();
  await disk.flush();
  expect(commits).toEqual([
    `${draft}=Send me`,
    `mitzo-queue-chat-a=${queue('Later')}`,
    `${outbox}={"body":{"text":"Send me"}}`,
    `${draft}=null`,
  ]);
});

it('sets a recovered chat aside again when its next save fails', async () => {
  const { disk, failing, saved } = await setup();
  failing.set('chat-a', conflict);
  disk.setItem('mitzo-draft-chat-a', 'Draft A');
  await Promise.resolve();
  disk.setItem('mitzo-queue-chat-a', queue('Later'));
  await expect(disk.flush()).rejects.toThrow();
  failing.clear();
  failing.set('mitzo-queue-chat-a', conflict);
  disk.retryFailed();
  await expect(disk.flush()).rejects.toThrow('Changed in another tab');
  expect(saved('mitzo-draft-chat-a')).toBe('Draft A');
  disk.setItem('mitzo-draft-chat-b', 'Draft B');
  await disk.flush('mitzo-draft-chat-b');
  expect(saved('mitzo-draft-chat-b')).toBe('Draft B');
  expect(disk.getItem('mitzo-queue-chat-a')).toBe(queue('Later'));
  failing.clear();
  disk.retryFailed();
  await disk.flush();
  expect(saved('mitzo-queue-chat-a')).toBe(queue('Later'));
});

it('stops at stalled storage, then sets aside only a save that stalls again', async () => {
  const { disk, failing, saved, backend } = await setup();
  failing.set('chat-a', () => new ChatStorageWriteTimeout());
  disk.setItem('mitzo-draft-chat-a', 'Huge');
  await Promise.resolve();
  disk.setItem('mitzo-draft-chat-b', 'Small');
  await expect(disk.flush('mitzo-draft-chat-b')).rejects.toThrow('timed out');
  expect(backend.write).toHaveBeenCalledTimes(1);
  disk.retryFailed();
  await disk.flush('mitzo-draft-chat-b');
  expect(saved('mitzo-draft-chat-b')).toBe('Small');
  expect(disk.getItem('mitzo-draft-chat-a')).toBe('Huge');
  expect(disk.failedFor('mitzo-draft-chat-a')).toBe(true);
});

it('sends from one chat while another chat’s draft cannot be saved', async () => {
  const { disk, failing } = await setup();
  failing.set('chat-a', conflict);
  const view = new LargeChatStorage(disk, {} as never, () => {}, Infinity);
  view.setItem('mitzo-draft-chat-a', 'Draft A');
  await expect(view.flush()).rejects.toThrow();
  const fetch = vi.fn(async () =>
    Response.json(
      {
        ok: true,
        clientMsgId: command.clientMsgId,
        sessionId: 'chat-b',
        dispatched: true,
        state: 'consumed',
      },
      { status: 202 },
    ),
  );
  const outbox = new SendOutbox({
    url: '/send',
    fetch,
    notify: vi.fn(),
    localFirstCommand: true,
    storage: createReviewedOutboxStorage(view, '/send', 'local'),
  });
  outbox.start();
  expect(outbox.enqueue(structuredClone(command), 1)).toBe(true);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  await vi.waitFor(() =>
    expect(
      [...Array(view.length).keys()].some((index) => view.key(index)?.includes('outbox')),
    ).toBe(false),
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(view.getItem('mitzo-draft-chat-a')).toBe('Draft A');
  outbox.stop();
});

it('fails a send’s barrier when the draft it hands over cannot be saved', async () => {
  const { disk, failing } = await setup();
  const view = new LargeChatStorage(disk, {} as never, () => {}, Infinity);
  failing.set('follow-up', conflict);
  view.setItem('mitzo-chat-draft:follow-up', 'Handed over');
  await expect(view.flush('mitzo-reviewed-send-outbox:x:1')).rejects.toThrow();
  // A later, unrelated send is not affected by it.
  await view.flush('mitzo-reviewed-send-outbox:x:2');
});

it('groups the records of one conversation or draft', () => {
  const chat = chatStorageScope('mitzo-draft-abc');
  for (const key of [
    'mitzo-queue-abc',
    'mitzo-queue-paused:abc',
    'mitzo-draft-revision:mitzo-draft-abc',
    'mitzo-draft-accepted:mitzo-draft-abc',
  ])
    expect(chatStorageScope(key)).toBe(chat);
  const draft = chatStorageScope('mitzo-chat-draft:id 1');
  for (const key of [
    'mitzo-chat-draft-text:id 1',
    'mitzo-chat-draft-assignment:id%201',
    'mitzo-launch-delivery:https%3A%2F%2Fmitzo.example:id%201',
    `mitzo-draft-revision:${encodeURIComponent('mitzo-chat-draft:id 1')}`,
  ])
    expect(chatStorageScope(key)).toBe(draft);
  expect(chatStorageScope('mitzo-draft-new')).not.toBe(chat);
  expect(chatStorageScope('mitzo-turn-steering:abc')).toBe('key:mitzo-turn-steering:abc');
});
