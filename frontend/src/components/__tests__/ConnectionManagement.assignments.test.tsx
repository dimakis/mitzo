// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionCard } from '../ConnectionManagement';
import type { ManagedConnection } from '../../types/connections';
import {
  decideConnectionAuthorization,
  takePendingConnectionChange,
} from '../../lib/connection-change-authorization';
import type { PendingConnectionChange } from '../../lib/connection-change-authorization';

const api = vi.hoisted(() => ({ updateAssignments: vi.fn(), addGithubRepository: vi.fn() }));
vi.mock('../../lib/connections-api', () => ({
  addGithubRepository: api.addGithubRepository,
  deleteConnection: vi.fn(),
  getConnectionCapabilityGrants: vi.fn().mockResolvedValue([]),
  retryConnection: vi.fn(),
  revokeConnection: vi.fn(),
  rotateConnection: vi.fn(),
  setConnectionCapabilityGrant: vi.fn(),
  testConnection: vi.fn(),
  updateAssignments: api.updateAssignments,
}));

const connection = {
  id: 'github',
  templateId: 'github-readonly',
  templateVersion: 1,
  label: 'GitHub',
  status: 'active',
  revision: 4,
  endpoint: 'https://api.github.com',
  publicConfig: { allowedRepositories: ['dimakis/mitzo'] },
  desiredAccountIds: [],
  identity: 'operator',
  verifiedAt: 0,
  errorCode: null,
} as ManagedConnection;

/** Mirrors the page's gate without the passphrase form: identity confirmation
 * issues the fresh csrf that the retained change is then applied with. */
function Harness() {
  const [csrf, setCsrf] = useState('');
  const [pending, setPending] = useState<PendingConnectionChange | null>(null);
  const requireReauthorization = (request?: PendingConnectionChange | true) => {
    const decision = decideConnectionAuthorization(
      { csrf, csrfExpiresAt: 0, connectionsRefreshing: false, loadError: '' },
      request === true ? null : (request ?? null),
      Date.now(),
    );
    if (decision.action === 'proceed') return true;
    setPending(request === true ? null : (request ?? null));
    return false;
  };
  const confirm = async () => {
    const change = takePendingConnectionChange(pending, 'fresh-csrf');
    setPending(null);
    setCsrf('fresh-csrf');
    await change?.run();
  };
  return (
    <>
      <button type="button" onClick={() => void confirm()}>
        Confirm identity
      </button>
      <ConnectionCard
        connection={connection}
        accounts={['claude-account']}
        capabilityCatalog={[]}
        refreshEpoch={0}
        csrf={csrf}
        busy={null}
        rotateOpen={false}
        rotationCredentials={{}}
        requireReauthorization={requireReauthorization}
        pendingChange={pending}
        onConfirmIdentity={() => void confirm()}
        onRotateOpen={vi.fn()}
        onRotationCredentials={vi.fn()}
        onRotateClose={vi.fn()}
        onAction={async (_name, action) => {
          await action();
          return true;
        }}
        onAudit={vi.fn()}
      />
    </>
  );
}

const checkbox = () => screen.getByRole('checkbox', { name: 'claude-account' });

beforeEach(() => {
  api.updateAssignments.mockReset().mockResolvedValue({});
  api.addGithubRepository.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

describe('AI accounts with access', () => {
  it('keeps and names a tap that has no fresh csrf instead of dropping it', () => {
    render(<Harness />);
    fireEvent.click(checkbox());
    expect(api.updateAssignments).not.toHaveBeenCalled();
    expect((checkbox() as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/Add claude-account for GitHub/)).toBeTruthy();
  });

  it('applies the retained change with the csrf issued by confirmation', async () => {
    render(<Harness />);
    fireEvent.click(checkbox());
    fireEvent.click(screen.getByRole('button', { name: 'Confirm your identity' }));
    await waitFor(() =>
      expect(api.updateAssignments).toHaveBeenCalledWith({
        id: 'github',
        revision: 4,
        accountIds: ['claude-account'],
        csrf: 'fresh-csrf',
      }),
    );
  });
});

describe('GitHub repositories', () => {
  it('names a retained repository add beside the repository control, not under AI accounts', async () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText('Repository to add'), {
      target: { value: 'dimakis/centaur' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review addition' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add repository' }));
    expect(api.addGithubRepository).not.toHaveBeenCalled();
    const repositories = screen.getByRole('region', { name: 'GitHub repositories' });
    expect(within(repositories).getByText(/Add dimakis\/centaur to GitHub\./)).toBeTruthy();
    const accounts = screen.getByRole('group', { name: 'AI accounts with access' });
    expect(within(accounts).queryByText(/dimakis\/centaur/)).toBeNull();
    fireEvent.click(within(repositories).getByRole('button', { name: 'Confirm your identity' }));
    await waitFor(() =>
      expect(api.addGithubRepository).toHaveBeenCalledWith({
        id: 'github',
        revision: 4,
        repository: 'dimakis/centaur',
        csrf: 'fresh-csrf',
      }),
    );
  });
});
