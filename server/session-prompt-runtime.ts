import { SessionPromptStore } from './session-prompt-store.js';
import {
  SessionPromptService,
  type PassiveObservationLifecycle,
} from './session-prompt-service.js';
import {
  createSessionPromptPort,
  type OrdinarySessionPromptPort,
} from './session-prompt-dispatch.js';
import type { V2HandlerContext } from './ws-handler-v2.js';

let active: SessionPromptService | undefined;
let ordinaryPort: OrdinarySessionPromptPort | undefined;
export function initializeSessionPrompts(
  path: string,
  ctx: Pick<V2HandlerContext, 'eventStore' | 'sessionRegistry' | 'connRegistry'> &
    Pick<Parameters<typeof createSessionPromptPort>[0], 'ordinaryCommands'>,
  passive?: PassiveObservationLifecycle,
) {
  if (active) throw Error('Session prompt runtime already initialized');
  ordinaryPort = createSessionPromptPort(ctx);
  const store = new SessionPromptStore(path);
  // A retired chat (session metadata) admits nothing until Reopen.
  // (A context without session metadata, as in isolated tests, retires nothing.)
  store.setRetirementFence((id) => !!ctx.eventStore?.getSession(id)?.retired);
  active = new SessionPromptService(store, ordinaryPort, passive);
  active.start();
  return active;
}
/** Read-only presence check for consumers that degrade to "unavailable". */
export function peekSessionPrompts(): SessionPromptService | undefined {
  return active;
}
export function getSessionPrompts() {
  if (!active) throw Error('Session timers are not available on this controller.');
  return active;
}
/** Existing guarded admission owner; not a new public dispatch or credential route. */
export function getOrdinarySessionPromptPort() {
  if (!ordinaryPort) throw Error('Ordinary prompt admission is not available on this controller.');
  return ordinaryPort;
}
/** The durable prompt store, while it is open. Unlike getSessionPrompts it
 * stays available after shutdown has stopped dispatch: a notice queued then
 * (a requester wake for a turn the shutdown interrupted) is delivered by the
 * next server process. */
export function getSessionPromptStore(): SessionPromptStore {
  const store = active?.store ?? fenced?.store;
  if (!store) throw Error('Session timers are not available on this controller.');
  return store;
}
let fenced: SessionPromptService | undefined;
/** Shutdown's first step: stop timers and dispatch, keep the store open. */
export async function stopSessionPromptDispatch() {
  const previous = active;
  active = undefined;
  ordinaryPort = undefined;
  if (!previous) return;
  fenced = previous;
  await previous.drain();
}
/** Stop dispatch (if still running) and close the store. Shutdown calls this
 * only after live turns were interrupted and settled, so the stopped-chat
 * follow-up can still queue its requester wakes (#1617). */
export async function closeSessionPrompts() {
  await stopSessionPromptDispatch();
  const previous = fenced;
  fenced = undefined;
  previous?.store.close();
}
