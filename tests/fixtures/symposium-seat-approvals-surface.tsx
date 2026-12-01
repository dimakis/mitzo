import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import type { MitzoNotification } from '@mitzo/protocol';
import {
  ComposerStatusProvider,
  ComposerStatusRail,
} from '../../frontend/src/components/ComposerStatus';
import { SeatApprovals } from '../../frontend/src/components/SeatApprovals';
import { useSeatApprovals } from '../../frontend/src/hooks/useSeatApprovals';
import '../../frontend/src/styles/tokens.css';
import '../../frontend/src/styles/global.css';
import '../../frontend/src/styles/home.css';

// Rendered layout fixture. The production host, Inbox read and exact-seat
// response are exercised in SharedConversationSeatApprovals.test.tsx and
// symposium-seat-approval-inbox.test.ts; no backend, model or mutation here.
const now = Date.now();
const approval = (
  sessionId: string,
  permId: string,
  toolInput: string,
  extra: Partial<NonNullable<MitzoNotification['request']>> = {},
): MitzoNotification => ({
  id: `permission:${permId}`,
  kind: 'approval',
  title: 'Allow Bash?',
  body: sessionId,
  sessionId,
  permId,
  createdAt: now,
  expiresAt: now + 110_000,
  readAt: null,
  resolution: null,
  resolvedAt: null,
  request: {
    permId,
    sessionId,
    toolName: 'Bash',
    toolInput,
    tier: 'elevated',
    approvalScope: 'request',
    expiresAt: now + 110_000,
    ...extra,
  },
});
let pending = [
  approval('reviewer', 'review-tests', JSON.stringify({ command: 'npm test -- symposium' })),
  approval('reader', 'reader-access', JSON.stringify({ url: 'https://example.com/spec' }), {
    toolName: 'RequestWebAccess',
    approvalScope: 'conversation',
    tier: 'unknown',
  }),
];
const fetcher = async (path: string, init?: RequestInit) => {
  if (init?.method === 'POST') {
    pending = pending.filter((item) => !path.includes(encodeURIComponent(item.id)));
    return Response.json({ ok: true });
  }
  return Response.json({ items: pending, needsYou: pending.length, total: pending.length });
};
const names = { architect: 'Architect', reviewer: 'Reviewer', reader: 'Reader' };

function Surface() {
  const state = useSeatApprovals({ seatIds: ['reviewer', 'reader'], names, fetcher });
  return (
    <main className="home-content">
      <p>Shared conversation transcript</p>
      <ComposerStatusProvider>
        <SeatApprovals state={state} sourceApprovalOpen={false} />
        <ComposerStatusRail />
      </ComposerStatusProvider>
      <textarea aria-label="Draft" defaultValue="Preserve this draft" />
    </main>
  );
}
createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <Surface />
  </MemoryRouter>,
);
