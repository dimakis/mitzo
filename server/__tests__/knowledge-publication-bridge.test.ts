import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
const readBoundary = vi.hoisted(() => ({
  before: undefined as undefined | ((path: string) => Promise<void>),
}));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      await readBoundary.before?.(String(args[0]));
      return actual.readFile(...args);
    },
  };
});
import {
  KnowledgePublicationBridge,
  KnowledgePublicationUnavailableError,
  knowledgePublicationFailure,
} from '../knowledge-publication-bridge.js';
import { findSessionRuntimeError } from '../session-runtime-error.js';
import {
  parsePortableSpokePolicy,
  portableSpokePaths,
} from '../../scripts/lib/portable-spoke-policy.mjs';

const roots: string[] = [];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
afterEach(async () => {
  readBoundary.before = undefined;
  vi.restoreAllMocks();
  for (const root of roots) await rm(root, { recursive: true, force: true });
  roots.length = 0;
});
async function setup(
  policy: {
    optionalPaths?: string[];
    excludePaths?: string[];
    excludePathSegments?: string[];
    excludeHiddenPaths?: boolean;
    spokePolicy?: { path: string; requiredPrivateRoots: string[] };
  } = {},
  publishedPath = 'AGENTS.md',
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-publication-')));
  roots.push(root);
  const source = {
    id: 'notes',
    url: 'https://example.com/notes.git',
    ref: 'refs/heads/main',
    paths: publishedPath.includes('/') ? ['memory/'] : ['AGENTS.md'],
    ...policy,
  };
  const revision = 'a'.repeat(40);
  const directory = join(root, 'notes', 'snapshot-' + revision);
  await mkdir(join(directory, 'source'), { recursive: true });
  const content = '# Accepted instructions';
  const context = '{}';
  await mkdir(join(directory, 'source', publishedPath, '..'), { recursive: true });
  await writeFile(join(directory, 'source', publishedPath), content);
  await writeFile(join(directory, 'context.json'), context);
  const manifest = {
    schema: 'contexgin-portable-v1',
    source: 'notes',
    acceptedRef: source.ref,
    sourceIdentity: hash(JSON.stringify(source)),
    revision,
    paths: source.paths,
    ...policy,
    files: [{ path: publishedPath, sha256: hash(content), bytes: Buffer.byteLength(content) }],
    contextSha256: hash(context),
  };
  const raw = JSON.stringify(manifest);
  await writeFile(join(directory, 'manifest.json'), raw);
  const selection = { directory, revision, manifestSha256: hash(raw) };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify({ current: selection }), { status: 200 }));
  const seed = join(root, 'bundle/mgmt');
  await mkdir(seed, { recursive: true });
  await mkdir(join(seed, publishedPath, '..'), { recursive: true });
  await writeFile(join(seed, publishedPath), content);
  await writeFile(
    join(seed, '..', 'baseline.json'),
    JSON.stringify({ files: { [publishedPath]: { sha256: hash(content), mode: '0644' } } }),
  );
  const adapt = vi
    .fn()
    .mockResolvedValue({ seed: join(root, 'bundle/mgmt'), sourceCommit: revision });
  const bridge = new KnowledgePublicationBridge(
    { publisherUrl: 'http://127.0.0.1:8643', publisherRoot: root, source, token: 'host-secret' },
    adapt,
    fetcher,
  );
  return { root, source, directory, selection, adapt, fetcher, bridge };
}

