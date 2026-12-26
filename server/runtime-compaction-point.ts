import { z } from 'zod';

/** The runtime answers this control locally (`summary` makes no model or
 * token-count request); it must never hold up a turn. */
const COMPACTION_POINT_TIMEOUT_MS = 10_000;

const ContextControlAnswer = z.object({
  model: z.string().min(1).max(256),
  isAutoCompactEnabled: z.boolean(),
  autoCompactThreshold: z.number().int().positive().safe().optional(),
});

export type RuntimeCompactionPoint =
  /** This runtime compacts once the context reaches `tokens`. */
  | { state: 'reported'; tokens: number }
  /** The runtime answered: it has no automatic compaction point. */
  | { state: 'none' }
  /** The runtime has no such control (every harness but the Claude SDK). */
  | { state: 'unsupported' }
  | {
      state: 'unavailable';
      code: 'timed_out' | 'control_failed' | 'invalid_response' | 'model_mismatch';
    };

/** `claude-opus-5-6[1m]`, `claude-opus-5-6@20261201` and `claude-opus-5-6-20261201` are one model. */
const canonicalModel = (model: string) =>
  model.replace(/\[1m\]$/i, '').replace(/[@-](?:\d{8}|default|latest)$/, '');

/**
 * Where this chat's own Claude runtime will compact, from its context control.
 * The runtime picks the point itself (its version, the model, an experiment,
 * the account), and moves it within a session, so it is read, never assumed.
 * Never throws: every failure is a state the caller falls back from.
 */
export async function readRuntimeCompactionPoint(
  query: object,
  model: string,
  timeoutMs = COMPACTION_POINT_TIMEOUT_MS,
): Promise<RuntimeCompactionPoint> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const control: unknown = Reflect.get(query, 'getContextUsage', query);
    if (typeof control !== 'function') return { state: 'unsupported' };
    const timedOut = Symbol('timed_out');
    const answer: unknown = await Promise.race([
      control.call(query, { detail: 'summary' }),
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), timeoutMs);
        timer.unref();
      }),
    ]);
    if (answer === timedOut) return { state: 'unavailable', code: 'timed_out' };
    const parsed = ContextControlAnswer.safeParse(answer);
    if (!parsed.success) return { state: 'unavailable', code: 'invalid_response' };
    if (canonicalModel(parsed.data.model) !== canonicalModel(model))
      return { state: 'unavailable', code: 'model_mismatch' };
    if (!parsed.data.isAutoCompactEnabled || parsed.data.autoCompactThreshold === undefined)
      return { state: 'none' };
    return { state: 'reported', tokens: parsed.data.autoCompactThreshold };
  } catch {
    // The raw SDK error can contain prompts or paths: only the code is kept.
    return { state: 'unavailable', code: 'control_failed' };
  } finally {
    clearTimeout(timer);
  }
}
