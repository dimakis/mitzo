import { lstatSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';

type DeviceNumber = number | string | bigint;

/** A recorded file identity, re-pinned to its volume's current device number.
 * macOS numbers APFS volumes when it mounts them, so a restart can change
 * `st_dev` while the path and inode still name the same file or directory.
 * Only that is accepted: the path must still be canonical and hold the recorded
 * inode, and be on the same volume as its parent, so it is never the root of
 * another volume mounted there. Anything else returns the record unchanged, and
 * the caller's exact comparison refuses it. Type, owner, mode and content stay
 * with the caller. This is the only rule for a changed device number. */
export function currentIdentity<T extends { dev: DeviceNumber; ino: DeviceNumber }>(
  path: string,
  recorded: T,
): T {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (
    !info ||
    info.dev === BigInt(recorded.dev) ||
    info.ino !== BigInt(recorded.ino) ||
    info.isSymbolicLink() ||
    realpathSync(path) !== path ||
    lstatSync(dirname(path), { bigint: true }).dev !== info.dev
  )
    return recorded;
  const dev =
    typeof recorded.dev === 'number'
      ? Number(info.dev)
      : typeof recorded.dev === 'string'
        ? String(info.dev)
        : info.dev;
  return { ...recorded, dev };
}
