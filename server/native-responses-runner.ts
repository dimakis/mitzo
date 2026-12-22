import { isDeepStrictEqual } from 'node:util';
import { reportToolFailure } from './tool-failure-reporting.js';
import { copyCallbackOutcome } from './turn-callbacks.js';
import { GeminiSession, type GeminiOptions } from './gemini-session.js';
import { modelAcceptsImagesForBinding } from './account-profiles.js';
import { redactImageBlocks } from './model-input-history.js';
import type { AccountBinding } from '@mitzo/protocol';
import { buildClientCapabilitiesPrompt } from '@mitzo/protocol';
import {
  runDeferredGeminiLoop,
  type ContentBlock,
  type ConversationMessage,
  type ModelSessionConfig,
  type ToolUseBlock,
  type ToolResultBlock,
} from '@mitzo/harness';
import { NativeResponsesStore, type NativeResponsesState } from './native-responses-store.js';
import { createLogger } from './logger.js';
const log = createLogger('native-responses');

export interface ResponsesCommandAuthority {
  assertPrepare(
    messageId: string,
    prompt: ConversationMessage['content'],
    selection?: { model?: string; reasoningEffort?: string | null },
  ): void;
  assertStart(messageId: string): void;
  assertEffect(messageId: string): Promise<void>;
  commandTerminal?(messageId: string): void;
  interruptQueue?(): void;
}
interface NativeResponsesOptions extends Omit<
  ModelSessionConfig,
  'model' | 'signal' | 'thinking' | 'reasoningEffort'
> {
  conversationId: string;
  binding: AccountBinding;
  apiKey?: string;
  getApiKey?: (signal?: AbortSignal) => Promise<string>;
  gemini?: GeminiOptions;
  store: NativeResponsesStore;
  maxTurns?: number;
  prepareAgentContext?: (signal: AbortSignal) => Promise<void>;
  selectedModel?: string;
  reasoningEffort?: string | null;
  commandAuthority?: ResponsesCommandAuthority;
  executeTool: (block: ToolUseBlock, signal: AbortSignal) => Promise<ToolResultBlock>;
}

/** Mutates state.history to fill unresolved calls with uncertainty; never replays tools. */
function recoverToolResults(state: NativeResponsesState) {
  const lastAssistant = state.history.map((message) => message.role).lastIndexOf('assistant');
  if (lastAssistant < 0) return;
  const content = state.history[lastAssistant].content;
  if (typeof content === 'string') return;
  const results = state.history
    .slice(lastAssistant + 1)
    .flatMap((message) => (typeof message.content === 'string' ? [] : message.content))
    .filter((block) => block.type === 'tool_result');
  const missing: ContentBlock[] = content
    .filter(
      (block) =>
        block.type === 'tool_use' && !results.some((result) => result.tool_use_id === block.id),
    )
    .map((block) => ({
      type: 'tool_result',
      tool_use_id: (block as ToolUseBlock).id,
      content:
        'Execution interrupted. Outcome unknown; inspect current state before attempting this action again.',
      is_error: true,
    }));
  if (missing.length) state.history.push({ role: 'user', content: missing });
}

/** Deferred Gemini compatibility only. OpenAI sessions are historical/read-only.
 * One explicit user turn at a time. The server retains ownership of queues and transport.
 * Uses application conversation IDs only; provider response IDs stay in provider events.
 */
