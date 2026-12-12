import './fixtures/offline-user-home.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createClaudeStartupContext } from '../claude-startup-context.js';
import { KnowledgeRefreshPendingError } from '../knowledge-last-known-good.js';
import { installHostKnowledgeStore, readHostKnowledge } from '../published-host-knowledge.js';
import { hostKnowledgePublication } from './fixtures/host-knowledge-publication.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({
  createLogger: () => ({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));
const project = vi.hoisted(() => ({ hang: false }));
vi.mock('../agent-context-compiler.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../agent-context-compiler.js')>();
  return {
    ...original,
    compileProjectInstructions: (cwd: string, signal: AbortSignal) =>
      project.hang ? new Promise(() => {}) : original.compileProjectInstructions(cwd, signal),
  };
});

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  project.hang = false;
  warn.mockReset();
});
const SHORT_BUDGETS = { knowledgeFreshnessMs: 20, knowledgeGraceMs: 20, projectMs: 2_000 };
const SLOW_PROJECT_BUDGETS = { knowledgeFreshnessMs: 2_000, knowledgeGraceMs: 200, projectMs: 30 };
async function fixture(file = 'AGENTS.md', budgets?: typeof SHORT_BUDGETS) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-startup-context-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  if (file) await writeFile(join(root, file), '# Task instructions\nKeep the selected branch.');
  const session = {};
  const controller = new AbortController();
  let current = true;
  const assertCurrent = async () => {
    if (!current) throw Error('account revoked');
  };
  const context = createClaudeStartupContext({
    session,
    cwd: root,
    preserveProfile: false,
    assertCurrent,
    ...(budgets ? { budgets } : {}),
  });
  return {
    root,
    session,
    controller,
    context,
    revoke: () => {
      current = false;
    },
  };
}
it.each(['AGENTS.md', 'CLAUDE.md', ''])(
  'prepares admitted project instructions (%s) and accepted shared memory',
  async (file) => {
    const f = await fixture(file);
    const publication = hostKnowledgePublication(f.root, 'a', 'Accepted shared observation');
    cleanups.push(installHostKnowledgeStore({ id: 'mgmt', reconcile: async () => publication }));
    await f.context.prepare(f.controller.signal);
    expect(f.context.text()).toContain('Published MGMT knowledge');
    expect(f.context.text()).toContain('ReadKnowledge');
    expect(f.context.text().includes('Keep the selected branch.')).toBe(!!file);
    expect(f.context.receipt()).toMatchObject({ sourceCommit: publication.sourceCommit });
    expect(await readHostKnowledge(f.session, 'memory/Observations/lesson.md')).toMatchObject({
      content: 'Accepted shared observation',
    });
    f.context.assertCurrent();
  },
);
const TASK_RULES = '# Task instructions\nKeep the selected branch.';
const occurrences = (text: string, part: string) => text.split(part).length - 1;
// Prompt snapshot per workspace: the checkout's instructions reach the agent
// exactly once, and the published copy wins when both are the same document.
it.each([
  { workspace: 'MGMT checkout matching its publication', published: TASK_RULES, project: 0 },
  { workspace: 'other repository', published: '# MGMT rules\nUse Telos.', project: 1 },
  { workspace: 'publication without AGENTS.md', published: undefined, project: 1 },
  { workspace: 'no verified publication', published: null, project: 1 },
])('delivers AGENTS.md once per turn: $workspace', async ({ published, project }) => {
  const f = await fixture();
  if (published !== null) {
    const publication = hostKnowledgePublication(f.root, 'a', 'Accepted', '0644', published);
    cleanups.push(installHostKnowledgeStore({ id: 'mgmt', reconcile: async () => publication }));
  }
  await f.context.prepare(f.controller.signal);
  const text = f.context.text();
  expect(occurrences(text, TASK_RULES)).toBe(1);
  expect(occurrences(text, '# Project instructions')).toBe(project);
  if (published) expect(occurrences(text, published)).toBe(1);
  expect(occurrences(text, '# Published MGMT knowledge')).toBe(published === null ? 0 : 1);
  // Receipts still hash the exact published context the agent received.
  if (published !== null) f.context.assertCurrent();
});
it('does not invent a publication for an unknown enrollment', async () => {
  const f = await fixture();
  await f.context.prepare(f.controller.signal);
  expect(f.context.text()).toContain('Keep the selected branch.');
  expect(f.context.text()).not.toContain('Published MGMT knowledge');
  expect(f.context.receipt()).toBeUndefined();
  expect(await readHostKnowledge(f.session)).toBeUndefined();
});
it.each(['account', 'publication', 'cancel'] as const)(
  'withholds preparation after %s changes during reconciliation',
  async (change) => {
    const f = await fixture();
    const publication = hostKnowledgePublication(f.root, 'a', 'PRIVATE_UNDELIVERED');
    const restore = installHostKnowledgeStore({
      id: 'mgmt',
      reconcile: async () => {
        if (change === 'account') f.revoke();
        if (change === 'publication') restore();
        if (change === 'cancel') f.controller.abort();
        return publication;
      },
    });
    cleanups.push(restore);
    await expect(f.context.prepare(f.controller.signal)).rejects.toThrow();
    expect(f.context.text()).toBe('');
    expect(() => f.context.assertCurrent()).toThrow();
  },
);
it('pins a publication until replacement, refuses revocation, and clears stale context on refresh failure', async () => {
  const f = await fixture();
  const first = hostKnowledgePublication(f.root, 'a', 'First accepted');
  const second = hostKnowledgePublication(f.root, 'b', 'Second accepted');
  const reconcile = vi
    .fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second)
    .mockRejectedValueOnce(Error('publication unavailable'));
  const restore = installHostKnowledgeStore({ id: 'mgmt', reconcile });
  cleanups.push(restore);
  await f.context.prepare(f.controller.signal);
  expect(f.context.receipt()?.sourceCommit).toBe(first.sourceCommit);
  await f.context.prepare(f.controller.signal);
  expect(f.context.receipt()?.sourceCommit).toBe(second.sourceCommit);
  await expect(f.context.prepare(f.controller.signal)).rejects.toThrow('publication unavailable');
  expect(f.context.text()).toBe('');
  expect(await readHostKnowledge(f.session)).toBeUndefined();
  await expect(f.context.prepare(f.controller.signal)).rejects.toThrow();
  restore();
});
it('refuses a retained context after publication enrollment is revoked', async () => {
  const f = await fixture();
  const publication = hostKnowledgePublication(f.root, 'a', 'Accepted');
  const restore = installHostKnowledgeStore({ id: 'mgmt', reconcile: async () => publication });
  cleanups.push(restore);
  await f.context.prepare(f.controller.signal);
  restore();
  expect(() => f.context.assertCurrent()).toThrow(/selection|acknowledgement/);
});
it.each(['private', 'symlink'] as const)('refuses %s project instruction roots', async (kind) => {
  const f = await fixture();
  if (kind === 'private') vi.stubEnv('MITZO_CODEX_PRIVATE_DIR', f.root);
  else {
    await rm(join(f.root, 'AGENTS.md'));
    await writeFile(join(f.root, 'secret'), 'PRIVATE_INSTRUCTION');
    await symlink(join(f.root, 'secret'), join(f.root, 'AGENTS.md'));
  }
  await expect(f.context.prepare(f.controller.signal)).rejects.toThrow(/not allowed|symlink/);
  expect(f.context.text()).toBe('');
});

