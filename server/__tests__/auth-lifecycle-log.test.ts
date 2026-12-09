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

const { login, authenticateToken, registerAuthSession, revokeAuthSession } =
  await import('../auth.js');

afterEach(() => {
  vi.useRealTimers();
  logged.length = 0;
});

// 9 Dec 2026, 00:39: a login ended and stopped 30 chats with nothing in the log.
it('logs login creation, and warns when a login that chats rely on expires', async () => {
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
  const stopped = vi.fn();
  registerAuthSession(session, stopped);
  registerAuthSession(session, vi.fn());
  await vi.advanceTimersByTimeAsync(session.expiresAt - Date.now() + 1);
  expect(stopped).toHaveBeenCalledWith('expired');
  expect(logged.at(-1)).toEqual({
    level: 'warn',
    msg: 'Operator login expired',
    fields: expect.objectContaining({ code: 'operator_login_expired', bound: 2 }),
  });
  expect(JSON.stringify(logged)).not.toContain(session.id);
  expect(JSON.stringify(logged)).not.toContain(token);
});

it('logs a revocation nothing relied on at info, not warn', async () => {
  const session = (await authenticateToken((await login(process.env.AUTH_PASSPHRASE!))!))!;
  revokeAuthSession(session);
  expect(logged.at(-1)).toEqual({
    level: 'info',
    msg: 'Operator login revoked',
    fields: expect.objectContaining({ code: 'operator_login_revoked', bound: 0 }),
  });
});
