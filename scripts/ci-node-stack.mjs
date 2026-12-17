#!/usr/bin/env node
// Print the JavaScript stack a running Node process is executing, even when its
// event loop is blocked by a busy loop (where a SIGUSR2 diagnostic report never
// runs). SIGUSR1 starts the target's inspector on loopback; Debugger.pause then
// interrupts the running JavaScript and returns its call frames.
//
//   node scripts/ci-node-stack.mjs PID [PORT]
//
// Only for CI hang diagnostics of processes that are about to be killed: the
// target is left paused. Exits 0 with the stack, 1 with a named reason.
import process from 'node:process';
import console from 'node:console';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';

const { AbortSignal, WebSocket, fetch } = globalThis;

const pid = Number(process.argv[2]);
const port = Number(process.argv[3] ?? 9229);
if (!Number.isSafeInteger(pid) || pid <= 0) {
  console.error('usage: ci-node-stack.mjs PID [PORT]');
  process.exit(2);
}
const fail = (code, detail) => {
  console.log(`node_stack_unavailable pid=${pid} code=${code}${detail ? ` ${detail}` : ''}`);
  process.exit(1);
};

try {
  process.kill(pid, 'SIGUSR1');
} catch (error) {
  fail('signal_failed', error.code);
}
// The inspector takes a moment to listen; keep the last refusal for the report.
let target;
let lastError = 'none';
for (let attempt = 0; attempt < 50 && !target; attempt++) {
  await delay(200);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1000),
    });
    target = (await response.json()).find((entry) => entry.webSocketDebuggerUrl);
  } catch (error) {
    lastError = error.cause?.code ?? error.name;
  }
}
if (!target) fail('inspector_not_listening', `port=${port} last=${lastError}`);

const socket = new WebSocket(target.webSocketDebuggerUrl);
const deadline = setTimeout(() => fail('pause_timeout'), 10_000);
socket.addEventListener('error', () => fail('inspector_socket_error'));
socket.addEventListener('open', () => {
  socket.send(JSON.stringify({ id: 1, method: 'Debugger.enable' }));
  socket.send(JSON.stringify({ id: 2, method: 'Debugger.pause' }));
});
// Another process can hold the inspector port, in which case the target's own
// inspector failed to bind: confirm the paused process is the requested PID.
let frames;
socket.addEventListener('message', (event) => {
  const message = JSON.parse(String(event.data));
  if (message.method === 'Debugger.paused') {
    frames = message.params.callFrames.slice(0, 20).map((frame) => {
      const { lineNumber, columnNumber } = frame.location;
      return `    at ${frame.functionName || '(anonymous)'} (${frame.url}:${lineNumber + 1}:${columnNumber + 1})`;
    });
    socket.send(
      JSON.stringify({
        id: 3,
        method: 'Debugger.evaluateOnCallFrame',
        params: {
          callFrameId: message.params.callFrames[0].callFrameId,
          expression: 'globalThis.process.pid',
          returnByValue: true,
        },
      }),
    );
    return;
  }
  if (message.id !== 3) return;
  clearTimeout(deadline);
  const pausedPid = message.result?.result?.value;
  if (pausedPid !== pid) fail('inspector_target_mismatch', `paused=${pausedPid ?? 'unknown'}`);
  console.log(`Node JavaScript stack pid=${pid} (${target.title}):\n${frames.join('\n')}`);
  socket.close();
  process.exit(0);
});
