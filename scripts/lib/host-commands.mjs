import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

/** Git for reviewed host seeding: no user/system configuration (insteadOf
 * rewrites, credential helpers) and no prompts. */
export const git = (args, home) =>
  promisify(execFile)('git', args, {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
  });

/** Extract exactly one committed revision (never a working tree) into `build`. */
export async function snapshotCommit(repository, build, revision = 'HEAD') {
  const archive = join(build, 'source.tar');
  await git(['-C', repository, 'archive', '--format=tar', '--output', archive, revision], build);
  await promisify(execFile)('tar', ['-xf', archive, '-C', build]);
  await rm(archive);
}

/** A stable failure code for a host command; output can be large or sensitive. */
export function failureCode(cause) {
  if (/^[A-Za-z_]{1,64}$/.test(cause?.code ?? '')) return cause.code;
  if (Number.isInteger(cause?.code)) return `exit_${cause.code}`;
  if (cause?.signal) return `signal_${cause.signal}`;
  return undefined;
}
