import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  SessionRegistry,
  buildPermissionHandler,
  denyPendingBySession,
  onPermissionAudit,
  resolvePending,
  type PermissionAuditEvent,
} from '@mitzo/harness';
import type { MitzoMode } from '@mitzo/protocol';
import {
  agentMessageApprovalRefusal,
  createAgentMessageApprover,
} from '../agent-communication-permission.js';
import { decideTelosApproval } from '../telos-approval-policy.js';
import { EventStore } from '../event-store.js';
import { decideWithModeAdmission } from '../mode-admission.js';
import { capabilityFixture } from './fixtures/session-capabilities.js';

/**
 * Approval noise review (7 Dec 2026): operations Auto mode admits without a
 * card, each still leaving an audit row, while Agent and Ask keep their
 * previous behavior. Telos writes by mode are covered in telos-mode-policy.test.ts
 * and TaskExecution authorize in task-execution-tools.test.ts.
 */
const audits: PermissionAuditEvent[] = [];
const stopAudit = onPermissionAudit((event) => audits.push(event));
afterEach(() => audits.splice(0));
afterAll(stopAudit);

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

describe('sub-agent tools', () => {
  const decide = (mode: MitzoMode, tool: string) => {
    const f = capabilityFixture();
    f.session.mode = mode;
    const cards = () => f.sent.filter((event) => event.type === 'permission_request');
    const result = buildPermissionHandler('one', f.registry)(
      tool,
      { description: 'Explore', prompt: 'Read the repo' },
      { signal: AbortSignal.timeout(5_000), toolUseID: `${tool}:${mode}` },
    );
    return { f, cards, result };
  };

  it.each(['Agent', 'Task'])('Auto admits %s without a card', async (tool) => {
    const { cards, result } = decide('auto', tool);
    expect(await result).toMatchObject({ behavior: 'allow' });
    expect(cards()).toHaveLength(0);
    expect(audits).toContainEqual(
      expect.objectContaining({ phase: 'evaluated', toolName: tool, outcome: 'allowed' }),
    );
  });

  // Monitor's command skips the Bash/Shell worktree and sandbox-flag guards, so
  // it keeps its card even in Auto.
  it.each([
    ['agent', 'Agent'],
    ['agent', 'Task'],
    ['agent', 'Monitor'],
    ['auto', 'Monitor'],
  ] as const)('%s mode still cards %s', async (mode, tool) => {
    const { cards, result } = decide(mode, tool);
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    resolvePending(String(cards()[0].permId), 'deny');
    expect(await result).toMatchObject({ behavior: 'deny' });
  });

  it.each(['Agent', 'Task', 'Monitor'])('Ask mode still denies %s without a card', async (tool) => {
    const { cards, result } = decide('ask', tool);
    expect(await result).toMatchObject({ behavior: 'deny' });
    expect(cards()).toHaveLength(0);
  });
});

