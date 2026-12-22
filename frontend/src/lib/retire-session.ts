import { sessionRoutes } from '@mitzo/client';
import { apiFetch } from './api-fetch';

/**
 * Retire a chat (it stops: no timers, queued prompts, PR wakes or peer
 * messages; hidden from the default list once idle; history kept) or Reopen
 * it. Throws with the server's message when the change was not applied.
 */
export async function setSessionRetired(sessionId: string, retired: boolean): Promise<void> {
  const res = await apiFetch(
    retired ? sessionRoutes.retire(sessionId) : sessionRoutes.reopen(sessionId),
    { method: 'POST' },
  );
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(
      (data as { error?: string }).error || (retired ? 'Retire failed' : 'Reopen failed'),
    );
  }
}