describe('degrades a slow stage instead of failing the message', () => {
  const degradedLog = () =>
    warn.mock.calls.find(
      ([message]) => message === 'Claude command started with reduced startup context',
    )?.[1];

  it('starts without published knowledge when its stage exceeds the budget', async () => {
    const f = await fixture('AGENTS.md', SHORT_BUDGETS);
    let finish: (value: unknown) => void = () => {};
    const publication = hostKnowledgePublication(f.root, 'a', 'LATE_UNANNOUNCED_KNOWLEDGE');
    cleanups.push(
      installHostKnowledgeStore({
        id: 'mgmt',
        reconcile: () => new Promise((resolve) => (finish = resolve)) as never,
      }),
    );
    await f.context.prepare(f.controller.signal);
    expect(f.context.degradation()).toEqual({
      knowledge: { state: 'omitted', reason: 'timeout' },
    });
    expect(f.context.text()).toContain('Keep the selected branch.');
    expect(f.context.text()).toMatch(/Published MGMT knowledge\nUnavailable for this turn/);
    expect(f.context.receipt()).toBeUndefined();
    expect(degradedLog()).toMatchObject({
      code: 'startup_context_degraded',
      knowledge: 'omitted',
      knowledgeReason: 'timeout',
    });
    // A late selection cannot attach knowledge this command did not announce.
    finish(publication);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await readHostKnowledge(f.session)).toBeUndefined();
  });

  it('starts without published knowledge while the first refresh is still converting', async () => {
    const f = await fixture('AGENTS.md', SHORT_BUDGETS);
    cleanups.push(
      installHostKnowledgeStore({
        id: 'mgmt',
        reconcile: async () => {
          throw new KnowledgeRefreshPendingError(20);
        },
      }),
    );
    await f.context.prepare(f.controller.signal);
    expect(f.context.degradation()).toEqual({
      knowledge: { state: 'omitted', reason: 'refresh_in_progress' },
    });
    expect(f.context.text()).toContain('reason: refresh_in_progress');
  });

  it('marks a retained revision as stale, visibly and with its served revision', async () => {
    const f = await fixture('AGENTS.md', SHORT_BUDGETS);
    const publication = hostKnowledgePublication(f.root, 'a', 'Accepted');
    const verifiedAt = Date.now() - 5 * 60_000;
    cleanups.push(
      installHostKnowledgeStore({
        id: 'mgmt',
        reconcile: async () => ({
          ...publication,
          freshness: {
            status: 'stale',
            sourceCommit: publication.sourceCommit,
            verifiedAt,
            failingSince: Date.now(),
            reason: 'refresh_in_progress',
          },
        }),
      }),
    );
    await f.context.prepare(f.controller.signal);
    expect(f.context.degradation()).toEqual({
      knowledge: {
        state: 'stale',
        reason: 'refresh_in_progress',
        sourceCommit: publication.sourceCommit,
        verifiedAt,
      },
    });
    expect(f.context.text()).toContain('Knowledge freshness: STALE');
    expect(f.context.receipt()?.sourceCommit).toBe(publication.sourceCommit);
    expect(degradedLog()).toMatchObject({
      servedRevision: publication.sourceCommit.slice(0, 12),
      staleAgeMs: expect.any(Number),
    });
  });

  it('starts without project instructions when their compile exceeds the budget', async () => {
    const f = await fixture('AGENTS.md', SLOW_PROJECT_BUDGETS);
    const publication = hostKnowledgePublication(f.root, 'a', 'Accepted');
    cleanups.push(installHostKnowledgeStore({ id: 'mgmt', reconcile: async () => publication }));
    project.hang = true;
    await f.context.prepare(f.controller.signal);
    expect(f.context.degradation()).toEqual({ project: { state: 'omitted', reason: 'timeout' } });
    expect(f.context.text()).not.toContain('Keep the selected branch.');
    expect(f.context.text()).toMatch(/Project instructions\nNot loaded for this turn/);
    expect(f.context.text()).toContain('Published MGMT knowledge');
    expect(degradedLog()).toMatchObject({ project: 'omitted', projectReason: 'timeout' });
  });

  it('runs both stages in parallel within their own budgets', async () => {
    const f = await fixture('AGENTS.md', {
      knowledgeFreshnessMs: 150,
      knowledgeGraceMs: 50,
      projectMs: 150,
    });
    cleanups.push(
      installHostKnowledgeStore({ id: 'mgmt', reconcile: () => new Promise(() => {}) as never }),
    );
    project.hang = true;
    const started = performance.now();
    await f.context.prepare(f.controller.signal);
    // Sequential stages would need at least 350 ms.
    expect(performance.now() - started).toBeLessThan(330);
    expect(f.context.degradation()).toMatchObject({
      knowledge: { state: 'omitted' },
      project: { state: 'omitted' },
    });
  });

  it('still refuses when the user stops the command or authority is lost', async () => {
    const f = await fixture('AGENTS.md', SHORT_BUDGETS);
    cleanups.push(
      installHostKnowledgeStore({ id: 'mgmt', reconcile: () => new Promise(() => {}) as never }),
    );
    const stopping = f.context.prepare(f.controller.signal);
    f.controller.abort();
    await expect(stopping).rejects.toThrow();
    const g = await fixture('AGENTS.md', SHORT_BUDGETS);
    g.revoke();
    await expect(g.context.prepare(g.controller.signal)).rejects.toThrow('account revoked');
    expect(g.context.text()).toBe('');
  });

  it('reports no degradation for a fully prepared command', async () => {
    const f = await fixture('AGENTS.md', SHORT_BUDGETS);
    const publication = hostKnowledgePublication(f.root, 'a', 'Accepted');
    cleanups.push(installHostKnowledgeStore({ id: 'mgmt', reconcile: async () => publication }));
    await f.context.prepare(f.controller.signal);
    expect(f.context.degradation()).toEqual({});
    expect(degradedLog()).toBeUndefined();
  });
});
