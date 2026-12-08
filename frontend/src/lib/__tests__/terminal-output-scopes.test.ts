import { describe, expect, it } from 'vitest';
import { terminalOutputScopes } from '../terminal-output-scopes';

describe('terminal output scopes', () => {
  it('finds the last command from the idle prompt, even when typed directly in the terminal', () => {
    const text = [
      'dev@mac mitzo % ls',
      'README.md',
      'dev@mac mitzo % npm test',
      '> vitest run',
      ' Tests  4 passed (4)',
      'dev@mac mitzo %',
      '',
    ].join('\n');
    expect(terminalOutputScopes(text)).toEqual({
      all: text.trimEnd(),
      sinceCommand: 'dev@mac mitzo % npm test\n> vitest run\n Tests  4 passed (4)',
      lastOutput: '> vitest run\n Tests  4 passed (4)',
    });
  });

  it('uses submitted commands when the prompt changed or the command is still running', () => {
    const changed = ['~ ❯ cd mitzo', 'mitzo ❯ git status', 'clean', 'mitzo ❯'].join('\n');
    expect(terminalOutputScopes(changed, ['cd mitzo', 'git status'])).toMatchObject({
      lastOutput: 'clean',
      sinceCommand: 'mitzo ❯ git status\nclean',
    });
    const running = ['$ ./deploy.sh', 'Building…', 'Uploading 40%'].join('\n');
    expect(terminalOutputScopes(running, ['./deploy.sh'])).toMatchObject({
      sinceCommand: running,
      lastOutput: 'Building…\nUploading 40%',
    });
  });

  it('offers only all text without a reliable command boundary', () => {
    const text = ['# heading', '# heading again', '#'].join('\n');
    expect(terminalOutputScopes(text)).toEqual({ all: text, sinceCommand: null, lastOutput: null });
    expect(terminalOutputScopes('just one line')).toMatchObject({ lastOutput: null });
    expect(terminalOutputScopes('')).toEqual({ all: '', sinceCommand: null, lastOutput: null });
  });

  it('keeps a single-character prompt usable for common shells', () => {
    expect(terminalOutputScopes(['❯ pwd', '/Users/operator', '❯'].join('\n'))).toMatchObject({
      lastOutput: '/Users/operator',
    });
  });
});