it.each(['matching', 'publisher-digest', 'converter-digest', 'private-export'] as const)(
  'binds accepted policy data to the exact published and converted view (%s)',
  async (variant) => {
    const path = 'knowledge-publication-policy.json';
    const s = await setup({ spokePolicy: { path, requiredPrivateRoots: ['career'] } });
    await addPublished(s, 'new_spoke/context/facts.md');
    await addPublished(s, 'project-ideas/fx-audit/MVP.md');
    const policy = {
      version: 1,
      portableRoots: ['new_spoke'],
      markdownRoots: ['project-ideas'],
      privateRoots: ['career'],
    };
    const content = JSON.stringify(policy);
    const receipt = { path, content, sha256: hash(content) };
    const manifest = JSON.parse(await readFile(join(s.directory, 'manifest.json'), 'utf8'));
    manifest.spokePolicy = receipt;
    manifest.optionalPaths = portableSpokePaths(parsePortableSpokePolicy(policy, ['career']));
    const baselinePath = join(s.root, 'bundle/baseline.json');
    const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
    baseline.spokePolicy = { ...receipt };
    if (variant === 'publisher-digest')
      manifest.spokePolicy = { ...receipt, sha256: '0'.repeat(64) };
    if (variant === 'converter-digest') baseline.spokePolicy.sha256 = '0'.repeat(64);
    if (variant === 'private-export') {
      const changed = JSON.stringify({ ...policy, portableRoots: ['new_spoke', 'career'] });
      manifest.spokePolicy = { path, content: changed, sha256: hash(changed) };
    }
    await writeFile(baselinePath, JSON.stringify(baseline));
    const raw = JSON.stringify(manifest);
    await writeFile(join(s.directory, 'manifest.json'), raw);
    s.selection.manifestSha256 = hash(raw);
    s.fetcher.mockImplementation(async () => Response.json({ current: s.selection }));
    const result = s.bridge.reconcile(new AbortController().signal);
    if (variant === 'matching')
      await expect(result).resolves.toHaveProperty('sourceCommit', s.selection.revision);
    else await expect(result).rejects.toThrow();
    expect(s.adapt).toHaveBeenCalledTimes(
      ['matching', 'converter-digest'].includes(variant) ? 1 : 0,
    );
  },
);
async function addPublished(s: Awaited<ReturnType<typeof setup>>, path: string) {
  const content = '# ' + path;
  await mkdir(join(s.directory, 'source', path, '..'), { recursive: true });
  await writeFile(join(s.directory, 'source', path), content);
  const seed = join(s.root, 'bundle/mgmt');
  await mkdir(join(seed, path, '..'), { recursive: true });
  await writeFile(join(seed, path), content);
  const baseline = JSON.parse(await readFile(join(seed, '..', 'baseline.json'), 'utf8'));
  baseline.files[path] = { sha256: hash(content), mode: '0644' };
  await writeFile(join(seed, '..', 'baseline.json'), JSON.stringify(baseline));
  const manifest = JSON.parse(await readFile(join(s.directory, 'manifest.json'), 'utf8'));
  manifest.files.push({ path, sha256: hash(content), bytes: Buffer.byteLength(content) });
  const raw = JSON.stringify(manifest);
  await writeFile(join(s.directory, 'manifest.json'), raw);
  s.fetcher.mockResolvedValue(
    new Response(JSON.stringify({ current: { ...s.selection, manifestSha256: hash(raw) } })),
  );
}

it('reports a blocked conversion without selecting an old bundle and recovers after runtime repair', async () => {
  const s = await setup();
  s.fetcher.mockImplementation(async () => Response.json({ current: s.selection }));
  const signal = new AbortController().signal;
  const original = await s.bridge.reconcile(signal);
  s.adapt.mockRejectedValueOnce(Error('private-path secret-token dependency mismatch'));
  const failure = await s.bridge.reconcile(signal).catch((error: unknown) => error);
  const diagnostic = findSessionRuntimeError(Error('startup wrapper', { cause: failure }));
  expect(diagnostic?.code).toBe('knowledge_unavailable');
  expect(diagnostic?.publicMessage()).toContain('compatible runtime');
  expect(diagnostic?.publicMessage()).not.toMatch(/private-path|secret-token/);
  expect(s.adapt).toHaveBeenCalledTimes(2);
  expect(await s.bridge.reconcile(signal)).toEqual(original);
  expect(s.adapt).toHaveBeenCalledTimes(3);
});

it('preserves cancellation during conversion instead of suggesting runtime repair', async () => {
  const s = await setup();
  const controller = new AbortController();
  const cancelled = Error('cancelled by owner');
  s.adapt.mockImplementationOnce(async () => {
    controller.abort(cancelled);
    throw Error('adapter failed after abort');
  });
  await expect(s.bridge.reconcile(controller.signal)).rejects.toBe(cancelled);
});

