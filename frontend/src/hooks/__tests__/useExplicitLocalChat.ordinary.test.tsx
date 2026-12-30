// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useExplicitLocalChat } from '../useExplicitLocalChat';
import { apiFetch } from '../../lib/api-fetch';
import { localInventoryFixture } from '../../test-utils/local-inventory-fixture';
import { multiRuntimeInventoryFixture } from '../../test-utils/multi-runtime-inventory-fixture';
vi.mock('../../lib/api-fetch', () => ({ apiFetch: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});
const workspaceId = '11111111-1111-4111-8111-111111111111';

it('scopes the command catalogue to current metadata and clears the workspace while switching chats', async () => {
  const f = fixture();
  Object.assign(f.metadata, { cwd: '/offline/chat-a' });
  const view = renderHook(({ session }) => useExplicitLocalChat('draft', null, session, true), {
    initialProps: { session: 'chat-a' },
  });
  await waitFor(() => expect(view.result.current.cwd).toBe('/offline/chat-a'));
  Object.assign(f.metadata, { cwd: '/offline/chat-b' });
  view.rerender({ session: 'chat-b' });
  expect(view.result.current.cwd).toBeUndefined();
  await waitFor(() => expect(view.result.current.cwd).toBe('/offline/chat-b'));
});

it('refreshes the adopted checkout within one chat and retains it through repeated A to B to A switches', async () => {
  const f = fixture();
  Object.assign(f.metadata, {
    runtimeCommandScope: 'conversation',
    ordinaryWorkspaceId: undefined,
    repositoryWorkspaceId: 'old-checkout',
  });
  const view = renderHook(
    ({ session, branch }) =>
      useExplicitLocalChat('draft', null, session, true, '', undefined, branch),
    { initialProps: { session: 'chat-a', branch: 'old-branch' } },
  );
  await waitFor(() => expect(view.result.current.repositoryWorkspaceId).toBe('old-checkout'));
  Object.assign(f.metadata, { repositoryWorkspaceId: 'adopted-checkout' });
  view.rerender({ session: 'chat-a', branch: 'adopted-branch' });
  await waitFor(() => expect(view.result.current.repositoryWorkspaceId).toBe('adopted-checkout'));
  for (let turn = 0; turn < 3; turn++) {
    view.rerender({ session: 'chat-b', branch: 'other-branch' });
    await waitFor(() => expect(view.result.current.metadataPending).toBe(false));
    view.rerender({ session: 'chat-a', branch: 'adopted-branch' });
    await waitFor(() => expect(view.result.current.repositoryWorkspaceId).toBe('adopted-checkout'));
    expect(view.result.current.commandAvailable).toBe(true);
  }
});
it('ignores delayed old-workspace metadata after adoption and switching away and back', async () => {
  const f = fixture();
  Object.assign(f.metadata, {
    runtimeCommandScope: 'conversation',
    ordinaryWorkspaceId: undefined,
    repositoryWorkspaceId: 'old-checkout',
  });
  const view = renderHook(
    ({ session, branch }) =>
      useExplicitLocalChat('draft', null, session, true, '', undefined, branch),
    { initialProps: { session: 'chat-a', branch: 'old' } },
  );
  await waitFor(() => expect(view.result.current.repositoryWorkspaceId).toBe('old-checkout'));
  let finishOld!: () => void;
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          const old = JSON.stringify(f.metadata);
          finishOld = () => resolve(new Response(old));
        }),
    )
    .mockImplementation(original);
  act(() => view.result.current.refresh());
  await waitFor(() => expect(finishOld).toBeDefined());
  Object.assign(f.metadata, { repositoryWorkspaceId: 'adopted-checkout' });
  view.rerender({ session: 'chat-a', branch: 'adopted' });
  expect(view.result.current.commandAvailable).toBe(false);
  await waitFor(() => expect(view.result.current.repositoryWorkspaceId).toBe('adopted-checkout'));
  view.rerender({ session: 'chat-b', branch: 'other' });
  await waitFor(() => expect(view.result.current.metadataPending).toBe(false));
  view.rerender({ session: 'chat-a', branch: 'adopted' });
  await waitFor(() => expect(view.result.current.repositoryWorkspaceId).toBe('adopted-checkout'));
  await act(async () => finishOld());
  expect(view.result.current.repositoryWorkspaceId).toBe('adopted-checkout');
  expect(view.result.current.commandAvailable).toBe(true);
});
function fixture(provider: 'openai-codex' | 'openai' = 'openai-codex') {
  const inventory = localInventoryFixture();
  Object.assign(inventory.accounts[0].account, { provider });
  Object.assign(inventory.routes[0].account, { provider });
  const metadata = {
    runtimeBinding: {
      version: 2,
      account: inventory.accounts[0].account,
      harness: { implementation: 'codex' },
      execution: { location: 'local', targetId: 'mac', targetRevision: 'target-r1' },
    },
    runtimeCommandScope: 'prepared-first-command',
    ordinaryWorkspaceId: workspaceId,
    modelSelection: { model: 'luna-fixture', reasoningEffort: 'low' },
    agentProfile: inventory.agentProfiles[0],
    mode: 'agent',
  };
  vi.mocked(apiFetch).mockImplementation(
    async (url) =>
      new Response(JSON.stringify(String(url).includes('/meta') ? metadata : inventory)),
  );
  return { metadata, inventory };
}
it('leaves saved legacy metadata without a runtime binding on its existing surface', async () => {
  const f = fixture();
  Object.assign(f.metadata, {
    runtimeBinding: undefined,
    runtimeCommandScope: 'conversation',
    ordinaryWorkspaceId: undefined,
  });
  const { result } = renderHook(() => useExplicitLocalChat('draft', null, 'legacy-unbound', true));
  await waitFor(() => expect(result.current.metadataPending).toBe(false));
  await waitFor(() => expect(result.current.inventory).not.toBeNull());
  expect(result.current.metadataUnavailable).toBe(false);
  expect(result.current.bound).toBe(false);
  expect(result.current.visible).toBe(false);
  expect(result.current.continuation).toBe(false);
});
it('requests retained Responses choices for the exact saved session and keeps its original capability revision', async () => {
  const inventory = multiRuntimeInventoryFixture();
  const route = inventory.routes.find((entry) => entry.harness === 'responses')!;
  const target = inventory.targets.find((entry) => entry.harness === 'responses')!;
  const retained = { ...inventory, capabilityRevision: 'retained-revision', routes: [route] };
  const fresh = { ...inventory, capabilityRevision: 'fresh-revision', routes: [] };
  vi.mocked(apiFetch).mockImplementation(
    async (url) =>
      new Response(
        JSON.stringify(
          String(url).includes('/meta')
            ? {
                runtimeBinding: {
                  version: 2,
                  account: route.account,
                  harness: { implementation: 'responses' },
                  execution: {
                    location: 'local',
                    targetId: target.targetId,
                    targetRevision: target.targetRevision,
                  },
                },
                runtimeCommandScope: 'conversation',
                repositoryWorkspaceId: workspaceId,
                modelSelection: { model: 'local-model', reasoningEffort: 'low' },
                agentProfile: inventory.agentProfiles[0],
                mode: 'agent',
              }
            : String(url).includes('sessionId=retained-session')
              ? retained
              : fresh,
        ),
      ),
  );
  const { result } = renderHook(() =>
    useExplicitLocalChat('draft', null, 'retained-session', true),
  );
  await waitFor(() =>
    expect(result.current.inventory?.capabilityRevision).toBe('retained-revision'),
  );
  await waitFor(() => expect(result.current.continuation).toBe(true));
  expect(result.current.intent.execution.targetId).toBe(target.targetId);
  expect(result.current.intent.capabilityRevision).toBe('retained-revision');
  expect(result.current.reason).toBeUndefined();
});
it('recognizes the server-qualified repository preparation as a first command while preserving its original repository identity', async () => {
  const f = fixture();
  Object.assign(f.metadata, { ordinaryWorkspaceId: undefined, repositoryWorkspaceId: workspaceId });
  const { result } = renderHook(() =>
    useExplicitLocalChat('draft', null, 'prepared-repository', true),
  );
  await waitFor(() => expect(result.current.metadataPending).toBe(false));
  await waitFor(() => expect(result.current.inventory).not.toBeNull());
  expect(result.current.preparedFirst).toBe(true);
  expect(result.current.commandAvailable).toBe(true);
  expect(result.current.continuation).toBe(false);
  expect(result.current.repositoryWorkspaceId).toBe(workspaceId);
  expect(result.current.ordinaryWorkspaceId).toBeUndefined();
  expect(result.current.reason).toBeUndefined();
});
it('uses the original ordinary prepared identity for its explicit first command, then refreshes into continuation', async () => {
  const f = fixture();
  const { result } = renderHook(() => useExplicitLocalChat('draft', null, 'prepared-chat', true));
  await waitFor(() => expect(result.current.metadataPending).toBe(false));
  await waitFor(() => expect(result.current.inventory).not.toBeNull());
  expect(result.current.preparedFirst).toBe(true);
  expect(result.current.commandAvailable).toBe(true);
  expect(result.current.continuation).toBe(false);
  expect(result.current.ordinaryWorkspaceId).toBe(workspaceId);
  expect(result.current.repositoryWorkspaceId).toBeUndefined();
  expect(result.current.reason).toBeUndefined();
  const original = result.current.intent;
  act(() =>
    result.current.update({
      ...original,
      account: { ...original.account!, reasoningEffort: 'high' },
    }),
  );
  expect(result.current.intent.account?.reasoningEffort).toBe('low');
  f.metadata.runtimeCommandScope = 'conversation';
  act(() => result.current.refresh());
  await waitFor(() => expect(result.current.continuation).toBe(true));
  expect(result.current.preparedFirst).toBe(false);
  expect(result.current.commandAvailable).toBe(true);
  act(() =>
    result.current.update({
      ...result.current.intent,
      account: { ...original.account!, reasoningEffort: 'high' },
    }),
  );
  expect(result.current.intent.account?.reasoningEffort).toBe('high');
  expect(
    vi
      .mocked(apiFetch)
      .mock.calls.every(
        ([url]) => String(url).includes('/meta') || String(url).includes('/capabilities'),
      ),
  ).toBe(true);
});
// An approved session card starts an OpenAI API account on Local Codex in an
// ordinary workspace. The chat ran, but the client refused its identity.
it.each(['prepared-first-command', 'conversation'])(
  'loads a Local Mac Codex chat on an OpenAI API account with usable settings: %s',
  async (scope) => {
    const f = fixture('openai');
    f.metadata.runtimeCommandScope = scope;
    const { result } = renderHook(() => useExplicitLocalChat('draft', null, 'api-chat', true));
    await waitFor(() => expect(result.current.metadataPending).toBe(false));
    await waitFor(() => expect(result.current.inventory).not.toBeNull());
    expect(result.current.binding?.account.provider).toBe('openai');
    expect(result.current.ordinaryWorkspaceId).toBe(workspaceId);
    expect(result.current.commandAvailable).toBe(true);
    expect(result.current.reason).toBeUndefined();
  },
);
it.each([
  // The server reports a prepared repository only for ChatGPT accounts.
  ['a prepared repository on an OpenAI API account', { implementation: 'codex' }, true],
  ['an ordinary workspace on another harness', { implementation: 'responses' }, false],
] as const)('refuses %s without suggesting a retry', async (_name, harness, repository) => {
  const f = fixture('openai');
  Object.assign(f.metadata.runtimeBinding, { harness });
  if (repository)
    Object.assign(f.metadata, {
      ordinaryWorkspaceId: undefined,
      repositoryWorkspaceId: workspaceId,
    });
  const { result } = renderHook(() => useExplicitLocalChat('draft', null, 'mismatch', true));
  await waitFor(() => expect(result.current.metadataUnavailable).toBe(true));
  expect(result.current.commandAvailable).toBe(false);
  expect(result.current.metadataMismatch).toBe(true);
  expect(result.current.reason).toContain('start a new chat');
  expect(result.current.reason).not.toMatch(/retry/i);
});
// A readable identity the client refuses is final; an unreadable field may load
// correctly on the next read, so it keeps Retry.
it.each([
  [{ ordinaryWorkspaceId: undefined }, 'final'],
  [{ ordinaryWorkspaceId: 'not-an-id' }, 'retry'],
  [{ repositoryWorkspaceId: workspaceId }, 'final'],
  [{ runtimeBinding: null }, 'final'],
  [{ runtimeBinding: { version: 'unknown' } }, 'retry'],
] as const)(
  'blocks malformed or ambiguous prepared metadata without a legacy fallback: %j (%s)',
  async (delta, outcome) => {
    const f = fixture();
    Object.assign(f.metadata, delta);
    const { result } = renderHook(() => useExplicitLocalChat('draft', null, 'prepared-chat', true));
    await waitFor(() => expect(result.current.metadataUnavailable).toBe(true));
    expect(result.current.commandAvailable).toBe(false);
    expect(result.current.preparedFirst).toBe(false);
    expect(result.current.ordinaryWorkspaceId).toBeUndefined();
    expect(result.current.metadataMismatch).toBe(outcome === 'final');
    expect(result.current.reason).toContain(
      outcome === 'final' ? 'start a new chat' : 'Retry to continue',
    );
  },
);
it('withholds a prior ordinary command surface immediately on navigation and ignores its delayed metadata', async () => {
  const f = fixture();
  let finish!: () => void;
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation((url, ...args) =>
    String(url).includes('/old/meta')
      ? new Promise((resolve) => {
          finish = () => resolve(new Response(JSON.stringify(f.metadata)));
        })
      : String(url).includes('/new/meta')
        ? Promise.resolve(new Response('{}', { status: 503 }))
        : original(url, ...args),
  );
  const { result, rerender } = renderHook(
    ({ sessionId }) => useExplicitLocalChat('draft', null, sessionId, true),
    { initialProps: { sessionId: 'old' } },
  );
  await waitFor(() => expect(finish).toBeDefined());
  rerender({ sessionId: 'new' });
  await act(async () => finish());
  await waitFor(() => expect(result.current.metadataUnavailable).toBe(true));
  expect(result.current.commandAvailable).toBe(false);
  expect(result.current.ordinaryWorkspaceId).toBeUndefined();
  expect(result.current.binding).toBeUndefined();
});

