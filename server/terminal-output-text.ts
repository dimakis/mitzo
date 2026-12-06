import { stripVTControlCharacters } from 'node:util';

// Node's helper misses OSC payloads outside its narrow character set (e.g. +
// in hyperlink URLs). Remove whole OSCs first, including C1 controls and an
// unfinished final payload, so hidden targets never enter filtering or paging.
// eslint-disable-next-line no-control-regex -- terminal control removal is intentional.
const OSC_SEQUENCE = /(?:\u001b\]|\u009d)[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/g;

export function terminalOutputText(raw: string): string {
  return stripVTControlCharacters(raw.replace(OSC_SEQUENCE, ''));
}

/** Characters of captured pane text returned to a client (the newest output is kept). */
export const TERMINAL_CAPTURE_MAX_CHARS = 512 * 1024;

/**
 * Plain, copyable pane text: escapes removed, trailing cell padding trimmed and
 * trailing blank rows dropped. Oversized captures keep the newest whole lines.
 */
export function normalizeTerminalCapture(
  raw: string,
  maxChars = TERMINAL_CAPTURE_MAX_CHARS,
): { text: string; truncated: boolean } {
  const lines = terminalOutputText(raw)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd());
  while (lines.length && !lines.at(-1)) lines.pop();
  const text = lines.join('\n');
  if (text.length <= maxChars) return { text, truncated: false };
  const tail = text.slice(-maxChars);
  const boundary = tail.indexOf('\n');
  return { text: boundary >= 0 ? tail.slice(boundary + 1) : tail, truncated: true };
}
