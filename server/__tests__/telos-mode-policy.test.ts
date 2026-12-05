import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPermissionHandler,
  onPermissionAudit,
  resolvePending,
  type PermissionAuditEvent,
} from '@mitzo/harness';
import { decideTelosApproval, type TelosApprovalConsent } from '../telos-approval-policy.js';
import {
  classifyTelosOperation,
  telosModeDecision,
  type TelosOperationClass,
} from '../telos-operation-policy.js';
import { capabilityFixture } from './fixtures/session-capabilities.js';

const rev = 'a'.repeat(64);
const note = { itemId: 'item', requestId: 'r', expectedRevision: rev, note: 'Evidence' };
const child = {
  parentId: 'item',
  expectedParentRevision: rev,
  requestId: 'c',
  summary: 'Child',
  intent: 'I',
  rationale: 'R',
  acceptanceCriteria: ['A'],
  note: 'N',
};

/** [tool, input, facts, class] for every route spelling the adapters pass. */
const CASES: Array<[string, Record<string, unknown>, TelosApprovalConsent, TelosOperationClass]> = [
  ['TelosGetItem', { itemId: 'item' }, {}, 'read'],
  ['mcp__telos__TelosManageItem', { operation: 'read', itemId: 'item' }, {}, 'read'],
  ['TelosWorkControl', { command: { operation: 'inbox', itemId: 'item' } }, {}, 'read'],
  ['TelosUpdateItem', note, {}, 'progress_note'],
  ['mcp__telos__TelosUpdateItem', { ...note, status: 'completed' }, {}, 'progress_status'],
  ['TelosManageItem', { operation: 'update', ...note }, {}, 'progress_note'],
  ['TelosManageItem', { operation: 'update', ...note, status: 'active' }, {}, 'progress_status'],
  ['TelosSaveArtifact', { itemId: 'item' }, {}, 'artifact_save'],
  ['TelosCreateChild', child, { linkedParent: true }, 'child_linked'],
  ['TelosCreateChild', child, { linkedParent: false }, 'create_other'],
  ['TelosCreateChild', child, {}, 'create_other'],
  ['TelosCreateFeature', { requestId: 'f' }, {}, 'create_other'],
  ['TelosManageItem', { operation: 'edit', ...note, summary: 'Scope' }, {}, 'governed'],
  ['TelosManageItem', { operation: 'archive', itemId: 'item' }, {}, 'governed'],
  ['TelosManageItem', { operation: 'unarchive', itemId: 'item' }, {}, 'governed'],
  ['TelosManageItem', { operation: 'restore', itemId: 'item' }, {}, 'governed'],
  ['TelosManageTeam', { operation: 'link', itemId: 'item' }, {}, 'governed'],
  ['TelosManageTeam', { operation: 'replace', itemId: 'item' }, {}, 'governed'],
  ['TelosStartSlice', { itemId: 'item', execute: true }, {}, 'governed'],
  ['TelosWorkControl', { command: { operation: 'request' } }, {}, 'governed'],
  ['TelosCreateSession', { itemId: 'item', replaceOwner: true }, {}, 'governed'],
  ['TelosAdoptSource', { itemId: 'item' }, {}, 'governed'],
  ['TelosCreateOutcome', { summary: 'O' }, {}, 'governed'],
  ['TelosSomethingNew', {}, {}, 'governed'],
];

const audits: PermissionAuditEvent[] = [];
const stopAudit = onPermissionAudit((event) => audits.push(event));
afterEach(() => audits.splice(0));
afterAll(stopAudit);

function harness(mode: 'ask' | 'agent' | 'auto') {
  const f = capabilityFixture();
  f.session.mode = mode;
  const cards = () => f.sent.filter((event) => event.type === 'permission_request');
  const decide = (
    name: string,
    input: Record<string, unknown>,
    consent: TelosApprovalConsent = {},
    signal = AbortSignal.timeout(5_000),
  ) =>
    decideTelosApproval(
      f.session,
      name,
      input,
      (scope) =>
        buildPermissionHandler('one', f.registry)(name, input, {
          signal,
          toolUseID: `${name}:${JSON.stringify(input)}`,
          forcePrompt: true,
          allowSessionGrant: false,
          approvalScope: 'request',
          ...scope,
        }),
      consent,
    );
  return { ...f, cards, decide };
}

describe('classifier', () => {
  it.each(CASES)('classifies %s %j', (name, input, facts, expected) => {
    expect(classifyTelosOperation(name, input, facts)).toBe(expected);
  });

  it('admits only routine classes and never governed work, in any mode', () => {
    expect(
      (['ask', 'agent', 'auto'] as const).map((mode) =>
        (
          [
            'read',
            'progress_note',
            'progress_status',
            'artifact_save',
            'child_linked',
            'create_other',
            'governed',
          ] as const
        ).filter((c) => telosModeDecision(mode, c) === 'auto'),
      ),
    ).toEqual([
      [],
      ['read', 'progress_note'],
      ['read', 'progress_note', 'progress_status', 'artifact_save', 'child_linked'],
    ]);
  });
});

