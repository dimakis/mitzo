// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { SeatDetail, SeatSummary } from '@mitzo/protocol';
import { SeatEditorDialog, SeatManagerDialog } from '../SeatManager';
import { SeatMeter } from '../SeatMeter';
import {
  personalSeatFixture,
  seatSummaryFixture,
  workSeatFixture,
} from '../../test-utils/cos-seat-fixtures';
import { localInventoryFixture } from '../../test-utils/local-inventory-fixture';

const api = vi.hoisted(() => ({
  routes: {} as Record<string, { status: number; body: unknown }>,
  calls: [] as { url: string; method: string; body: unknown }[],
}));
vi.mock('../../lib/api-fetch', () => ({
  AUTH_LOST_EVENT: 'mitzo:auth-lost',
  AUTH_RESTORED_EVENT: 'mitzo:auth-restored',
  apiFetch: async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    api.calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = api.routes[`${method} ${url}`];
    if (!route) throw new Error(`unexpected ${method} ${url}`);
    return { ok: route.status < 300, status: route.status, json: async () => route.body };
  },
}));
vi.mock('../../lib/event-bus-singleton', () => ({
  eventBus: { on: () => () => {}, onConnectionChange: () => () => {} },
}));
const dialogs = vi.hoisted(() => ({
  openSeatEditor: vi.fn(),
  openSeatInfo: vi.fn(),
  openSeatManager: vi.fn(),
  closeSeatDialog: vi.fn(),
}));
vi.mock('../../lib/seat-dialogs', () => dialogs);

const archivedSeat: SeatSummary = {
  ...workSeatFixture,
  seat: { ...workSeatFixture.seat, id: 'old-cos', title: 'Old CoS', archivedAt: 5, order: 3 },
};
const list = { seats: [seatSummaryFixture, workSeatFixture, personalSeatFixture, archivedSeat] };
const posted = (method: string, url: string) =>
  api.calls.filter((call) => call.method === method && call.url === url).map((call) => call.body);

function route(method: string, url: string, body: unknown, status = 200) {
  api.routes[`${method} ${url}`] = { status, body };
}
async function settle() {
  await act(async () => {});
  await act(async () => {});
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
  api.routes = {};
  api.calls = [];
  route('GET', '/api/seats?include=archived', list);
  route('GET', '/api/symposium/profiles', [
    { profileId: 'coach', revision: 1, definition: { name: 'Old coach' } },
    { profileId: 'coach', revision: 2, definition: { name: 'Health coach' } },
  ]);
  // The Local Mac Codex inventory the reviewer account picker reads.
  route('GET', '/api/chat/runtime/capabilities?workspaceDefaults=1', localInventoryFixture());
  for (const fn of Object.values(dialogs)) fn.mockReset();
});
afterEach(cleanup);

