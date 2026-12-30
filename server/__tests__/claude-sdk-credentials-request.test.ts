import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

// Captures sanitized diagnostics; every other logger method is a no-op.
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../logger.js', () => ({
  createLogger: () => new Proxy({}, { get: (_target, key) => (key === 'warn' ? warn : () => {}) }),
}));
import { AnthropicApiCustody } from '../anthropic-api-custody.js';
import { verifyClaudeSdkCredentialsInRequest } from '../claude-sdk-credentials.js';
import { ClaudeSubscriptionCustody } from '../claude-subscription-custody.js';
import { invalidateWorkspaceChecks, withWorkspaceCheckScope } from '../workspace-check-scope.js';
import {
  newWorkspaceCheckTally,
  withWorkspaceCheckTally,
  workspaceCheckTallyFields,
} from '../workspace-check-tally.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Real subscription custody whose native `claude auth status` counts its runs. */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-request-')));
  roots.push(root);
  const config = join(root, 'personal');
  mkdirSync(config, { mode: 0o700 });
  const status = join(root, 'status.json');
  const runs = join(root, 'runs');
  writeFileSync(runs, '');
  writeFileSync(
    status,
    JSON.stringify({
      loggedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
      email: 'person@example.test',
      subscriptionType: 'max',
    }),
  );
  const executable = join(root, 'claude');
  writeFileSync(executable, `#!/bin/sh\necho run >> "${runs}"\ncat "${status}"\n`, {
    mode: 0o700,
  });
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: root,
    CLAUDE_CONFIG_DIR: config,
    MITZO_CLAUDE_EXPECTED_EMAIL: 'person@example.test',
    MITZO_CLAUDE_EXPECTED_PLAN: 'max',
  };
  const custody = ClaudeSubscriptionCustody.capture(env, executable);
  const nativeRuns = () => readFileSync(runs, 'utf8').split('\n').filter(Boolean).length;
  return { root, config, env, custody, nativeRuns };
}
const live = () => new AbortController().signal;

it('verifies subscription sign-in natively once per request while the fence runs every call', async () => {
  const f = fixture();
  await withWorkspaceCheckScope(async () => {
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
  });
  expect(f.nativeRuns()).toBe(1);
  // The next request verifies afresh.
  await withWorkspaceCheckScope(() =>
    verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live()),
  );
  expect(f.nativeRuns()).toBe(2);
});

it('keeps reusing while other chats rewrite the shared config, but not across an account change', async () => {
  const f = fixture();
  const account = (email: string, extra: object) =>
    writeFileSync(
      join(f.config, '.claude.json'),
      JSON.stringify({ ...extra, oauthAccount: { emailAddress: email, accountUuid: email } }),
      { mode: 0o600 },
    );
  account('person@example.test', { numStartups: 1 });
  await withWorkspaceCheckScope(async () => {
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    // Live chats sharing the directory rewrite the rest of the file constantly.
    account('person@example.test', { numStartups: 2, projects: { a: {} } });
    writeFileSync(join(f.config, '.claude.json.backup'), '{}', { mode: 0o600 });
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    expect(f.nativeRuns()).toBe(1);
    // A file caught mid-rewrite is never mistaken for an unchanged sign-in.
    writeFileSync(join(f.config, '.claude.json'), '{"oauthAc', { mode: 0o600 });
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    expect(f.nativeRuns()).toBe(2);
    // An account switch is verified natively.
    account('other@example.test', { numStartups: 3 });
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    expect(f.nativeRuns()).toBe(3);
  });
});

it('verifies natively again when the sign-in files change within the request', async () => {
  const f = fixture();
  await withWorkspaceCheckScope(async () => {
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    // A login, logout or account switch records the account.
    writeFileSync(join(f.config, '.claude.json'), '{"oauthAccount":null}', { mode: 0o600 });
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    expect(f.nativeRuns()).toBe(2);
    writeFileSync(join(f.config, '.credentials.json'), '{}', { mode: 0o600 });
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    expect(f.nativeRuns()).toBe(3);
    // Unchanged files: reused again.
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    expect(f.nativeRuns()).toBe(3);
  });
});

