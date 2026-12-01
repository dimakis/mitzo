/** Fixed `gh` front for agent chats. Only `gh api` reads of the trusted REST
 * shapes are sent to Mitzo's shared read broker; every other invocation (writes,
 * GraphQL commands such as `gh pr view`/`gh pr checks`, pagination, fields,
 * custom headers) execs the real gh exactly as before. The shim holds no GitHub
 * credential: brokered reads use Mitzo's existing trusted reader. When the broker
 * is unreachable the read falls back to the real gh with a visible notice. */

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** POSIX launcher. Non-`api` invocations never start Node. */
export function githubReadShimLauncher(input: { node: string; program: string; gh: string }) {
  return `#!/bin/sh
# Mitzo shared GitHub read shim (generated). Writes and other commands run gh.
if [ "$1" = api ] && [ -n "$MITZO_GITHUB_READ_SOCKET" ]; then
  exec ${quote(input.node)} ${quote(input.program)} "$@"
fi
exec ${quote(input.gh)} "$@"
`;
}

/** Node program for `gh api`. Plain JavaScript; it imports only Node built-ins. */
export function githubReadShimProgram(input: { gh: string; jq: readonly string[] }) {
  return `// Mitzo shared GitHub read shim (generated).
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { connect } from 'node:net';

const REAL_GH = ${JSON.stringify(input.gh)};
const JQ = ${JSON.stringify(input.jq)}.find((path) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
});
const args = process.argv.slice(2);

function passthrough(notice) {
  if (notice)
    process.stderr.write('mitzo-gh: ' + notice + '; running gh directly, outside the shared GitHub quota\\n');
  const child = spawn(REAL_GH, args, { stdio: 'inherit' });
  child.on('error', (error) => {
    process.stderr.write('mitzo-gh: cannot run gh (' + (error.code || 'spawn_failed') + ')\\n');
    process.exit(127);
  });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

/** The narrow \`gh api\` read shape the broker serves, or null. */
function parse(argv) {
  let endpoint, jq, include = false, silent = false, method = 'GET';
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const take = () => (i + 1 < argv.length ? argv[++i] : undefined);
    if (a === '-q' || a === '--jq') jq = take();
    else if (a.startsWith('--jq=')) jq = a.slice(5);
    else if (a === '-i' || a === '--include') include = true;
    else if (a === '--silent') silent = true;
    else if (a === '-X' || a === '--method') method = take();
    else if (a.startsWith('--method=')) method = a.slice(9);
    else if (a === '--hostname') {
      if (take() !== 'github.com') return null;
    } else if (a.startsWith('--hostname=')) {
      if (a.slice(11) !== 'github.com') return null;
    } else if (a === '-H' || a === '--header') {
      const header = take();
      if (!/^accept:\\s*application\\/(?:vnd\\.github(?:\\.v3)?\\+json|json)\\s*$/i.test(header ?? '')) return null;
    } else if (a.startsWith('-')) return null;
    else if (endpoint === undefined) endpoint = a;
    else return null;
    if ((a === '-q' || a === '--jq') && jq === undefined) return null;
  }
  if (!endpoint || typeof method !== 'string' || method.toUpperCase() !== 'GET') return null;
  if (endpoint.startsWith('https://api.github.com/')) endpoint = endpoint.slice(22);
  if (!endpoint.startsWith('/')) endpoint = '/' + endpoint;
  // Placeholders such as {owner} resolve from the local checkout in gh itself.
  if (/[{}]/.test(endpoint)) return null;
  // The broker serves only the trusted reader's shapes; others (for example the
  // uncharged /rate_limit) run gh directly without a notice.
  if (!/^\\/(?:user(?:\\?|$)|repos\\/)/.test(endpoint)) return null;
  if (jq !== undefined && !JQ) return null;
  return { endpoint, jq, include, silent };
}

const describeAt = (retryAt) => {
  const seconds = Math.max(0, Math.round((retryAt - Date.now()) / 1000));
  return new Date(retryAt).toISOString().slice(11, 19) + 'Z (about ' +
    (seconds >= 120 ? Math.round(seconds / 60) + ' min' : seconds + 's') + ')';
};

function request(endpoint) {
  return new Promise((resolve) => {
    let buffer = '';
    let settled = false;
    const socket = connect(process.env.MITZO_GITHUB_READ_SOCKET);
    const done = (frame) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(frame);
    };
    socket.setEncoding('utf8');
    socket.setTimeout(150000);
    socket.on('connect', () =>
      socket.write(JSON.stringify({
        v: 1,
        capability: process.env.MITZO_GITHUB_READ_CAPABILITY || '',
        endpoint,
      }) + '\\n'),
    );
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 16 * 1024 * 1024) return done({ type: 'unavailable', code: 'oversized' });
      for (let n = buffer.indexOf('\\n'); n >= 0; n = buffer.indexOf('\\n')) {
        const line = buffer.slice(0, n);
        buffer = buffer.slice(n + 1);
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          return done({ type: 'unavailable', code: 'protocol' });
        }
        if (frame.type === 'wait')
          process.stderr.write('mitzo-gh: waiting for the shared GitHub REST quota (' +
            frame.reason + ') until ' + describeAt(frame.retryAt) + '\\n');
        else return done(frame);
      }
    });
    socket.on('timeout', () => done({ type: 'unavailable', code: 'timeout' }));
    socket.on('error', (error) => done({ type: 'unavailable', code: error.code || 'socket_error' }));
    socket.on('close', () => done({ type: 'unavailable', code: 'closed' }));
  });
}

async function main() {
  const read = parse(args);
  if (!read) return passthrough();
  const frame = await request(read.endpoint);
  if (frame.type === 'unsupported') return passthrough('this read is not brokered (' + frame.reason + ')');
  if (frame.type === 'unavailable')
    return passthrough('shared GitHub read broker unavailable (' + frame.code + ')');
  if (frame.type === 'quota') {
    process.stderr.write(
      'mitzo-gh: GitHub REST quota wait: ' + frame.reason + '. ' +
        (typeof frame.retryAt === 'number'
          ? 'Next admission at ' + describeAt(frame.retryAt)
          : 'No admissible time is known yet') +
        ', beyond the ' + frame.boundSeconds + 's wait bound, so this read was not sent. ' +
        'Subscribe with PR Watch for PR/CI events instead of polling, or retry after that time.\\n',
    );
    return process.exit(1);
  }
  if (frame.type !== 'result') {
    process.stderr.write('mitzo-gh: ' + (frame.message || 'GitHub read failed') + '\\n');
    return process.exit(1);
  }
  if (read.include)
    process.stdout.write('HTTP/2.0 ' + frame.status + '\\r\\n' +
      (frame.link ? 'Link: ' + frame.link + '\\r\\n' : '') +
      'X-Mitzo-Github-Read: ' + frame.source + '\\r\\n\\r\\n');
  if (frame.status >= 400) {
    let message = 'HTTP ' + frame.status;
    try {
      const body = JSON.parse(frame.body);
      if (body && typeof body.message === 'string') message = body.message + ' (HTTP ' + frame.status + ')';
    } catch {}
    if (!read.silent) process.stdout.write(frame.body);
    process.stderr.write('gh: ' + message + '\\n');
    return process.exit(1);
  }
  if (read.silent) return process.exit(0);
  if (read.jq === undefined) {
    process.stdout.write(frame.body);
    return;
  }
  // gh --jq prints strings raw and other values as compact JSON.
  const result = spawnSync(JQ, ['-r', '-c', read.jq], { input: frame.body, maxBuffer: 64 * 1024 * 1024 });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.status ?? 1);
}

main().catch((error) => {
  process.stderr.write('mitzo-gh: shim failure (' + (error && error.code || 'internal') + ')\\n');
  process.exit(1);
});
`;
}