async function gateSourceReads(count: number) {
  const s = await setup({ optionalPaths: ['context/'] });
  for (let index = 1; index < count; index++) await addPublished(s, `context/${index}.md`);
  const pending: { path: string; release(): void; reject(error: Error): void }[] = [];
  let started = 0;
  readBoundary.before = async (path) => {
    if (!path.startsWith(join(s.directory, 'source') + '/')) return;
    started++;
    await new Promise<void>((release, reject) => pending.push({ path, release, reject }));
  };
  return { ...s, pending, started: () => started };
}

it.each(['reconcile', 'prewarm'] as const)(
  'bounds concurrent source reads to eight and verifies seventeen files in three waves for %s',
  async (method) => {
    const s = await gateSourceReads(17);
    const operation = s.bridge[method](new AbortController().signal);
    const outcome = operation.catch(() => undefined);
    try {
      for (const count of [8, 8, 1]) {
        await vi.waitFor(() => expect(s.pending).toHaveLength(count));
        expect(s.adapt).not.toHaveBeenCalled();
        s.pending.splice(0).forEach((read) => read.release());
      }
      await expect(operation).resolves.toHaveProperty('sourceCommit', s.selection.revision);
      expect(s.started()).toBe(17);
      expect(s.adapt).toHaveBeenCalledOnce();
    } finally {
      readBoundary.before = undefined;
      s.pending.splice(0).forEach((read) => read.release());
      await outcome;
    }
  },
);

it('settles the whole read wave and preserves manifest failure order before rejecting', async () => {
  const s = await gateSourceReads(9);
  let settled = false;
  const operation = s.bridge.reconcile(new AbortController().signal);
  const outcome = operation.catch(() => undefined).finally(() => (settled = true));
  try {
    await vi.waitFor(() => expect(s.pending).toHaveLength(8));
    const [first, second, ...remaining] = s.pending.splice(0);
    second.reject(new Error('later manifest read failed'));
    first.reject(new Error('first manifest read failed'));
    remaining.slice(0, -1).forEach((read) => read.release());
    // The last physical read remains in this admission's custody after failure.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    remaining.at(-1)!.release();
    await expect(operation).rejects.toThrow('first manifest read failed');
    expect(s.started()).toBe(8);
    expect(s.adapt).not.toHaveBeenCalled();
  } finally {
    readBoundary.before = undefined;
    s.pending.splice(0).forEach((read) => read.release());
    await outcome;
  }
});

