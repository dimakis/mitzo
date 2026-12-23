import { createHash } from 'node:crypto';
import type { SeatSnapshotItem } from '@mitzo/protocol';
import { seatMayUseProfile, type SeatTelosItems } from '../seat-telos-item.js';

/**
 * In-memory SeatTelosItems for seat tests. Known items start with the given
 * profiles; provisioning derives ids like the real store (session + request),
 * replays a committed request, and fails while `down` is set.
 */
export function fakeSeatTelosItems(
  known: Record<string, { profile: string; summary?: string }> = {
    '9023449ff7a06d01': { profile: 'work', summary: 'CoS seat feature' },
  },
) {
  const items = new Map(
    Object.entries(known).map(([id, item]) => [id, { summary: id, ...item, status: 'active' }]),
  );
  const created = new Map<string, string>();
  const calls: Array<{ sessionId: string; requestId: string; profile: string; summary: string }> =
    [];
  const port: SeatTelosItems & {
    down: boolean;
    items: typeof items;
    calls: typeof calls;
  } = {
    down: false,
    items,
    calls,
    provision({ sessionId, requestId, profile, feature }) {
      if (port.down) throw new Error('Telos database unavailable');
      calls.push({ sessionId, requestId, profile, summary: feature.summary });
      const key = `${sessionId}\n${requestId}`;
      const existing = created.get(key);
      if (existing) return existing;
      const id = createHash('sha256')
        .update(JSON.stringify(['telos-feature', sessionId, requestId]))
        .digest('hex')
        .slice(0, 16);
      items.set(id, { summary: feature.summary, profile, status: 'active' });
      created.set(key, id);
      return id;
    },
    profile(itemId) {
      if (port.down) throw new Error('Telos database unavailable');
      return items.get(itemId)?.profile ?? null;
    },
    describe(itemId): SeatSnapshotItem | null {
      if (port.down) throw new Error('Telos database unavailable');
      const item = items.get(itemId);
      return item ? { id: itemId, summary: item.summary, status: item.status } : null;
    },
    search(query, seatClass) {
      if (port.down) throw new Error('Telos database unavailable');
      return [...items]
        .filter(
          ([, item]) =>
            seatMayUseProfile(seatClass, item.profile) &&
            item.summary.toLowerCase().includes(query.toLowerCase()),
        )
        .map(([id, item]) => ({ id, summary: item.summary, status: item.status }));
    },
  };
  return port;
}