describe('AgentCommunication send', () => {
  function fixture(mode: MitzoMode) {
    const events = new EventStore(':memory:');
    const registry = new SessionRegistry();
    cleanups.push(
      () => registry.dispose(),
      () => events.close(),
    );
    const sent: Record<string, unknown>[] = [];
    registry.register('operator:sender', {
      sessionId: 'sender',
      transport: { send: (event) => sent.push(event), isOpen: () => true },
      abortController: new AbortController(),
      mode,
      sessionAllowList: new Set(),
      ordinaryRuntimeOwner: {
        location: 'local',
        authSessionId: 'operator-auth',
        identity: {},
        initialCommandId: 'initial',
        admit: vi.fn(async () => ({ dispatched: true })),
        retryInitial: vi.fn(async () => ({ dispatched: false })),
        close() {},
      },
    });
    const session = registry.get('operator:sender')!;
    const approve = createAgentMessageApprover({
      events,
      registry,
      conversationId: 'sender',
      toolName: 'mcp__mitzo-connections__AgentCommunication',
      assertCurrent() {},
    });
    const input = {
      operation: 'send',
      requestId: randomUUID(),
      recipientConversationId: 'peer',
      text: 'Result ready.',
    };
    const cards = () => sent.filter((event) => event.type === 'permission_request');
    return { session, approve, input, cards };
  }

  it('Auto sends without a card and records who, what and when', async () => {
    const f = fixture('auto');
    const decision = await f.approve(f.input, new AbortController().signal);
    expect(decision.behavior).toBe('allow');
    expect(f.cards()).toHaveLength(0);
    expect(audits.filter((event) => event.phase === 'policy')).toEqual([
      expect.objectContaining({
        sessionId: 'sender',
        toolName: 'mcp__mitzo-connections__AgentCommunication',
        approvalScope: 'agent-communication-mode:auto:send',
        outcome: 'allowed',
        time: expect.any(Number),
      }),
    ]);
    // Grants nothing durable: no session allowance is created.
    expect(f.session.sessionAllowList.size).toBe(0);
    expect(() => decision.assertCurrent()).not.toThrow();
  });

  it('a send Auto admitted lapses if the chat leaves Auto before delivery', async () => {
    const f = fixture('auto');
    const decision = await f.approve(f.input, new AbortController().signal);
    f.session.mode = 'agent';
    expect(() => decision.assertCurrent()).toThrow(/permission changed/);
  });

  it('a chat leaving Auto during the shared checks re-decides once through one card', async () => {
    const f = fixture('auto');
    // The approver snapshots Auto synchronously; the handler re-observes it
    // after its awaited workspace check, by which time the chat is in Agent.
    const pending = f.approve(f.input, new AbortController().signal);
    f.session.mode = 'agent';
    await vi.waitFor(() => expect(f.cards()).toHaveLength(1));
    resolvePending(String(f.cards()[0].permId), 'once');
    const decision = await pending;
    expect(decision.behavior).toBe('allow');
    expect(f.cards()).toHaveLength(1);
    expect(audits.filter((event) => event.phase === 'policy')).toEqual([]);
    // Approved by the card, not by Auto, so a later Agent mode keeps it valid.
    expect(() => decision.assertCurrent()).not.toThrow();
  });

  it('Agent mode still cards a send', async () => {
    const f = fixture('agent');
    const pending = f.approve(f.input, new AbortController().signal);
    await vi.waitFor(() => expect(f.cards()).toHaveLength(1));
    expect(f.cards()[0]).toMatchObject({ title: 'Allow agent messages?' });
    resolvePending(String(f.cards()[0].permId), 'deny');
    const decision = await pending;
    expect(decision.behavior).toBe('deny');
    expect(audits.filter((event) => event.phase === 'policy')).toEqual([]);
    // The operator's card denial is named, not hidden behind a generic refusal.
    expect(agentMessageApprovalRefusal(decision, f.input)).toMatchObject({
      code: 'approval_denied',
      stage: 'approval',
      reason: 'operator_denied',
      message: 'The exact peer message was not approved (operator_denied): User denied',
    });
  });

  it('names a card withdrawn by a session takeover, not as an operator denial', async () => {
    const f = fixture('agent');
    const pending = f.approve(f.input, new AbortController().signal);
    await vi.waitFor(() => expect(f.cards()).toHaveLength(1));
    expect(denyPendingBySession('sender')).toBe(1);
    const decision = await pending;
    expect(decision).toMatchObject({ behavior: 'deny', denialCause: 'session_takeover' });
    expect(agentMessageApprovalRefusal(decision, f.input)).toMatchObject({
      code: 'approval_denied',
      reason: 'session_takeover',
      message:
        'The exact peer message was not approved (session_takeover): Session taken over by another device',
    });
  });

  it('Ask mode still denies a send without a card, naming the Ask ceiling', async () => {
    const f = fixture('ask');
    const decision = await f.approve(f.input, new AbortController().signal);
    expect(decision).toMatchObject({ behavior: 'deny', denialCause: 'ask_mode' });
    expect(f.cards()).toHaveLength(0);
    expect(agentMessageApprovalRefusal(decision, f.input)).toMatchObject({
      code: 'approval_denied',
      reason: 'ask_mode',
      message: expect.stringContaining('Ask mode only allows read-only tools'),
    });
  });
});

