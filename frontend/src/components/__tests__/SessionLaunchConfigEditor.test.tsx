// @vitest-environment jsdom
import { useState } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionLaunchConfig } from '@mitzo/protocol';
import { SessionLaunchConfigEditor } from '../SessionLaunchConfigEditor';
import { QuickSettingsContext } from '../../lib/quick-settings-context';
import { apiFetch } from '../../lib/api-fetch';
import { localInventoryFixture } from '../../test-utils/local-inventory-fixture';
import type { ChatRuntimeSelection } from '../../lib/chat-runtime-selection';
const observations = vi.hoisted(
  () =>
    [] as Array<{
      selection: ChatRuntimeSelection | null;
      update(next: ChatRuntimeSelection, origin?: 'hydrate'): void;
    }>,
);
vi.mock('../ChatExecutionPicker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ChatExecutionPicker')>();
  const { useContext } = await import('react');
  const { ChatRuntimeDraftContext } = await import('../../hooks/chat-runtime-draft-context');
  return {
    ChatExecutionPicker(props: Parameters<typeof actual.ChatExecutionPicker>[0]) {
      const context = useContext(ChatRuntimeDraftContext);
      if (context) observations.push(context);
      return <actual.ChatExecutionPicker {...props} />;
    },
  };
});
vi.mock('../../lib/api-fetch', () => ({ apiFetch: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  observations.length = 0;
});

it('reviews existing picker observations, retains Local Mac host and edits isolated configuration', async () => {
  const inventory = localInventoryFixture();
  vi.mocked(apiFetch).mockImplementation(async () => Response.json(inventory));
  const valid = vi.fn();
  let observed!: SessionLaunchConfig;
  function Fixture() {
    const [configuration, setConfiguration] = useState<SessionLaunchConfig>({
      version: 1,
      runtime: {
        version: 1,
        account: { accountId: 'personal', model: 'luna-fixture', reasoningEffort: 'high' },
        accountReference: inventory.accounts[0].account,
        agentProfile: { profileId: 'agent', revision: 1 },
        execution: { location: 'local', targetId: 'mac' },
      },
      mode: 'agent',
      isolation: true,
      repositoryWorkspaceId: null,
      contextBlocks: [],
      extraTools: [],
    });
    observed = configuration;
    return (
      <SessionLaunchConfigEditor
        configuration={configuration}
        onChange={setConfiguration}
        onValidityChange={valid}
      />
    );
  }
  render(
    <BrowserRouter>
      <Fixture />
    </BrowserRouter>,
  );
  await waitFor(() => expect(valid).toHaveBeenLastCalledWith(null));
  expect(observed.runtime.execution).toEqual({ location: 'local', targetId: 'mac' });
  fireEvent.change(screen.getByLabelText('Permission mode'), { target: { value: 'ask' } });
  expect(observed.mode).toBe('ask');
  const previousObservation = observations.at(-1)!;
  act(() => {
    fireEvent.change(screen.getByLabelText('Context'), {
      target: { value: 'A handoff with spaces\nand newlines' },
    });
    previousObservation.update({
      ...previousObservation.selection!,
      capabilityRevision: inventory.capabilityRevision,
    });
  });
  expect(observed.contextBlocks).toEqual(['A handoff with spaces\nand newlines']);
  expect(observed.runtime).not.toHaveProperty('capabilityRevision');
  expect(screen.queryByText('Make default for new chats')).toBeNull();
});

it('keeps account, model and thinking editable when the review card opens inside chat quick settings', async () => {
  // Links & access renders inside WorkspaceControls, whose quick-settings
  // navigation would otherwise turn these pickers into rows that open pages
  // of the hidden chat sheet, so a proposer's account could not be changed.
  const inventory = localInventoryFixture();
  const reviewer = {
    account: {
      accountId: 'enmaas-codex',
      provider: 'openai-codex' as const,
      profileRevision: 'routing-r2',
    },
    label: 'EnMaaS Codex',
    models: [{ id: 'gpt-fixture', label: 'GPT fixture', reasoningEfforts: ['medium', 'xhigh'] }],
    modelDiscovery: { source: 'configured' as const, stale: false },
  };
  inventory.accounts.push(reviewer);
  inventory.routes.push({ ...inventory.routes[0], account: reviewer.account });
  vi.mocked(apiFetch).mockImplementation(async () => Response.json(inventory));
  const navigate = vi.fn();
  let observed!: SessionLaunchConfig;
  function Fixture() {
    const [configuration, setConfiguration] = useState<SessionLaunchConfig>({
      version: 1,
      runtime: {
        version: 1,
        account: { accountId: 'personal', model: 'luna-fixture', reasoningEffort: 'high' },
        accountReference: inventory.accounts[0].account,
        agentProfile: null,
        execution: { location: 'local', targetId: 'mac' },
      },
      mode: 'agent',
      isolation: true,
      repositoryWorkspaceId: null,
      contextBlocks: [],
      extraTools: [],
    });
    observed = configuration;
    return <SessionLaunchConfigEditor configuration={configuration} onChange={setConfiguration} />;
  }
  render(
    <BrowserRouter>
      <QuickSettingsContext.Provider value={{ page: null, summaryRoot: null, navigate }}>
        <Fixture />
      </QuickSettingsContext.Provider>
    </BrowserRouter>,
  );
  const account = await screen.findByRole('combobox', { name: 'Account' });
  expect(account).toHaveProperty('disabled', false);
  await waitFor(() => expect(screen.getByRole('option', { name: 'EnMaaS Codex' })).toBeTruthy());
  fireEvent.change(account, { target: { value: 'enmaas-codex' } });
  await waitFor(() => expect(observed.runtime.account?.accountId).toBe('enmaas-codex'));
  expect(observed.runtime.accountReference).toEqual(reviewer.account);
  fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), {
    target: { value: 'gpt-fixture' },
  });
  await waitFor(() => expect(observed.runtime.account?.model).toBe('gpt-fixture'));
  fireEvent.change(screen.getByRole('combobox', { name: 'Thinking level' }), {
    target: { value: 'xhigh' },
  });
  await waitFor(() => expect(observed.runtime.account?.reasoningEffort).toBe('xhigh'));
  // Nothing navigated the hidden chat settings sheet.
  expect(navigate).not.toHaveBeenCalled();
});

