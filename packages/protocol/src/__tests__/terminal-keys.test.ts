import { describe, expect, it } from 'vitest';
import { ctrlSequence, terminalKeySequence } from '../terminal-keys.js';

describe('terminal key bar sequences', () => {
  it('matches xterm cursor encodings in normal and application cursor modes', () => {
    const normal = { applicationCursor: false };
    const application = { applicationCursor: true };
    expect(
      (['up', 'down', 'right', 'left', 'home', 'end'] as const).map((key) =>
        terminalKeySequence(key, normal),
      ),
    ).toEqual(['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D', '\x1b[H', '\x1b[F']);
    expect(
      (['up', 'down', 'right', 'left', 'home', 'end'] as const).map((key) =>
        terminalKeySequence(key, application),
      ),
    ).toEqual(['\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD', '\x1bOH', '\x1bOF']);
    expect(terminalKeySequence('pageUp', application)).toBe('\x1b[5~');
    expect(terminalKeySequence('pageDown', normal)).toBe('\x1b[6~');
    expect(terminalKeySequence('escape', application)).toBe('\x1b');
    expect(terminalKeySequence('tab', normal)).toBe('\t');
    expect(terminalKeySequence('enter', normal)).toBe('\r');
  });

  it('applies a latched Ctrl as the xterm modifier parameter', () => {
    const modes = { applicationCursor: true, ctrl: true };
    expect(terminalKeySequence('left', modes)).toBe('\x1b[1;5D');
    expect(terminalKeySequence('right', modes)).toBe('\x1b[1;5C');
    expect(terminalKeySequence('home', modes)).toBe('\x1b[1;5H');
    expect(terminalKeySequence('pageUp', modes)).toBe('\x1b[5;5~');
    // Keys without a Ctrl form keep their plain byte.
    expect(terminalKeySequence('tab', modes)).toBe('\t');
  });

  it('maps Ctrl+character to its C0 control byte and refuses characters without one', () => {
    expect(ctrlSequence('c')).toBe('\x03');
    expect(ctrlSequence('C')).toBe('\x03');
    expect(ctrlSequence('d')).toBe('\x04');
    expect(ctrlSequence('r')).toBe('\x12');
    expect(ctrlSequence('[')).toBe('\x1b');
    expect(ctrlSequence('\\')).toBe('\x1c');
    expect(ctrlSequence(' ')).toBe('\x00');
    expect(ctrlSequence('?')).toBe('\x7f');
    expect(ctrlSequence('3')).toBe('\x1b');
    expect(ctrlSequence('7')).toBe('\x1f');
    expect(ctrlSequence('é')).toBeNull();
    expect(ctrlSequence('1')).toBeNull();
    expect(ctrlSequence('ab')).toBeNull();
  });
});
