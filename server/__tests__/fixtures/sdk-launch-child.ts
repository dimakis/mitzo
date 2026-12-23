import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { SandboxWorkerPayload } from '../../sandboxed-command-worker.js';

/** A stand-in for the protected SDK worker process. The controller writes the
 * launch payload to descriptor 3, as it does for the real worker. */
export function sdkLaunchChild(pid?: number) {
  const stdin = new PassThrough(),
    stdout = new PassThrough(),
    stderr = new PassThrough(),
    launch = new PassThrough();
  return Object.assign(new EventEmitter(), {
    ...(pid === undefined ? {} : { pid }),
    exitCode: null as number | null,
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr, launch] as const,
  });
}

const transferred = new WeakMap<object, string>();

/** The exact bytes the controller sent on the launch descriptor. */
export function sdkLaunchText(child: unknown): string {
  const handle = child as ReturnType<typeof sdkLaunchChild>;
  const known = transferred.get(handle);
  if (known !== undefined) return known;
  const chunk = handle.stdio[3].read() as Buffer | null;
  if (!chunk) throw new Error('No SDK launch payload was transferred');
  const text = chunk.toString('utf8');
  transferred.set(handle, text);
  return text;
}

export function sdkLaunchPayload(child: unknown): SandboxWorkerPayload {
  return JSON.parse(sdkLaunchText(child)) as SandboxWorkerPayload;
}
