// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installDialogStub } from './dialog-stub';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { MitzoApiClient } from '@mitzo/client';
import type { MitzoNotification, PermissionRequest } from '@mitzo/protocol';
import { SharedConversationHost, SharedConversationBody } from '../SharedConversation';
import { sharedConversationView } from '../../../../tests/fixtures/symposium-shared-conversation-data';

const bus = vi.hoisted(() => new Map<string, Set<(data?: unknown) => void>>());
vi.mock('../../lib/event-bus-singleton', () => ({
  eventBus: {
    on: (name: string, listener: (data?: unknown) => void) => {
      const set = bus.get(name) ?? new Set();
      bus.set(name, set);
      set.add(listener);
      return () => set.delete(listener);
    },
    onConnectionChange: () => () => {},
  },
}));
const emit = (name: string) => bus.get(name)?.forEach((listener) => listener({}));
const ordinary = vi.hoisted(() => ({ connection: null as null | { clientId: string } }));
vi.mock('@mitzo/client/hooks', () => ({
  useMitzoStore: (select: (state: unknown) => unknown) => select(ordinary),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

beforeEach(() => {
  installDialogStub();
  HTMLElement.prototype.scrollTo = vi.fn();
});

async function statusDetails() {
  fireEvent.click(await screen.findByRole('button', { name: 'Conversation status details' }));
  return screen.findByRole('dialog', { name: 'Conversation status' });
}

function Location() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

function seatApproval(
  sessionId: string,
  permId: string,
  request: Partial<PermissionRequest> = {},
): MitzoNotification {
  const now = Date.now();
  return {
    id: `permission:${permId}`,
    kind: 'approval',
    title: 'Allow Bash?',
    body: 'Seat chat',
    sessionId,
    permId,
    createdAt: now,
    expiresAt: now + 120_000,
    readAt: null,
    resolution: null,
    resolvedAt: null,
    request: {
      permId,
      sessionId,
      toolName: 'Bash',
      toolInput: JSON.stringify({ command: 'npm test' }),
      tier: 'elevated',
      approvalScope: 'request',
      expiresAt: now + 120_000,
      ...request,
    },
  };
}

function mount(inbox: (url: string, init?: RequestInit) => Promise<Response>) {
  const view = sharedConversationView();
  view.joinedParticipants = [
    { sessionId: 'reviewer', name: 'Reviewer' },
    { sessionId: 'reader', name: 'Reader' },
  ];
  const fetch = vi.fn(async (url: string) => {
    if (url.includes('source-setup'))
      return Response.json({
        state: 'selected',
        sourceConversationId: 'architect',
        collaboration: {
          version: 1,
          collaborationId: view.collaborationId,
          revision: view.membershipRevision,
          participantSessionIds: view.participantSessionIds,
        },
      });
    if (url.endsWith('/conversation')) return Response.json(view);
    if (url.includes('/recipients/'))
      return Response.json({
        collaborationId: view.collaborationId,
        sessionId: 'architect',
        membershipRevision: view.membershipRevision,
        policySequence: view.policySequence,
        ready: true,
        reason: null,
      });
    if (url.endsWith('/progress'))
      return Response.json({
        collaborationId: view.collaborationId,
        membershipRevision: view.membershipRevision,
        replies: [],
        refusals: [],
      });
    throw Error('Unexpected read: ' + url);
  });
  const approvalFetch = vi.fn(inbox);
  const proof = () => 'login';
  render(
    <MemoryRouter>
      <SharedConversationHost
        sourceConversationId="architect"
        api={new MitzoApiClient(fetch)}
        clientId="client"
        authScope="login"
        getVerifiedAuthScope={proof}
        approvalFetch={approvalFetch}
      >
        <SharedConversationBody
          sourceConversationId="architect"
          ordinaryHistory={<p>Ordinary history</p>}
          chat={{
            messages: [],
            current: null,
            running: false,
            permission: null,
            onPermissionRespond: () => {},
          }}
        >
          <p>Ordinary history</p>
        </SharedConversationBody>
      </SharedConversationHost>
      <Location />
    </MemoryRouter>,
  );
  return { approvalFetch };
}

const feed = (items: MitzoNotification[]) =>
  Response.json({ items, needsYou: items.length, total: items.length, sources: [] });

it('shows a seat approval in the shared conversation, labelled by seat, and answers that exact seat', async () => {
  let pending = [seatApproval('reviewer', 'seat-perm'), seatApproval('architect', 'own-perm')];
  const responses: { url: string; body: unknown }[] = [];
  const { approvalFetch } = mount(async (url, init) => {
    if (init?.method === 'POST') {
      responses.push({ url, body: JSON.parse(String(init.body)) });
      pending = pending.filter((item) => !url.includes(encodeURIComponent(item.id)));
      return Response.json({ ok: true });
    }
    expect(url).toContain('/api/notifications?');
    expect(url).toContain('filter=needs');
    return feed(pending);
  });
  const banner = await screen.findByRole('region', { name: 'Approval required for Reviewer' });
  expect(within(banner).getByText(/Reviewer/)).toBeTruthy();
  // The source chat's own approval stays with its ordinary banner, not duplicated here.
  expect(screen.queryByRole('region', { name: /Approval required for Current agent/ })).toBeNull();
  fireEvent.click(within(banner).getByRole('button', { name: 'Allow Once' }));
  await waitFor(() => expect(responses).toHaveLength(1));
  expect(responses[0]).toEqual({
    url: `/api/notifications/${encodeURIComponent('permission:seat-perm')}/respond`,
    body: { sessionId: 'reviewer', decision: 'once' },
  });
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: 'Approval required for Reviewer' })).toBeNull(),
  );
  expect(approvalFetch.mock.calls.length).toBeGreaterThan(1);
});