it('settles active source reads after cancellation without starting another wave or adaptation', async () => {
  const s = await gateSourceReads(9);
  const abort = new AbortController();
  let settled = false;
  const operation = s.bridge.reconcile(abort.signal);
  const outcome = operation.catch(() => undefined).finally(() => (settled = true));
  try {
    await vi.waitFor(() => expect(s.pending).toHaveLength(8));
    abort.abort(new Error('admission cancelled'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    s.pending.splice(0).forEach((read) => read.release());
    await expect(operation).rejects.toThrow('admission cancelled');
    expect(s.started()).toBe(8);
    expect(s.adapt).not.toHaveBeenCalled();
  } finally {
    readBoundary.before = undefined;
    s.pending.splice(0).forEach((read) => read.release());
    await outcome;
  }
});

it('rejects a source changed while a full read wave is active before adaptation', async () => {
  const s = await gateSourceReads(9);
  const operation = s.bridge.reconcile(new AbortController().signal);
  const outcome = operation.catch(() => undefined);
  try {
    await vi.waitFor(() => expect(s.pending).toHaveLength(8));
    await writeFile(s.pending.at(-1)!.path, '# changed after manifest verification');
    s.pending.splice(0).forEach((read) => read.release());
    await expect(operation).rejects.toThrow('Publication content changed');
    expect(s.started()).toBe(8);
    expect(s.adapt).not.toHaveBeenCalled();
  } finally {
    readBoundary.before = undefined;
    s.pending.splice(0).forEach((read) => read.release());
    await outcome;
  }
});
it('permits absent optional guidance paths', async () => {
  const s = await setup({
    optionalPaths: ['CLAUDE.md', 'context/', 'spoke/AGENTS.md', 'spoke/context/'],
  });
  await expect(s.bridge.reconcile(new AbortController().signal)).resolves.toHaveProperty(
    'sourceCommit',
    s.selection.revision,
  );
});
it.each(['CLAUDE.md', 'context/future.md', 'spoke/AGENTS.md', 'spoke/context/future.md'])(
  'admits matching optional Markdown %s',
  async (path) => {
    const s = await setup({
      optionalPaths: ['CLAUDE.md', 'context/', 'spoke/AGENTS.md', 'spoke/context/'],
    });
    await addPublished(s, path);
    await expect(s.bridge.reconcile(new AbortController().signal)).resolves.toHaveProperty(
      'sourceCommit',
      s.selection.revision,
    );
  },
);
it.each(['context/scripts/private.md', 'context/category/node_modules/private.md'])(
  'applies exclusion policy to optional path %s',
  async (path) => {
    const s = await setup({
      optionalPaths: ['context/'],
      excludePaths: ['context/scripts/'],
      excludePathSegments: ['node_modules'],
    });
    await addPublished(s, path);
    await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toThrow(
      'Publication files differ from configured source paths',
    );
    expect(s.adapt).not.toHaveBeenCalled();
  },
);
it('uses authenticated canonical reconciliation and passes only a verified exact revision to the adapter', async () => {
  const s = await setup();
  const result = await s.bridge.reconcile(new AbortController().signal);
  expect(result.sourceCommit).toBe(s.selection.revision);
  expect(result).toHaveProperty(
    'baselineSha256',
    hash(await readFile(join(result.seed, '..', 'baseline.json'), 'utf8')),
  );
  expect(s.fetcher.mock.calls[0][0]).toBe('http://127.0.0.1:8643/api/publications/notes/reconcile');
  expect(s.fetcher.mock.calls[0][1]).toMatchObject({
    method: 'POST',
    redirect: 'error',
    headers: { authorization: 'Bearer host-secret' },
  });
  expect(s.adapt.mock.calls[0][0]).toEqual(s.selection);
});
it('accepts the publisher optional exclusion policy for a complete matching adapter view', async () => {
  const s = await setup(
    { excludePaths: ['memory/scripts/', 'memory/manifest/', 'absent/'], excludeHiddenPaths: true },
    'memory/accepted.md',
  );
  await expect(s.bridge.reconcile(new AbortController().signal)).resolves.toHaveProperty(
    'sourceCommit',
    s.selection.revision,
  );
});
it.each([
  'memory/scripts/leak.md',
  'memory/manifest/leak.md',
  'memory/private.md',
  'memory/.hidden.md',
  'memory/.private/leak.md',
])('rejects excluded publisher path %s before adapting', async (path) => {
  const s = await setup(
    {
      excludePaths: ['memory/scripts/', 'memory/manifest/', 'memory/private.md'],
      excludeHiddenPaths: true,
    },
    path,
  );
  await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toThrow(
    'Publication files differ from configured source paths',
  );
  expect(s.adapt).not.toHaveBeenCalled();
});
it.each(['optionalPaths', 'excludePaths', 'excludePathSegments', 'excludeHiddenPaths'])(
  'rejects a changed manifest %s even when its files still match',
  async (field) => {
    const s = await setup({
      optionalPaths: ['missing.md'],
      excludePaths: ['absent/'],
      excludePathSegments: ['node_modules'],
      excludeHiddenPaths: true,
    });
    const manifest = JSON.parse(await readFile(join(s.directory, 'manifest.json'), 'utf8'));
    manifest[field] = field === 'excludeHiddenPaths' ? false : [];
    const raw = JSON.stringify(manifest);
    await writeFile(join(s.directory, 'manifest.json'), raw);
    s.fetcher.mockResolvedValue(
      new Response(JSON.stringify({ current: { ...s.selection, manifestSha256: hash(raw) } })),
    );
    await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toThrow(
      'Publication provenance differs from configured source',
    );
    expect(s.adapt).not.toHaveBeenCalled();
  },
);
it('blocks admission on publisher failure without using an older publication', async () => {
  const s = await setup();
  s.fetcher.mockResolvedValue(new Response('unavailable', { status: 503 }));
  await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toThrow(
    'Fresh knowledge publication unavailable',
  );
  expect(s.adapt).not.toHaveBeenCalled();
});
it('stops reading and cancels an oversized publication response', async () => {
  const s = await setup();
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024 + 1));
    },
    cancel,
  });
  const response = new Response(body);
  const text = vi.spyOn(response, 'text');
  s.fetcher.mockResolvedValue(response);
  await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toThrow(
    'Publication response too large',
  );
  expect(text).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
  expect(s.adapt).not.toHaveBeenCalled();
});
it.each(['content', 'manifest', 'extra', 'symlink', 'foreign'])(
  'rejects %s tampering before adapter invocation',
  async (kind) => {
    const s = await setup();
    if (kind === 'content') await writeFile(join(s.directory, 'source/AGENTS.md'), 'corrupt');
    if (kind === 'manifest') await writeFile(join(s.directory, 'manifest.json'), '{}');
    if (kind === 'extra') await writeFile(join(s.directory, 'source/extra.md'), 'unaccepted');
    if (kind === 'symlink') {
      await rm(join(s.directory, 'source/AGENTS.md'));
      await symlink(join(s.directory, 'context.json'), join(s.directory, 'source/AGENTS.md'));
    }
    if (kind === 'foreign')
      s.fetcher.mockResolvedValue(
        new Response(JSON.stringify({ current: { ...s.selection, directory: s.root } })),
      );
    await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toThrow();
    expect(s.adapt).not.toHaveBeenCalled();
  },
);
it('rejects a bundle from another revision', async () => {
  const s = await setup();
  s.adapt.mockResolvedValue({ seed: '/private/bundle/mgmt', sourceCommit: 'b'.repeat(40) });
  await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toThrow(
    'Bundle revision differs',
  );
});

