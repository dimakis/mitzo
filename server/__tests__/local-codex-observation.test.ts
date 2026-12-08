import { trace } from '@opentelemetry/api';
import { performance } from 'node:perf_hooks';
import { afterAll, expect, it, vi } from 'vitest';
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import {
  observeNativeApprovalCheck,
  observeLocalCodexPhase,
  observeLocalCodexSyncPhase,
  localCodexCauseSite,
  localCodexCauseChain,
} from '../local-codex-observation.js';
import { FrozenHostCodexExecutable } from '../frozen-host-codex-executable.js';
import { mkdtempSync, realpathSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { tracer } from '../tracing.js';
import { SessionRuntimeError } from '../session-runtime-error.js';

const diagnosticLog = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
vi.mock('../logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: diagnosticLog.info,
    error: vi.fn(),
    warn: diagnosticLog.warn,
  }),
}));

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
provider.register();
afterAll(() => provider.shutdown());

it.each(['bootstrap', 'host_tool_execution'] as const)(
  'retains sanitized cause and the original diagnostic reference for a failed %s phase',
  async (phase) => {
    exporter.reset();
    diagnosticLog.warn.mockClear();
    const cause = Object.assign(new TypeError('SECRET /private/account'), { code: 'EIO' });
    const failure = new SessionRuntimeError('runtime_unavailable', { cause });
    await expect(
      observeLocalCodexPhase(phase, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    const span = exporter.getFinishedSpans().find((item) => item.name === `local_codex.${phase}`)!;
    expect(span.attributes).toMatchObject({
      'runtime.cause_type': 'TypeError',
      'runtime.cause_code': 'EIO',
      'runtime.diagnostic_id': failure.diagnosticId,
    });
    expect(diagnosticLog.warn).toHaveBeenCalledWith(
      'Local Codex phase completed',
      expect.objectContaining({
        phase,
        causeType: 'TypeError',
        causeCode: 'EIO',
        diagnosticId: failure.diagnosticId,
      }),
    );
    expect(
      JSON.stringify([span.attributes, span.events, diagnosticLog.warn.mock.calls]),
    ).not.toMatch(/SECRET|private\/account/);
  },
);

const installation = join(fileURLToPath(new URL('../..', import.meta.url)));
const at = (location: string) => `    at work (${location})`;
const failing = (message: string, ...frames: string[]) =>
  Object.assign(new Error(message), { stack: [`Error: ${message}`, ...frames].join('\n') });

it('names the innermost cause site of an uncoded phase failure without its message or install path', async () => {
  diagnosticLog.warn.mockClear();
  const inner = failing(
    'SECRET /private/account',
    at(
      join(installation, 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js:120:15'),
    ),
    at(join(installation, 'server/__tests__/fixture.ts:4:2')),
    at(join(installation, 'server/qualified-local-repository-actor.ts:225:13')),
  );
  const failure = new Error('Outer wrapper', { cause: inner });
  await expect(
    observeLocalCodexPhase('repository_materialization', async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(diagnosticLog.warn).toHaveBeenCalledWith(
    'Local Codex phase completed',
    expect.objectContaining({
      phase: 'repository_materialization',
      causeType: 'Error',
      causeSite: 'server/qualified-local-repository-actor.ts:225',
    }),
  );
  expect(JSON.stringify(diagnosticLog.warn.mock.calls)).not.toContain('SECRET');
  expect(JSON.stringify(diagnosticLog.warn.mock.calls)).not.toContain(installation);
});

it('records the bounded cause chain of a wrapped failure without messages', async () => {
  diagnosticLog.warn.mockClear();
  const abort = new DOMException('SECRET aborted /private/account', 'AbortError');
  const inner = Object.assign(new Error('SECRET inner', { cause: abort }), { code: 'EIO' });
  const failure = new Error('Owned local Codex runtime unavailable', { cause: inner });
  await expect(
    observeLocalCodexPhase('workspace_check', async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(diagnosticLog.warn).toHaveBeenCalledWith(
    'Local Codex phase completed',
    expect.objectContaining({
      phase: 'workspace_check',
      outcome: 'failed',
      causeChain: ['Error', 'Error(EIO)', 'DOMException:AbortError'],
    }),
  );
  expect(localCodexCauseChain('plain string')).toEqual(['string']);
  expect(JSON.stringify(diagnosticLog.warn.mock.calls)).not.toMatch(/SECRET|private\/account/);
});

it('reports a failure caused by its own signal abort as cancelled with the abort reason', async () => {
  diagnosticLog.warn.mockClear();
  const controller = new AbortController();
  const reason = new DOMException('turn closed', 'AbortError');
  controller.abort(reason);
  const failure = new Error('Owned local Codex runtime unavailable', { cause: reason });
  await expect(
    observeLocalCodexPhase(
      'workspace_check',
      async () => {
        throw failure;
      },
      controller.signal,
    ),
  ).rejects.toBe(failure);
  expect(diagnosticLog.warn).toHaveBeenCalledWith(
    'Local Codex phase completed',
    expect.objectContaining({
      phase: 'workspace_check',
      outcome: 'cancelled',
      causeChain: ['Error', 'DOMException:AbortError'],
      abortReasonChain: ['DOMException:AbortError'],
    }),
  );
});

it('keeps a real failure that aborted its own signal during cleanup classified as failed', async () => {
  diagnosticLog.warn.mockClear();
  const controller = new AbortController();
  const failure = new Error('Topology changed');
  await expect(
    observeLocalCodexPhase(
      'workspace_check',
      async () => {
        try {
          throw failure;
        } finally {
          // Cleanup retires the lifetime signal before the error propagates.
          controller.abort(new Error('lifetime ended'));
        }
      },
      controller.signal,
    ),
  ).rejects.toBe(failure);
  expect(diagnosticLog.warn).toHaveBeenCalledWith(
    'Local Codex phase completed',
    expect.objectContaining({ outcome: 'failed', causeChain: ['Error'] }),
  );
  expect(diagnosticLog.warn.mock.calls[0][1]).not.toHaveProperty('abortReasonChain');
});

it('logs the cause chain once at the innermost phase and tags outer phases as propagated', async () => {
  diagnosticLog.warn.mockClear();
  const failure = new Error('Owned local Codex runtime unavailable', {
    cause: Object.assign(new Error('inner'), { code: 'EIO' }),
  });
  await expect(
    observeLocalCodexPhase('workspace_check', () =>
      observeLocalCodexPhase('workspace_physical_read', () =>
        observeLocalCodexPhase('workspace_topology_read', async () => {
          throw failure;
        }),
      ),
    ),
  ).rejects.toBe(failure);
  const entries = diagnosticLog.warn.mock.calls.map(([, data]) => data);
  expect(entries.map((entry) => entry.phase)).toEqual([
    'workspace_topology_read',
    'workspace_physical_read',
    'workspace_check',
  ]);
  expect(entries[0]).toMatchObject({ causeChain: ['Error', 'Error(EIO)'] });
  for (const outer of entries.slice(1)) {
    expect(outer).toMatchObject({ propagatedFrom: 'workspace_topology_read' });
    expect(outer).not.toHaveProperty('causeChain');
  }
});

it('keeps the own chain of a sibling phase that fails with a shared abort reason', async () => {
  diagnosticLog.warn.mockClear();
  // One long-lived signal: throwIfAborted throws the same reason object everywhere.
  const controller = new AbortController();
  controller.abort(new DOMException('owner retired', 'AbortError'));
  const fail = async () => controller.signal.throwIfAborted();
  for (const phase of ['workspace_check', 'host_tool_admission'] as const)
    await expect(observeLocalCodexPhase(phase, fail, controller.signal)).rejects.toBe(
      controller.signal.reason,
    );
  const entries = diagnosticLog.warn.mock.calls.map(([, data]) => data);
  expect(entries.map((entry) => entry.phase)).toEqual(['workspace_check', 'host_tool_admission']);
  for (const entry of entries) {
    expect(entry).toMatchObject({
      outcome: 'cancelled',
      causeChain: ['DOMException:AbortError'],
    });
    expect(entry).not.toHaveProperty('propagatedFrom');
  }
});

it('rolls fast child phases up into their parent line by count and total time', async () => {
  diagnosticLog.warn.mockClear();
  diagnosticLog.info.mockClear();
  const failure = new Error('topology changed');
  await expect(
    observeLocalCodexPhase('workspace_topology_read', async () => {
      for (let i = 0; i < 3; i++)
        await observeLocalCodexPhase('native_read_helper', async () => {});
      await observeLocalCodexPhase('workspace_credential_proof', async () => {});
      throw failure;
    }),
  ).rejects.toBe(failure);
  // Each child is under the per-line threshold, so only the parent line logs.
  expect(diagnosticLog.info).not.toHaveBeenCalled();
  expect(diagnosticLog.warn).toHaveBeenCalledOnce();
  const entry = diagnosticLog.warn.mock.calls[0][1];
  expect(entry).toMatchObject({ phase: 'workspace_topology_read' });
  expect(entry.subPhases).toEqual({
    native_read_helper: [3, expect.any(Number)],
    workspace_credential_proof: [1, expect.any(Number)],
  });
});

it('falls back instead of dropping the record when an error getter throws', async () => {
  diagnosticLog.warn.mockClear();
  const exotic = new Error('exotic');
  Object.defineProperty(exotic, 'code', {
    get() {
      throw Error('getter failed');
    },
  });
  expect(localCodexCauseChain(exotic)).toEqual(['diagnostics_unavailable']);
  await expect(
    observeLocalCodexPhase('workspace_check', async () => {
      throw exotic;
    }),
  ).rejects.toBe(exotic);
  expect(diagnosticLog.warn).toHaveBeenCalledWith(
    'Local Codex phase completed',
    expect.objectContaining({
      phase: 'workspace_check',
      causeChain: ['diagnostics_unavailable'],
    }),
  );
});

it('reads only real installation frames and falls back to an outer product site', () => {
  // Message lines are never frames, even when they look like one.
  const multiline = failing(
    'git failed:\nfatal: ' + join(installation, 'server/leaked.ts:12:3'),
    at('node:internal/child_process:420:11'),
  );
  expect(localCodexCauseSite(multiline)).toBeUndefined();
  // A dependency below a server/ directory, and a different installation whose
  // path contains "server", are never reported as Mitzo sites.
  expect(
    localCodexCauseSite(
      failing(
        'dependency',
        at(join(installation, 'node_modules/pkg/server/index.js:1:1')),
        at('/home/server/other/server/x.ts:5:1'),
      ),
    ),
  ).toBeUndefined();
  // Built frames (no source maps) and file:// ESM frames are reported relative to the root.
  expect(
    localCodexCauseSite(
      failing(
        'built',
        `    at ${pathToFileURL(join(installation, 'dist/repository-workspaces.js')).href}:9:2`,
      ),
    ),
  ).toBe('dist/repository-workspaces.js:9');
  // An inner cause with no product frame falls back to its wrapper's site.
  const outer = failing(
    'wrapper',
    at(join(installation, 'server/repository-workspaces.ts:2145:7')),
  );
  Object.assign(outer, { cause: failing('inner', at('node:internal/fs/promises:1:1')) });
  expect(localCodexCauseSite(outer)).toBe('server/repository-workspaces.ts:2145');
  expect(localCodexCauseSite(Error('thrown from a test'))).toBeUndefined();
  expect(localCodexCauseSite('not an error')).toBeUndefined();
});

it.each(['span', 'logger'] as const)(
  'preserves successful artifacts and original failures when %s finalization throws',
  async (failure) => {
    const startSpan = tracer.startSpan.bind(tracer);
    const spy =
      failure === 'span'
        ? vi.spyOn(tracer, 'startSpan').mockImplementation((...args) => {
            const span = startSpan(...args);
            span.end = () => {
              throw Error('Telemetry unavailable');
            };
            return span;
          })
        : undefined;
    diagnosticLog.warn.mockImplementation(() => {
      throw Error('Logger unavailable');
    });
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const artifact = { dispose: vi.fn() };
      const error = Error('Original operation failure');
      expect(
        await observeLocalCodexPhase('repository_object_capture', async () => {
          vi.advanceTimersByTime(600);
          return artifact;
        }),
      ).toBe(artifact);
      await expect(
        observeLocalCodexPhase('repository_object_capture', async () => {
          throw error;
        }),
      ).rejects.toBe(error);
      expect(
        observeLocalCodexSyncPhase('repository_object_capture', () => {
          vi.advanceTimersByTime(600);
          return artifact;
        }),
      ).toBe(artifact);
      expect(() =>
        observeLocalCodexSyncPhase('repository_object_capture', () => {
          throw error;
        }),
      ).toThrow(error);
    } finally {
      spy?.mockRestore();
      diagnosticLog.warn.mockReset();
      vi.useRealTimers();
    }
  },
);

it('parents nested startup checks to their actual phase across awaits', async () => {
  exporter.reset();
  await observeLocalCodexPhase('model_qualification', async () => {
    await Promise.resolve();
    return observeLocalCodexPhase('credential_check', async () => 'current');
  });
  const spans = exporter.getFinishedSpans();
  const parent = spans.find((span) => span.name === 'local_codex.model_qualification')!;
  const child = spans.find((span) => span.name === 'local_codex.credential_check')!;
  expect(child.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
});

it('does not make byte qualification or cleanup depend on creating a telemetry span', async () => {
  const starting = vi.spyOn(tracer, 'startSpan').mockImplementation(() => {
    throw Error('Exporter unavailable');
  });
  try {
    const artifact = { dispose: vi.fn() };
    expect(observeLocalCodexSyncPhase('bootstrap_executable', () => artifact)).toBe(artifact);
    expect(await observeLocalCodexPhase('bootstrap_connect', async () => artifact)).toBe(artifact);
    const original = Error('Private original failure');
    await expect(
      observeLocalCodexPhase('bootstrap_connect', async () => {
        throw original;
      }),
    ).rejects.toBe(original);
    expect(artifact.dispose).not.toHaveBeenCalled();
  } finally {
    starting.mockRestore();
  }
});

it('records failures without copying private errors into telemetry', async () => {
  exporter.reset();
  const error = new Error('private-credential-diagnostic');
  await expect(
    observeLocalCodexPhase('workspace_check', async () => {
      throw error;
    }),
  ).rejects.toBe(error);
  const span = exporter.getFinishedSpans()[0];
  expect(span.status.code).toBe(2);
  expect(
    JSON.stringify({ attributes: span.attributes, events: span.events, status: span.status }),
  ).not.toContain(error.message);
});

it('retains slow successful phases at info level and reserves warnings for failures', async () => {
  diagnosticLog.warn.mockClear();
  diagnosticLog.info.mockClear();
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    await observeLocalCodexPhase('workspace_check', async () => {
      now = 600;
    });
    expect(diagnosticLog.info).toHaveBeenCalledOnce();
    expect(diagnosticLog.warn).not.toHaveBeenCalled();
    await expect(
      observeLocalCodexPhase('workspace_check', async () => {
        throw Error('unavailable');
      }),
    ).rejects.toThrow();
    expect(diagnosticLog.warn).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});

it('marks a returned native tool error as failed without throwing, changing the result or retaining private text', async () => {
  exporter.reset();
  const result = {
    success: false,
    contentItems: [{ type: 'inputText', text: 'private-tool-result' }],
  };
  expect(await observeLocalCodexPhase('host_tool_execution', async () => result)).toBe(result);
  const span = exporter.getFinishedSpans()[0];
  expect(span.status.code).toBe(2);
  expect(span.attributes['phase.outcome']).toBe('failed');
  expect(
    JSON.stringify({ attributes: span.attributes, events: span.events, status: span.status }),
  ).not.toContain('private-tool-result');
});

it('keeps a non-tool success field out of phase failure classification', async () => {
  exporter.reset();
  const result = { success: false };
  expect(await observeLocalCodexPhase('model_qualification', async () => result)).toBe(result);
  expect(exporter.getFinishedSpans()[0].status.code).toBe(1);
});

it('does not execute result accessors or let diagnostic inspection reject an otherwise fulfilled RPC', async () => {
  exporter.reset();
  let reads = 0;
  const result = {
    get success() {
      reads++;
      throw Error('private accessor');
    },
  };
  expect(await observeLocalCodexPhase('host_tool_execution', async () => result)).toBe(result);
  expect(reads).toBe(0);
  const opaque = new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        throw Error('private proxy');
      },
    },
  );
  expect(await observeLocalCodexPhase('host_tool_execution', async () => opaque)).toBe(opaque);
});

it('times synchronous native capture and launch integrity beneath the active startup phase', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'offline-native-spans-')));
  try {
    const home = join(root, 'home'),
      source = join(root, 'source');
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(source, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1]), { mode: 0o755 });
    exporter.reset();
    await observeLocalCodexPhase('bootstrap', async () => {
      const executable = FrozenHostCodexExecutable.capture(source, home);
      executable.assertLaunchCurrent();
      const error = new Error('private native failure');
      expect(() =>
        observeLocalCodexSyncPhase('native_version_check', () => {
          throw error;
        }),
      ).toThrow(error);
    });
    const spans = exporter.getFinishedSpans();
    const bootstrap = spans.find((s) => s.name === 'local_codex.bootstrap')!;
    for (const name of ['native_capture', 'native_launch_integrity', 'native_version_check']) {
      const span = spans.find((s) => s.name === 'local_codex.' + name)!;
      expect(span, name).toBeDefined();
      expect(span.parentSpanContext?.spanId).toBe(bootstrap.spanContext().spanId);
      expect(
        JSON.stringify({ attributes: span.attributes, events: span.events, status: span.status }),
      ).not.toMatch(/private native failure|offline-native-spans/);
    }
    expect(spans.find((s) => s.name === 'local_codex.native_version_check')?.status.code).toBe(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('adds no successful approval telemetry and preserves failures when diagnostics throw', () => {
  exporter.reset();
  const work = vi.fn();
  observeNativeApprovalCheck('reply', 'identity', work);
  expect(work).toHaveBeenCalledOnce();
  expect(exporter.getFinishedSpans()).toEqual([]);
  const error = new Error('private approval error');
  const getActiveSpan = vi.spyOn(trace, 'getActiveSpan').mockImplementation(() => {
    throw Error('telemetry unavailable');
  });
  try {
    expect(() =>
      observeNativeApprovalCheck('reply', 'execution_policy', () => {
        throw error;
      }),
    ).toThrow(error);
  } finally {
    getActiveSpan.mockRestore();
  }
});