it.each(['mac', 'retired-host', null])(
  'reviews and edits host %s with multiple eligible hosts without changing account or context intent',
  async (initialTarget) => {
    const inventory = localInventoryFixture();
    inventory.targets.push({ ...inventory.targets[0], targetId: 'second-mac', label: 'Build Mac' });
    inventory.routes.push({ ...inventory.routes[0], targetId: 'second-mac' });
    vi.mocked(apiFetch).mockImplementation(async () => Response.json(inventory));
    let observed!: SessionLaunchConfig;
    function Fixture() {
      const [configuration, setConfiguration] = useState<SessionLaunchConfig>({
        version: 1,
        runtime: {
          version: 1,
          account: { accountId: 'personal', model: 'luna-fixture', reasoningEffort: 'high' },
          accountReference: inventory.accounts[0].account,
          agentProfile: null,
          execution: { location: 'local', targetId: initialTarget },
        },
        mode: 'agent',
        isolation: true,
        repositoryWorkspaceId: null,
        contextBlocks: ['Preserve context'],
        extraTools: [],
      });
      observed = configuration;
      return (
        <SessionLaunchConfigEditor configuration={configuration} onChange={setConfiguration} />
      );
    }
    render(
      <BrowserRouter>
        <Fixture />
      </BrowserRouter>,
    );
    const host = await screen.findByRole('combobox', { name: 'Execution host' });
    await waitFor(() => expect(host.querySelector('option[value="second-mac"]')).toBeTruthy());
    expect((host as HTMLSelectElement).value).toBe(initialTarget ?? '');
    const previousObservation = observations.at(-1)!;
    fireEvent.click(screen.getByRole('button', { name: 'Local Mac' }));
    expect(observed.runtime.execution.targetId).toBe(initialTarget);
    const reviewObservation = observations.at(-1)!;
    act(() => {
      // A capability-only observation can finish just before an explicit host edit.
      reviewObservation.update({
        ...reviewObservation.selection!,
        capabilityRevision: inventory.capabilityRevision,
      });
      fireEvent.change(host, { target: { value: 'second-mac' } });
    });
    expect(observed.runtime.execution.targetId).toBe('second-mac');
    fireEvent.change(screen.getByLabelText('Context'), {
      target: { value: 'New explicit context' },
    });
    // A delayed automatic review from the preceding render cannot restore its snapshot.
    act(() =>
      previousObservation.update({
        ...previousObservation.selection!,
        capabilityRevision: inventory.capabilityRevision,
      }),
    );
    expect(observed.runtime.execution).toEqual({ location: 'local', targetId: 'second-mac' });
    expect(observed.runtime.account).toEqual({
      accountId: 'personal',
      model: 'luna-fixture',
      reasoningEffort: 'high',
    });
    expect(observed.contextBlocks).toEqual(['New explicit context']);
  },
);
