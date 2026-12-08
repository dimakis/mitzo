// Run only by tests/support/__tests__/isolated-test-environment.test.ts, in a
// child Vitest whose parent environment imitates a Mitzo agent shell. It
// constructs stores and a production logger through the production path
// selection, then reports what it resolved. The name avoids the default include.
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { closeAgentTasks, getAgentTasks } from '../../server/agent-task-runtime.js';
import { telosDatabasePath } from '../../server/telos-database.js';
import { TelosItemStore } from '../../server/telos-item-store.js';
import { _buildLogger } from '../../server/logger.js';

it('constructs stores and logs with the environment Vitest provides', async () => {
  const report = process.env.ISOLATION_PROBE_REPORT;
  expect(report).toBeTruthy();
  getAgentTasks();
  closeAgentTasks();
  const repoPath = process.env.REPO_PATH || '.';
  const telosPath = telosDatabasePath();
  new TelosItemStore(telosPath, { initialize: true }).close();

  // Close the real production transport so every configured target (file and
  // Loki) delivers its batch before the run ends.
  const transports: ReturnType<typeof pino.transport>[] = [];
  const create = pino.transport.bind(pino);
  const spy = vi.spyOn(pino, 'transport').mockImplementation((options) => {
    const transport = create(options);
    transports.push(transport);
    return transport;
  });
  try {
    _buildLogger().warn({ module: 'isolation-probe' }, 'isolation probe log line');
  } finally {
    spy.mockRestore();
  }
  await Promise.all(
    transports.map(
      (transport) =>
        new Promise<void>((closed, failed) => {
          const timer = setTimeout(() => failed(new Error('log transport did not close')), 15_000);
          transport.once('close', () => {
            clearTimeout(timer);
            closed();
          });
          transport.end();
        }),
    ),
  );

  writeFileSync(
    report!,
    JSON.stringify({
      repoPath,
      home: homedir(),
      agentTasksPath: join(repoPath, '.mitzo', 'events.db'),
      telosPath,
      environment: Object.fromEntries(
        (process.env.ISOLATION_PROBE_INHERITED ?? '')
          .split(',')
          .map((name) => [name, process.env[name]]),
      ),
    }),
  );
}, 30_000);
