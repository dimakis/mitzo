import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, it } from 'vitest';
import { connectDevice, login, type ParityDevice, type WireMessage } from './parity-client.js';
import {
  claudeExecutableAvailable,
  createParityServer,
  type ParityServer,
} from './parity-server.js';
import { startStubModel, type StubModel } from './stub-model.js';

export const parityAvailable = claudeExecutableAvailable;

/**
 * One server, one stub model and any number of client devices for a scenario
 * file. Clients are closed after each test; the server lives for the file.
 */
export function useParityServer() {
  const state = {} as { server: ParityServer; model: StubModel; token?: string };
  const clients: ParityDevice[] = [];

  beforeAll(async () => {
    if (!parityAvailable) return;
    state.model = await startStubModel();
    state.server = await createParityServer({ modelUrl: state.model.url });
    await state.server.start();
  });
  afterEach(async (context) => {
    // Evidence from the failing test itself: its server generation's log, the
    // Claude Code stderr and what the stub model was asked.
    if (context.task.result?.state === 'fail' && state.server) {
      const cli = await readFile(`${state.server.root}/cli.log`, 'utf8').catch(() => '');
      process.stderr.write(
        [
          `[parity] failure evidence for "${context.task.name}"`,
          `[parity] server log (generation ${state.server.generation}) tail:`,
          (await state.server.log()).slice(-12_000),
          '[parity] Claude Code stderr tail:',
          cli.slice(-4_000),
          `[parity] stub model requests: ${JSON.stringify(
            state.model.requests.slice(-12).map((r) => ({ kind: r.kind, tag: r.tag })),
          )}`,
          '',
        ].join('\n'),
      );
    }
    for (const client of clients.splice(0)) client.close();
  });
  afterAll(async () => {
    // The stub model closes even when server creation or disposal failed, so a
    // setup failure cannot leave its listener holding the worker open.
    try {
      await state.server?.dispose();
    } finally {
      await state.model?.close();
    }
  });

  return {
    get server() {
      return state.server;
    },
    get model() {
      return state.model;
    },
    /**
     * A new device. Devices share one login per server (the server rate-limits
     * logins); pass `{ ownLogin: true }` for a separately authenticated device.
     */
    async client(options: { ownLogin?: boolean } = {}) {
      const token = options.ownLogin
        ? await login(state.server.baseUrl)
        : (state.token ??= await login(state.server.baseUrl));
      const client = await connectDevice(state.server.baseUrl, token);
      clients.push(client);
      return client;
    },
    /**
     * Report, without asserting, whether anything this server started is still
     * alive: the server's process group and each recorded Claude Code process
     * (signal 0 probes only; nothing is signalled). Claude Code's children can
     * leave their group (setsid, double fork), which a group probe cannot see,
     * and a recorded PID can be reused by an unrelated process, so this is
     * information, not proof of cleanup.
     */
    async survivors(label: string) {
      const recorded = (await readFile(`${state.server.root}/cli-pids`, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .map(Number);
      const probe = (id: number) => {
        try {
          process.kill(id, 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'EPERM';
        }
      };
      const report = {
        serverGroupAlive: state.server.pid ? probe(-state.server.pid) : false,
        cliProcessesAlive: recorded.filter((pid) => probe(pid) || probe(-pid)),
        cliProcessesRecorded: recorded.length,
      };
      console.info(`[parity] ${label}: ${JSON.stringify(report)}`);
      return report;
    },
  };
}

export type { ParityDevice };

/**
 * A scenario where today's behaviour contradicts the correct one. The title
 * states the correct behaviour; `today` says briefly what happens instead.
 * The scenario must run cleanly up to its check, and the check must fail with
 * an assertion: a setup error fails the test, and so does the check passing
 * (the divergence is fixed: make it a plain test).
 */
export function knownDivergence(
  title: string,
  today: string,
  scenario: () => Promise<() => void | Promise<void>>,
  timeout?: number,
  /**
   * For a divergence that depends on a race: run the scenario up to this many
   * times. It holds if any attempt reproduces it, and is reported fixed only
   * when none does.
   */
  attempts = 1,
) {
  it(
    `${title} [known divergence: ${today}]`,
    async () => {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const check = await scenario();
        let failure: unknown;
        try {
          await check();
        } catch (error) {
          failure = error;
        }
        if (failure) {
          if ((failure as Error).name !== 'AssertionError') throw failure;
          return;
        }
      }
      throw new Error(
        `Known divergence no longer reproduces in ${attempts} attempt(s); make it a plain test: ${title}`,
      );
    },
    timeout,
  );
}

export const tag = () => `p${Math.random().toString(36).slice(2, 10)}`;
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wire frames for one session that carry the durable sequence number. */
export const sequenced = (device: ParityDevice, sessionId: string) =>
  device.frames(sessionId).filter((m) => typeof m.seq === 'number');

/**
 * Delivery is at least once: until the client acknowledges an applied event,
 * the server's periodic retry re-sends every event after the last
 * acknowledged one, so a seq can arrive again after later ones. The client
 * must apply each event once. This splits a session's sequenced frames into
 * first deliveries, in arrival order, and re-deliveries.
 */
export function deliveries(device: ParityDevice, sessionId: string) {
  const first = new Map<number, WireMessage>();
  const repeats: WireMessage[] = [];
  for (const frame of sequenced(device, sessionId)) {
    const seq = frame.seq as number;
    if (first.has(seq)) repeats.push(frame);
    else first.set(seq, frame);
  }
  return { first: [...first.values()], repeats, firstOf: (seq: number) => first.get(seq) };
}

/** The parts of an event a re-delivery must repeat exactly. */
export const eventIdentity = (frame: WireMessage) => ({
  type: frame.type,
  seq: frame.seq,
  sessionId: frame.sessionId,
  messageId: frame.messageId,
  blockId: frame.blockId,
  toolId: frame.toolId,
  delta: frame.delta,
  text: frame.text,
  result: frame.result,
});

// ─── Scripted turns for the stub model ──────────────────────────────────────

/** A turn that answers with text only. */
export const textTurn = (t: string, slowMs = 0) =>
  `Parity text turn. PARITY_ID ${t}${slowMs ? ` PARITY_SLOW ${slowMs}` : ''}`;

/** A turn that calls one tool once, then answers. */
export const toolTurn = (t: string, tool: string, input: Record<string, unknown>) =>
  `Parity tool turn. PARITY_ID ${t} PARITY_TOOL ${tool} ${JSON.stringify(input)}`;

/** A Bash call that writes `ran` to the witness file. */
export const bashTurn = (t: string, witness: string) =>
  toolTurn(t, 'Bash', { command: `echo ran > ${witness}`, description: 'parity witness' });

/**
 * A Bash call that runs for `seconds`, appending `start <pid>` then
 * `end <pid>` to the witness, so a run that survived and a run that was
 * repeated can be told apart. It runs a script file: Claude Code treats long
 * inline sleeps specially. Side effects may only become visible when the
 * command ends, so scenarios use the server's allow decision as the start.
 */
export function slowBashTurn(t: string, witness: string, seconds = 20) {
  const script = `${witness}.sh`;
  writeFileSync(
    script,
    `echo "start $$" >> ${witness}\nsleep ${seconds}\necho "end $$" >> ${witness}\n`,
  );
  return toolTurn(t, 'Bash', { command: `sh ${script}`, description: 'parity slow witness' });
}

export const readWitness = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);

/** What a slow witness shows: how many runs started and how many finished. */
export function witnessRuns(path: string) {
  const lines = (readWitness(path) ?? '').split('\n').filter(Boolean);
  return {
    started: lines.filter((line) => line.startsWith('start')).length,
    finished: lines.filter((line) => line.startsWith('end')).length,
  };
}

/** The tool_use id the stub model issued for this turn's tag, once it has. */
export function toolUseIdFor(model: StubModel, t: string, timeoutMs = 30_000) {
  const find = () => model.requests.find((r) => r.tag === t && r.kind === 'tool_call')?.toolUseId;
  return new Promise<string>((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      const id = find();
      if (id) return resolve(id);
      if (Date.now() > deadline)
        return reject(new Error(`The stub model issued no tool call for ${t}`));
      setTimeout(check, 50);
    };
    check();
  });
}

/** Wait until the server has allowed this tool call to run, then a little longer. */
export async function toolAllowed(device: ParityDevice, toolUseId: string, settleMs = 2_500) {
  await device.wireFrame(
    'permission_audit',
    (m) => m.toolUseID === toolUseId && m.phase === 'evaluated' && m.outcome === 'allowed',
  );
  await pause(settleMs);
}

/** Wire frames that report an outcome for one tool call. */
export const toolOutcomes = (device: ParityDevice, toolUseId: string) =>
  device.wire.filter((m) => m.type === 'tool_result' && m.toolId === toolUseId);

/** Tool blocks in the device's rendered transcript for one tool call. */
export const transcriptTool = (device: ParityDevice, toolUseId: string) =>
  device
    .state()
    .messages.messages.flatMap((message) => message.blocks)
    .find((block) => (block as { toolId?: string }).toolId === toolUseId) as
    (Record<string, unknown> & { toolResult?: string; toolError?: boolean }) | undefined;