it('blocks adapter Markdown outside the publisher path policy', async () => {
  const s = await setup();
  const seed = join(s.root, 'bundle/mgmt');
  await writeFile(join(seed, 'private.md'), 'unselected private information');
  await writeFile(
    join(seed, '..', 'baseline.json'),
    JSON.stringify({
      files: { 'private.md': { sha256: hash('unselected private information'), mode: '0644' } },
    }),
  );
  await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toThrow(
    'Bundle Markdown differs from published source policy',
  );
});
it('blocks an adapter bundle that omits published Markdown', async () => {
  const s = await setup();
  const seed = join(s.root, 'bundle/mgmt');
  await rm(join(seed, 'AGENTS.md'));
  await writeFile(join(seed, '..', 'baseline.json'), JSON.stringify({ files: {} }));
  await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toThrow(
    'Bundle Markdown differs from published source policy',
  );
});

it('rejects manifest files outside its configured source paths even with valid hashes', async () => {
  const s = await setup();
  const content = 'unselected private information';
  await writeFile(join(s.directory, 'source/private.md'), content);
  const context = '{}';
  const raw = JSON.stringify({
    schema: 'contexgin-portable-v1',
    source: s.source.id,
    acceptedRef: s.source.ref,
    sourceIdentity: hash(JSON.stringify(s.source)),
    revision: s.selection.revision,
    paths: s.source.paths,
    files: [{ path: 'private.md', sha256: hash(content), bytes: Buffer.byteLength(content) }],
    contextSha256: hash(context),
  });
  await rm(join(s.directory, 'source/AGENTS.md'));
  await writeFile(join(s.directory, 'manifest.json'), raw);
  s.fetcher.mockResolvedValue(
    new Response(JSON.stringify({ current: { ...s.selection, manifestSha256: hash(raw) } })),
  );
  await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toThrow(
    'Publication files differ from configured source paths',
  );
  expect(s.adapt).not.toHaveBeenCalled();
});

