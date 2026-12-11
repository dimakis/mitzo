import { afterEach, expect, it, vi } from 'vitest';

const logged = vi.hoisted(() => [] as Array<{ level: string; msg: string; fields: object }>);
vi.mock('../logger.js', () => ({
  createLogger: (module: string) =>
    Object.fromEntries(
      ['debug', 'info', 'warn', 'error'].map((level) => [
        level,
        (msg: string, fields: object = {}) => {
          if (module === 'auth') logged.push({ level, msg, fields });
        },
      ]),
    ),
}));

const {
  login,
  authenticateToken,
  registerAuthSession,
  revokeAuthSession,
  invalidateRelayedAuthSession,
  setAuthRevocationStore,
} = await import('../auth.js');

/** Durable revocation reads succeed unless a test makes them fail. */
let revocationReadFails = false;
setAuthRevocationStore({
  isAuthSessionRevoked: () => {
    if (revocationReadFails) throw Error('durable revocation read failed');
    return false;
  },
  revokeAuthSession() {},
});

afterEach(() => {
  vi.useRealTimers();
  revocationReadFails = false;
  logged.length = 0;
});

// 9 Dec 2026, 00:39: a login expired, the runtimes of 30 chats ended with it,
// and nothing in the log recorded the login.
it('logs login creation, and warns when a login with registered chats expires', async () => {
  vi.useFakeTimers();
  const token = (await login(process.env.AUTH_PASSPHRASE!))!;
  const session = (await authenticateToken(token))!;
  expect(logged).toEqual([
    {
      level: 'info',
      msg: 'Operator login created',
      fields: expect.objectContaining({
        code: 'operator_login_created',
        loginRef: expect.stringMatching(/^[0-9a-f]{12}$/),
        expiresAt: new Date(session.expiresAt).toISOString(),
        maxAgeHours: expect.any(Number),
      }),
    },
  ]);
  const registered = vi.fn();
  registerAuthSession(session, registered);
  registerAuthSession(session, vi.fn());
  await vi.advanceTimersByTimeAsync(session.expiresAt - Date.now() + 1);
  expect(registered).toHaveBeenCalledWith('expired');
  expect(logged.at(-1)).toEqual({
    level: 'warn',
    msg: 'Operator login expired',
    fields: expect.objectContaining({ code: 'operator_login_expired', bound: 2 }),
  });
  expect(JSON.stringify(logged)).not.toContain(session.id);
  expect(JSON.stringify(logged)).not.toContain(token);
});

it('logs a revocation nothing was registered on at info, not warn', async () => {
  const session = (await authenticateToken((await login(process.env.AUTH_PASSPHRASE!))!))!;
  revokeAuthSession(session);
  expect(logged.at(-1)).toEqual({
    level: 'info',
    msg: 'Operator login revoked',
    fields: expect.objectContaining({ code: 'operator_login_revoked', bound: 0 }),
  });
});

it('still signs in, and warns with a stable code, when the revocation store read fails', async () => {
  const retained = (await authenticateToken((await login(process.env.AUTH_PASSPHRASE!))!))!;
  revocationReadFails = true;
  const token = await login(process.env.AUTH_PASSPHRASE!);
  expect(typeof token).toBe('string');
  expect(logged.at(-1)).toEqual({
    level: 'warn',
    msg: 'Operator login created; other current logins unknown',
    fields: expect.objectContaining({
      code: 'operator_login_created',
      loginRef: expect.stringMatching(/^[0-9a-f]{12}$/),
      otherCurrentLogins: null,
      countStage: 'revocation_read',
      countCode: 'auth_revocation_read_failed',
      countFailure: 'Error',
    }),
  });
  expect(JSON.stringify(logged)).not.toContain(retained.id);
  expect(JSON.stringify(logged)).not.toContain(token);
});

it('logs a relayed invalidation (Symposium custodian) without an expiry or an operator revocation', async () => {
  const session = (await authenticateToken((await login(process.env.AUTH_PASSPHRASE!))!))!;
  registerAuthSession(session, vi.fn());
  logged.length = 0;
  // As the custodian's invalidate(id) does: only the ID is relayed.
  invalidateRelayedAuthSession({
    id: session.id,
    expiresAt: Date.now() + 365 * 24 * 3_600_000,
  });
  expect(logged).toEqual([
    {
      level: 'info',
      msg: 'Relayed operator login invalidation applied',
      fields: {
        code: 'operator_login_invalidation_relayed',
        loginRef: expect.stringMatching(/^[0-9a-f]{12}$/),
        bound: 1,
      },
    },
  ]);
});
