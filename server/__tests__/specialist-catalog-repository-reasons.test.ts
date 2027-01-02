import { expect, it } from 'vitest';
import {
  repositorySourceRefusals,
  specialistGrantSourcesDegraded,
} from '../specialist-consultations.js';

/** The catalog is consumed as a JSON tool result, so the refusal entry keeps a
 * stable harness/code pair and adds only the account it belongs to. */
it('names an account with no repository source and leaves assigned accounts out', () => {
  expect(
    repositorySourceRefusals([
      {
        harness: 'claude-sdk',
        accountId: 'claude-account',
        inventory: { available: true, repositories: [], reason: 'repository_scope_not_assigned' },
      },
      // The same account can appear on more than one ask route; one refusal is enough.
      {
        harness: 'claude-sdk',
        accountId: 'claude-account',
        inventory: { available: true, repositories: [], reason: 'repository_scope_not_assigned' },
      },
      {
        harness: 'codex',
        accountId: 'codex-account',
        inventory: {
          available: true,
          repositories: [{ connectionId: 'github', label: 'GitHub', repository: 'dimakis/mitzo' }],
        },
      },
    ]),
  ).toEqual([
    {
      harness: 'claude-sdk',
      accountId: 'claude-account',
      code: 'repository_scope_not_assigned',
    },
  ]);
  expect(JSON.parse(JSON.stringify(repositorySourceRefusals([])))).toEqual([]);
});

/** The facts owner catches per-harness failures itself and only logs at
 * debug, so the grant panel must read degradation from the result: without
 * this a total source outage would render as a silently empty list. */
it('flags grant sources as degraded when any runtime gap is reported', () => {
  const healthy = {
    routes: [],
    repositories: [{ connectionId: 'github', repository: 'dimakis/mitzo', accountId: 'account' }],
    sourceFacts: [
      {
        harness: 'claude-sdk',
        accountId: 'claude-account',
        inventory: {
          available: true,
          repositories: [{ connectionId: 'github', label: 'GitHub', repository: 'dimakis/mitzo' }],
        },
      },
    ],
    unavailable: [],
  };
  expect(specialistGrantSourcesDegraded(healthy)).toBe(false);
  expect(
    specialistGrantSourcesDegraded({
      ...healthy,
      unavailable: [{ harness: 'codex', code: 'route_unavailable' }],
    }),
  ).toBe(true);
  expect(
    specialistGrantSourcesDegraded({
      ...healthy,
      sourceFacts: [
        ...healthy.sourceFacts,
        {
          harness: 'codex',
          accountId: 'codex-account',
          inventory: {
            available: false,
            repositories: [],
            reason: 'repository_scope_not_assigned',
          },
        },
      ],
    }),
  ).toBe(true);
});
