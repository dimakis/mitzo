import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  SessionRegistry,
  buildPermissionHandler,
  onPermissionAudit,
  resolvePending,
  type PermissionAuditEvent,
} from '@mitzo/harness';
import type { MitzoMode } from '@mitzo/protocol';
import { createAgentMessageApprover } from '../agent-communication-permission.js';
import { decideTelosApproval } from '../telos-approval-policy.js';
import { EventStore } from '../event-store.js';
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

describe('sub-agent and monitor tools', () => {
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

  it.each(['Agent', 'Task', 'Monitor'])('Auto admits %s without a card', async (tool) => {
    const { cards, result } = decide('auto', tool);
    expect(await result).toMatchObject({ behavior: 'allow' });
    expect(cards()).toHaveLength(0);
    expect(audits).toContainEqual(
      expect.objectContaining({ phase: 'evaluated', toolName: tool, outcome: 'allowed' }),
    );
  });

  it.each(['Agent', 'Task', 'Monitor'])('Agent mode still cards %s', async (tool) => {
    const { cards, result } = decide('agent', tool);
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

  it('Agent mode still cards a send', async () => {
    const f = fixture('agent');
    const pending = f.approve(f.input, new AbortController().signal);
    await vi.waitFor(() => expect(f.cards()).toHaveLength(1));
    expect(f.cards()[0]).toMatchObject({ title: 'Allow agent messages?' });
    resolvePending(String(f.cards()[0].permId), 'deny');
    expect((await pending).behavior).toBe('deny');
    expect(audits.filter((event) => event.phase === 'policy')).toEqual([]);
  });

  it('Ask mode still denies a send without a card', async () => {
    const f = fixture('ask');
    expect((await f.approve(f.input, new AbortController().signal)).behavior).toBe('deny');
    expect(f.cards()).toHaveLength(0);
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

  it('a host read flag cannot carry a mutation across the Ask ceiling', async () => {
    const f = capabilityFixture();
    f.session.mode = 'ask';
    const result = await buildPermissionHandler('one', f.registry)(
      'mcp__telos__TelosManageItem',
      { operation: 'archive', itemId: 'item' },
      {
        signal: AbortSignal.timeout(5_000),
        toolUseID: 'archive',
        forcePrompt: true,
        // A read flag on the host policy admits nothing once the policy lapses.
        hostPolicy: { scope: 'telos-mode:ask:read', readOnly: true, isCurrent: () => false },
      },
    );
    expect(result).toMatchObject({ behavior: 'deny' });
    expect(f.sent.filter((event) => event.type === 'permission_request')).toHaveLength(0);
  });
});