it('bounds publication transport diagnostics and never adopts stale knowledge', async () => {
  const s = await setup();
  for (const failure of [
    new Response('Bearer secret https://private.example', { status: 503 }),
    new Error('Bearer secret https://private.example'),
  ]) {
    if (failure instanceof Response) s.fetcher.mockResolvedValueOnce(failure);
    else s.fetcher.mockRejectedValueOnce(failure);
    await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toBeInstanceOf(
      KnowledgePublicationUnavailableError,
    );
    await expect(s.adapt).not.toHaveBeenCalled();
  }
});

it('bounds a failed publication body stream and preserves caller cancellation', async () => {
  const s = await setup();
  for (const abort of [false, true]) {
    const signal = new AbortController();
    const reason = new Error('caller stopped admission');
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (abort) signal.abort(reason);
        controller.error(new Error('transport failure with Bearer secret'));
      },
    });
    s.fetcher.mockResolvedValueOnce(new Response(body));
    const result = s.bridge.reconcile(signal.signal);
    if (abort) await expect(result).rejects.toBe(reason);
    else await expect(result).rejects.toBeInstanceOf(KnowledgePublicationUnavailableError);
    expect(s.adapt).not.toHaveBeenCalled();
  }
});

it('prewarms the published snapshot without replacing command-time freshness reconciliation', async () => {
  const s = await setup();
  await s.bridge.prewarm(new AbortController().signal);
  expect(s.fetcher).toHaveBeenCalledWith(
    'http://127.0.0.1:8643/api/publications/notes',
    expect.objectContaining({ method: 'GET' }),
  );
  expect(s.adapt).toHaveBeenCalledOnce();
  s.fetcher.mockResolvedValue(new Response('{}', { status: 503 }));
  await expect(s.bridge.reconcile(new AbortController().signal)).rejects.toThrow(
    'Fresh knowledge publication unavailable',
  );
  expect(s.fetcher).toHaveBeenLastCalledWith(
    'http://127.0.0.1:8643/api/publications/notes/reconcile',
    expect.objectContaining({ method: 'POST' }),
  );
  expect(s.adapt).toHaveBeenCalledOnce();
});

it('skips warmup re-verification of an unchanged snapshot but never a command selection', async () => {
  const s = await setup({ optionalPaths: ['context/'] });
  s.fetcher.mockImplementation(async () => Response.json({ current: s.selection }));
  const signal = new AbortController().signal;
  const first = await s.bridge.prewarm(signal);
  expect(s.adapt).toHaveBeenCalledOnce();
  // Tamper with the published source: an unchanged snapshot is not re-hashed by
  // warmup (it grants nothing), so the next warmup does no verification work...
  await writeFile(join(s.directory, 'context.json'), '{"tampered":true}');
  await expect(s.bridge.prewarm(signal)).resolves.toEqual(first);
  expect(s.adapt).toHaveBeenCalledOnce();
  // ...while every command selection verifies the publication completely.
  await expect(s.bridge.reconcile(signal)).rejects.toThrow('Publication context changed');
  // A changed snapshot is verified and converted by warmup again: a tampered
  // one is rejected for its content, a valid one is converted.
  await addPublished(s, 'context/2.md');
  await expect(s.bridge.prewarm(signal)).rejects.toThrow('Publication context changed');
  expect(s.adapt).toHaveBeenCalledOnce();
  await writeFile(join(s.directory, 'context.json'), '{}');
  const changed = JSON.parse(await readFile(join(s.directory, 'manifest.json'), 'utf8'));
  s.fetcher.mockImplementation(async () =>
    Response.json({
      current: { ...s.selection, manifestSha256: hash(JSON.stringify(changed)) },
    }),
  );
  await expect(s.bridge.prewarm(signal)).resolves.toHaveProperty(
    'sourceCommit',
    s.selection.revision,
  );
  expect(s.adapt).toHaveBeenCalledTimes(2);
});

