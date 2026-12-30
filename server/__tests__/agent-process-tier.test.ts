import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { agentLaunchFailure, agentProcessCommand } from '../agent-process-tier.js';

it('clamps agent processes below the server on macOS and leaves other hosts unchanged', () => {
  expect(agentProcessCommand('/bin/node', ['worker.js', '--flag'], 'darwin')).toEqual([
    '/usr/sbin/taskpolicy',
    ['-c', 'utility', '/bin/node', 'worker.js', '--flag'],
  ]);
  expect(agentProcessCommand('/bin/node', ['worker.js'], 'linux')).toEqual([
    '/bin/node',
    ['worker.js'],
  ]);
});

it('keeps the server itself above that clamp', () => {
  // Without an Interactive type launchd gives the server the same tier as its
  // agents, so their CPU load stalls its event loop.
  const plist = readFileSync(new URL('../../com.mitzo.server.plist', import.meta.url), 'utf8');
  expect(plist).toMatch(/<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
});

it.runIf(process.platform === 'darwin')(
  'replaces itself with the target, so the exit status and descendants stay owned',
  () => {
    const [command, args] = agentProcessCommand('/bin/sh', ['-c', 'ps -o command= -p $$; exit 0']);
    expect(execFileSync(command, args, { encoding: 'utf8' })).toMatch(/^\/bin\/sh -c/);
  },
);

it.runIf(process.platform === 'darwin')('recovers why taskpolicy could not start a target', () => {
  const missing = '/nonexistent/agent';
  const { status } = spawnSync(...agentProcessCommand(missing, []));
  expect(agentLaunchFailure(missing, status)).toMatchObject({ code: 'ENOENT' });
  // The same status from a target that can start is the target's own exit.
  expect(agentLaunchFailure(process.execPath, status)).toBeUndefined();
  expect(agentLaunchFailure(missing, 1)).toBeUndefined();
});
