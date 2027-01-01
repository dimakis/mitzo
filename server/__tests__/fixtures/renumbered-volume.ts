import { resolve } from 'node:path';

/** macOS numbers APFS volumes when it mounts them, so the same file can report
 * another `st_dev` after a restart. Tests cannot remount a volume; instead every
 * device number the server reads through `node:fs` passes through `shift`.
 * The state outlives `vi.resetModules()`, as a volume outlives the server.
 *
 * Use with:
 *   vi.mock('node:fs', async (original) => renumberedFs(await original()));
 *   vi.mock('node:fs/promises', async (original) => renumberedFsPromises(await original()));
 */
type Shift = (path: string) => number;
const state = ((globalThis as Record<symbol, unknown>)[Symbol.for('mitzo.test.volume')] ??= {
  shift: () => 0,
  descriptors: new Map<number, string>(),
}) as { shift: Shift; descriptors: Map<number, string> };

/** How far each path's device number is from the real one. */
export function setDeviceShift(shift: Shift): void {
  state.shift = shift;
}

type AnyFunction = (...args: unknown[]) => unknown;
function renumber(stat: unknown, path: string): unknown {
  const value = stat as { dev: number | bigint } | undefined;
  if (!value) return stat;
  const offset = state.shift(resolve(path));
  value.dev = typeof value.dev === 'bigint' ? value.dev + BigInt(offset) : value.dev + offset;
  return value;
}
export function renumberedFs(actual: typeof import('node:fs')) {
  const call = (name: 'lstatSync' | 'statSync' | 'fstatSync' | 'openSync') =>
    actual[name] as unknown as AnyFunction;
  const mocked = {
    ...actual,
    lstatSync: (path: unknown, options?: unknown) =>
      renumber(call('lstatSync')(path, options), String(path)),
    statSync: (path: unknown, options?: unknown) =>
      renumber(call('statSync')(path, options), String(path)),
    openSync: (path: unknown, ...rest: unknown[]) => {
      const fd = call('openSync')(path, ...rest) as number;
      state.descriptors.set(fd, String(path));
      return fd;
    },
    fstatSync: (fd: number, options?: unknown) =>
      renumber(call('fstatSync')(fd, options), state.descriptors.get(fd) ?? '/'),
  };
  return { ...mocked, default: mocked };
}
export function renumberedFsPromises(actual: typeof import('node:fs/promises')) {
  const call = (name: 'lstat' | 'stat') => actual[name] as unknown as AnyFunction;
  const mocked = {
    ...actual,
    lstat: async (path: unknown, options?: unknown) =>
      renumber(await call('lstat')(path, options), String(path)),
    stat: async (path: unknown, options?: unknown) =>
      renumber(await call('stat')(path, options), String(path)),
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const stat = handle.stat.bind(handle) as unknown as AnyFunction;
      return Object.assign(handle, {
        stat: async (options?: unknown) => renumber(await stat(options), String(args[0])),
      });
    },
  };
  return { ...mocked, default: mocked };
}
