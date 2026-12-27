// Saved records of one conversation (or one unsent draft) depend on each other:
// a revision proof precedes its text, a queue takes over a draft. Records of
// different conversations do not, so one conversation's failed save must not
// hold back another's.
const PLAIN = /^mitzo-(?:draft|queue)-(?!accepted:|revision:)(.+)$/s;
const PAUSED = /^mitzo-queue-paused:(.+)$/s;
const PROOF = /^mitzo-draft-(?:revision|accepted):(.+)$/s;
const RICH = /^mitzo-chat-draft(?:-text|-assignment)?:(.+)$/s;
const LAUNCH = /^mitzo-launch-delivery:[^:]*:(.+)$/s;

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
