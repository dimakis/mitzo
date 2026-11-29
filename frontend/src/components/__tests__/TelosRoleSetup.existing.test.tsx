// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { TelosWorkRoleContextSelectionSchema } from '@mitzo/protocol';
import { TelosRoleSetup } from '../TelosRoleSetup';
import { localInventoryFixture } from '../../test-utils/local-inventory-fixture';
import { createChatRuntimeSelection } from '../../lib/chat-runtime-selection';
import { sha256Hex } from '../../lib/browser-crypto';
import { apiFetch } from '../../lib/api-fetch';
vi.mock('../../lib/api-fetch', () => ({ apiFetch: vi.fn() }));
// jsdom has no modal dialog; mirror the SessionLaunchCards test stub.
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const workspaceId = '22222222-2222-4222-8222-222222222222';
const adoption = {
  conversationId: 'claude-chat',
  workspaceId,
  workspaceKind: 'repository' as const,
  expectedEpoch: 0,
  custodyHash: 'c'.repeat(64),
};
const settings = {
  version: 2 as const,
  binding: {
    version: 2 as const,
    account: {
      accountId: 'claude-personal',
      provider: 'anthropic-claude' as const,
      profileRevision: 'claude-profile-v1',
    },
    harness: { implementation: 'claude-sdk' as const },
    execution: { location: 'local' as const, targetId: 'mac', targetRevision: 'target-r1' },
  },
  selection: {
    version: 1 as const,
    agent: { profileId: 'agent', revision: 1 },
    context: { source: 'none' as const, revision: null },
    permission: { mode: 'agent' as const, revision: 0 },
    model: 'opus',
    thinking: null,
  },
  workspace: { kind: 'repository' as const, workspaceId },
};
const candidates = {
  candidates: [
    {
      conversationId: 'busy-chat',
      title: 'PR train worker',
      updatedAt: 2,
      engine: 'claude',
      accountLabel: 'Personal Claude',
      model: 'opus',
      location: 'local',
      reason: 'existing_chat_busy',
      message: 'The selected chat is busy. Wait until it is idle.',
    },
    {
      conversationId: 'claude-chat',
      title: 'Deploy 2 planning',
      updatedAt: 1,
      engine: 'claude',
      accountLabel: 'Personal Claude',
      model: 'opus',
      location: 'local',
      adoption,
      settings,
    },
  ],
  truncated: false,
};

