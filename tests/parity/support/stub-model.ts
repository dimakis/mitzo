import { createHash } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A scripted Anthropic Messages API on loopback for the real Claude Code CLI.
 * No model is ever called. Each turn's script is written in the user prompt:
 *
 *   PARITY_TOOL <ToolName> <json input>   call that tool once, then answer
 *   PARITY_SLOW <ms>                      hold the answer's stream open for ms
 *   PARITY_REFUSE                         refuse the request (HTTP 400): no output
 *
 * Anything else gets a short text answer naming the prompt's PARITY_ID tag.
 */
type ApiMessage = { role: string; content: string | Array<Record<string, unknown>> };
type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };

export interface StubModelRequest {
  kind: 'tool_call' | 'answer' | 'auxiliary' | 'refused';
  /** The turn's PARITY_ID tag, when it has one. */
  tag?: string;
  turnText: string;
  toolUseId?: string;
}

const textOf = (content: ApiMessage['content']): string =>
  typeof content === 'string'
    ? content
    : content
        .filter((block) => block.type === 'text')
        .map((block) => String(block.text))
        .join('\n');

/** The latest user message that carries text, not only tool results. */
function currentTurn(messages: ApiMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== 'user') continue;
    const text = textOf(message.content);
    if (text.trim()) return { index, text };
  }
  return undefined;
}

const toolResults = (messages: ApiMessage[]) =>
  messages.flatMap((message) =>
    typeof message.content === 'string'
      ? []
      : message.content.filter((block) => block.type === 'tool_result'),
  );

export async function startStubModel() {
  const requests: StubModelRequest[] = [];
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
        // A malformed request is answered as auxiliary text below.
      }
      const turn = currentTurn(messages);
      const tag = /PARITY_ID (\S+)/.exec(turn?.text ?? '')?.[1];
      if (!turn || !tag) {
        requests.push({ kind: 'auxiliary', turnText: turn?.text ?? '' });
        return void stream(response, [{ type: 'text', text: 'Parity auxiliary.' }], 'end_turn');
      }
      // A non-retryable API refusal: the turn ends in an error result with
      // no model output at all.
      if (/PARITY_REFUSE\b/.test(turn.text)) {
        requests.push({ kind: 'refused', tag, turnText: turn.text });
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: `Parity refusal ${tag}` },
          }),
        );
        return;
      }
      const slow = Number(/PARITY_SLOW (\d+)/.exec(turn.text)?.[1] ?? 0);
      const tool = /PARITY_TOOL (\S+) (\{.*\})/.exec(turn.text);
      if (tool) {
        const id = `toolu_parity_${createHash('sha256').update(turn.text).digest('hex').slice(0, 16)}`;
        const answered = toolResults(messages.slice(turn.index)).some(
          (block) => block.tool_use_id === id,
        );
        if (!answered) {
          requests.push({ kind: 'tool_call', tag, turnText: turn.text, toolUseId: id });
          return void stream(
            response,
            [{ type: 'tool_use', id, name: tool[1]!, input: JSON.parse(tool[2]!) }],
            'tool_use',
          );
        }
      }
      requests.push({ kind: 'answer', tag, turnText: turn.text });
      void stream(response, [{ type: 'text', text: `Parity answer ${tag}.` }], 'end_turn', slow);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
export type StubModel = Awaited<ReturnType<typeof startStubModel>>;

async function stream(
  response: ServerResponse,
  blocks: Block[],
  stop: 'tool_use' | 'end_turn',
  holdMs = 0,
) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (type: string, data: object) =>
    !response.destroyed &&
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  emit('message_start', {
    message: {
      id: `msg_parity_${Math.random().toString(36).slice(2)}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-parity-offline',
      content: [],
      stop_reason: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  for (const [index, block] of blocks.entries()) {
    emit('content_block_start', {
      index,
      content_block:
        block.type === 'text'
          ? { type: 'text', text: '' }
          : { type: 'tool_use', id: block.id, name: block.name, input: {} },
    });
    if (block.type === 'text' && holdMs > 0) {
      emit('content_block_delta', { index, delta: { type: 'text_delta', text: 'Thinking… ' } });
      await new Promise((resolve) => setTimeout(resolve, holdMs));
      if (response.destroyed) return;
    }
    emit('content_block_delta', {
      index,
      delta:
        block.type === 'text'
          ? { type: 'text_delta', text: block.text }
          : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
    });
    emit('content_block_stop', { index });
  }
  emit('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: 1 } });
  emit('message_stop', {});
  response.end();
}