export class NativeResponsesRunner {
  private active?: AbortController;
  private prepared = new Map<
    string,
    {
      prompt: ConversationMessage['content'];
      state: NativeResponsesState;
      selection?: { model?: string; reasoningEffort?: string | null };
    }
  >();
  private idleWaiters: (() => void)[] = [];
  private selectedModel: string;
  private reasoningEffort?: string | null;
  constructor(private options: NativeResponsesOptions) {
    if (options.binding.provider !== 'google-vertex')
      throw new Error('Custom Responses execution is retired; review a linked native continuation');
    if (
      !options.gemini ||
      options.apiKey ||
      options.getApiKey ||
      options.gemini.accountId !== options.binding.accountId
    )
      throw new Error('Explicit Google Vertex account is required');
    if (!options.conversationId) throw new Error('Application conversation ID is required');
    this.selectedModel = options.selectedModel ?? options.binding.model;
    this.reasoningEffort = options.reasoningEffort;
    if (
      options.maxTurns !== undefined &&
      (!Number.isInteger(options.maxTurns) || options.maxTurns < 1)
    )
      throw new Error('Invalid native turn limit');
  }
  interrupt() {
    this.options.commandAuthority?.interruptQueue?.();
    this.active?.abort();
    for (const messageId of [...this.prepared.keys()]) this.abandon(messageId);
  }
  abandon(messageId: string) {
    this.prepared.delete(messageId);
    this.options.commandAuthority?.commandTerminal?.(messageId);
  }
  isRunning() {
    return !!this.active || this.prepared.size > 0;
  }
  getSelectedModel() {
    return this.selectedModel;
  }
  captureActiveCallAuthority() {
    const active = this.active;
    if (!active) throw Error('Active provider call required');
    const assertCurrentSync = () => {
      active.signal.throwIfAborted();
      if (this.active !== active) throw Error('Original provider call expired');
    };
    assertCurrentSync();
    return Object.freeze({ assertCurrentSync });
  }
  waitUntilIdle() {
    if (!this.active) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }
  /** Stage a follow-up after its EventStore admission, without exposing it to durable history
   * until the consumer has durably started the matching provider attempt.
   */
  prepare(
    messageId: string,
    prompt: ConversationMessage['content'],
    selection?: { model?: string; reasoningEffort?: string | null },
  ) {
    this.options.commandAuthority?.assertPrepare(messageId, prompt, selection);
    if (this.active || this.prepared.size)
      throw new Error('Native Responses conversation already running');
    const state: NativeResponsesState = structuredClone(
      this.options.store.load(this.options.conversationId, this.options.binding) ?? {
        status: 'idle' as const,
        history: [],
      },
    );
    if (this.options.gemini) {
      const original = state.nativeSelection ?? {
        model: state.checkpoint?.model ?? this.options.binding.model,
        reasoningEffort: this.options.reasoningEffort ?? null,
      };
      const selected = {
        model: selection?.model ?? this.selectedModel,
        reasoningEffort:
          selection && 'reasoningEffort' in selection
            ? (selection.reasoningEffort ?? null)
            : (this.reasoningEffort ?? null),
      };
      if (!isDeepStrictEqual(original, selected))
        throw Error(
          'Continue with the original Gemini model and thinking. Start another conversation to change them.',
        );
      state.nativeSelection = original;
    }
    if (state.status === 'running')
      throw new Error('Native Responses conversation already running');
    state.status = 'running';
    recoverToolResults(state);
    const content = structuredClone(prompt);
    state.history.push({ role: 'user', content });
    this.prepared.set(messageId, {
      prompt: content,
      state,
      selection: selection ? structuredClone(selection) : undefined,
    });
  }
  // Lazy generator: merely constructing it starts no work and holds no lease.
  // At first next(), both guards run synchronously before any await/yield.
  async *run(prompt: ConversationMessage['content'], signal?: AbortSignal, messageId?: string) {
    if (this.active) throw new Error('Native Responses conversation already running');
    signal?.throwIfAborted();
    const opts = this.options;
    if (opts.gemini && this.selectedModel !== opts.binding.model)
      throw Error('Continue with the original Gemini model.');
    const prepared = messageId ? this.prepared.get(messageId) : undefined;
    if (messageId && (!prepared || !isDeepStrictEqual(prepared.prompt, prompt)))
      throw new Error('Native Responses prepared message identity changed');
    if (opts.commandAuthority) {
      if (!messageId || !prepared) throw Error('Owned Responses requires prepared command');
      opts.commandAuthority.assertStart(messageId);
    }
    if (messageId) this.prepared.delete(messageId);
    if (opts.gemini) {
      const retained = prepared?.state ?? opts.store.load(opts.conversationId, opts.binding);
      const original = retained?.nativeSelection ?? {
        model: retained?.checkpoint?.model ?? opts.binding.model,
        reasoningEffort: opts.reasoningEffort ?? null,
      };
      const selected = {
        model: prepared?.selection?.model ?? this.selectedModel,
        reasoningEffort:
          prepared?.selection && 'reasoningEffort' in prepared.selection
            ? (prepared.selection.reasoningEffort ?? null)
            : (this.reasoningEffort ?? null),
      };
      if (!isDeepStrictEqual(original, selected))
        throw Error('Continue with the original Gemini model and thinking.');
    }
    const state = prepared?.state ?? opts.store.begin(opts.conversationId, opts.binding);
    if (opts.gemini)
      state.nativeSelection ??= {
        model: opts.binding.model,
        reasoningEffort: opts.reasoningEffort ?? null,
      };
    const abort = new AbortController();
    this.active = abort;
    const onAbort = () => abort.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const save = () => opts.store.save(opts.conversationId, opts.binding, state);
    let completed = false;
    try {
      if (prepared) {
        // The queue consumer starts the provider attempt before entering this generator.
        // Persist the staged prompt only after that durable boundary exists.
        save();
      } else {
        recoverToolResults(state);
        state.history.push({ role: 'user', content: structuredClone(prompt) });
        save();
      }
      const previousModel = this.selectedModel;
      const selectedModel = prepared?.selection?.model ?? previousModel;
      const checkpoint = state.checkpoint;
      const selectedReasoningEffort =
        prepared?.selection && 'reasoningEffort' in prepared.selection
          ? prepared.selection.reasoningEffort
          : prepared?.selection?.model && prepared.selection.model !== previousModel
            ? null
            : this.reasoningEffort;
      this.selectedModel = selectedModel;
      this.reasoningEffort = selectedReasoningEffort;
      const config = {
        model: selectedModel,
        // Keep the admitted profile payload unchanged; application capabilities
        // belong to provider configuration, including owned Gemini routes.
        systemPrompt:
          opts.systemPrompt + (opts.commandAuthority ? buildClientCapabilitiesPrompt() : ''),
        maxTokens: opts.maxTokens,
        tools: opts.tools,
        reasoningEffort: selectedReasoningEffort ?? undefined,
        signal: abort.signal,
        beforeDispatch: async () => {
          if (opts.commandAuthority) await opts.commandAuthority.assertEffect(messageId!);
          await opts.prepareAgentContext?.(abort.signal);
          abort.signal.throwIfAborted();
        },
      };
      // Gemini remains deferred. There is no OpenAI constructor or credential
      // fallback in this retained provider-specific compatibility boundary.
      // A text-only model must never receive image blocks already retained in
      // the private history (for example from a model switch), so they are
      // replaced with the reviewed placeholder before the provider attempt.
      if (!modelAcceptsImagesForBinding(opts.binding, selectedModel)) {
        const redaction = redactImageBlocks(state.history);
        if (redaction.replaced > 0) {
          state.history = redaction.value as typeof state.history;
          save();
          log.warn('Responses history image blocks redacted for a text-only model', {
            code: 'model_input_history_redacted',
            stage: 'history_repair',
            sessionId: opts.conversationId,
            model: selectedModel,
            replaced: redaction.replaced,
          });
        }
      }
      const session = new GeminiSession(config, { ...opts.gemini!, checkpoint });
      for await (const event of runDeferredGeminiLoop(session, state.history, {
        sessionId: opts.conversationId,
        maxTurns: opts.maxTurns ?? 50,
        signal: abort.signal,
        executeTool: async (block, toolSignal) => {
          try {
            if (opts.commandAuthority) await opts.commandAuthority.assertEffect(messageId!);
            return await opts.executeTool(block, toolSignal);
          } catch (error) {
            const failure = reportToolFailure(error, {
              sessionId: opts.conversationId,
              tool: block.name,
              callId: block.id,
              signal: toolSignal,
            });
            return copyCallbackOutcome(failure, {
              type: 'tool_result' as const,
              tool_use_id: block.id,
              content: failure.content,
              is_error: true,
            });
          }
        },
        onHistory: (history) => {
          state.history = history;
          state.checkpoint = session.checkpoint();
          save();
        },
      })) {
        abort.signal.throwIfAborted();
        if (event.type === 'result') {
          if (state.history.at(-1)?.role !== 'assistant')
            throw new Error('Native Responses tool loop limit reached');
          state.status = 'idle';
          save();
          completed = true;
        }
        yield event;
      }
    } catch (err: unknown) {
      opts.commandAuthority?.interruptQueue?.();
      if (abort.signal.aborted)
        throw new Error('Native Responses turn interrupted', { cause: err });
      throw err;
    } finally {
      abort.abort();
      signal?.removeEventListener('abort', onAbort);
      this.active = undefined;
      this.idleWaiters.splice(0).forEach((resolve) => resolve());
      if (!completed) {
        state.status = 'interrupted';
        try {
          save();
        } catch {
          // A failed durable write cannot be repaired in memory. Leave startup recovery
          // to mark the persisted running row interrupted, preserving the original error.
          log.warn('could not persist interruption; startup recovery required', {
            conversationId: opts.conversationId,
          });
        }
      }
      if (messageId) opts.commandAuthority?.commandTerminal?.(messageId);
    }
  }
}
