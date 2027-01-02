import { isIP } from 'node:net';
import { utils } from 'ssh2';

export interface SshHostKeypair {
  /** OpenSSH private key. Pass only to the credential vault; never log or return it. */
  privateKey: string;
  /** `ssh-ed25519 <base64>` without a comment. */
  publicKey: string;
}

const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/;
const TAG = /^mitzo-[a-z][a-z0-9-]{0,63}-[A-Za-z0-9-]{1,64}-k[1-9][0-9]{0,5}$/;

/** One Ed25519 keypair per connection, generated in the controller process. */
export function generateSshHostKeypair(comment: string): SshHostKeypair {
  const pair = utils.generateKeyPairSync('ed25519', { comment });
  const [algorithm, body] = pair.public.split(' ');
  const publicKey = `${algorithm} ${body}`;
  if (!PUBLIC_KEY.test(publicKey)) throw new Error('Unexpected SSH public key format');
  return { privateKey: pair.private, publicKey };
}

/**
 * Comment tag identifying one key generation's authorized_keys line. The
 * generation suffix keeps a rotated key's line distinct from its predecessor,
 * so the install guard appends it and removal can target one generation.
 */
export function sshHostCommentTag(
  namespace: string,
  connectionId: string,
  keyGeneration: number,
): string {
  const tag = `mitzo-${namespace}-${connectionId}-k${keyGeneration}`;
  if (
    !/^[a-z][a-z0-9-]{0,63}$/.test(namespace) ||
    !Number.isSafeInteger(keyGeneration) ||
    !TAG.test(tag)
  )
    throw new Error('Invalid SSH host comment tag');
  return tag;
}

/**
 * The host's authorized_keys line. `restrict` disables PTY, forwarding, agent
 * and X11; `from=` limits the key to the controller's own addresses (D5).
 * Every part is validated so no option can be injected into the line.
 */
export function renderAuthorizedKeysLine(line: {
  publicKey: string;
  tag: string;
  from: readonly string[];
}): string {
  if (!PUBLIC_KEY.test(line.publicKey)) throw new Error('Invalid SSH public key');
  if (!TAG.test(line.tag)) throw new Error('Invalid SSH host comment tag');
  if (line.from.some((address) => isIP(address) === 0))
    throw new Error('from= accepts IP address literals only');
  const options = line.from.length ? `restrict,from="${line.from.join(',')}"` : 'restrict';
  return `${options} ${line.publicKey} ${line.tag}`;
}
