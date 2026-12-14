import { expect, it, vi } from 'vitest';
import { RuntimeFailureSchema } from '@mitzo/protocol';

const diagnostics = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: diagnostics.warn, error: vi.fn(), debug: vi.fn() }),
}));

const { EventStore } = await import('../event-store.js');
const { reportRetainedRuntimeFailure } = await import('../retained-runtime-failure.js');
const { SessionRuntimeError } = await import('../session-runtime-error.js');
const { annotateAuthorityFailure } = await import('../runtime-failure-diagnostics.js');

it('still logs and delivers the failure when its cause chain throws during inspection', () => {
  const store = new EventStore(':memory:');
  try {
    store.upsertSession({ sessionId: 'hostile-chat', cwd: '/offline/task' });
    const cause = Error('original');
    Object.defineProperty(cause, 'stack', {
      get() {
        throw Error('stack getter failed');
      },
    });
    Object.defineProperty(cause, 'name', {
      get() {
        throw Error('name getter failed');
      },
    });
    const error = new SessionRuntimeError('recovery_unavailable', { cause });
    const deliver = vi.fn();
    reportRetainedRuntimeFailure({ store, sessionId: 'hostile-chat', error, deliver });
    expect(diagnostics.warn).toHaveBeenCalledWith(
      'Saved runtime work requires attention',
      expect.objectContaining({
        runtimeFailureCode: 'recovery_unavailable',
        diagnosticId: error.diagnosticId,
      }),
    );
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeFailure: {
          runtimeFailureCode: 'recovery_unavailable',
          diagnosticId: error.diagnosticId,
        },
      }),
    );
  } finally {
    store.close();
  }
});

it('logs the failing check of a wrapped plain failure without widening the public payload', () => {
  // Work CoS 765ab9e2: recovery_unavailable was logged with only its code and
  // reference, so the failing receipt check was invisible.
  const store = new EventStore(':memory:');
  try {
    store.upsertSession({ sessionId: 'recovery-chat', cwd: '/offline/task' });
    const cause = annotateAuthorityFailure(
      Error('Native terminal host effects lack matching settled receipts'),
      'recovery.host_receipt.unclaimed_success',
    );
    const error = new SessionRuntimeError('recovery_unavailable', { cause });
    reportRetainedRuntimeFailure({ store, sessionId: 'recovery-chat', error });
    expect(diagnostics.warn).toHaveBeenCalledWith(
      'Saved runtime work requires attention',
      expect.objectContaining({
        sessionId: 'recovery-chat',
        runtimeFailureCode: 'recovery_unavailable',
        diagnosticId: error.diagnosticId,
        failedCheck: 'recovery.host_receipt.unclaimed_success',
        causeType: 'Error',
      }),
    );
    const event = store.getLatestEvent('recovery-chat', 'error')!;
    expect(RuntimeFailureSchema.parse(event.payload.runtimeFailure)).toEqual({
      runtimeFailureCode: 'recovery_unavailable',
      diagnosticId: error.diagnosticId,
    });
  } finally {
    store.close();
  }
});
