import { hostKnowledgePublication } from './fixtures/host-knowledge-publication.js';
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import {
  installHostKnowledgeStore,
  observeHostKnowledgeSelection,
  prepareHostKnowledge,
  readHostKnowledge,
  recordHostKnowledgeSelectionSkipped,
} from '../published-host-knowledge.js';
import { KnowledgePublicationUnavailableError } from '../knowledge-publication-bridge.js';
import { KnowledgeAdapterError } from '../knowledge-store-config.js';

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
provider.register();
afterAll(() => provider.shutdown());

let root: string;
const disposals: Array<() => void> = [];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'host-knowledge-')));
});
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  rmSync(root, { recursive: true, force: true });
});

it('traces each Local Codex knowledge selection outcome with bounded labels only', async () => {
  exporter.reset();
  const identity = { sessionId: 'session', commandId: 'command', route: 'openai-api' } as const;
  const signal = new AbortController().signal;
  const publication = hostKnowledgePublication(root, 'a', 'Accepted secret memory');
  const stale = {
    ...publication,
    freshness: {
      status: 'stale' as const,
      sourceCommit: publication.sourceCommit,
      verifiedAt: 1,
      failingSince: 2,
      reason: 'builder_unavailable',
    },
  };
  const reconcile = vi
    .fn()
    .mockResolvedValueOnce(publication)
    .mockResolvedValueOnce(stale)
    .mockRejectedValueOnce(new KnowledgePublicationUnavailableError('publisher_status', 404))
    .mockRejectedValueOnce(new KnowledgeAdapterError('builder_unavailable'));
  disposals.push(installHostKnowledgeStore({ id: 'mgmt', reconcile }));
  const session = {};
  const select = () =>
    observeHostKnowledgeSelection(identity, signal, () =>
      prepareHostKnowledge(session, false, signal),
    );
  await expect(select()).resolves.toMatchObject({ sourceCommit: publication.sourceCommit });
  await expect(select()).resolves.toMatchObject({ freshness: { status: 'stale' } });
  await expect(select()).rejects.toBeInstanceOf(KnowledgePublicationUnavailableError);
  await expect(select()).rejects.toBeInstanceOf(KnowledgeAdapterError);
  const hostFailure = Error(`private ${root}`);
  await expect(
    observeHostKnowledgeSelection(identity, signal, () => Promise.reject(hostFailure)),
  ).rejects.toBe(hostFailure);
  recordHostKnowledgeSelectionSkipped('store_not_enrolled', identity);
  const spans = exporter.getFinishedSpans();
  expect(spans.map((span) => span.name)).toEqual(Array(6).fill('local_codex.knowledge_selection'));
  expect(spans.map((span) => span.attributes)).toEqual([
    expect.objectContaining({
      'session.id': 'session',
      'mitzo.command.id': 'command',
      'codex.route': 'openai-api',
      'knowledge.runtime': 'local-mac',
      'knowledge.outcome': 'success',
      'knowledge.reason': 'selected',
      'knowledge.source_commit': publication.sourceCommit.slice(0, 12),
      'knowledge.freshness': 'current',
    }),
    expect.objectContaining({
      'knowledge.outcome': 'success',
      'knowledge.freshness': 'stale',
      'knowledge.stale_reason': 'builder_unavailable',
    }),
    expect.objectContaining({
      'knowledge.outcome': 'unavailable',
      'knowledge.reason': 'publication_unavailable',
      'knowledge.failure_reason': 'publisher_status',
      'knowledge.failure_status': 404,
    }),
    expect.objectContaining({
      'knowledge.outcome': 'unavailable',
      'knowledge.reason': 'publication_unavailable',
      'knowledge.adapter_reason': 'builder_unavailable',
    }),
    expect.objectContaining({
      'knowledge.outcome': 'unavailable',
      'knowledge.reason': 'host_view_unavailable',
      'knowledge.failure_reason': 'unexpected_failure',
    }),
    expect.objectContaining({
      'knowledge.outcome': 'skipped',
      'knowledge.reason': 'store_not_enrolled',
    }),
  ]);
  expect(spans.map((span) => span.status.code)).toEqual([1, 1, 2, 2, 2, 1]);
  expect(JSON.stringify(spans.map((span) => [span.attributes, span.events]))).not.toMatch(
    new RegExp(`secret|private|${root}`),
  );
});