describe('shared permission handler', () => {
  it('Auto: progress, artifact saves and linked children proceed without a card and leave a policy audit', async () => {
    const f = harness('auto');
    for (const [name, input, consent] of CASES.filter(([, , , c]) => c !== 'read').filter(
      ([n, i, c]) => telosModeDecision('auto', classifyTelosOperation(n, i, c)) === 'auto',
    )) {
      expect(await f.decide(name, input, consent)).toMatchObject({
        behavior: 'allow',
        updatedInput: input,
      });
    }
    expect(f.cards()).toHaveLength(0);
    expect(f.session.sessionAllowList.size).toBe(0);
    const policy = audits.filter((event) => event.phase === 'policy');
    expect(policy.map((event) => event.approvalScope)).toEqual([
      'telos-mode:auto:progress_note',
      'telos-mode:auto:progress_status',
      'telos-mode:auto:progress_note',
      'telos-mode:auto:progress_status',
      'telos-mode:auto:artifact_save',
      'telos-mode:auto:child_linked',
    ]);
    expect(policy.every((event) => event.sessionId === 'one' && event.outcome === 'allowed')).toBe(
      true,
    );
  });

  it.each(CASES.filter(([, , , c]) => c === 'governed' || c === 'create_other'))(
    'Auto still cards %s %j',
    async (name, input, consent) => {
      const f = harness('auto');
      const pending = f.decide(name, input, consent);
      await vi.waitFor(() => expect(f.cards()).toHaveLength(1));
      resolvePending(String(f.cards()[0].permId), 'deny');
      expect(await pending).toMatchObject({ behavior: 'deny' });
      expect(audits.some((event) => event.phase === 'policy')).toBe(false);
    },
  );

  it('Agent: notes proceed; status changes, saves and linked children keep their card', async () => {
    const f = harness('agent');
    expect(await f.decide('TelosManageItem', { operation: 'update', ...note })).toMatchObject({
      behavior: 'allow',
    });
    expect(f.cards()).toHaveLength(0);
    for (const [name, input, consent] of [
      ['TelosUpdateItem', { ...note, status: 'completed' }, {}],
      ['TelosSaveArtifact', { itemId: 'item' }, {}],
      ['TelosCreateChild', child, { linkedParent: true }],
    ] as const) {
      const pending = f.decide(name, input, consent);
      await vi.waitFor(() => expect(f.cards()).toHaveLength(1));
      resolvePending(String(f.cards()[0].permId), 'once');
      expect(await pending).toMatchObject({ behavior: 'allow' });
      f.sent.splice(0);
    }
  });

  it('Ask: every mutation is denied without a card', async () => {
    const f = harness('ask');
    for (const [name, input, consent, c] of CASES)
      if (c !== 'read')
        expect(await f.decide(name, input, consent)).toMatchObject({ behavior: 'deny' });
    expect(f.cards()).toHaveLength(0);
  });

  it('a mode change takes effect on the next call', async () => {
    const f = harness('auto');
    const status = { ...note, status: 'completed' };
    expect(await f.decide('TelosUpdateItem', status)).toMatchObject({ behavior: 'allow' });
    f.session.mode = 'agent';
    const carded = f.decide('TelosUpdateItem', status);
    await vi.waitFor(() => expect(f.cards()).toHaveLength(1));
    resolvePending(String(f.cards()[0].permId), 'deny');
    expect(await carded).toMatchObject({ behavior: 'deny' });
    f.session.mode = 'ask';
    expect(await f.decide('TelosUpdateItem', note)).toMatchObject({ behavior: 'deny' });
    f.session.mode = 'auto';
    expect(await f.decide('TelosUpdateItem', status)).toMatchObject({ behavior: 'allow' });
    expect(f.cards()).toHaveLength(1);
  });

  it('a downgrade observed inside the handler falls back to the card', async () => {
    const f = harness('auto');
    const input = { itemId: 'item' };
    const handler = buildPermissionHandler('one', f.registry);
    const pending = decideTelosApproval(f.session, 'TelosSaveArtifact', input, (scope) => {
      // A pending lower mode becomes effective while the shared checks run.
      if (scope.hostPolicy) f.session.pendingPermissionModes = new Map([[Symbol(), 'agent']]);
      return handler('TelosSaveArtifact', input, {
        signal: AbortSignal.timeout(5_000),
        toolUseID: 'downgrade',
        forcePrompt: true,
        allowSessionGrant: false,
        approvalScope: 'request',
        ...scope,
      });
    });
    await vi.waitFor(() => expect(f.cards()).toHaveLength(1));
    resolvePending(String(f.cards()[0].permId), 'deny');
    expect(await pending).toMatchObject({ behavior: 'deny' });
    expect(audits.some((event) => event.phase === 'policy')).toBe(false);
  });

  it('revoked session authority still denies an Auto progress write', async () => {
    const f = harness('auto');
    f.registry.remove('one');
    expect(await f.decide('TelosUpdateItem', note)).toMatchObject({ behavior: 'deny' });
    const g = harness('auto');
    const controller = new AbortController();
    controller.abort();
    expect(await g.decide('TelosUpdateItem', note, {}, controller.signal)).toMatchObject({
      behavior: 'deny',
    });
    expect(audits.some((event) => event.phase === 'policy')).toBe(false);
  });
});
