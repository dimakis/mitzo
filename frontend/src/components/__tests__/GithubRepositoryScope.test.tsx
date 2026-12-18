// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { GithubRepositoryScope } from '../GithubRepositoryScope';
import { addGithubRepository } from '../../lib/connections-api';
import type { ManagedConnection } from '../../types/connections';
import type { PendingConnectionChange } from '../../lib/connection-change-authorization';

vi.mock('../../lib/connections-api', () => ({ addGithubRepository: vi.fn(async () => ({})) }));
const addMock = vi.mocked(addGithubRepository);
afterEach(() => {
  cleanup();
  addMock.mockClear();
});

const connection = (extra: Partial<ManagedConnection> = {}): ManagedConnection => ({
  id: 'conn-1',
  templateId: 'github-readonly',
  templateVersion: 1,
  label: 'GitHub read-only',
  status: 'active',
  revision: 7,
  endpoint: 'https://api.github.com',
  publicConfig: { allowedRepositories: ['dimakis/mitzo'], allowedBaseBranches: ['main'] },
  desiredAccountIds: ['personal', 'work'],
  identity: 'dimakis',
  verifiedAt: 1,
  errorCode: null,
  ...extra,
});

function setup(
  options: { connection?: ManagedConnection; authorized?: boolean; busy?: string | null } = {},
) {
  const requireReauthorization = vi.fn(
    (_request?: PendingConnectionChange | true) => options.authorized ?? true,
  );
  const onAction = vi.fn(async (_name: string, action: () => Promise<unknown>) => {
    await action();
    return true;
  });
  const onConfirmIdentity = vi.fn();
  const view = (props: {
    connection: ManagedConnection;
    pendingChange?: PendingConnectionChange | null;
  }) => (
    <GithubRepositoryScope
      connection={props.connection}
      csrf="current-csrf"
      busy={options.busy ?? null}
      requireReauthorization={requireReauthorization}
      onAction={onAction}
      pendingChange={props.pendingChange ?? null}
      onConfirmIdentity={onConfirmIdentity}
    />
  );
  const { rerender } = render(view({ connection: options.connection ?? connection() }));
  const add = (value: string) => {
    fireEvent.change(screen.getByLabelText('Repository to add'), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Review addition' }));
  };
  const input = () => (screen.getByLabelText('Repository to add') as HTMLInputElement).value;
  return {
    requireReauthorization,
    onAction,
    onConfirmIdentity,
    add,
    input,
    rerender: (props: Parameters<typeof view>[0]) => rerender(view(props)),
  };
}
/** The connection after the server added `repository` (revision advanced). */
const withRepository = (repository: string) =>
  connection({
    revision: 8,
    publicConfig: {
      allowedRepositories: ['dimakis/mitzo', repository],
      allowedBaseBranches: ['main'],
    },
  });

it('lists the repositories the connection can read', () => {
  setup();
  const section = screen.getByRole('region', { name: 'GitHub repositories' });
  expect(within(section).getByRole('listitem').textContent).toBe('dimakis/mitzo');
});

it('renders nothing for other connection types', () => {
  render(
    <GithubRepositoryScope
      connection={connection({ templateId: 'jira-readonly' })}
      csrf=""
      busy={null}
      requireReauthorization={vi.fn()}
      onAction={vi.fn()}
    />,
  );
  expect(screen.queryByRole('region', { name: 'GitHub repositories' })).toBeNull();
});

it('refuses malformed and already allowed repositories inline, without asking to confirm', () => {
  const f = setup();
  f.add('not a repo');
  expect(screen.getByRole('alert').textContent).toMatch(/owner\/repository/);
  f.add('Dimakis/Mitzo');
  expect(screen.getByRole('alert').textContent).toMatch(/already allowed/);
  expect(screen.queryByRole('group', { name: /Add .* to GitHub read-only/ })).toBeNull();
  expect(f.requireReauthorization).not.toHaveBeenCalled();
});

it('confirms every effect before adding, then sends exactly that repository', async () => {
  const f = setup();
  f.add('https://github.com/dimakis/mitzo-core');
  const confirmation = screen.getByRole('group', {
    name: 'Add dimakis/mitzo-core to GitHub read-only?',
  });
  const text = confirmation.textContent ?? '';
  expect(text).toContain('PR Watch can read its pull requests');
  expect(text).toContain('check the repository out');
  expect(text).toContain('personal, work');
  expect(text).toContain('Publishing to it still needs its own approval');
  expect(f.requireReauthorization).not.toHaveBeenCalled();
  fireEvent.click(within(confirmation).getByRole('button', { name: 'Add repository' }));
  await vi.waitFor(() => expect(addMock).toHaveBeenCalled());
  expect(addMock).toHaveBeenCalledWith({
    id: 'conn-1',
    revision: 7,
    repository: 'dimakis/mitzo-core',
    csrf: 'current-csrf',
  });
  expect(f.onAction).toHaveBeenCalledWith(
    'repository:conn-1',
    expect.any(Function),
    'dimakis/mitzo-core added to GitHub read-only.',
  );
  expect(screen.queryByRole('group', { name: /Add dimakis\/mitzo-core/ })).toBeNull();
  // The refreshed connection now lists it: the field is cleared.
  expect(f.input()).toBe('https://github.com/dimakis/mitzo-core');
  f.rerender({ connection: withRepository('dimakis/mitzo-core') });
  expect(f.input()).toBe('');
});

it('waits for identity beside this control, then clears the field once the retained add lands', async () => {
  const f = setup({ authorized: false });
  f.add('dimakis/contexgin');
  fireEvent.click(screen.getByRole('button', { name: 'Add repository' }));
  expect(f.onAction).not.toHaveBeenCalled();
  expect(addMock).not.toHaveBeenCalled();
  const request = f.requireReauthorization.mock.calls[0]![0] as PendingConnectionChange;
  expect(request).toMatchObject({
    connectionId: 'conn-1',
    description: 'Add dimakis/contexgin to GitHub read-only',
    area: 'github-repositories',
  });
  // The retained change is named next to the repository control.
  f.rerender({ connection: connection(), pendingChange: request });
  const section = screen.getByRole('region', { name: 'GitHub repositories' });
  expect(within(section).getByRole('status').textContent).toMatch(
    /Add dimakis\/contexgin to GitHub read-only\. Confirm your identity/,
  );
  fireEvent.click(within(section).getByRole('button', { name: 'Confirm your identity' }));
  expect(f.onConfirmIdentity).toHaveBeenCalled();
  // Applied with the capability the confirmation issues, not the stale one.
  await request.apply('fresh-csrf');
  expect(addMock).toHaveBeenCalledWith(
    expect.objectContaining({ repository: 'dimakis/contexgin', csrf: 'fresh-csrf' }),
  );
  // The page applies it without onSuccess; the refreshed scope clears the field.
  f.rerender({ connection: withRepository('dimakis/contexgin'), pendingChange: null });
  expect(f.input()).toBe('');
  expect(within(section).queryByRole('status')).toBeNull();
});

it('keeps a typed repository that is not yet in scope when the connection refreshes', () => {
  const f = setup();
  fireEvent.change(screen.getByLabelText('Repository to add'), {
    target: { value: 'dimakis/life-ops' },
  });
  f.rerender({ connection: withRepository('dimakis/centaur') });
  expect(f.input()).toBe('dimakis/life-ops');
});

it('cancels without a change and disables adding while the connection is not active', () => {
  const f = setup();
  f.add('dimakis/life-ops');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('group', { name: /Add dimakis\/life-ops/ })).toBeNull();
  expect(f.requireReauthorization).not.toHaveBeenCalled();
  cleanup();
  setup({ connection: connection({ status: 'needs_attention' }) });
  expect(screen.getByRole('button', { name: 'Review addition' })).toHaveProperty('disabled', true);
  expect(screen.getByText(/Repositories can be added while the connection is active/)).toBeTruthy();
});