it('records a cancelled selection as cancelled, never as a publication failure', async () => {
  exporter.reset();
  const controller = new AbortController();
  controller.abort();
  const cancelled = new DOMException('aborted', 'AbortError');
  await expect(
    observeHostKnowledgeSelection(
      { sessionId: 'session', route: 'chatgpt-subscription' },
      controller.signal,
      () => Promise.reject(cancelled),
    ),
  ).rejects.toBe(cancelled);
  expect(exporter.getFinishedSpans()[0].attributes).toMatchObject({
    'knowledge.outcome': 'cancelled',
    'knowledge.reason': 'cancelled',
  });
});

it('clears the prior view when preparing a later turn fails', async () => {
  const first = hostKnowledgePublication(root, 'a', 'Accepted');
  const reconcile = vi.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(Error('offline'));
  disposals.push(installHostKnowledgeStore({ id: 'mgmt', reconcile }));
  const session = {};
  await prepareHostKnowledge(session, false, new AbortController().signal);
  await expect(prepareHostKnowledge(session, false, new AbortController().signal)).rejects.toThrow(
    'offline',
  );
  expect(await readHostKnowledge(session)).toBeUndefined();
});

it('shows a retained stale bundle to the agent and in ReadKnowledge, and nothing when current', async () => {
  const publication = hostKnowledgePublication(root, 'a', 'Accepted');
  const now = Date.now();
  const stale = {
    status: 'stale' as const,
    sourceCommit: publication.sourceCommit,
    verifiedAt: now - 2 * 3_600_000,
    failingSince: now - 45 * 60_000,
    reason: 'builder_unavailable',
  };
  const reconcile = vi
    .fn()
    .mockResolvedValueOnce({ ...publication, freshness: stale })
    .mockResolvedValueOnce({
      ...publication,
      freshness: { status: 'current', sourceCommit: publication.sourceCommit, verifiedAt: now },
    });
  disposals.push(installHostKnowledgeStore({ id: 'mgmt', reconcile }));
  const session = {};
  const view = await prepareHostKnowledge(session, false, new AbortController().signal);
  expect(view?.context).toContain('Knowledge freshness: STALE');
  expect(view?.context).toContain('reason: builder_unavailable');
  expect(await readHostKnowledge(session)).toMatchObject({ freshness: stale });
  const current = await prepareHostKnowledge(session, false, new AbortController().signal);
  expect(current?.context).not.toContain('STALE');
});

it('does not deliver a selection after enrollment revocation or cancellation', async () => {
  const publication = hostKnowledgePublication(root, 'a', 'Accepted');
  let deliver!: (value: typeof publication) => void;
  const reconcile = vi.fn(
    () =>
      new Promise<typeof publication>((resolve) => {
        deliver = resolve;
      }),
  );
  const restore = installHostKnowledgeStore({ id: 'mgmt', reconcile });
  disposals.push(restore);
  const session = {};
  const selecting = prepareHostKnowledge(session, false, new AbortController().signal);
  restore();
  deliver(publication);
  await expect(selecting).rejects.toThrow('enrollment changed');
  expect(await readHostKnowledge(session)).toBeUndefined();
  const signal = AbortSignal.abort();
  disposals.push(
    installHostKnowledgeStore({ id: 'mgmt', reconcile: vi.fn().mockResolvedValue(publication) }),
  );
  await expect(prepareHostKnowledge(session, false, signal)).rejects.toThrow();
  expect(await readHostKnowledge(session)).toBeUndefined();
});

it('pins an active turn and refreshes the next one without refetching on tool reads or touching task files', async () => {
  const first = hostKnowledgePublication(root, 'a', 'First accepted memory', '0444');
  const second = hostKnowledgePublication(root, 'b', 'Second accepted memory');
  const reconcile = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  disposals.push(installHostKnowledgeStore({ id: 'mgmt', reconcile }));
  const session = {};
  expect(
    (await prepareHostKnowledge(session, true, new AbortController().signal))?.sourceCommit,
  ).toBe(first.sourceCommit);
  expect(await readHostKnowledge(session, 'memory/Observations/lesson.md')).toMatchObject({
    content: 'First accepted memory',
  });
  expect(reconcile).toHaveBeenCalledOnce();
  await prepareHostKnowledge(session, true, new AbortController().signal);
  expect(await readHostKnowledge(session, 'memory/Observations/lesson.md')).toMatchObject({
    content: 'Second accepted memory',
  });
  expect(reconcile).toHaveBeenCalledTimes(2);
  writeFileSync(join(second.seed, 'memory/Observations/lesson.md'), 'corrupt');
  await expect(readHostKnowledge(session, 'memory/Observations/lesson.md')).rejects.toThrow();
  await expect(readHostKnowledge(session, '../baseline.json')).rejects.toThrow();
});