it('fails closed on a replaced config root even after a successful check in the request', async () => {
  const f = fixture();
  await withWorkspaceCheckScope(async () => {
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    renameSync(f.config, join(f.root, 'previous'));
    mkdirSync(f.config, { mode: 0o700 });
    await expect(
      verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live()),
    ).rejects.toMatchObject({ reason: 'custody_changed' });
  });
  expect(f.nativeRuns()).toBe(1);
});

it.each(['.claude.json', '.credentials.json'])(
  'never reuses a check while %s is a symlink, whose target lstat would not track',
  async (name) => {
    const f = fixture();
    const target = join(f.root, `target-${name}`);
    writeFileSync(target, JSON.stringify({ oauthAccount: { emailAddress: 'a@example.test' } }));
    symlinkSync(target, join(f.config, name));
    await withWorkspaceCheckScope(async () => {
      await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
      writeFileSync(target, JSON.stringify({ oauthAccount: { emailAddress: 'b@example.test' } }));
      await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    });
    expect(f.nativeRuns()).toBe(2);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/not a regular file/),
      expect.objectContaining({ code: 'claude_sign_in_stamp_not_regular' }),
    );
  },
);

it('reports an unexpected account-file read failure and does not reuse its check', async () => {
  const f = fixture();
  const account = join(f.config, '.claude.json');
  writeFileSync(account, '{"oauthAccount":{}}', { mode: 0o600 });
  chmodSync(account, 0o000);
  await withWorkspaceCheckScope(async () => {
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
    await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
  });
  expect(f.nativeRuns()).toBe(2);
  expect(warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      code: 'claude_sign_in_stamp_read_failed',
      stage: 'claude_sign_in_stamp',
      errorCode: 'EACCES',
    }),
  );
  // Sanitized: no path or file content in the diagnostic.
  expect(JSON.stringify(warn.mock.calls)).not.toContain(f.root);
  chmodSync(account, 0o600);
});

it.each([
  ['nothing happens', () => {}, 1],
  ['the age bound passes', (clock: { now: number }) => void (clock.now = 5_001), 2],
  ['a permission wait settles', () => invalidateWorkspaceChecks(), 2],
] as const)(
  'rechecks a reused result after its final sign-in read when %s during that read',
  async (_label, during, expectedRuns) => {
    const f = fixture();
    const clock = { now: 0 };
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
    const original = f.custody.signInStamp.bind(f.custody);
    let reads = 0;
    const stamp = vi.spyOn(f.custody, 'signInStamp').mockImplementation(async (env) => {
      const value = await original(env);
      // The third read is the second call's final read after its reuse.
      if (++reads === 3) during(clock);
      return value;
    });
    try {
      const tally = newWorkspaceCheckTally();
      await withWorkspaceCheckTally(tally, () =>
        withWorkspaceCheckScope(async () => {
          await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
          clock.now = 4_999;
          await verifyClaudeSdkCredentialsInRequest(f.custody, f.env, 'personal', live());
        }),
      );
      expect(reads).toBe(3);
      expect(f.nativeRuns()).toBe(expectedRuns);
      // Each native run is counted as a check; a reuse only when it was relied on.
      expect(workspaceCheckTallyFields(tally)).toMatchObject({
        credentialChecks: expectedRuns,
        credentialChecksReused: expectedRuns === 1 ? 1 : 0,
      });
    } finally {
      stamp.mockRestore();
      now.mockRestore();
    }
  },
);

it('never reuses API-key custody verification', async () => {
  const verify = vi.fn(async () => {});
  const assertCurrent = vi.fn();
  const api = Object.assign(Object.create(AnthropicApiCustody.prototype), {
    verify,
    assertCurrent,
  }) as AnthropicApiCustody;
  await withWorkspaceCheckScope(async () => {
    await verifyClaudeSdkCredentialsInRequest(api, {}, 'api', live());
    await verifyClaudeSdkCredentialsInRequest(api, {}, 'api', live());
  });
  expect(verify).toHaveBeenCalledTimes(2);
  expect(assertCurrent).toHaveBeenCalledTimes(2);
});
