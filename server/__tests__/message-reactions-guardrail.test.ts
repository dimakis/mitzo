import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { recordMessageTurn, setMessageTurnSink } from '../message-turn-binding.js';

/**
 * Reactions, tags and whys are operator evidence. They must never reach an
 * agent's prompt or live context (anti-sycophancy). The only readers are the
 * operator routes; the model loop may only write a message's trace binding.
 */
const root = resolve(import.meta.dirname, '../..');
const READERS = new Set([
  'server/app.ts',
  'server/message-reactions-routes.ts',
  'server/message-reactions-context.ts',
]);
const BINDING_WRITERS = new Set(['server/query-loop.ts', 'server/app.ts']);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (['node_modules', '__tests__', 'dist', 'test-utils'].includes(name)) return [];
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx|mts|js|mjs)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}
const files = ['server', 'packages', 'mcp-server', 'frontend/src']
  .flatMap((dir) => sources(join(root, dir)))
  .map((path) => ({ path: relative(root, path), text: readFileSync(path, 'utf8') }));

it('only the operator routes and host wiring import the reactions store', () => {
  const importers = files
    .filter(({ text }) => /from ['"][^'"]*message-reactions-(store|routes)(\.js)?['"]/.test(text))
    .map(({ path }) => path)
    .filter((path) => !['server/message-reactions-store.ts'].includes(path));
  expect(importers.filter((path) => !READERS.has(path))).toEqual([]);
});

it('the model loop imports only the write-only turn binding', () => {
  const writers = files
    .filter(({ text }) => /from ['"][^'"]*message-turn-binding(\.js)?['"]/.test(text))
    .map(({ path }) => path)
    .filter((path) => path !== 'server/message-reactions-store.ts');
  expect(writers.filter((path) => !BINDING_WRITERS.has(path))).toEqual([]);
  const loop = files.find(({ path }) => path === 'server/query-loop.ts')!.text;
  expect(loop).toMatch(/import \{ recordMessageTurn \} from '\.\/message-turn-binding\.js'/);
  const binding = files.find(({ path }) => path === 'server/message-turn-binding.ts')!.text;
  expect(binding).not.toMatch(/message-reactions/);
});

it('no prompt, context or tool source references reaction data', () => {
  // The store, its routes and the operator's typed client are the only owners.
  const owners = new Set([
    ...READERS,
    'server/message-reactions-store.ts',
    'packages/client/src/message-reactions-api.ts',
  ]);
  const offenders = files
    .filter(({ path }) => !owners.has(path))
    .filter(({ path }) => !path.startsWith('frontend/'))
    .filter(({ text }) => /reaction_events|message_views|\/api\/message-reactions/.test(text))
    .map(({ path }) => path);
  expect(offenders).toEqual([]);
});

afterEach(() => setMessageTurnSink(undefined));

it('a failing binding sink never throws into the turn', () => {
  setMessageTurnSink(() => {
    throw new Error('disk full');
  });
  expect(() =>
    recordMessageTurn({
      conversationId: 'c',
      messageId: 'm',
      traceId: 'a'.repeat(32),
      attributes: {},
    }),
  ).not.toThrow();
});

it('drops unknown attributes and invalid trace ids', () => {
  const sink = vi.fn();
  setMessageTurnSink(sink);
  recordMessageTurn({
    conversationId: 'c',
    messageId: 'm',
    traceId: '0'.repeat(32),
    attributes: { 'gen_ai.request.model': 'unknown', 'mitzo.account.id': 'acct' },
  });
  expect(sink).toHaveBeenCalledWith(
    expect.objectContaining({ traceId: null, model: null, accountId: 'acct' }),
  );
});