it('picks up a new seat approval when Inbox changes, and names failures instead of stalling', async () => {
  let pending: MitzoNotification[] = [];
  let failRead = false;
  mount(async (url, init) => {
    if (init?.method === 'POST') {
      // Answered on another device first: Inbox no longer lists it.
      pending = [];
      return Response.json(
        { ok: false, code: 'approval_not_pending', error: 'Review the current request.' },
        { status: 409 },
      );
    }
    if (failRead) return Response.json({ error: 'down' }, { status: 503 });
    return feed(pending);
  });
  await screen.findByText('Ordinary history');
  pending = [seatApproval('reader', 'late-perm')];
  await act(async () => {
    emit('notifications_changed');
  });
  const banner = await screen.findByRole('region', { name: 'Approval required for Reader' });
  fireEvent.click(within(banner).getByRole('button', { name: 'Deny' }));
  // The refused response is named in the composer status rail, not dropped.
  const rail = screen.getByRole('region', { name: 'Conversation status' });
  await waitFor(() =>
    expect(within(rail).getByRole('alert').textContent).toBe(
      "Reader's request is no longer waiting. It was answered elsewhere or expired.",
    ),
  );
  expect(screen.queryByRole('region', { name: 'Approval required for Reader' })).toBeNull();

  failRead = true;
  await act(async () => {
    emit('notifications_changed');
  });
  // Both named failures remain listed in the composer status details.
  const details = await statusDetails();
  expect(
    await within(details).findByText(
      'Agent approvals could not be checked. Seats may be waiting for you.',
    ),
  ).toBeTruthy();
  expect(
    within(details).getByText(
      "Reader's request is no longer waiting. It was answered elsewhere or expired.",
    ),
  ).toBeTruthy();
});

it('names an approval that must be answered in the seat chat instead of hiding it', async () => {
  mount(async () => feed([seatApproval('reviewer', 'scoped', { approvalScope: 'conversation' })]));
  const details = await statusDetails();
  expect(await within(details).findByText(/Reviewer needs approval in its own chat/)).toBeTruthy();
  fireEvent.click(within(details).getByRole('button', { name: "Open Reviewer's chat" }));
  expect(await screen.findByTestId('location')).toHaveProperty('textContent', '/chat/reviewer');
  expect(screen.queryByRole('region', { name: 'Approval required for Reviewer' })).toBeNull();
});
