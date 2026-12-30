// Saved records of one conversation (or one unsent draft) depend on each other:
// a revision proof precedes its text, a queue takes over a draft. Records of
// different conversations do not, so one conversation's failed save must not
// hold back another's.
const PLAIN = /^mitzo-(?:draft|queue)-(?!accepted:|revision:)(.+)$/s;
const PAUSED = /^mitzo-queue-paused:(.+)$/s;
const PROOF = /^mitzo-draft-(?:revision|accepted):(.+)$/s;
const RICH = /^mitzo-chat-draft(?:-text|-assignment)?:(.+)$/s;
const LAUNCH = /^mitzo-launch-delivery:[^:]*:(.+)$/s;

/** Hashes and tokens only: a proof never holds a copy of the user's text. */
export const isChatProofKey = (key: string) => PROOF.test(key);

/** Where a record keeps what the user wrote, or undefined when it holds none of
 * its own: a proof, a pause, or a launch receipt beside its draft. */
export function chatContentKind(key: string): 'plain' | 'rich' | 'queue' | undefined {
  if (key.startsWith('mitzo-chat-draft:')) return 'rich';
  if (key.startsWith('mitzo-chat-draft-text:')) return 'plain';
  if (PROOF.test(key) || PAUSED.test(key) || !PLAIN.test(key)) return undefined;
  return key.startsWith('mitzo-queue-') ? 'queue' : 'plain';
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The conversation or draft whose saved records are ordered with this key.
 * A key of any other kind is ordered only with itself. */
export function chatStorageScope(key: string): string {
  const proof = PROOF.exec(key);
  if (proof) return chatStorageScope(decode(proof[1]));
  const chat = PAUSED.exec(key) ?? PLAIN.exec(key);
  if (chat) return `chat:${chat[1]}`;
  const draft = RICH.exec(key) ?? LAUNCH.exec(key);
  if (draft) return `draft:${decode(draft[1])}`;
  return `key:${key}`;
}
