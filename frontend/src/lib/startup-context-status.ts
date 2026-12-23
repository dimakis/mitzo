import type { StartupContextStatus } from '@mitzo/client';

function age(milliseconds: number): string {
  const minutes = Math.max(0, Math.round(milliseconds / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 120) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

/** Plain-language reduced-context notice; empty for a fully prepared command. */
export function startupContextStatusMessage(
  status: StartupContextStatus,
  now = Date.now(),
): string | null {
  const parts: string[] = [];
  const knowledge = status.knowledge;
  if (knowledge?.state === 'stale') {
    const version = `the last verified version (${knowledge.sourceCommit.slice(0, 7)}, verified ${age(now - knowledge.verifiedAt)})`;
    parts.push(
      knowledge.reason === 'refresh_in_progress'
        ? `Shared knowledge is being refreshed, so this reply uses ${version}.`
        : `Shared knowledge couldn’t be refreshed, so this reply uses ${version}.`,
    );
  } else if (knowledge?.state === 'omitted')
    parts.push(
      knowledge.reason === 'timeout' || knowledge.reason === 'refresh_in_progress'
        ? 'Shared knowledge wasn’t ready in time, so this reply started without it.'
        : 'Shared knowledge couldn’t be loaded, so this reply started without it.',
    );
  if (status.project?.state === 'omitted')
    parts.push('Project instructions took too long to load, so this reply started without them.');
  return parts.length ? parts.join(' ') : null;
}