describe('Manage seats', () => {
  it('lists seats in order, then archived seats, and reorders the full active list', async () => {
    route('POST', '/api/seats/order', { seats: [] });
    render(<SeatManagerDialog onClose={() => {}} />);
    await settle();
    const ordered = screen.getByRole('list', { name: 'Seats in order' });
    expect(
      within(ordered)
        .getAllByRole('listitem')
        .map((row) => row.querySelector('b')?.textContent),
    ).toEqual(['Mitzo', 'Work CoS', 'Personal CoS']);
    expect(screen.getByRole('heading', { name: 'Archived' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restore Old CoS' })).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Move Mitzo up' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Move Personal CoS down' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Move Personal CoS up' }));
    await settle();
    expect(posted('POST', '/api/seats/order')).toEqual([
      { order: ['mitzo', 'personal-cos', 'work-cos'] },
    ]);
    expect(screen.getByRole('status').textContent).toBe('Personal CoS moved.');
    fireEvent.click(screen.getByRole('button', { name: 'Add a seat' }));
    expect(dialogs.openSeatEditor).toHaveBeenCalledWith(null, 'manage');
    fireEvent.click(screen.getByRole('button', { name: 'Edit Work CoS' }));
    expect(dialogs.openSeatEditor).toHaveBeenCalledWith('work-cos', 'manage');
  });

  it('refuses to delete a seat with terms and offers archive instead', async () => {
    route(
      'DELETE',
      '/api/seats/mitzo',
      {
        status: 'refused',
        code: 'seat_in_use',
        message: 'This seat has 3 terms. Archive it instead to keep its history',
      },
      409,
    );
    route('POST', '/api/seats/mitzo/archive', { ...seatSummaryFixture.seat, archivedAt: 9 });
    render(<SeatManagerDialog onClose={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Mitzo' }));
    const confirm = screen.getByRole('group', { name: 'Delete Mitzo' });
    expect(within(confirm).getByText(/This can’t be undone/)).toBeTruthy();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete Mitzo' }));
    await settle();
    expect(within(confirm).getByRole('alert').textContent).toBe(
      'This seat has 3 terms. Archive it instead to keep its history',
    );
    fireEvent.click(within(confirm).getByRole('button', { name: 'Archive Mitzo instead' }));
    await settle();
    expect(posted('POST', '/api/seats/mitzo/archive')).toEqual([{}]);
    expect(screen.getByRole('status').textContent).toMatch(/Mitzo is archived/);
    expect(screen.queryByRole('group', { name: 'Delete Mitzo' })).toBeNull();
  });

  it('deletes an unused seat and restores an archived one', async () => {
    route('DELETE', '/api/seats/personal-cos', { status: 'deleted', seat: 'personal-cos' });
    route('POST', '/api/seats/old-cos/unarchive', { ...archivedSeat.seat, archivedAt: null });
    render(<SeatManagerDialog onClose={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Personal CoS' }));
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Delete Personal CoS' })).getByRole('button', {
        name: 'Delete Personal CoS',
      }),
    );
    await settle();
    expect(api.calls.some((call) => call.method === 'DELETE')).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('Personal CoS was deleted.');
    fireEvent.click(screen.getByRole('button', { name: 'Restore Old CoS' }));
    await settle();
    expect(posted('POST', '/api/seats/old-cos/unarchive')).toEqual([{}]);
  });

  it('offers to add the first seat when there are none, and reports an unavailable store', async () => {
    route('GET', '/api/seats?include=archived', { seats: [] });
    render(<SeatManagerDialog onClose={() => {}} />);
    await settle();
    expect(screen.getByText(/No seats\. Today and Chats show none/)).toBeTruthy();
    cleanup();
    route('GET', '/api/seats?include=archived', { status: 'failed' }, 503);
    render(<SeatManagerDialog onClose={() => {}} />);
    await settle();
    expect(screen.getByRole('alert').textContent).toMatch(/couldn’t read the seat store/);
  });
});

describe('Seat editor', () => {
  it('creates a personal seat with its policies; personal reads personal data only', async () => {
    route('POST', '/api/seats', { ...personalSeatFixture.seat, id: 'health-cos' }, 201);
    render(<SeatEditorDialog seatId={null} back="manage" onClose={() => {}} />);
    await settle();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Health CoS' } });
    fireEvent.change(screen.getByLabelText('Scope: what this seat owns'), {
      target: { value: 'Training and diet' },
    });
    fireEvent.click(screen.getByRole('radio', { name: /Personal/ }));
    expect(screen.getByText('Personal only. A personal seat can’t read work data.')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /Also read personal data/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('New term'), { target: { value: 'manual' } });
    fireEvent.change(screen.getByLabelText('At context use'), { target: { value: '60' } });
    // Latest revision of each saved profile, by name.
    const profile = screen.getByLabelText('Symposium profile (optional)');
    expect([...(profile as HTMLSelectElement).options].map((option) => option.text)).toEqual([
      'None',
      'Health coach',
    ]);
    fireEvent.change(profile, { target: { value: 'coach' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add seat' }));
    await settle();
    expect(posted('POST', '/api/seats')).toEqual([
      {
        repositories: [],
        title: 'Health CoS',
        scope: 'Training and diet',
        seatClass: 'personal',
        readableLabels: ['personal'],
        rotation: { mode: 'manual', contextPercent: 60 },
        workerRotation: { mode: 'auto', contextPercent: 65, compactions: 10 },
        reviewerAutoStart: null,
        symposiumProfileId: 'coach',
      },
    ]);
    expect(dialogs.openSeatManager).toHaveBeenCalled();
  });

  it('edits with the starting revision, fixes the class once there is history, and keeps refusals visible', async () => {
    const detail: SeatDetail = {
      ...seatSummaryFixture,
      seat: { ...seatSummaryFixture.seat, revision: 4 },
      terms: [],
      predecessors: [],
      readableLabels: ['work', 'personal'],
      history: { terms: 3, ledgerWrites: 10, chats: 4, predecessors: 0, bindingRequests: 0 },
    };
    route('GET', '/api/seats/mitzo', detail);
    route('PATCH', '/api/seats/mitzo', { status: 'refused', code: 'seat_revision_conflict' }, 409);
    render(<SeatEditorDialog seatId="mitzo" back="info" onClose={() => {}} />);
    await settle();
    expect(screen.getByRole('heading', { name: 'Edit Mitzo' })).toBeTruthy();
    // Disabled through its fieldset, so the class can't change.
    expect(screen.getByRole('radio', { name: /Personal/ }).matches(':disabled')).toBe(true);
    expect(screen.getByText(/already has history, so its class is fixed/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Mitzo PO' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Also read personal data/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(posted('PATCH', '/api/seats/mitzo')).toEqual([
      {
        repositories: [],
        title: 'Mitzo PO',
        scope: seatSummaryFixture.seat.scope,
        readableLabels: ['work'],
        rotation: { mode: 'auto', contextPercent: 75 },
        workerRotation: { mode: 'auto', contextPercent: 65, compactions: 10 },
        reviewerAutoStart: null,
        symposiumProfileId: null,
        expectedRevision: 4,
      },
    ]);
    expect(screen.getByRole('alert').textContent).toBe(
      'The seat changed while you were editing. Reopen it and try again.',
    );
    expect(dialogs.openSeatInfo).not.toHaveBeenCalled();
  });

  it('saves the worker rotation rule and keeps a refused one as a draft', async () => {
    const detail: SeatDetail = {
      ...seatSummaryFixture,
      terms: [],
      predecessors: [],
      readableLabels: ['work', 'personal'],
    };
    route('GET', '/api/seats/mitzo', detail);
    route(
      'PATCH',
      '/api/seats/mitzo',
      {
        status: 'refused',
        code: 'seat_invalid',
        message: 'workerRotation.compactions: Too big: expected number to be <=50',
        field: 'workerRotation',
      },
      400,
    );
    render(<SeatEditorDialog seatId="mitzo" back="info" onClose={() => {}} />);
    await settle();
    fireEvent.change(screen.getByLabelText('Worker rotation'), { target: { value: 'manual' } });
    fireEvent.change(screen.getByLabelText('Worker context limit (%)'), {
      target: { value: '82' },
    });
    fireEvent.change(screen.getByLabelText('Or after compactions'), { target: { value: '12' } });
    expect(screen.getByText(/the flush turn itself uses context/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(posted('PATCH', '/api/seats/mitzo').at(-1)).toMatchObject({
      workerRotation: { mode: 'manual', contextPercent: 82, compactions: 12 },
    });
    expect(screen.getByRole('alert')).toBeTruthy();
    // The draft stays for the operator to fix.
    expect(screen.getByLabelText('Worker context limit (%)')).toHaveProperty('value', '82');
    expect(screen.getByLabelText('Or after compactions')).toHaveProperty('value', '12');
    expect(dialogs.openSeatInfo).not.toHaveBeenCalled();
  });

  it('edits owned repositories and merge order, and keeps a merge-order refusal visible', async () => {
    route('GET', '/api/seats/mitzo', {
      ...seatSummaryFixture,
      seat: {
        ...seatSummaryFixture.seat,
        revision: 2,
        repositories: [{ repo: 'dimakis/mitzo', mergeOrder: true }],
      },
      terms: [],
      predecessors: [],
      readableLabels: ['work', 'personal'],
    });
    render(<SeatEditorDialog seatId="mitzo" back="info" onClose={() => {}} />);
    await settle();
    const first = screen.getByRole('group', { name: 'Repository 1' });
    expect(
      (within(first).getByLabelText(/Repository \(owner\/name\)/) as HTMLInputElement).value,
    ).toBe('dimakis/mitzo');
    expect(
      (
        within(first).getByRole('checkbox', {
          name: /Sequences landing turns here/,
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add a repository' }));
    const second = screen.getByRole('group', { name: 'Repository 2' });
    // A malformed repository is refused before anything is sent.
    fireEvent.change(within(second).getByLabelText(/Repository \(owner\/name\)/), {
      target: { value: 'not a repo' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(screen.getByRole('alert').textContent).toBe('Write each repository as owner/name.');
    expect(posted('PATCH', '/api/seats/mitzo')).toEqual([]);
    fireEvent.change(within(second).getByLabelText(/Repository \(owner\/name\)/), {
      target: { value: ' dimakis/mgmt ' },
    });
    fireEvent.change(within(second).getByLabelText(/Paths/), {
      target: { value: 'mgmt_lib/pr_merge_gate.py, , docs/ ' },
    });
    fireEvent.click(within(second).getByRole('checkbox', { name: /Sequences landing turns here/ }));
    route(
      'PATCH',
      '/api/seats/mitzo',
      {
        status: 'refused',
        code: 'seat_merge_order_conflict',
        message:
          'The Mitzo Core seat already sequences landing turns in dimakis/mgmt; turn it off there first',
      },
      409,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(posted('PATCH', '/api/seats/mitzo')[0]).toMatchObject({
      repositories: [
        { repo: 'dimakis/mitzo', mergeOrder: true },
        { repo: 'dimakis/mgmt', paths: ['mgmt_lib/pr_merge_gate.py', 'docs/'], mergeOrder: true },
      ],
      expectedRevision: 2,
    });
    expect(screen.getByRole('alert').textContent).toMatch(/Mitzo Core seat already sequences/);
    // Remove has an accessible name and drops the row.
    fireEvent.click(screen.getByRole('button', { name: 'Remove dimakis/mgmt' }));
    expect(screen.queryByRole('group', { name: 'Repository 2' })).toBeNull();
    // A row with paths or merge order but no repository is refused, not dropped.
    fireEvent.click(screen.getByRole('button', { name: 'Add a repository' }));
    const blank = screen.getByRole('group', { name: 'Repository 2' });
    fireEvent.click(within(blank).getByRole('checkbox', { name: /Sequences landing turns here/ }));
    const sent = posted('PATCH', '/api/seats/mitzo').length;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(screen.getByRole('alert').textContent).toBe('Write each repository as owner/name.');
    expect(posted('PATCH', '/api/seats/mitzo')).toHaveLength(sent);
    // A wholly empty row is simply left out.
    fireEvent.click(within(blank).getByRole('checkbox', { name: /Sequences landing turns here/ }));
    route('PATCH', '/api/seats/mitzo', {
      ...seatSummaryFixture.seat,
      repositories: [{ repo: 'dimakis/mitzo', mergeOrder: true }],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(posted('PATCH', '/api/seats/mitzo').at(-1)).toMatchObject({
      repositories: [{ repo: 'dimakis/mitzo', mergeOrder: true }],
    });
  });

  it('has no Telos item id field and never sends or clears the seat’s item', async () => {
    route('GET', '/api/seats/mitzo', {
      ...seatSummaryFixture,
      terms: [],
      predecessors: [],
      readableLabels: ['work', 'personal'],
    });
    route('PATCH', '/api/seats/mitzo', seatSummaryFixture.seat);
    render(<SeatEditorDialog seatId="mitzo" back="info" onClose={() => {}} />);
    await settle();
    expect(screen.queryByLabelText(/Telos item/)).toBeNull();
    expect(screen.queryByPlaceholderText(/Telos item id/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(posted('PATCH', '/api/seats/mitzo')[0]).not.toHaveProperty('telosItemId');
    expect(dialogs.openSeatInfo).toHaveBeenCalledWith('mitzo');
  });

  it('sends reviewerAutoStart null when the toggle is off', async () => {
    route('GET', '/api/seats/mitzo', {
      ...seatSummaryFixture,
      terms: [],
      predecessors: [],
      readableLabels: ['work', 'personal'],
    });
    route('PATCH', '/api/seats/mitzo', seatSummaryFixture.seat);
    render(<SeatEditorDialog seatId="mitzo" back="info" onClose={() => {}} />);
    await settle();
    // Off by default, and the fields stay hidden.
    expect(
      (
        screen.getByRole('checkbox', {
          name: /Start reviewers without a card/,
        }) as HTMLInputElement
      ).checked,
    ).toBe(false);
    expect(screen.queryByLabelText('Reviewer account')).toBeNull();
    expect(
      screen.getByText(/Off is the default: every reviewer proposal is an approval card/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(posted('PATCH', '/api/seats/mitzo')[0]).toMatchObject({ reviewerAutoStart: null });
  });

  it('round-trips a stored policy verbatim, including its routing revision and reasoning effort', async () => {
    // The account reference matches the inventory fixture; the routing revision
    // is a realistic account-catalog revision, not the agent profile revision.
    const policy = {
      account: {
        accountId: 'personal',
        provider: 'openai-codex',
        profileRevision: 'routing-r1',
        model: 'luna-fixture',
        reasoningEffort: 'high',
      },
      maxConcurrent: 2,
      idleMinutes: 20,
      cardLapseMinutes: 45,
    };
    route('GET', '/api/seats/mitzo', {
      ...seatSummaryFixture,
      seat: { ...seatSummaryFixture.seat, reviewerAutoStart: policy },
      terms: [],
      predecessors: [],
      readableLabels: ['work', 'personal'],
    });
    route('PATCH', '/api/seats/mitzo', seatSummaryFixture.seat);
    render(<SeatEditorDialog seatId="mitzo" back="info" onClose={() => {}} />);
    await settle();
    // An existing policy opens enabled with its values.
    expect(
      (
        screen.getByRole('checkbox', {
          name: /Start reviewers without a card/,
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
    expect((screen.getByLabelText('Reviewer account') as HTMLSelectElement).value).toBe(
      'personal::routing-r1',
    );
    expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('luna-fixture');
    expect((screen.getByLabelText('At most') as HTMLSelectElement).value).toBe('2');
    expect((screen.getByLabelText('Idle stop (minutes)') as HTMLInputElement).value).toBe('20');
    expect((screen.getByLabelText('Card lapse (minutes)') as HTMLInputElement).value).toBe('45');
    // A save that only edits another section leaves the policy untouched:
    // routing revision and reasoning effort survive, and no field is rewritten.
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Mitzo PO' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(posted('PATCH', '/api/seats/mitzo')[0]).toMatchObject({
      title: 'Mitzo PO',
      reviewerAutoStart: policy,
    });
    // Editing a bound leaves the account reference alone too.
    fireEvent.change(screen.getByLabelText('Idle stop (minutes)'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(posted('PATCH', '/api/seats/mitzo')[1]).toMatchObject({
      reviewerAutoStart: { ...policy, idleMinutes: 30 },
    });
    // Turning it off sends null.
    fireEvent.click(screen.getByRole('checkbox', { name: /Start reviewers without a card/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(posted('PATCH', '/api/seats/mitzo')[2]).toMatchObject({ reviewerAutoStart: null });
  });

  it('repicks the account from the inventory, and refuses an enabled policy with no account', async () => {
    // A stale reference the inventory no longer lists stays visible, then a
    // fresh pick sends the inventory account reference, like New chat.
    const stale = {
      account: {
        accountId: 'old-codex',
        provider: 'openai-codex',
        profileRevision: 'routing-r0',
        model: 'old-model',
        reasoningEffort: 'high',
      },
      maxConcurrent: 3,
      idleMinutes: 30,
      cardLapseMinutes: 30,
    };
    route('GET', '/api/seats/mitzo', {
      ...seatSummaryFixture,
      seat: { ...seatSummaryFixture.seat, reviewerAutoStart: stale },
      terms: [],
      predecessors: [],
      readableLabels: ['work', 'personal'],
    });
    route('PATCH', '/api/seats/mitzo', seatSummaryFixture.seat);
    render(<SeatEditorDialog seatId="mitzo" back="info" onClose={() => {}} />);
    await settle();
    const account = screen.getByLabelText('Reviewer account') as HTMLSelectElement;
    const model = screen.getByLabelText('Model') as HTMLSelectElement;
    expect(account.value).toBe('__kept__');
    expect([...account.options].map((option) => option.text)).toContain(
      'old-codex (not in the current inventory)',
    );
    expect(model.value).toBe('__kept__');
    // Picking the inventory account sends its routing revision and a model
    // from its list; the stale reasoning effort does not carry over.
    fireEvent.change(account, { target: { value: 'personal::routing-r1' } });
    expect(model.value).toBe('luna-fixture');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(posted('PATCH', '/api/seats/mitzo')[0]).toMatchObject({
      reviewerAutoStart: {
        account: {
          accountId: 'personal',
          provider: 'openai-codex',
          profileRevision: 'routing-r1',
          model: 'luna-fixture',
        },
        maxConcurrent: 3,
        idleMinutes: 30,
        cardLapseMinutes: 30,
      },
    });
  });

  it('offers only Codex accounts that have a local route', async () => {
    // The reviewer always launches on this Mac (server/reviewer-auto-start.ts),
    // so neither an OpenShell-only account nor a route that pins itself to
    // OpenShell is offered, whatever its target.
    const inventory = localInventoryFixture();
    inventory.accounts.push(
      {
        account: {
          accountId: 'cloud-codex',
          provider: 'openai-codex',
          profileRevision: 'routing-r2',
        },
        label: 'Cloud ChatGPT',
        models: [{ id: 'cloud-model', label: 'Cloud model' }],
        modelDiscovery: { source: 'configured', stale: false },
      },
      {
        account: {
          accountId: 'pinned-codex',
          provider: 'openai-codex',
          profileRevision: 'routing-r3',
        },
        label: 'Pinned ChatGPT',
        models: [{ id: 'pinned-model', label: 'Pinned model' }],
        modelDiscovery: { source: 'configured', stale: false },
      },
    );
    inventory.targets.push({
      targetId: 'shell',
      targetRevision: 'target-r2',
      label: 'OpenShell',
      location: 'openshell',
      harness: 'codex',
    });
    inventory.routes.push(
      {
        account: {
          accountId: 'cloud-codex',
          provider: 'openai-codex',
          profileRevision: 'routing-r2',
        },
        targetId: 'shell',
        harness: 'codex',
        modes: ['ask', 'agent', 'auto'],
      },
      {
        // The target is the local Mac, but the route itself pins OpenShell.
        account: {
          accountId: 'pinned-codex',
          provider: 'openai-codex',
          profileRevision: 'routing-r3',
        },
        targetId: 'mac',
        location: 'openshell',
        harness: 'codex',
        modes: ['ask', 'agent', 'auto'],
      },
    );
    route('GET', '/api/chat/runtime/capabilities?workspaceDefaults=1', inventory);
    route('GET', '/api/seats/mitzo', {
      ...seatSummaryFixture,
      terms: [],
      predecessors: [],
      readableLabels: ['work', 'personal'],
    });
    render(<SeatEditorDialog seatId="mitzo" back="info" onClose={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole('checkbox', { name: /Start reviewers without a card/ }));
    await settle();
    const account = screen.getByLabelText('Reviewer account') as HTMLSelectElement;
    expect([...account.options].map((option) => option.text)).toEqual([
      'Choose an account',
      'Personal ChatGPT',
    ]);
  });

  it('refuses to enable the policy without a picked account or model', async () => {
    route('GET', '/api/seats/mitzo', {
      ...seatSummaryFixture,
      terms: [],
      predecessors: [],
      readableLabels: ['work', 'personal'],
    });
    route('PATCH', '/api/seats/mitzo', seatSummaryFixture.seat);
    render(<SeatEditorDialog seatId="mitzo" back="info" onClose={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole('checkbox', { name: /Start reviewers without a card/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle();
    expect(screen.getByRole('alert').textContent).toMatch(/Choose a reviewer account and model/);
    expect(posted('PATCH', '/api/seats/mitzo')).toEqual([]);
  });

  it('labels the Symposium profile field as stored but unused', async () => {
    render(<SeatEditorDialog seatId={null} back="manage" onClose={() => {}} />);
    await settle();
    expect(screen.getByText('Stored only; not used yet.')).toBeTruthy();
  });
});

describe('Seat meter', () => {
  it('ticks and warns at the seat’s own rotation threshold', () => {
    const { container } = render(<SeatMeter percentage={52} threshold={60} />);
    const meter = container.querySelector('.seat-meter') as HTMLElement;
    expect(meter.hasAttribute('data-warn')).toBe(true);
    expect(
      (meter.querySelector('b') as HTMLElement).style.getPropertyValue('--seat-meter-tick'),
    ).toBe('60%');
    cleanup();
    const standard = render(<SeatMeter percentage={52} />).container.querySelector('.seat-meter');
    expect(standard?.hasAttribute('data-warn')).toBe(false);
  });
});