function fixture({ rejectFirst = false } = {}) {
  let rejected = false;
  const inventory = localInventoryFixture(),
    account = inventory.accounts[0].account;
  const intent = {
    ...createChatRuntimeSelection(),
    account: { accountId: account.accountId, model: 'luna-fixture', reasoningEffort: 'low' },
    accountReference: account,
    agentProfile: { profileId: 'agent', revision: 1 },
    execution: { location: 'local' as const, targetId: 'mac' },
    capabilityRevision: inventory.capabilityRevision,
  };
  const context = TelosWorkRoleContextSelectionSchema.parse({
    version: 1,
    itemId: 'studio',
    role: 'lead',
    brief: { revision: 'a'.repeat(64), sha256: 'b'.repeat(64), text: 'Telos parity' },
    parentCriteria: [],
    overallGoal: { itemId: 'studio', revision: 'a'.repeat(64), text: 'Telos parity' },
    sources: [],
    artifacts: [],
  });
  const presentation = {
    version: 1,
    contextSha256: sha256Hex(JSON.stringify(context)),
    reviewedAt: '2026-11-28T10:00:00Z',
    item: { itemId: 'studio', revision: 'a'.repeat(64), title: 'Telos parity' },
    overallGoal: { itemId: 'studio', revision: 'a'.repeat(64), title: 'Telos parity' },
    parents: [],
    sources: [],
    artifacts: [],
  };
  const presentationRef = {
    id: '89b5166a-c549-4aa8-85f2-65dfbf0f2f81',
    sha256: sha256Hex(JSON.stringify(presentation)),
  };
  const work = {
    itemId: 'studio',
    kind: 'outcome',
    parentId: null,
    revision: 'a'.repeat(64),
    links: [],
    assignments: [],
    sources: [],
    attempts: [],
  };
  const submitted: unknown[] = [];
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    const path = String(url);
    if (path === '/api/ordinary/workspaces/prepare')
      return new Response(JSON.stringify({ error: 'not used' }), { status: 503 });
    if (path === '/api/telos/work/adoption-candidates')
      return new Response(JSON.stringify(candidates));
    if (path === '/api/telos/work/items/studio') return new Response(JSON.stringify(work));
    if (path === '/api/telos/work/roles/review')
      return new Response(
        JSON.stringify({ version: 1, selection: context, presentation, presentationRef }),
      );
    if (path === '/api/telos/work/roles/ordinary/setup-reviewed') {
      const body = JSON.parse(String(init?.body));
      submitted.push(body);
      if (rejectFirst && !rejected) {
        // The brief changed before allocation: a definite, recoverable rejection.
        rejected = true;
        return new Response(
          JSON.stringify({
            code: 'conflict',
            error: 'Work revision conflict',
            recovery: {
              version: 1,
              requestId: body.input.requestId,
              outcome: 'rejected_before_allocation',
            },
          }),
          { status: 409 },
        );
      }
      return new Response(
        JSON.stringify({
          commandId: 'confirmed',
          actorId: 'operator:fixture',
          work: {
            ...work,
            links: [
              {
                version: 1,
                linkId: 'adopted-link',
                itemId: 'studio',
                role: 'lead',
                conversation: { namespace: 'mitzo', conversationId: 'claude-chat' },
                linkedAt: null,
                linkedBy: 'operator:fixture',
                availability: 'available',
                attemptId: null,
              },
            ],
            assignments: [
              {
                itemId: 'studio',
                role: 'lead',
                conversation: { namespace: 'mitzo', conversationId: 'claude-chat' },
                revision: 1,
                assignedAt: null,
                assignedBy: 'operator:fixture',
              },
            ],
          },
        }),
      );
    }
    throw Error('Unexpected route ' + path);
  });
  const onBound = vi.fn();
  const onExistingChange = vi.fn();
  render(
    <MemoryRouter>
      <TelosRoleSetup
        intent={{ itemId: 'studio', role: 'lead', mode: 'assign' }}
        runtime={{ intent, inventory, reason: undefined } as never}
        mode="agent"
        draftId="existing-draft"
        onBound={onBound}
        onLocked={vi.fn()}
        onExistingChange={onExistingChange}
        beforeConfirm={() => true}
      />
    </MemoryRouter>,
  );
  return { onBound, onExistingChange, submitted, presentationRef };
}

