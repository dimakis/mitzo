import type { ChildProcess } from 'node:child_process';

export function remainingFixtureEntries(root: string, limit?: number): string[];

export function stopNativeFixtureProcess(
  child: ChildProcess,
  root: string,
  options?: { graceMs?: number; removeRetries?: number; retryDelayMs?: number },
): Promise<{ graceful: boolean }>;