it('classifies every publication failure stage with a bounded, credential-free code', async () => {
  const s = await setup();
  const signal = new AbortController().signal;
  const failure = (run: () => Promise<unknown>) =>
    run().then(
      () => Error('expected failure'),
      (error: unknown) => knowledgePublicationFailure(error),
    );
  s.fetcher.mockResolvedValueOnce(new Response('Bearer secret', { status: 404 }));
  expect(await failure(() => s.bridge.prewarm(signal))).toEqual({
    reason: 'publisher_status',
    status: 404,
  });
  s.fetcher.mockRejectedValueOnce(Error('connect ECONNREFUSED 127.0.0.1:8643 Bearer secret'));
  expect(await failure(() => s.bridge.reconcile(signal))).toEqual({
    reason: 'publisher_unreachable',
  });
  // The system code of the original cause survives; its message and address do not.
  const refused = Object.assign(Error('connect ECONNREFUSED 127.0.0.1:8643'), {
    code: 'ECONNREFUSED',
  });
  s.fetcher.mockRejectedValueOnce(TypeError('fetch failed', { cause: refused }));
  expect(await failure(() => s.bridge.reconcile(signal))).toEqual({
    reason: 'publisher_unreachable',
    errorCode: 'ECONNREFUSED',
  });
  s.fetcher.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
  expect(await failure(() => s.bridge.reconcile(signal))).toEqual({
    reason: 'publisher_unreachable',
    errorCode: 'TIMEOUT',
  });
  s.fetcher.mockRejectedValueOnce(Object.assign(Error('x'), { code: 'Bearer secret value' }));
  expect(await failure(() => s.bridge.reconcile(signal))).toEqual({
    reason: 'publisher_unreachable',
  });
  s.fetcher.mockResolvedValueOnce(
    new Response(new ReadableStream({ pull: (controller) => controller.error(Error('reset')) })),
  );
  expect(await failure(() => s.bridge.reconcile(signal))).toEqual({
    reason: 'publisher_stream_failed',
  });
  for (const body of [JSON.stringify({ current: { revision: 'x' } }), 'null', 'not json']) {
    s.fetcher.mockResolvedValueOnce(new Response(body));
    expect(await failure(() => s.bridge.reconcile(signal))).toEqual({
      reason: 'publisher_response_invalid',
    });
  }
  s.fetcher.mockResolvedValueOnce(new Response(new Uint8Array(1024 * 1024 + 1)));
  expect(await failure(() => s.bridge.reconcile(signal))).toEqual({
    reason: 'publisher_response_invalid',
  });
  s.fetcher.mockImplementation(async () => Response.json({ current: s.selection }));
  s.adapt.mockRejectedValueOnce(Error('private-path secret-token'));
  expect(await failure(() => s.bridge.reconcile(signal))).toEqual({ reason: 'adapter_failed' });
  // A bundle whose baseline is missing or mismatched is the adapter's failure,
  // not an unavailable publication file.
  s.adapt.mockResolvedValueOnce({
    seed: join(s.root, 'missing/mgmt'),
    sourceCommit: s.selection.revision,
  });
  expect(await failure(() => s.bridge.reconcile(signal))).toEqual({
    reason: 'adapter_failed',
    errorCode: 'ENOENT',
  });
  s.adapt.mockResolvedValueOnce({ seed: '/private/bundle/mgmt', sourceCommit: 'b'.repeat(40) });
  expect(await failure(() => s.bridge.reconcile(signal))).toEqual({ reason: 'adapter_failed' });
  await writeFile(join(s.directory, 'source/AGENTS.md'), 'tampered');
  expect(await failure(() => s.bridge.reconcile(signal))).toEqual({
    reason: 'publication_rejected',
  });
  await rm(join(s.directory, 'manifest.json'));
  expect(await failure(() => s.bridge.reconcile(signal))).toEqual({
    reason: 'publication_file_unavailable',
    errorCode: 'ENOENT',
  });
  // Errors the bridge did not raise at a known stage are not called rejections.
  expect(knowledgePublicationFailure(TypeError('bug'))).toEqual({ reason: 'unexpected_failure' });
  expect(knowledgePublicationFailure('not an error')).toEqual({ reason: 'unexpected_failure' });
});