it('assigns an existing Claude chat as first lead after explicit review, without creating a chat', async () => {
  const f = fixture();
  fireEvent.click(screen.getByRole('radio', { name: 'Existing chat' }));
  expect(f.onExistingChange).toHaveBeenLastCalledWith(true);
  const rows = await screen.findByRole('radiogroup', { name: 'Your chats' });
  // An ineligible chat stays listed and explains itself; it is never selected.
  fireEvent.click(within(rows).getByRole('radio', { name: /PR train worker/ }));
  expect(screen.getByText(/PR train worker: The selected chat is busy/)).toBeTruthy();
  const review = screen.getByRole('button', { name: 'Review & assign lead' }) as HTMLButtonElement;
  expect(review.disabled).toBe(true);
  fireEvent.click(within(rows).getByRole('radio', { name: /Deploy 2 planning/ }));
  await waitFor(() => expect(review.disabled).toBe(false));
  expect(f.submitted).toEqual([]);
  fireEvent.click(review);
  const dialog = await screen.findByRole('dialog', { name: 'Assign existing chat as lead' });
  expect(within(dialog).getByText(/This item has no current lead/)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Approve & assign lead' }));
  await waitFor(() => expect(f.onBound).toHaveBeenCalledWith('claude-chat', true));
  expect(f.submitted).toEqual([
    {
      version: 2,
      presentationRef: f.presentationRef,
      input: expect.objectContaining({
        version: 2,
        itemId: 'studio',
        role: 'lead',
        expectedAssignmentRevision: 0,
        createOnly: true,
        adoption,
        settings,
      }),
    },
  ]);
  // Adoption allocates nothing: no workspace preparation or command route.
  expect(
    vi
      .mocked(apiFetch)
      .mock.calls.some(([path]) => /commands|chat\/.*send|sessions\/.*\/start/.test(String(path))),
  ).toBe(false);
});

it('recovers an existing-chat request rejected before allocation by reviewing again', async () => {
  const f = fixture({ rejectFirst: true });
  fireEvent.click(screen.getByRole('radio', { name: 'Existing chat' }));
  const rows = await screen.findByRole('radiogroup', { name: 'Your chats' });
  fireEvent.click(within(rows).getByRole('radio', { name: /Deploy 2 planning/ }));
  const reviewButton = () =>
    screen.getByRole('button', {
      name: /Review & assign lead|Review updated brief/,
    }) as HTMLButtonElement;
  await waitFor(() => expect(reviewButton().disabled).toBe(false));
  fireEvent.click(reviewButton());
  const dialog = await screen.findByRole('dialog', { name: 'Assign existing chat as lead' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Approve & assign lead' }));
  // The rejection is recoverable from the main button, not a dead dialog.
  const updated = (await screen.findByRole('button', {
    name: 'Review updated brief',
  })) as HTMLButtonElement;
  expect(updated.disabled).toBe(false);
  const reviews = () =>
    vi
      .mocked(apiFetch)
      .mock.calls.filter(([path]) => String(path) === '/api/telos/work/roles/review').length;
  const before = reviews();
  fireEvent.click(updated);
  await waitFor(() => expect(reviews()).toBe(before + 1));
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'Review & assign lead' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Review & assign lead' }));
  const again = await screen.findByRole('dialog', { name: 'Assign existing chat as lead' });
  fireEvent.click(within(again).getByRole('button', { name: 'Approve & assign lead' }));
  await waitFor(() => expect(f.onBound).toHaveBeenCalledWith('claude-chat', true));
  // A fresh request ID after the definite rejection; the same adoption.
  expect(f.submitted).toHaveLength(2);
  const [first, second] = f.submitted as { input: { requestId: string; adoption: unknown } }[];
  expect(second.input.requestId).not.toBe(first.input.requestId);
  expect(second.input.adoption).toEqual(adoption);
});

it('points a Claude account on New chat to Existing chat instead of a Codex-only dead end', async () => {
  const inventory = localInventoryFixture();
  vi.mocked(apiFetch).mockImplementation(async () => {
    throw Error('No request expected');
  });
  render(
    <MemoryRouter>
      <TelosRoleSetup
        intent={{ itemId: 'studio', role: 'lead', mode: 'assign' }}
        runtime={
          {
            intent: {
              ...createChatRuntimeSelection(),
              accountReference: { ...inventory.accounts[0].account, provider: 'anthropic-claude' },
              execution: { location: 'local', targetId: 'mac' },
            },
            inventory,
            reason: undefined,
          } as never
        }
        mode="agent"
        draftId="claude-new-draft"
        onBound={vi.fn()}
        onLocked={vi.fn()}
        beforeConfirm={() => true}
      />
    </MemoryRouter>,
  );
  expect(
    screen.getByText(
      'New lead chats need a Local Mac Codex account. To use a Claude chat, choose Existing chat above.',
    ),
  ).toBeTruthy();
  expect(
    (screen.getByRole('button', { name: 'Assign lead & open chat' }) as HTMLButtonElement).disabled,
  ).toBe(true);
});
