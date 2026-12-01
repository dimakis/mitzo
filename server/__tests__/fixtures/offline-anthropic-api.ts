import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** The pinned native Claude Code executable bundled with the Agent SDK. */
export const claudeCliExecutable = (() => {
  const require = createRequire(import.meta.url);
  return join(
    dirname(require.resolve('@anthropic-ai/claude-agent-sdk')),
    '..',
    `claude-agent-sdk-${process.platform}-${process.arch}`,
    'claude',
  );
})();
export const claudeCliAvailable = existsSync(claudeCliExecutable);

type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
type Content = string | Array<Record<string, unknown>>;
type ApiMessage = { role: string; content: Content };

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .map((block: Record<string, unknown>) =>
            block.type === 'text'
              ? String(block.text)
              : block.type === 'tool_result'
                ? textOf(block.content)
                : '',
          )
          .join('\n')
      : '';

function stream(response: ServerResponse, blocks: Block[], stop: 'tool_use' | 'end_turn') {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (type: string, data: object) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  emit('message_start', {
    message: {
      id: `msg_offline_${Math.random().toString(36).slice(2)}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-offline',
      content: [],
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  });
  blocks.forEach((block, index) => {
    emit('content_block_start', {
      index,
      content_block:
        block.type === 'text'
          ? { type: 'text', text: '' }
          : { type: 'tool_use', id: block.id, name: block.name, input: {} },
    });
    emit('content_block_delta', {
      index,
      delta:
        block.type === 'text'
          ? { type: 'text_delta', text: block.text }
          : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
    });
    emit('content_block_stop', { index });
  });
  emit('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: 5 } });
  emit('message_stop', {});
  response.end();
}

export interface OfflineSubagentScenario {
  /** Parallel built-in Agent calls the parent makes in its first reply. */
  agents: number;
  /** Bash command each sub-agent runs once before answering. `{n}` is its index. */
  childCommand: (n: number) => string;
}

/**
 * A scripted Anthropic Messages API for the real bundled CLI. It never calls a
 * model. The parent's first reply launches `agents` parallel built-in Agent
 * sub-agents; each runs one Bash command and answers; the parent then finishes.
 * Any other request (titles, follow-up turns) gets a short text reply.
 */
export async function offlineAnthropicApi(scenario: OfflineSubagentScenario) {
  const requests: Array<{ kind: string; at: number }> = [];
  let launched = 0;
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (!request.url?.includes('/messages') || request.url.includes('count_tokens')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"input_tokens":1}');
        return;
      }
      let messages: ApiMessage[] = [];
      try {
        messages =
          (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages?: ApiMessage[] })
            .messages ?? [];
      } catch {
        // A malformed request gets the plain reply below.
      }
      const transcript = JSON.stringify(messages);
      const child = /OFFLINE-SUBAGENT-(\d+)/.exec(textOf(messages[0]?.content));
      const record = (kind: string) => requests.push({ kind, at: Date.now() });
      if (child) {
        const n = Number(child[1]);
        if (!transcript.includes(`toolu_offline_bash_${n}`)) {
          record(`child-${n}-tool`);
          return stream(
            response,
            [
              {
                type: 'tool_use',
                id: `toolu_offline_bash_${n}`,
                name: 'Bash',
                input: { command: scenario.childCommand(n), description: `Survey ${n}` },
              },
            ],
            'tool_use',
          );
        }
        record(`child-${n}-answer`);
        return stream(response, [{ type: 'text', text: `Sub-agent ${n} finished.` }], 'end_turn');
      }
      if (transcript.includes('OFFLINE-PARENT') && !transcript.includes('toolu_offline_agent_')) {
        launched++;
        record('parent-launch');
        return stream(
          response,
          [
            { type: 'text', text: `Launching ${scenario.agents} sub-agents.` },
            ...Array.from({ length: scenario.agents }, (_, i) => ({
              type: 'tool_use' as const,
              id: `toolu_offline_agent_${i + 1}`,
              name: 'Agent',
              input: {
                description: `Investigator ${i + 1}`,
                subagent_type: 'general-purpose',
                prompt: `OFFLINE-SUBAGENT-${i + 1}: survey the workspace read-only.`,
              },
            })),
          ],
          'tool_use',
        );
      }
      record(transcript.includes('OFFLINE-PARENT') ? 'parent-final' : 'plain');
      return stream(response, [{ type: 'text', text: 'Offline reply.' }], 'end_turn');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    launched: () => launched,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