it('retains ordinary OpenShell identity across metadata hydration and continuation', async () => {
  const f = fixture();
  Object.assign(f.inventory.targets[0], { location: 'openshell', label: 'OpenShell' });
  Object.assign(f.inventory.locations[0], { status: 'configured' });
  Object.assign(f.metadata.runtimeBinding.execution, { location: 'openshell' });
  f.metadata.runtimeCommandScope = 'conversation';
  const { result } = renderHook(() => useExplicitLocalChat('draft', null, 'shell-chat', true));
  await waitFor(() => expect(result.current.metadataPending).toBe(false));
  await waitFor(() => expect(result.current.inventory).not.toBeNull());
  expect(result.current.ordinaryWorkspaceId).toBe(workspaceId);
  expect(result.current.binding?.execution.location).toBe('openshell');
  expect(result.current.continuation).toBe(true);
  expect(result.current.reason).toBeUndefined();
});

it('negotiates default workspace support without adding an unsupported cross-origin header', async () => {
  fixture();
  const { result } = renderHook(() => useExplicitLocalChat('draft', null, null, true));
  await waitFor(() => expect(result.current.inventory).not.toBeNull());
  const call = vi
    .mocked(apiFetch)
    .mock.calls.find(([url]) => String(url).includes('/capabilities'))!;
  expect(call[0]).toBe('/api/chat/runtime/capabilities?workspaceDefaults=1');
  expect(new Headers(call[1]?.headers).has('X-Mitzo-Workspace-Defaults')).toBe(false);
});
