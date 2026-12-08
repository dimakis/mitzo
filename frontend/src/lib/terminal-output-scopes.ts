/**
 * Splits captured pane text into copyable scopes without shell integration.
 *
 * The most recent command line is found from the bottom up by either
 *  - the current prompt: the last row is an idle prompt and an earlier row is
 *    that same prompt followed by a command, or
 *  - a submitted command: a row ending with a command Mitzo sent (its prompt
 *    is whatever precedes it), which also covers a command still running.
 * When neither matches, only the full text is offered. This is a heuristic:
 * prompts that change between commands (for example after `cd`) still match
 * through Mitzo's submitted-command history.
 */
export interface TerminalOutputScopes {
  all: string;
  /** The last command line and everything after it, excluding a trailing idle prompt. */
  sinceCommand: string | null;
  /** Output of the last command only, without its command line or the next prompt. */
  lastOutput: string | null;
}

const SINGLE_CHARACTER_PROMPTS = new Set(['$', '%', '❯', '➜', 'λ']);

export function terminalOutputScopes(
  text: string,
  submittedCommands: readonly string[] = [],
): TerminalOutputScopes {
  const lines = text.split('\n').map((line) => line.trimEnd());
  while (lines.length && !lines.at(-1)) lines.pop();
  const all = lines.join('\n');
  const none = { all, sinceCommand: null, lastOutput: null };
  if (lines.length < 2) return none;
  const last = lines.at(-1)!;
  const commands = [
    ...new Set(
      submittedCommands
        .map((command) => command.trim())
        .filter((command) => command && !command.includes('\n')),
    ),
  ];
  // One-character prompts such as `#` or `>` also begin ordinary output rows.
  const promptLike = last.length >= 2 || SINGLE_CHARACTER_PROMPTS.has(last);
  for (let index = lines.length - 2; index >= 0; index--) {
    const line = lines[index];
    // Same prompt as the idle last row, then a separator and a command.
    if (promptLike && line.length > last.length + 1 && line.startsWith(`${last} `))
      return scopes(lines, index, true);
    const command = commands.find(
      (candidate) => line.length > candidate.length && line.endsWith(` ${candidate}`),
    );
    if (command) {
      const prompt = line.slice(0, -command.length).trimEnd();
      return scopes(lines, index, last === prompt);
    }
  }
  return none;
}

function scopes(lines: string[], commandIndex: number, idlePromptLast: boolean) {
  const end = idlePromptLast ? lines.length - 1 : lines.length;
  return {
    all: lines.join('\n'),
    sinceCommand: lines.slice(commandIndex, end).join('\n'),
    lastOutput: lines.slice(commandIndex + 1, end).join('\n'),
  };
}
