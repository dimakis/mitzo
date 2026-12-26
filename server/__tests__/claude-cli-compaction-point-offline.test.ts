import { afterEach, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from '../async-queue.js';
import { readRuntimeCompactionPoint } from '../runtime-compaction-point.js';

// The actual pinned Claude runtime against a local fake API: no model call.
// Agent SDK 0.3.322 -> 0.3.354 (#1690) silently moved Opus 5.5's compaction
// point from 967k to 367k tokens, so seats compacted before they rotated. This
// test makes the next move, and any change to the compaction reports, visible
// in the upgrade PR. If it fails after an SDK upgrade: check that rotation and
// the meters still follow the reported point, then update the numbers here and
// in docs/features/worker-rotation.md. Do not raise the auto-compact window.
const PINNED_POINT = 367_000;
const MODELS = ['claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-6'];

const require = createRequire(import.meta.url);
const sdk =
  require('@anthropic-ai/claude-agent-sdk') as typeof import('@anthropic-ai/claude-agent-sdk');
const executable = join(
  dirname(require.resolve('@anthropic-ai/claude-agent-sdk')),
  '..',
  `claude-agent-sdk-${process.platform}-${process.arch}`,
  'claude',
);
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const user = (content: string): SDKUserMessage => ({
  type: 'user',
  session_id: '',
  parent_tool_use_id: null,
  message: { role: 'user', content },
});

/** `usage[n]`: the input tokens the fake API reports for main request n. */
async function fixture(model: string, usage: number[]) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-cli-compaction-')));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'config'), { mode: 0o700 });
  const requests: string[] = [];
  let main = 0;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      requests.push(request.url ?? '');
      if (!request.url?.includes('messages') || request.url.includes('count_tokens')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"input_tokens":1}');
        return;
      }
      const last = JSON.stringify(
        (JSON.parse(body) as { messages: unknown[] }).messages.at(-1) ?? '',
      );
      const summarizing = !last.includes('Synthetic offline command') && /summary/i.test(last);
      const tokens = summarizing ? 500 : usage[Math.min(main++, usage.length - 1)];
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = (type: string, data: object) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      emit('message_start', {
        message: {
          id: `offline-${requests.length}`,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          // The runtime sums all four; a missing one hides the total from it.
          usage: {
            input_tokens: tokens,
            output_tokens: 1,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      });
      emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      emit('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: '<summary>Offline.</summary>' },
      });
      emit('content_block_stop', { index: 0 });
      emit('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
      emit('message_stop', {});
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const children: ChildProcess[] = [];
  cleanups.push(() => {
    for (const child of children) {
      if (!child.pid) continue;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  });
  // Only this synthetic environment: never the host's provider, login or proxy.
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    CLAUDE_CODE_TMPDIR: home,
    CLAUDE_CONFIG_DIR: join(home, 'config'),
    ANTHROPIC_API_KEY: 'offline-only',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
  };
  const input = new AsyncQueue<SDKUserMessage>();
  const native = sdk.query({
    prompt: input,
    options: {
      cwd: home,
      pathToClaudeCodeExecutable: executable,
      settingSources: [],
      model,
      includePartialMessages: true,
      env,
      spawnClaudeCodeProcess: (options) => {
        const child = spawn(options.command, options.args, {
          cwd: options.cwd,
          env,
          detached: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        children.push(child);
        return child;
      },
    },
  });
  const deadline = setTimeout(() => native.close(), 25_000);
  cleanups.push(() => {
    clearTimeout(deadline);
    input.close();
    native.close();
  });
  return { native, input, requests };
}

it.skipIf(!existsSync(executable))(
  'pins where the runtime compacts each seat model, read mid-turn without a request',
  async () => {
    const points = await Promise.all(
      MODELS.map(async (model) => {
        const f = await fixture(model, [1_000]);
        f.input.push(user('Synthetic offline command'));
        let point: unknown;
        for await (const event of f.native) {
          // The query loop asks at the same moment: a parent message_start.
          if (event.type === 'stream_event' && event.event.type === 'message_start')
            point = await readRuntimeCompactionPoint(f.native, model);
          if (event.type === 'result') break;
        }
        return { model, point, requests: f.requests.length };
      }),
    );
    expect(points).toEqual(
      MODELS.map((model) => ({
        model,
        point: { state: 'reported', tokens: PINNED_POINT },
        // Only the turn itself: the summary control counts tokens locally.
        requests: 1,
      })),
    );
  },
  30_000,
);

it.skipIf(!existsSync(executable))(
  'compacts at the reported point, and reports success before the boundary',
  async () => {
    // Just below the point nothing happens; past it the next request compacts.
    // It starts small on purpose: a process whose first request is already large
    // raises its window, and then reports that raised point instead.
    const f = await fixture('claude-opus-5-6', [
      1_000,
      PINNED_POINT - 1_000,
      PINNED_POINT + 1_000,
      900,
    ]);
    const reports: string[] = [];
    const perTurn: string[][] = [];
    f.input.push(user('Synthetic offline command 1'));
    for await (const event of f.native) {
      if (event.type === 'system' && event.subtype === 'compact_boundary') {
        reports.push('boundary');
        expect(event.compact_metadata.trigger).toBe('auto');
        expect(event.compact_metadata.pre_tokens).toBeGreaterThanOrEqual(PINNED_POINT);
      }
      if (event.type === 'system' && event.subtype === 'status') {
        if (event.status === 'compacting') reports.push('compacting');
        if (event.compact_result) reports.push(event.compact_result);
      }
      if (event.type === 'result') {
        perTurn.push(reports.splice(0));
        if (perTurn.length === 4) break;
        f.input.push(user(`Synthetic offline command ${perTurn.length + 1}`));
      }
    }
    expect(perTurn).toEqual([[], [], [], ['compacting', 'success', 'boundary']]);
  },
  30_000,
);
