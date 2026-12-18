const ESC = '\u001b';
const BEL = '\u0007';

/**
 * True when `data` consists only of replies the terminal emulator generates
 * for host queries, never of typed input: device attributes (DA1 `ESC[?…c`,
 * DA2 `ESC[>…c`), status and cursor reports (`ESC[…n`, `ESC[…R`), mode
 * reports (`ESC[…$y`), window reports (`ESC[…t`), and OSC/DCS replies
 * terminated by BEL or ST.
 *
 * Replaying retained output re-parses queries the shell sent long ago. Their
 * replies must not reach the PTY as fresh input, where they appear as
 * `^[[?1;2c^[[>0;276;0c` at the prompt.
 */
export function isTerminalReport(data: string): boolean {
  if (!data) return false;
  for (let index = 0; index < data.length;) {
    index = reportEnd(data, index);
    if (index < 0) return false;
  }
  return true;
}

function reportEnd(data: string, start: number): number {
  if (data[start] !== ESC) return -1;
  const kind = data[start + 1];
  if (kind === '[') {
    let index = start + 2;
    if (data[index] === '?' || data[index] === '>') index++;
    while (
      index < data.length &&
      ((data[index] >= '0' && data[index] <= '9') || data[index] === ';')
    )
      index++;
    if (data[index] === '$' && data[index + 1] === 'y') return index + 2;
    return index < data.length && 'cnRt'.includes(data[index]) ? index + 1 : -1;
  }
  if (kind === ']' || kind === 'P') {
    for (let index = start + 2; index < data.length; index++) {
      if (kind === ']' && data[index] === BEL) return index + 1;
      if (data[index] === ESC) return data[index + 1] === '\\' ? index + 2 : -1;
    }
  }
  return -1;
}
