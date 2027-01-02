// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SpecialistStandingGrantSettings } from '../SpecialistStandingGrantSettings';
import { apiFetch } from '../../lib/api-fetch';
vi.mock('../../lib/api-fetch', () => ({ apiFetch: vi.fn(), AUTH_LOST_EVENT: 'auth-lost' }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});
const grantId = 'f7b0b3ba-64aa-4a01-9db4-6d38ef4bd9c1';
const view = {
  accounts: [
    {
      id: 'personal',
      label: 'Personal subscription',
      models: [{ id: 'test-model', label: 'Test model' }],
    },
  ],
  standingGrants: [
    {
      grantId,
      revision: 1,
      label: 'Open-model workers',
      expiresAt: Date.now() + 3_600_000,
      revokedAt: null,
      routes: [
        { role: 'planner', accountId: 'personal', model: 'test-model', permissionMode: 'auto' },
      ],
      repositories: [{ connectionId: 'connection', repository: 'example/project' }],
      perChat: { durationMinutes: 60, maxConsultations: 5, maxContextBytes: 48_000 },
      dailyConsultations: 10,
      eligible: { profileIds: ['worker-profile'], sessionIds: [] },
      dailyUsed: 2,
      dailyDay: Math.floor(Date.now() / 86_400_000),
    },
  ],
  grantSources: [
    { connectionId: 'connection', repository: 'example/project', accountId: 'personal' },
  ],
};

it('lists standing grants and revokes through the operator route', async () => {
  const random = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  vi.stubGlobal('crypto', { getRandomValues: random });
  vi.mocked(apiFetch).mockImplementation(async (url, options) => {
    if (options?.method !== 'PUT') return new Response(JSON.stringify(view));
    if (String(url).endsWith('/revoke'))
      return new Response(
        JSON.stringify({ ...view.standingGrants[0], revision: 2, revokedAt: Date.now() }),
      );
    return new Response(JSON.stringify(view.standingGrants[0]));
  });
  render(<SpecialistStandingGrantSettings sessionId="chat" />);
  fireEvent.click(screen.getByText('Standing grants'));
  await screen.findByText('Open-model workers');
  expect(screen.getByText(/2\/10 consultations today/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Revoke Open-model workers' }));
  await screen.findByText('Standing grant revoked. Covered policies stop at their next consult.');
  const revoke = vi
    .mocked(apiFetch)
    .mock.calls.find(
      ([url, options]) => options?.method === 'PUT' && String(url).endsWith('/revoke'),
    )!;
  expect(JSON.parse(String(revoke[1]!.body))).toMatchObject({
    requestId: expect.stringMatching(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    ),
    expectedRevision: 1,
  });
}, 30000);

it('creates a grant from the minimal form with the parsed draft', async () => {
  const random = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  vi.stubGlobal('crypto', { getRandomValues: random });
  vi.mocked(apiFetch).mockImplementation(async (url, options) => {
    if (options?.method !== 'PUT') return new Response(JSON.stringify(view));
    const body = JSON.parse(String(options!.body));
    return new Response(JSON.stringify({ ...view.standingGrants[0], ...body, revision: 1 }));
  });
  render(<SpecialistStandingGrantSettings sessionId="chat" />);
  fireEvent.click(screen.getByText('Standing grants'));
  await screen.findByLabelText('Label');
  fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Team workers' } });
  fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'planner' } });
  fireEvent.change(screen.getByLabelText('Model ID'), { target: { value: 'test-model' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add route' }));
  fireEvent.change(screen.getByLabelText('Eligible Agent Library profile IDs'), {
    target: { value: 'worker-profile' },
  });
  const save = screen.getByRole('button', { name: 'Save standing grant' }) as HTMLButtonElement;
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  await screen.findByText('Standing grant saved. Covered authorizations skip their approval card.');
  const writes = vi
    .mocked(apiFetch)
    .mock.calls.filter(
      ([url, options]) => options?.method === 'PUT' && !String(url).endsWith('/revoke'),
    );
  expect(writes).toHaveLength(1);
  const body = JSON.parse(String(writes[0][1]!.body));
  expect(body).toMatchObject({
    expectedRevision: 0,
    grantId: body.requestId,
    grant: {
      label: 'Team workers',
      routes: [
        { role: 'planner', accountId: 'personal', model: 'test-model', permissionMode: 'auto' },
      ],
      repositories: [{ connectionId: 'connection', repository: 'example/project' }],
      perChat: { durationMinutes: 60, maxConsultations: null, maxContextBytes: 32000 },
      dailyConsultations: 10,
      eligible: { profileIds: ['worker-profile'], sessionIds: [] },
    },
  });
}, 30000);

it('keeps the save button disabled until the draft parses', async () => {
  const random = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  vi.stubGlobal('crypto', { getRandomValues: random });
  vi.mocked(apiFetch).mockImplementation(async () => new Response(JSON.stringify(view)));
  render(<SpecialistStandingGrantSettings sessionId="chat" />);
  fireEvent.click(screen.getByText('Standing grants'));
  await screen.findByLabelText('Label');
  expect(
    (screen.getByRole('button', { name: 'Save standing grant' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Team workers' } });
  expect(
    (screen.getByRole('button', { name: 'Save standing grant' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'Save standing grant' }) as HTMLButtonElement).disabled,
    ).toBe(true),
  );
  const writes = vi.mocked(apiFetch).mock.calls.filter(([, options]) => options?.method === 'PUT');
  expect(writes).toHaveLength(0);
}, 30000);
