import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CollaborationApiError, type CollaborationApiClient } from '@mitzo/client';
import {
  CollaborationMessageInputSchema,
  type CollaborationMessageInput,
  type CollaborationView,
} from '@mitzo/protocol';
import { getChatDraft, type ChatDraft } from '../lib/chat-drafts';
import { retainConversationSend, conversationSendRequests } from '../lib/conversation-journal';
import { createBrowserId } from '../lib/browser-crypto';
import { AUTH_LOST_EVENT } from '../lib/api-fetch';
import { resolveConversationResponders } from '../lib/conversation-presentation';

type Pending = NonNullable<ChatDraft['collaborationSend']>;
const requestRecipients = (request: Pending) =>
  request.recipientSessionIds ??
  (request.input.responders.kind === 'selected' ? request.input.responders.sessionIds : undefined);
export function useConversationSending(options: {
  api: CollaborationApiClient;
  view?: CollaborationView;
  responders: CollaborationMessageInput['responders'] | null;
  draftId?: string;
  authScope?: string;
  getVerifiedAuthScope(): string | undefined;
  refresh(): Promise<CollaborationView | void>;
  /** Background transcript observation for polling; never shows a refresh state. */
  observe?(): Promise<CollaborationView | void>;
  snapshot?: CollaborationMessageInput['snapshot'];
  contextDisabledReason?: string;
  onAccepted?(input: CollaborationMessageInput): void;
}) {
  const {
    api,
    view,
    draftId,
    authScope,
    getVerifiedAuthScope,
    refresh,
    observe,
    responders,
    snapshot,
    contextDisabledReason,
    onAccepted,
  } = options;
  const acceptedCallback = useRef(onAccepted);
  acceptedCallback.current = onAccepted;
  const latest = useRef(options);
  latest.current = options;
  const recipientKey = JSON.stringify(
    view && responders ? resolveConversationResponders(view, responders) : [],
  );
  const recipients = useMemo(() => JSON.parse(recipientKey) as string[], [recipientKey]);
  const intentKey = JSON.stringify(responders);
  const group = view?.collaborationId;
  const owner = useMemo(
    () => ({
      api,
      group,
      recipients,
      intentKey,
      draftId,
      authScope,
      membershipRevision: view?.membershipRevision,
      policySequence: view?.policySequence,
    }),
    [
      api,
      group,
      recipients,
      intentKey,
      draftId,
      authScope,
      view?.membershipRevision,
      view?.policySequence,
    ],
  );
  const current = useRef(owner);
  current.current = owner;
  const mounted = useRef(true);
  const busy = useRef<object | undefined>(undefined);
  const checking = useRef<object | undefined>(undefined);
  const refusal = useRef<string | undefined>(undefined);
  const stopping = useRef<{ owner: object; requestId: string } | undefined>(undefined);
  const pending = useRef<Pending | undefined>(undefined);
  const requests = useRef<Pending[]>([]);
  const preparing = useRef<{ owner: object; cancelled: boolean; recipients: string[] } | undefined>(
    undefined,
  );
  const authGeneration = useRef(0);
  const [state, setState] = useState<{
    owner: object;
    ready?: boolean;
    reason?: string;
    pending?: Pending;
    requests?: Pending[];
    error?: string;
    stopStatus?: string;
    submitting?: boolean;
    notice?: string;
  }>({ owner });
  const valid = useCallback(
    () =>
      mounted.current &&
      current.current === owner &&
      !!authScope &&
      getVerifiedAuthScope() === authScope,
    [owner, authScope, getVerifiedAuthScope],
  );
  const publish = useCallback(
    (patch: Partial<typeof state>) => {
      if (mounted.current && current.current === owner)
        setState((s) => ({ ...(s.owner === owner ? s : { owner }), ...patch, owner }));
    },
    [owner],
  );
  const retain = useCallback(
    async (
      value?: Pending,
      fresh = valid,
      requestId = value?.input.requestId ?? pending.current?.input.requestId,
    ) => {
      if (!requestId) return;
      const retained = await retainConversationSend(draftId, requestId, value, fresh);
      if (!retained || !fresh()) return;
      // Recovery cleanup can retire an older request while a newer Send is in
      // flight. That must not drop the in-flight request's pending identity, or
      // its own dispatchNotStarted cleanup could no longer find its journal entry.
      const retiringOther =
        !value && !!pending.current && pending.current.input.requestId !== requestId;
      requests.current = retained.requests;
      if (retiringOther) {
        publish({ requests: retained.requests });
        return;
      }
      pending.current = retained.value;
      publish({ pending: retained.value, requests: retained.requests, stopStatus: undefined });
    },
    [draftId, publish, valid],
  );
  const retireUnsent = useCallback(
    async (original: Pending) => {
      // This operation has not reached api.send. Cleanup owns only its exact journal,
      // even after unmount, auth loss or a different composer owner takes over.
      const ownsJournal = () => {
        const saved = conversationSendRequests(draftId ? getChatDraft(draftId) : undefined).find(
          (r) => r.input.requestId === original.input.requestId,
        );
        return (
          !saved ||
          (saved.authScope === original.authScope &&
            saved.collaborationId === original.collaborationId &&
            saved.input.requestId === original.input.requestId)
        );
      };
      const retained = await retainConversationSend(
        draftId,
        original.input.requestId,
        undefined,
        ownsJournal,
      );
      if (
        !retained ||
        !mounted.current ||
        current.current.draftId !== draftId ||
        (pending.current && pending.current.input.requestId !== original.input.requestId)
      )
        return;
      pending.current = undefined;
      requests.current = retained.requests;
      const activeOwner = current.current;
      setState((s) => ({
        ...(s.owner === activeOwner ? s : { owner: activeOwner }),
        owner: activeOwner,
        pending: undefined,
        requests: retained.requests,
        ready: false,
        error: 'The prompt was not sent. Check readiness before sending.',
        stopStatus: undefined,
      }));
    },
    [draftId],
  );
  // The retained-request poll observes in the background so it never toggles
  // the conversation's loading state on every tick. An explicit check (the
  // user's "Check original request") and a terminal observation use a fresh
  // foreground read: an observation may join a read that predates the
  // terminal receipt, and the journal must not retire against that view.
  const check = useCallback(
    async (explicit = false) => {
      if (!valid() || !group || busy.current === owner || checking.current === owner) return;
      checking.current = owner;
      try {
        for (const original of [...requests.current]) {
          if (original.authScope !== authScope || original.collaborationId !== group)
            throw Error('The original request belongs to another login or conversation.');
          const { terminal } = await api.observeSend(group, original.input);
          if (!valid()) return;
          await (explicit || terminal || !observe ? refresh : observe)();
          if (!valid()) return;
          // Visible text is not proof that native effects have settled. Renew the
          // exact request after the refresh await before retiring its journal.
          if (!terminal) continue;
          const confirmed = await api.observeSend(group, original.input);
          if (!valid()) return;
          if (!confirmed.terminal) continue;
          const receipt = confirmed.message;
          if (
            !receipt ||
            receipt.text !== original.input.text ||
            receipt.replyToMessageId !== original.input.replyToMessageId ||
            JSON.stringify(receipt.images ?? []) !== JSON.stringify(original.input.images ?? []) ||
            receipt.membershipRevision !== original.input.expectedMembershipRevision ||
            receipt.policySequence !== original.input.expectedPolicySequence ||
            JSON.stringify(receipt.snapshot) !== JSON.stringify(original.input.snapshot)
          )
            throw Error('The original request receipt changed. Keep its identity and inspect it.');
          if (!original.acknowledged) acceptedCallback.current?.(original.input);
          await retain(undefined, valid, original.input.requestId);
          // Callback publication can change the owning conversation. Never
          // publish readiness into a successor after the original receipt settles.
          if (!valid()) return;
        }
        if (
          requests.current.some(
            (request) =>
              !request.acknowledged &&
              (!requestRecipients(request) ||
                requestRecipients(request)!.some((id) => recipients.includes(id))),
          )
        )
          return;
        if (!recipients.length) return;
        const results = await Promise.all(
          recipients.map((recipient) => api.recipientReadiness(group, recipient)),
        );
        if (!valid()) return;
        if (
          results.some(
            (result, index) =>
              result.sessionId !== recipients[index] ||
              result.collaborationId !== group ||
              result.membershipRevision !== view?.membershipRevision ||
              result.policySequence !== view?.policySequence,
          )
        )
          throw Error('The conversation changed. Refresh before sending.');
        const refused = results.find((result) => !result.ready);
        if (busy.current !== owner)
          publish({ ready: !refused, reason: refused?.reason ?? undefined, error: undefined });
      } catch (cause) {
        if (valid() && busy.current !== owner)
          publish({
            ready: false,
            error: cause instanceof Error ? cause.message : 'Could not verify delivery.',
          });
      } finally {
        if (checking.current === owner) checking.current = undefined;
      }
    },
    [
      valid,
      owner,
      group,
      recipients,
      api,
      authScope,
      refresh,
      observe,
      view?.membershipRevision,
      view?.policySequence,
      retain,
      publish,
    ],
  );
  useEffect(() => {
    mounted.current = true;
    const original = draftId ? getChatDraft(draftId)?.collaborationSend : undefined;
    pending.current = original;
    requests.current = conversationSendRequests(draftId ? getChatDraft(draftId) : undefined);
    publish({
      ready: undefined,
      reason: undefined,
      pending: original,
      requests: requests.current,
      error: undefined,
      stopStatus: undefined,
      submitting: false,
      notice: undefined,
    });
    void check();
    const lost = () => {
      authGeneration.current += 1;
      publish({ ready: false });
    };
    window.addEventListener(AUTH_LOST_EVENT, lost);
    return () => {
      mounted.current = false;
      window.removeEventListener(AUTH_LOST_EVENT, lost);
    };
  }, [owner, draftId, check, publish]);
  useEffect(() => {
    if (!state.requests?.length || !valid()) return;
    const timer = window.setInterval(() => void check(), 2000);
    return () => window.clearInterval(timer);
  }, [state.requests, check, valid]);
  const visible = state.owner === owner ? state : { owner };
  const touches = useCallback(
    (request: Pending) => {
      const selected = requestRecipients(request);
      return !selected || selected.some((id) => recipients.includes(id));
    },
    [recipients],
  );
  const blocking = visible.requests?.find((request) => !request.acknowledged && touches(request));
  const admissionBlocker = !valid()
    ? 'Conversation unavailable.'
    : blocking
      ? 'Check the original request. Queued or uncertain work will not be resent.'
      : !recipients.length
        ? 'Choose who replies with @ or enable replies by default in Agents.'
        : !view || recipients.some((id) => view.unavailableParticipantSessionIds.includes(id))
          ? 'Refresh Agents and choose an available participant.'
          : contextDisabledReason;
  const disabledReason =
    admissionBlocker ??
    visible.error ??
    (visible.ready ? undefined : (visible.reason ?? 'Checking recipient readiness…'));
  const readinessBlocker = visible.ready === false ? (visible.reason ?? visible.error) : undefined;
  // Readiness is advisory until a press claims an operation. Let that one press
  // await its own preflight instead of silently discarding it during a refresh.
  const sendDisabledReason =
    admissionBlocker ??
    readinessBlocker ??
    (visible.submitting ? 'Checking this prompt’s admission…' : undefined);
  const send = useCallback(
    async (
      text: string,
      images?: CollaborationMessageInput['images'],
      replyToMessageId?: string,
      addressedRecipients?: string[],
    ) => {
      const refuse = (reason: string) => {
        refusal.current = reason;
        publish({ error: reason, notice: undefined });
        return false;
      };
      refusal.current = undefined;
      const audience = addressedRecipients ? [...new Set(addressedRecipients)] : recipients;
      const selection = addressedRecipients
        ? { kind: 'selected' as const, sessionIds: audience }
        : responders;
      if (
        (addressedRecipients
          ? contextDisabledReason ||
            audience.some(
              (id) =>
                !view?.participantSessionIds.includes(id) ||
                view.unavailableParticipantSessionIds.includes(id),
            )
          : (admissionBlocker ?? readinessBlocker)) ||
        !valid() ||
        busy.current === owner ||
        requests.current.some(
          (request) =>
            !request.acknowledged &&
            (!requestRecipients(request) ||
              requestRecipients(request)!.some((id) => audience.includes(id))),
        ) ||
        !view ||
        !audience.length ||
        !selection ||
        !group ||
        !authScope
      )
        return refuse(
          busy.current === owner
            ? 'This prompt is already being prepared. Wait for its outcome before sending again.'
            : (admissionBlocker ??
                readinessBlocker ??
                contextDisabledReason ??
                'The selected recipients are unavailable. Your draft is retained.'),
        );
      busy.current = owner;
      publish({
        submitting: true,
        error: undefined,
        notice: 'Checking recipients for this prompt…',
      });
      const preparation = { owner, cancelled: false, recipients: audience };
      preparing.current = preparation;
      const generation = authGeneration.current;
      const fresh = () => valid() && authGeneration.current === generation;
      // Selection changes replace readiness ownership, but the original caller
      // still owns its submitted composer revision and exact durable receipt.
      const receiptCurrent = () =>
        mounted.current &&
        authGeneration.current === generation &&
        current.current.api === api &&
        current.current.group === group &&
        current.current.draftId === draftId &&
        current.current.authScope === authScope &&
        latest.current.getVerifiedAuthScope() === authScope;
      const acceptOriginal = acceptedCallback.current;
      // Known to the failure path so cleanup retires exactly this request.
      let sentRequestId: string | undefined;
      try {
        if (addressedRecipients || !visible.ready) {
          const readiness = await Promise.all(
            audience.map((id) => api.recipientReadiness(group, id)),
          );
          if (!fresh())
            return refuse(
              'The conversation changed while checking recipients. Your draft is retained.',
            );
          if (
            readiness.some(
              (r, i) =>
                r.sessionId !== audience[i] ||
                r.collaborationId !== group ||
                r.membershipRevision !== view.membershipRevision ||
                r.policySequence !== view.policySequence,
            )
          )
            return refuse('Agents changed. Refresh the conversation before sending.');
          const unready = readiness.find((r) => !r.ready);
          if (unready)
            return refuse(
              unready.reason ?? 'A selected agent is not ready. Your draft is retained.',
            );
        }
        const original: Pending = {
          collaborationId: group,
          authScope,
          recipientSessionIds: audience,
          input: CollaborationMessageInputSchema.parse({
            requestId: createBrowserId(),
            expectedMembershipRevision: view.membershipRevision,
            expectedPolicySequence: view.policySequence,
            text,
            ...(images?.length ? { images } : {}),
            ...(replyToMessageId ? { replyToMessageId } : {}),
            responders: selection,
            snapshot: snapshot ?? null,
          }),
        };
        await retain(original, fresh);
        if (!fresh()) {
          await retireUnsent(original);
          return refuse('The conversation changed before sending. Your draft is retained.');
        }
        if (preparation.cancelled) {
          await retireUnsent(original);
          if (valid() && !pending.current)
            publish({ stopStatus: 'Prompt stopped before delivery.' });
          return false;
        }
        const retained = draftId ? getChatDraft(draftId)?.collaborationSend : undefined;
        if (
          retained?.input.requestId !== original.input.requestId ||
          retained.stopRequested ||
          latest.current.contextDisabledReason ||
          JSON.stringify(latest.current.snapshot ?? null) !==
            JSON.stringify(original.input.snapshot)
        ) {
          await retireUnsent(original);
          throw Error('The reviewed context changed. Inspect it again before sending.');
        }
        preparing.current = undefined;
        publish({ notice: 'Submitting this prompt…' });
        sentRequestId = original.input.requestId;
        const receipt = await api.send(group, original.input);
        if (!receiptCurrent()) return false;
        if (
          receipt.text !== text ||
          receipt.replyToMessageId !== original.input.replyToMessageId ||
          JSON.stringify(receipt.images ?? []) !== JSON.stringify(original.input.images ?? []) ||
          receipt.responders.length !== audience.length ||
          !audience.every((id) => receipt.responders.includes(id)) ||
          receipt.deliveries.filter((d) => d.purpose === 'reply').length !== audience.length ||
          !audience.every((id) =>
            receipt.deliveries.some((d) => d.purpose === 'reply' && d.sessionId === id),
          ) ||
          receipt.membershipRevision !== original.input.expectedMembershipRevision ||
          receipt.policySequence !== original.input.expectedPolicySequence ||
          JSON.stringify(receipt.snapshot) !== JSON.stringify(original.input.snapshot)
        )
          throw Error('The receipt does not match the original request. Check its outcome.');
        await refresh();
        if (!receiptCurrent()) return false;
        // Only the validated exact receipt consumes one-prompt attachments.
        // The original send journal retains its snapshot for outcome recovery.
        acceptOriginal?.(original.input);
        await retain({ ...original, acknowledged: true }, receiptCurrent);
        // A verified durable prompt is accepted even while native delivery is
        // pending or uncertain. Keep its independent journal for recovery;
        // restoring its text would invite a duplicate send. A wholly refused
        // audience still retains the editable draft.
        const accepted = receipt.deliveries.some(
          (d) => d.purpose === 'reply' && !['failed', 'unavailable'].includes(d.status),
        );
        if (!accepted)
          return refuse(
            'The prompt is recorded, but no selected agent accepted it. Check Agents before sending again.',
          );
        publish({
          error: undefined,
          notice: receipt.deliveries.some((d) => d.status === 'uncertain')
            ? 'Prompt recorded. Delivery needs confirmation; check the original request.'
            : receipt.deliveries.some((d) => ['queued', 'pending'].includes(d.status))
              ? 'Prompt queued. It will run when each selected agent is available.'
              : 'Prompt admitted by the selected agents.',
        });
        return true;
      } catch (cause) {
        if (valid()) {
          let cleanupFailed = false;
          if (cause instanceof CollaborationApiError && cause.dispatchNotStarted) {
            try {
              await retain(undefined, valid, sentRequestId);
            } catch {
              // The storage owner retains the structured cause. Keep both
              // failures visible while preserving the original dispatch error.
              cleanupFailed = true;
            }
          }
          publish({
            notice: undefined,
            error:
              (cause instanceof Error
                ? cause.message
                : 'Delivery is uncertain. Check the original request.') +
              (cleanupFailed ? ' Recovery cleanup also failed. Keep this window open.' : ''),
          });
        }
        return false;
      } finally {
        publish({ submitting: false });
        if (preparing.current === preparation) preparing.current = undefined;
        if (busy.current === owner) busy.current = undefined;
      }
    },
    [
      admissionBlocker,
      readinessBlocker,
      visible.ready,
      valid,
      owner,
      view,
      recipients,
      responders,
      group,
      authScope,
      api,
      retain,
      retireUnsent,
      refresh,
      publish,
      snapshot,
      draftId,
      contextDisabledReason,
    ],
  );
  const stopOne = useCallback(
    async (original: Pending, targetIds = recipients) => {
      if (!valid() || !group) return;
      if (
        preparing.current?.owner === owner &&
        targetIds.some((id) => preparing.current!.recipients.includes(id))
      ) {
        preparing.current.cancelled = true;
        return;
      }
      if (original.authScope !== authScope || original.collaborationId !== group) return;
      if (
        stopping.current?.owner === owner &&
        stopping.current.requestId === original.input.requestId
      )
        return;
      const ownsRequest = () =>
        valid() && requests.current.some((r) => r.input.requestId === original.input.requestId);
      const operation = { owner, requestId: original.input.requestId };
      const generation = authGeneration.current;
      const fresh = () => ownsRequest() && authGeneration.current === generation;
      stopping.current = operation;
      try {
        // Persist control intent before any request; reloading never starts a new
        // send or automatically reissues a Stop with a different command identity.
        await retain({ ...original, stopRequested: true }, fresh);
        if (!fresh()) return;
        publish({ stopStatus: 'Requesting Stop for the original prompt…' });
        const allowed =
          original.recipientSessionIds ??
          (original.input.responders.kind === 'selected'
            ? original.input.responders.sessionIds
            : recipients);
        const targets = targetIds.filter((id) => allowed.includes(id));
        if (!targets.length) return;
        const result =
          allowed.length === targets.length && allowed.every((id) => targets.includes(id))
            ? await api.stopSend(group, original.input)
            : await api.stopSend(group, original.input, undefined, targets);
        if (!ownsRequest()) return;
        publish({
          stopStatus: result.recipients.some((r) => ['uncertain', 'unavailable'].includes(r.status))
            ? 'Stop could not be confirmed for every recipient. Check the original request; do not resend.'
            : 'Stop requested. Waiting for the original commands to settle.',
        });
        await refresh();
      } catch (cause) {
        if (ownsRequest())
          publish({
            stopStatus: 'Stop is uncertain. Check the original request; do not resend.',
            error: cause instanceof Error ? cause.message : 'Could not confirm Stop.',
          });
      } finally {
        if (stopping.current === operation) stopping.current = undefined;
      }
    },
    [valid, group, owner, authScope, retain, publish, api, refresh, recipients],
  );
  const stop = useCallback(
    async (targetIds = recipients) => {
      if (
        preparing.current?.owner === owner &&
        targetIds.some((id) => preparing.current!.recipients.includes(id))
      ) {
        preparing.current.cancelled = true;
        return;
      }
      const original = requests.current.filter(
        (request) =>
          !requestRecipients(request) ||
          requestRecipients(request)!.some((id) => targetIds.includes(id)),
      );
      for (const request of original) await stopOne(request, targetIds);
    },
    [owner, recipients, stopOne],
  );
  return {
    disabledReason,
    sendDisabledReason,
    notice: visible.notice,
    submitting: !!visible.submitting,
    lastRefusal: () => refusal.current,
    error: visible.error,
    pending: visible.requests?.filter(touches).at(-1),
    requests: visible.requests ?? [],
    stopStatus: visible.stopStatus,
    stop,
    check,
    send,
  };
}
