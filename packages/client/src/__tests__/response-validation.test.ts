import { afterEach, expect, it, vi } from 'vitest';
import { CollaborationApiClient } from '../collaboration-api.js';
import {
  ResponseValidationError,
  onResponseValidationFailure,
  parseServerResponse,
} from '../response-validation.js';
import { z } from 'zod';

const unsubscribe: Array<() => void> = [];
afterEach(() => unsubscribe.splice(0).forEach((stop) => stop()));

const group = '00000000-0000-4000-8000-000000000001';

it('turns a newer server response into a readable, reported failure', async () => {
  const listener = vi.fn();
  unsubscribe.push(onResponseValidationFailure(listener));
  // A server one release ahead adds fields this client's strict schema does not know.
  // The other missing fields push the unknown key past the issue bound unless prioritised.
  const fetch = vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify({ version: 1, collaborationId: group, futureField: [] })),
    );

  const failure = await new CollaborationApiClient(fetch).view(group).catch((e: unknown) => e);

  expect(failure).toBeInstanceOf(ResponseValidationError);
  const error = failure as ResponseValidationError;
  expect(error.message).not.toMatch(/unrecognized_keys|^\s*\[/);
  expect(error.message).toMatch(/reload|update/i);
  expect(error.route).toBe(`/api/session-collaborations/${group}/conversation`);
  expect(error.issues).toContainEqual({
    code: 'unrecognized_keys',
    path: '',
    keys: ['futureField'],
  });
  expect(error.cause).toBeInstanceOf(z.ZodError);
  expect(listener).toHaveBeenCalledExactlyOnceWith(error);
});

it('reports only structural issue metadata, never response values', () => {
  const schema = z.strictObject({ name: z.string(), nested: z.strictObject({ n: z.number() }) });
  const failure = (() => {
    try {
      parseServerResponse(
        schema,
        { name: 42, nested: { n: 'PRIVATE-VALUE' }, extra: 'PRIVATE-EXTRA' },
        '/api/example?token=SECRET',
      );
    } catch (error) {
      return error as ResponseValidationError;
    }
  })();
  expect(failure?.route).toBe('/api/example');
  const serialized = JSON.stringify(failure?.issues);
  expect(serialized).not.toContain('PRIVATE');
  expect(serialized).not.toContain('SECRET');
  expect(failure?.issues.map((issue) => issue.path).sort()).toEqual(['', 'name', 'nested.n']);
});

it('keeps non-validation failures unchanged', () => {
  const boom = new Error('boom');
  const schema = {
    parse() {
      throw boom;
    },
  };
  expect(() => parseServerResponse(schema, {}, '/api/example')).toThrow(boom);
});

it('isolates a failing listener from the original failure', () => {
  unsubscribe.push(
    onResponseValidationFailure(() => {
      throw new Error('listener failed');
    }),
  );
  expect(() => parseServerResponse(z.strictObject({}), { extra: 1 }, '/api/example')).toThrow(
    ResponseValidationError,
  );
});