describe('Telos reads in Ask mode', () => {
  const READS: Array<[string, Record<string, unknown>]> = [
    ['mcp__telos__TelosGetItem', { itemId: 'item' }],
    ['mcp__telos__TelosListItems', {}],
    ['mcp__telos__TelosSearchItems', { query: 'disk' }],
    ['mcp__telos__TelosFindArtifacts', { itemId: 'item' }],
    ['mcp__telos__TelosReadArtifact', { itemId: 'item', filename: 'spec.md' }],
    ['mcp__telos__TelosManageItem', { operation: 'read', itemId: 'item' }],
    ['mcp__telos__TelosManageTeam', { operation: 'read', itemId: 'item' }],
    ['mcp__telos__TelosWorkControl', { command: { operation: 'inbox', itemId: 'item' } }],
  ];
  const decide = (mode: MitzoMode, name: string, input: Record<string, unknown>) => {
    const f = capabilityFixture();
    f.session.mode = mode;
    const cards = () => f.sent.filter((event) => event.type === 'permission_request');
    const result = decideTelosApproval(f.session, name, input, (scope) =>
      buildPermissionHandler('one', f.registry)(name, input, {
        signal: AbortSignal.timeout(5_000),
        toolUseID: `${name}:${mode}`,
        forcePrompt: true,
        allowSessionGrant: false,
        approvalScope: 'request',
        ...scope,
      }),
    );
    return { cards, result };
  };

  it.each(READS)('Ask reads %s without a card', async (name, input) => {
    const { cards, result } = decide('ask', name, input);
    expect(await result).toMatchObject({ behavior: 'allow' });
    expect(cards()).toHaveLength(0);
    // Reads keep their single evaluated audit row and add no policy event.
    expect(audits.filter((event) => event.phase === 'policy')).toEqual([]);
    expect(audits).toContainEqual(
      expect.objectContaining({ phase: 'evaluated', toolName: name, outcome: 'allowed' }),
    );
  });

  it.each(['agent', 'auto'] as const)('%s reads stay uncarded', async (mode) => {
    for (const [name, input] of READS) {
      const { cards, result } = decide(mode, name, input);
      expect(await result).toMatchObject({ behavior: 'allow' });
      expect(cards()).toHaveLength(0);
    }
  });

  it.each([
    ['TelosManageItem', { operation: 'archive', itemId: 'item' }],
    ['TelosManageItem', { operation: 'edit', itemId: 'item', summary: 'Scope' }],
    ['TelosManageTeam', { operation: 'link', itemId: 'item' }],
    ['TelosWorkControl', { command: { operation: 'request', itemId: 'item' } }],
  ])('the Telos classifier never marks Ask %s %j as a read', async (tool, input) => {
    const { cards, result } = decide('ask', `mcp__telos__${tool}`, input);
    expect(await result).toMatchObject({ behavior: 'deny' });
    expect(cards()).toHaveLength(0);
  });

  it('a lapsed read policy denies without a card', async () => {
    const f = capabilityFixture();
    f.session.mode = 'ask';
    const result = await buildPermissionHandler('one', f.registry)(
      'mcp__telos__TelosGetItem',
      { itemId: 'item' },
      {
        signal: AbortSignal.timeout(5_000),
        toolUseID: 'lapsed',
        forcePrompt: true,
        hostPolicy: { scope: 'telos-mode:ask:read', readOnly: true, isCurrent: () => false },
      },
    );
    expect(result).toMatchObject({ behavior: 'deny' });
    expect(f.sent.filter((event) => event.type === 'permission_request')).toHaveLength(0);
  });

  it('the harness honors a read flag only for Telos tools', async () => {
    const f = capabilityFixture();
    f.session.mode = 'ask';
    const result = await buildPermissionHandler('one', f.registry)(
      'Bash',
      { command: 'rm -rf build' },
      {
        signal: AbortSignal.timeout(5_000),
        toolUseID: 'misuse',
        forcePrompt: true,
        hostPolicy: { scope: 'misuse', readOnly: true, isCurrent: () => true },
      },
    );
    expect(result).toMatchObject({
      behavior: 'deny',
      message: expect.stringMatching(/Ask mode only allows read-only tools/),
    });
    expect(f.sent.filter((event) => event.type === 'permission_request')).toHaveLength(0);
  });
});

describe('decideWithModeAdmission', () => {
  const run = (initial: MitzoMode, flipTo?: MitzoMode) => {
    const f = capabilityFixture();
    f.session.mode = initial;
    const cards = () => f.sent.filter((event) => event.type === 'permission_request');
    const result = decideWithModeAdmission(
      () => f.session.mode === 'auto',
      'test-mode:auto:op',
      (hostPolicy) =>
        buildPermissionHandler('one', f.registry)(
          'TaskExecution',
          { operation: 'authorize' },
          {
            signal: AbortSignal.timeout(5_000),
            toolUseID: randomUUID(),
            forcePrompt: true,
            allowSessionGrant: false,
            approvalScope: 'request',
            ...(hostPolicy ? { hostPolicy } : {}),
          },
        ),
    );
    // Runs after the synchronous admission snapshot, before the handler
    // re-observes it following its awaited workspace check.
    if (flipTo) f.session.mode = flipTo;
    return { cards, result };
  };

  it('admits while the predicate holds and records a policy audit', async () => {
    const { cards, result } = run('auto');
    expect(await result).toMatchObject({
      decision: { behavior: 'allow' },
      admittedByMode: true,
    });
    expect(cards()).toHaveLength(0);
    expect(audits.filter((event) => event.phase === 'policy')).toEqual([
      expect.objectContaining({ approvalScope: 'test-mode:auto:op', outcome: 'allowed' }),
    ]);
  });

  it('re-decides once through a single card when the mode lapses mid-check', async () => {
    const { cards, result } = run('auto', 'agent');
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    resolvePending(String(cards()[0].permId), 'once');
    expect(await result).toMatchObject({
      decision: { behavior: 'allow' },
      admittedByMode: false,
    });
    expect(cards()).toHaveLength(1);
    expect(audits.filter((event) => event.phase === 'policy')).toEqual([]);
  });

  it('cards without a host policy when the predicate does not hold', async () => {
    const { cards, result } = run('agent');
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    resolvePending(String(cards()[0].permId), 'deny');
    expect(await result).toMatchObject({ decision: { behavior: 'deny' }, admittedByMode: false });
  });
});
