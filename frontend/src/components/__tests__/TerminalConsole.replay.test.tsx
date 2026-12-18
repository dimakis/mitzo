// @vitest-environment jsdom
import { it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
// The real xterm parser answers queries; only DOM rendering is skipped in jsdom.
vi.mock('@xterm/xterm', async (importOriginal) => {
  const { Terminal: XtermTerminal } = await importOriginal<typeof import('@xterm/xterm')>();
  return {
    Terminal: class extends XtermTerminal {
      open() {}
      loadAddon() {}
    },
  };
});
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock('../../lib/api-fetch', () => ({ apiFetch: vi.fn(), AUTH_LOST_EVENT: 'test-auth-lost' }));
import { apiFetch } from '../../lib/api-fetch';
import { TerminalConsole, type TerminalStatus } from '../TerminalConsole';
import { isTerminalReport } from '../../lib/terminal-reports';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const event = (value: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`);
const inputs = () =>
  vi
    .mocked(apiFetch)
    .mock.calls.filter(([path]) => String(path).endsWith('/input'))
    .map(([, init]) => JSON.parse(String(init!.body)).data as string);

it('replays retained Device Attributes queries without answering them into the PTY', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    String(path).endsWith('/events')
      ? new Response(
          new ReadableStream({
            start(controller) {
              stream = controller;
              controller.enqueue(
                event({ type: 'snapshot', data: 'login\r\n\x1b[c\x1b[>c$ ', seq: 1 }),
              );
            },
          }),
        )
      : new Response('{}'),
  );
  const statuses: TerminalStatus[] = [];
  render(
    <TerminalConsole
      terminalId="owned"
      onStatus={(status) => statuses.push(status)}
      onError={vi.fn()}
    />,
  );
  await waitFor(() => expect(statuses).toContain('connected'));
  // Let xterm finish parsing the snapshot and emit any replies.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(inputs()).toEqual([]);

  // A program querying the live terminal still receives its answer.
  stream.enqueue(event({ type: 'output', data: '\x1b[c', seq: 2 }));
  await waitFor(() => expect(inputs()).toHaveLength(1));
  expect(inputs()[0].startsWith('\x1b[?')).toBe(true);
  expect(isTerminalReport(inputs()[0])).toBe(true);
});

it('recognises emulator replies but never typed input', () => {
  for (const reply of [
    '\x1b[?1;2c',
    '\x1b[>0;276;0c',
    '\x1b[?1;2c\x1b[>0;276;0c',
    '\x1b[0n',
    '\x1b[24;80R',
    '\x1b[?2004;2$y',
    '\x1b[8;24;80t',
    '\x1b]11;rgb:0000/0000/0000\x07',
    '\x1b]10;rgb:ffff/ffff/ffff\x1b\\',
    '\x1bP1$r0m\x1b\\',
  ])
    expect(isTerminalReport(reply), JSON.stringify(reply)).toBe(true);
  for (const typed of ['', 'a', 'ls\r', '\x1b', '\x1b[A', '\x1bOB', '\x1b[3~', '\x1b[Z', 'x\x1b[c'])
    expect(isTerminalReport(typed), JSON.stringify(typed)).toBe(false);
});
