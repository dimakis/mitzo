/**
 * Byte sequences for the phone key bar. These follow xterm's own encoding
 * (the same bytes @xterm/xterm emits for a hardware keyboard), so tmux and
 * full-screen programs see exactly what a desktop keyboard would send.
 */
export type TerminalKey =
  | 'escape'
  | 'tab'
  | 'enter'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'home'
  | 'end'
  | 'pageUp'
  | 'pageDown';

export interface TerminalKeyModes {
  /** DECCKM (`CSI ? 1 h`): cursor keys use SS3 (`ESC O A`) instead of CSI (`ESC [ A`). */
  applicationCursor: boolean;
  /** One-shot Ctrl modifier armed from the key bar. */
  ctrl?: boolean;
}

const CURSOR_FINAL: Partial<Record<TerminalKey, string>> = {
  up: 'A',
  down: 'B',
  right: 'C',
  left: 'D',
  home: 'H',
  end: 'F',
};
const TILDE_CODE: Partial<Record<TerminalKey, number>> = { pageUp: 5, pageDown: 6 };
/** xterm modifier parameter: 1 + (shift 1 | alt 2 | ctrl 4). */
const CTRL_PARAMETER = 5;

export function terminalKeySequence(key: TerminalKey, modes: TerminalKeyModes): string {
  if (key === 'escape') return '\u001b';
  if (key === 'tab') return '\t';
  if (key === 'enter') return '\r';
  const final = CURSOR_FINAL[key];
  if (final) {
    if (modes.ctrl) return `\u001b[1;${CTRL_PARAMETER}${final}`;
    return modes.applicationCursor ? `\u001bO${final}` : `\u001b[${final}`;
  }
  const code = TILDE_CODE[key]!;
  return modes.ctrl ? `\u001b[${code};${CTRL_PARAMETER}~` : `\u001b[${code}~`;
}

/**
 * Ctrl+character as a terminal control byte (Ctrl-C → ETX, Ctrl-[ → ESC ...).
 * Returns null for characters that have no C0 control equivalent, so callers
 * can leave the original input untouched instead of sending a wrong byte.
 */
export function ctrlSequence(character: string): string | null {
  if (character.length !== 1) return null;
  if (character === ' ' || character === '@' || character === '2') return '\u0000';
  if (character === '?' || character === '8') return '\u007f';
  const code = character.toUpperCase().charCodeAt(0);
  // @ A–Z [ \ ] ^ _ map onto 0x00–0x1f.
  if (code >= 0x40 && code <= 0x5f) return String.fromCharCode(code - 0x40);
  if (character >= '3' && character <= '7')
    return String.fromCharCode(0x1b + Number(character) - 3);
  if (character === '/') return '\u001f';
  return null;
}
