import { describe, expect, it, vi } from 'vitest';
import * as pty from 'node-pty';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { TmuxTerminalBackend } from '../terminal-backend.js';
import type { TerminalRecord } from '../terminal-service.js';
import { ctrlSequence, terminalKeySequence, type TerminalKey } from '@mitzo/protocol';

const MENU = resolve(__dirname, '../../tests/fixtures/terminal-arrow-menu.mjs');
const hex = (value: string) => Buffer.from(value).toString('hex');
/** The emulator's DECCKM state, as xterm.js derives it from the program's own output. */
const applicationCursor = (output: string) =>
  output.lastIndexOf('\u001b[?1h') > output.lastIndexOf('\u001b[?1l');

function canSpawnPty() {
  try {
    pty.spawn(process.execPath, ['-e', ''], {}).kill();
    return true;
  } catch {
    // Some sandboxes deny pseudo-terminal allocation; CI and operator hosts allow it.
    return false;
  }
}
/** Real process start-up (node, tmux and a shell) on a shared CI runner. */
const TEST_TIMEOUT = 30_000;
const ptyAvailable = canSpawnPty();
const tmuxAvailable = ptyAvailable && spawnSync('tmux', ['-V']).status === 0;

describe('key bar sequences reach a real arrow-key menu through a PTY', () => {
  it.skipIf(!ptyAvailable)(
    'moves the selection with application cursor keys and selects with Enter',
    async () => {
      let output = '';
      const menu = pty.spawn(process.execPath, [MENU], {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        env: { PATH: process.env.PATH ?? '', TERM: 'xterm-256color' },
      });
      menu.onData((data) => (output += data));
      try {
        await vi.waitFor(() => expect(output).toContain('MENU_READY'), { timeout: 8000 });
        expect(applicationCursor(output)).toBe(true);
        // Only output after this key press counts: earlier rows repeat the same states,
        // and the menu restores the cursor mode after its final line.
        const press = async (key: TerminalKey, expected: string) => {
          const sequence = terminalKeySequence(key, {
            applicationCursor: applicationCursor(output),
          });
          const before = output.length;
          menu.write(sequence);
          await vi.waitFor(
            () => {
              const after = output.slice(before);
              expect(after).toContain(`RAW:${hex(sequence)}`);
              // The TTY's output processing may turn the menu's CR LF into CR CR LF.
              expect(after).toMatch(new RegExp(`(^|\\n)${expected}\\r*\\n`));
            },
            { timeout: 8000 },
          );
        };
        await press('down', 'CURSOR:beta');
        // SS3 cursor keys, exactly as xterm sends them in application cursor mode.
        expect(output).toContain(`RAW:${hex('\u001bOB')}`);
        await press('down', 'CURSOR:gamma');
        await press('up', 'CURSOR:beta');
        await press('down', 'CURSOR:gamma');
        await press('enter', 'SELECTED:gamma');
        expect(output).not.toContain(`RAW:${hex('\u001b[B')}`);
      } finally {
        menu.kill();
      }
    },
    TEST_TIMEOUT,
  );

  it.skipIf(!ptyAvailable)(
    'interrupts the menu with the key bar Ctrl-C byte',
    async () => {
      let output = '';
      let exitCode: number | undefined;
      const menu = pty.spawn(process.execPath, [MENU], {
        name: 'xterm-256color',
        env: { PATH: process.env.PATH ?? '', TERM: 'xterm-256color' },
      });
      menu.onData((data) => (output += data));
      menu.onExit(({ exitCode: code }) => (exitCode = code));
      await vi.waitFor(() => expect(output).toContain('MENU_READY'), { timeout: 8000 });
      menu.write(ctrlSequence('c')!);
      await vi.waitFor(() => expect(output).toContain('CANCELLED'), { timeout: 8000 });
      await vi.waitFor(() => expect(exitCode).toBe(130), { timeout: 8000 });
    },
    TEST_TIMEOUT,
  );

  it.skipIf(!tmuxAvailable)(
    'drives the menu inside the owned tmux session in both cursor modes',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'mitzo-keybar-test-'));
      writeFileSync(join(home, '.tmux.conf'), '');
      const record: TerminalRecord = {
        id: `term-${randomUUID()}`,
        owner: 'test',
        identity: 'isolated-test',
        kind: 'host',
        label: 'Test',
        cwd: home,
        state: 'running',
        createdAt: 1,
      };
      const backend = new TmuxTerminalBackend(`mitzo-test-${randomUUID()}`, {
        ...process.env,
        HOME: home,
        SHELL: '/bin/sh',
      });
      let output = '';
      const live = await backend.start(record, false, {
        data: (value) => (output += value),
        exit: () => {},
      });
      try {
        const text = async () =>
          (await live.capture!(() => {}))
            .split('\n')
            .map((line) => line.trimEnd())
            .filter(Boolean);
        const pane = async () => (await text()).join('\n');
        // Type only once the shell has drawn its prompt: while the tmux client is still
        // starting, it reads its terminal for capability replies and can consume input.
        await vi.waitFor(async () => expect((await text()).length).toBeGreaterThan(0), {
          timeout: 8000,
        });
        // A short command avoids line wrapping in the 80-column pane.
        writeFileSync(
          join(home, 'menu.sh'),
          `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(MENU)}\n`,
        );
        live.write('sh menu.sh\r');
        await vi.waitFor(
          async () => {
            const lines = await text();
            expect(lines, `pane:\n${lines.join('\n')}`).toContain('MENU_READY');
          },
          { timeout: 8000 },
        );
        // tmux translates either cursor encoding from its client into the pane's own mode.
        for (const [key, appMode, expected] of [
          ['down', true, 'CURSOR:beta'],
          ['down', false, 'CURSOR:gamma'],
          ['up', true, 'CURSOR:beta'],
          ['enter', true, 'SELECTED:beta'],
        ] as const) {
          // The shell prompt follows the final line, so look among rows added by this press.
          const before = (await text()).length;
          live.write(terminalKeySequence(key, { applicationCursor: appMode }));
          await vi.waitFor(
            async () => {
              const lines = await text();
              expect(lines.slice(before), `pane:\n${lines.join('\n')}`).toContain(expected);
            },
            { timeout: 8000 },
          );
        }
        // The pane itself requested DECCKM, so tmux delivered SS3 cursor keys to the menu.
        expect(await text(), `pane:\n${await pane()}`).toContain(`RAW:${hex('\u001bOB')}`);
      } finally {
        live.detach();
        // Cleanup must not hide the test's own failure; report it instead.
        await backend
          .end(record)
          .catch((cause) => console.warn('tmux test session cleanup failed', cause));
        rmSync(home, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );
});
