// A minimal arrow-key select menu built the same way as inquirer, @clack/prompts
// and prompts: raw mode plus Node's readline keypress decoder. It requests
// application cursor keys (DECCKM) like full-screen programs, and reports every
// raw byte sequence so a test can assert exactly what the TTY delivered.
import { emitKeypressEvents } from 'node:readline';

const items = ['alpha', 'beta', 'gamma', 'delta'];
let index = 0;
const out = (text) => process.stdout.write(`${text}\r\n`);
emitKeypressEvents(process.stdin);
process.stdin.setRawMode(true);
process.stdin.on('data', (chunk) => out(`RAW:${Buffer.from(chunk).toString('hex')}`));
process.stdin.on('keypress', (_text, key) => {
  if (!key) return;
  if (key.ctrl && key.name === 'c') {
    out('CANCELLED');
    process.exit(130);
  }
  if (key.name === 'up') index = Math.max(0, index - 1);
  else if (key.name === 'down') index = Math.min(items.length - 1, index + 1);
  else if (key.name === 'return') {
    out(`SELECTED:${items[index]}`);
    process.stdin.setRawMode(false);
    process.stdout.write('\u001b[?1l');
    process.exit(0);
  } else return;
  out(`CURSOR:${items[index]}`);
});
process.stdout.write('\u001b[?1h');
out('MENU_READY');
