import { announceTelosSourceSaved } from '../lib/telos-source-updates';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { TelosWorkApiClient } from '@mitzo/client';
import type {
  TelosSourcePermissionApproveRequest,
  TelosSourcePermissionPreview,
  TelosSourcePermissionPreviewRequest,
  TelosSourcePermissionReview,
  TelosSourcePacket,
  TelosOutcomeRevisionRequest,
} from '@mitzo/protocol';
import { TELOS_DISMISSED_SAVE_CONFLICT } from '@mitzo/protocol';
import { apiFetch, AUTH_LOST_EVENT } from '../lib/api-fetch';
import { createBrowserId } from '../lib/browser-crypto';
import { UiIcon } from './UiIcon';

const api = new TelosWorkApiClient(apiFetch);

async function compileSelection(
  review: TelosSourcePermissionReview,
  messageIds: string[],
  artifactIds: string[],
  signal: AbortSignal,
) {
  const selected = review.messages.filter((message) => messageIds.includes(message.messageId));
  if (
    !selected.length ||
    selected.length !== messageIds.length ||
    selected.some((m) => m.unavailableReason)
  )
    throw Error('Choose an available exchange to save.');
  const last = selected.reduce((a, b) => (a.sequence > b.sequence ? a : b));
  const input: TelosSourcePermissionPreviewRequest = {
    sessionId: review.sessionId,
    requestId: createBrowserId(),
    proposalSha256: review.proposalSha256,
    ...(review.materialScopeSha256 ? { materialScopeSha256: review.materialScopeSha256 } : {}),
    selection: {
      mode: 'selected',
      boundary: { sequence: last.sequence, messageId: last.messageId },
      messageIds: selected.map((message) => message.messageId),
      artifacts: review.artifacts
        .filter((a) => artifactIds.includes(a.artifactId + ':' + a.revision))
        .map(({ artifactId, revision, sha256 }) => ({ artifactId, revision, sha256 })),
    },
  };
  const preview = await api.previewSourcePermission(review.permId, input, signal);
  if (
    preview.permId !== review.permId ||
    preview.sessionId !== review.sessionId ||
    preview.requestId !== input.requestId ||
    preview.proposalSha256 !== input.proposalSha256
  )
    throw Error('Source request changed.');
  return { input, preview };
}
type Prepared = {
  review: TelosSourcePermissionReview;
  preview: TelosSourcePermissionPreview;
  input: TelosSourcePermissionApproveRequest;
  knownDurable?: boolean;
  pending?: ReturnType<TelosWorkApiClient['approveSourcePermission']>;
};
// A resolved permission can remove its card before the HTTP receipt arrives.
// Keep an attempted request's exact bytes in this login until receipt/recovery.
const attempted = new Map<string, Prepared>();
let sourceSaveLogin = Symbol('Telos source save login');
if (typeof window !== 'undefined')
  window.addEventListener(AUTH_LOST_EVENT, () => {
    attempted.clear();
    sourceSaveLogin = Symbol('Telos source save login');
  });

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
}
function lostAuthority(error: unknown): boolean {
  return (
    errorCode(error) === 'unauthorized' ||
    (!!error &&
      typeof error === 'object' &&
      'status' in error &&
      [401, 403].includes(Number(error.status)))
  );
}
function SourceAttribution({
  attribution,
  author,
}: {
  attribution?: TelosSourcePacket['attributions'][string];
  author?: TelosSourcePacket['context']['messages'][number]['author'];
}) {
  const provenance = attribution?.provenance;
  const label =
    author === 'operator'
      ? 'You'
      : provenance && 'seatLabel' in provenance
        ? provenance.seatLabel
        : (attribution?.seatId ?? (author ? 'Assistant' : 'Author unknown'));
  const date = attribution && attribution.createdAt > 0 ? new Date(attribution.createdAt) : null;
  return (
    <small>
      {label} ·{' '}
      {date && Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Source date unknown'}
    </small>
  );
}

function readBrief(text: string | undefined): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text ?? '');
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
function NativeSourceProof({
  attribution,
}: {
  attribution?: TelosSourcePacket['attributions'][string];
}) {
  const provenance = attribution?.provenance;
  if (!provenance) return null;
  return (
    <p className="perm-banner-scope">
      Seat {attribution?.seatId ?? provenance.seatId} · generation{' '}
      {provenance.membershipGeneration ?? 'unknown'} · configuration {provenance.configRevision}
    </p>
  );
}
function OutcomeBrief({ brief }: { brief: Record<string, unknown> }) {
  const criteria = Array.isArray(brief.acceptanceCriteria)
    ? brief.acceptanceCriteria.filter((value): value is string => typeof value === 'string')
    : [];
  const milestones = Array.isArray(brief.milestones)
    ? brief.milestones.filter((value): value is string => typeof value === 'string')
    : [];
  return (
    <section aria-label="Outcome brief" className="telos-reviewed-brief">
      {typeof brief.intent === 'string' && (
        <>
          <h3>Outcome</h3>
          <p>{brief.intent}</p>
        </>
      )}
      {typeof brief.rationale === 'string' && (
        <>
          <h3>Why this matters</h3>
          <p>{brief.rationale}</p>
        </>
      )}
      {!!criteria.length && (
        <>
          <h3>Done when</h3>
          <ul>
            {criteria.map((value, index) => (
              <li key={index}>{value}</li>
            ))}
          </ul>
        </>
      )}
      {!!milestones.length && (
        <>
          <h3>Milestones</h3>
          <ol>
            {milestones.map((value, index) => (
              <li key={index}>{value}</li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

/** Source review stays inside the ordinary approval card, shared by providers. */
export function useTelosSourceReview({
  enabled,
  permId,
  sessionId,
  expiresAt,
  recoveryOnly = false,
}: {
  enabled: boolean;
  permId: string;
  sessionId?: string;
  expiresAt: number;
  recoveryOnly?: boolean;
}) {
  const identity = JSON.stringify([sessionId, permId]);
  const current = useRef(identity);
  current.current = identity;
  const alive = useRef(false);
  const generation = useRef(0);
  const [review, setReview] = useState<TelosSourcePermissionReview | null>(null);
  const [selectedMessages, setSelectedMessages] = useState<string[]>([]);
  const [selectedArtifacts, setSelectedArtifacts] = useState<string[]>([]);
  const [preview, setPreview] = useState<TelosSourcePermissionPreview | null>(null);
  const [previewInput, setPreviewInput] = useState<TelosSourcePermissionPreviewRequest | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [savedItem, setSavedItem] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readAttempt, setReadAttempt] = useState(0);
  const abort = useRef<AbortController | null>(null);
  const loadingPage = useRef(false);
  const materialAbort = useRef<AbortController | null>(null);
  const loadingMaterials = useRef(false);
  const [materialsLoading, setMaterialsLoading] = useState(false);
  const [requestingChanges, setRequestingChanges] = useState(false);
  const [changeFeedback, setChangeFeedback] = useState('');
  const [changesSending, setChangesSending] = useState(false);
  const [changesSent, setChangesSent] = useState(false);
  const [changesLocked, setChangesLocked] = useState(false);
  const changeAttempt = useRef<TelosOutcomeRevisionRequest | null>(null);
  const valid = useCallback(
    (key: string, version: number) =>
      alive.current && current.current === key && generation.current === version,
    [],
  );

  useEffect(() => {
    alive.current = true;
    generation.current++;
    const version = generation.current;
    const controller = new AbortController();
    abort.current = controller;
    setReview(null);
    setSelectedMessages([]);
    setSelectedArtifacts([]);
    setPreview(null);
    setPreviewInput(null);
    setLocked(false);
    setBlocked(false);
    setSaving(false);
    setLoading(false);
    loadingPage.current = false;
    materialAbort.current?.abort();
    loadingMaterials.current = false;
    setMaterialsLoading(false);
    setSaved(false);
    setSavedItem(null);
    setError(null);
    setRequestingChanges(false);
    setChangeFeedback('');
    setChangesSending(false);
    setChangesSent(false);
    setChangesLocked(false);
    changeAttempt.current = null;
    if (!enabled)
      return () => {
        alive.current = false;
        controller.abort();
      };
    const cached = attempted.get(identity);
    if (!sessionId) {
      setError('The source conversation is unavailable.');
      setBlocked(true);
    } else {
      setLoading(true);
      void api
        .getSourcePermission(
          permId,
          sessionId,
          controller.signal,
          0,
          recoveryOnly ? undefined : Number.MAX_SAFE_INTEGER,
        )
        .then(async (result) => {
          if (!valid(identity, version)) return;
          if (
            result.permId !== permId ||
            result.sessionId !== sessionId ||
            result.source.conversationId !== sessionId
          )
            throw new Error('Source request changed.');
          setReview(result);
          if (recoveryOnly && !result.recovery) throw Error('Prepared source is unavailable.');
          if (result.recovery) {
            const recovery = result.recovery;
            const restoredPreview: TelosSourcePermissionPreview = {
              permId,
              sessionId,
              requestId: recovery.requestId,
              proposalSha256: recovery.proposalSha256,
              preview: recovery.preview,
            };
            const input: TelosSourcePermissionApproveRequest = {
              sessionId,
              requestId: recovery.requestId,
              proposalSha256: recovery.proposalSha256,
              selection: recovery.selection,
              ...(result.materialScopeSha256
                ? { materialScopeSha256: result.materialScopeSha256 }
                : {}),
              previewSha256: recovery.previewSha256,
            };
            if (
              recovery.proposalSha256 !== result.proposalSha256 ||
              recovery.preview.sha256 !== recovery.previewSha256
            )
              throw Error('Prepared source changed.');
            setPreview(restoredPreview);
            setPreviewInput(input);
            setSelectedMessages(input.selection.messageIds);
            setSelectedArtifacts(
              input.selection.artifacts.map((a) => a.artifactId + ':' + a.revision),
            );
            setLocked(true);
            if (recovery.receipt) {
              setSaved(true);
              setSavedItem(recovery.receipt.receipt.work.itemId);
              announceTelosSourceSaved({
                conversationId: sessionId,
                itemId: recovery.receipt.receipt.work.itemId,
              });
            } else {
              attempted.set(identity, {
                review: result,
                preview: restoredPreview,
                input,
                knownDurable: true,
              });
              // Keep the reconciled state of the original save visible.
              const reconciled = recovery.reconciliation;
              if (reconciled?.saveStatus === 'outcome_created' && reconciled.itemId)
                setError(
                  `Outcome ${reconciled.itemId} was created, but attaching its reviewed source did not finish. Retry the same save to finish it, or Dismiss to keep the outcome without it.`,
                );
            }
          } else if (
            cached &&
            cached.review.toolUseId === result.toolUseId &&
            cached.review.proposalSha256 === result.proposalSha256
          ) {
            setPreview(cached.preview);
            setPreviewInput(cached.input);
            setSelectedMessages(cached.input.selection.messageIds);
            setSelectedArtifacts(
              cached.input.selection.artifacts.map((a) => a.artifactId + ':' + a.revision),
            );
            setLocked(true);
          } else if (result.suggestedMessageIds?.length) {
            setSelectedMessages(result.suggestedMessageIds);
            let compiled;
            try {
              compiled = await compileSelection(
                result,
                result.suggestedMessageIds,
                [],
                controller.signal,
              );
            } catch (failure) {
              if (lostAuthority(failure)) throw failure;
              if (valid(identity, version))
                setError(
                  'Unable to prepare the suggested context. Change saved context or request changes.',
                );
              return;
            }
            if (!valid(identity, version)) return;
            setPreview(compiled.preview);
            setPreviewInput(compiled.input);
          }
        })
        .catch((failure) => {
          if (lostAuthority(failure)) attempted.delete(identity);
          if (valid(identity, version)) {
            setReview(null);
            setPreview(null);
            setPreviewInput(null);
            if (lostAuthority(failure)) setBlocked(true);
            setError(
              recoveryOnly
                ? lostAuthority(failure)
                  ? 'Sign in again to recover the original save. Dismiss only hides this card.'
                  : 'The original save is still unconfirmed. Retry recovery to retrieve the same reviewed save, or Dismiss to hide this card.'
                : lostAuthority(failure)
                  ? 'Sign in again before reviewing this request.'
                  : 'Unable to prepare this save. Retry source review.',
            );
          }
        })
        .finally(() => {
          if (valid(identity, version)) setLoading(false);
        });
    }
    const authLost = () => {
      generation.current++;
      controller.abort();
      abort.current?.abort();
      loadingPage.current = false;
      materialAbort.current?.abort();
      loadingMaterials.current = false;
      setMaterialsLoading(false);
      setBlocked(true);
      setReview(null);
      setPreview(null);
      setPreviewInput(null);
      setSavedItem(null);
      setSaved(false);
      setSelectedMessages([]);
      setSelectedArtifacts([]);
      setLoading(false);
      setError('Sign in again before reviewing this request.');
      setRequestingChanges(false);
      setChangeFeedback('');
      setChangesSending(false);
      changeAttempt.current = null;
    };
    window.addEventListener(AUTH_LOST_EVENT, authLost);
    return () => {
      alive.current = false;
      controller.abort();
      abort.current?.abort();
      materialAbort.current?.abort();
      window.removeEventListener(AUTH_LOST_EVENT, authLost);
    };
  }, [identity, enabled, permId, sessionId, recoveryOnly, readAttempt, valid]);

  const activeReview = review?.permId === permId && review.sessionId === sessionId ? review : null;
  const isExpired = () =>
    !recoveryOnly && Date.now() >= Math.min(expiresAt, activeReview?.expiresAt ?? expiresAt);
  const expired = isExpired();
  const disabled = loading || locked || blocked || expired || changesLocked;
  const canRequestChanges =
    !!activeReview &&
    activeReview.operation.kind === 'create' &&
    !recoveryOnly &&
    !loading &&
    !locked &&
    !blocked &&
    !expired &&
    !saved &&
    !changesLocked;
  function startChanges() {
    if (!canRequestChanges) return;
    setRequestingChanges(true);
    setError(null);
  }
  function backToProposal() {
    if (!changesLocked) setRequestingChanges(false);
  }
  async function sendChanges() {
    if (
      !activeReview ||
      activeReview.operation.kind !== 'create' ||
      !sessionId ||
      recoveryOnly ||
      saved ||
      saving ||
      locked ||
      changesSending ||
      changesSent ||
      blocked ||
      isExpired() ||
      !changeFeedback.trim()
    )
      return;
    const version = generation.current;
    const input = (changeAttempt.current ??= {
      sessionId,
      toolUseId: activeReview.toolUseId,
      proposalSha256: activeReview.proposalSha256,
      requestId: createBrowserId(),
      feedback: changeFeedback.trim(),
    });
    setChangesLocked(true);
    setChangesSending(true);
    setError(null);
    try {
      const receipt = await api.requestOutcomeChanges(permId, input);
      if (!valid(identity, version)) return;
      if (
        receipt.kind !== 'telos_outcome_changes_requested' ||
        receipt.permId !== permId ||
        receipt.sessionId !== sessionId ||
        receipt.toolUseId !== input.toolUseId ||
        receipt.requestId !== input.requestId ||
        receipt.proposalSha256 !== input.proposalSha256 ||
        receipt.feedback !== input.feedback ||
        JSON.stringify(receipt.originalOutcome) !== JSON.stringify(activeReview.operation.outcome)
      )
        throw Error('Revision receipt changed');
      setChangesSent(true);
      setRequestingChanges(false);
      if (receipt.deliveryStatus === 'unconfirmed')
        setError(
          'Feedback saved, but delivery to the agent could not be confirmed. Your original proposal and feedback are retained.',
        );
    } catch (failure) {
      if (!valid(identity, version)) return;
      if (lostAuthority(failure)) {
        setReview(null);
        setPreview(null);
        setPreviewInput(null);
        setRequestingChanges(false);
        setChangeFeedback('');
        setBlocked(true);
        setError('Sign in again before reviewing this request.');
      } else setError('Feedback delivery is unconfirmed. Retry the same feedback request.');
    } finally {
      if (valid(identity, version)) setChangesSending(false);
    }
  }
  function changeSelection(kind: 'message' | 'artifact', id: string) {
    if (disabled) return;
    generation.current++;
    abort.current?.abort();
    loadingPage.current = false;
    materialAbort.current?.abort();
    loadingMaterials.current = false;
    setMaterialsLoading(false);
    setPreview(null);
    setPreviewInput(null);
    setError(null);
    const update = (values: string[]) =>
      values.includes(id) ? values.filter((value) => value !== id) : [...values, id];
    if (kind === 'message') setSelectedMessages(update);
    else setSelectedArtifacts(update);
  }

  async function reviewSelection() {
    if (!activeReview || !sessionId || disabled || isExpired() || !selectedMessages.length) return;
    const version = ++generation.current;
    abort.current?.abort();
    loadingPage.current = false;
    materialAbort.current?.abort();
    loadingMaterials.current = false;
    setMaterialsLoading(false);
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    setError(null);
    try {
      const compiled = await compileSelection(
        activeReview,
        selectedMessages,
        selectedArtifacts,
        controller.signal,
      );
      if (!valid(identity, version)) return;
      setPreview(compiled.preview);
      setPreviewInput(compiled.input);
    } catch {
      if (valid(identity, version))
        setError('Unable to review this source. Check the selected messages and try again.');
    } finally {
      if (valid(identity, version)) setLoading(false);
    }
  }

  async function loadMore() {
    if (!activeReview?.hasMore || !sessionId || disabled || loadingPage.current) return;
    loadingPage.current = true;
    const version = generation.current;
    const controller = new AbortController();
    abort.current = controller;
    try {
      const page = await api.getSourcePermission(
        permId,
        sessionId,
        controller.signal,
        activeReview.earlierCursor === undefined ? activeReview.cursor : 0,
        activeReview.earlierCursor,
      );
      if (!valid(identity, version)) return;
      if (
        page.permId !== permId ||
        page.sessionId !== sessionId ||
        page.proposalSha256 !== activeReview.proposalSha256 ||
        page.materialScopeSha256 !== activeReview.materialScopeSha256 ||
        (activeReview.earlierCursor === undefined
          ? page.cursor <= activeReview.cursor
          : page.earlierCursor === undefined || page.earlierCursor >= activeReview.earlierCursor)
      )
        throw Error('Source request changed.');
      setReview((previous) =>
        previous && previous.permId === permId && previous.sessionId === sessionId
          ? {
              ...previous,
              cursor: page.cursor,
              ...(page.earlierCursor === undefined ? {} : { earlierCursor: page.earlierCursor }),
              hasMore: page.hasMore,
              messages: [
                ...previous.messages,
                ...page.messages.filter(
                  (m) => !previous.messages.some((old) => old.messageId === m.messageId),
                ),
              ].sort((a, b) => a.sequence - b.sequence),
            }
          : previous,
      );
    } catch {
      if (valid(identity, version)) setError('More source messages are unavailable. Try again.');
    } finally {
      if (abort.current === controller) loadingPage.current = false;
    }
  }

  async function loadMoreMaterials() {
    if (!activeReview?.artifactsHasMore || !sessionId || disabled || loadingMaterials.current)
      return;
    const version = generation.current;
    const controller = new AbortController();
    materialAbort.current = controller;
    loadingMaterials.current = true;
    setMaterialsLoading(true);
    setError(null);
    try {
      const after = activeReview.artifactCursor ?? undefined;
      const page = await api.getSourceMaterials(
        permId,
        {
          sessionId,
          toolUseId: activeReview.toolUseId,
          proposalSha256: activeReview.proposalSha256,
          ...(after ? { after } : {}),
        },
        controller.signal,
      );
      if (!valid(identity, version)) return;
      const cursor = page.cursor;
      const advanced =
        !after ||
        (cursor &&
          (cursor.createdAt > after.createdAt ||
            (cursor.createdAt === after.createdAt &&
              (cursor.artifactId > after.artifactId ||
                (cursor.artifactId === after.artifactId && cursor.revision > after.revision)))));
      if (
        page.permId !== permId ||
        page.sessionId !== sessionId ||
        page.toolUseId !== activeReview.toolUseId ||
        page.proposalSha256 !== activeReview.proposalSha256 ||
        page.materialScopeSha256 !== activeReview.materialScopeSha256 ||
        (cursor && cursor.scopeSha256 !== activeReview.materialScopeSha256) ||
        (page.artifacts.length > 0 && (!cursor || !advanced)) ||
        (page.hasMore && (!cursor || !page.artifacts.length))
      )
        throw Error('Source material page changed.');
      for (const artifact of page.artifacts) {
        const old = activeReview.artifacts.find(
          (a) => a.artifactId === artifact.artifactId && a.revision === artifact.revision,
        );
        if (old && old.sha256 !== artifact.sha256) throw Error('Source material revision changed.');
      }
      setReview((previous) =>
        previous && previous.permId === permId && previous.sessionId === sessionId
          ? {
              ...previous,
              artifacts: [
                ...previous.artifacts,
                ...page.artifacts.filter(
                  (a) =>
                    !previous.artifacts.some(
                      (old) => old.artifactId === a.artifactId && old.revision === a.revision,
                    ),
                ),
              ],
              artifactCursor: page.cursor,
              artifactsHasMore: page.hasMore,
            }
          : previous,
      );
    } catch (failure) {
      if (valid(identity, version)) {
        if (lostAuthority(failure)) {
          attempted.delete(identity);
          generation.current++;
          abort.current?.abort();
          setReview(null);
          setPreview(null);
          setPreviewInput(null);
          setSelectedMessages([]);
          setSelectedArtifacts([]);
          setBlocked(true);
          setError('Sign in again before reviewing this request.');
        } else setError('More retained materials are unavailable. Try again.');
      }
    } finally {
      if (materialAbort.current === controller) {
        loadingMaterials.current = false;
        if (alive.current) setMaterialsLoading(false);
      }
    }
  }

  async function approve() {
    if (
      !activeReview ||
      !preview ||
      !previewInput ||
      saving ||
      saved ||
      blocked ||
      isExpired() ||
      changesLocked ||
      requestingChanges
    )
      return;
    const version = generation.current;
    const login = sourceSaveLogin;
    const prepared: Prepared = attempted.get(identity) ?? {
      review: activeReview,
      preview,
      input: { ...previewInput, previewSha256: preview.preview.sha256 },
    };
    attempted.set(identity, prepared);
    setLocked(true);
    setSaving(true);
    setError(null);
    try {
      prepared.pending ??= api.approveSourcePermission(permId, prepared.input).then((receipt) => {
        if (receipt.permId !== permId || receipt.sessionId !== sessionId)
          throw Error('Source receipt changed.');
        // Permission resolution can remove the banner before this response.
        // Notify once per shared request, independently of that banner, while
        // rejecting responses from a login that has since lost authentication.
        if (sourceSaveLogin === login)
          announceTelosSourceSaved({
            conversationId: sessionId,
            itemId: receipt.receipt.work.itemId,
          });
        return receipt;
      });
      const receipt = await prepared.pending;
      if (sourceSaveLogin !== login) return;
      if (attempted.get(identity) === prepared) attempted.delete(identity);
      if (valid(identity, version)) {
        setSaved(true);
        setSavedItem(receipt.receipt.work.itemId);
      }
    } catch (failure) {
      prepared.pending = undefined;
      if (lostAuthority(failure)) attempted.delete(identity);
      else if (
        errorCode(failure) === 'save_uncertain' &&
        failure &&
        typeof failure === 'object' &&
        'status' in failure &&
        failure.status === 503
      )
        // The authenticated service confirms it retained this exact attempt.
        // Transport failure, a locked card or cache presence cannot prove that.
        prepared.knownDurable = true;
      if (valid(identity, version)) {
        const code = errorCode(failure);
        if (lostAuthority(failure)) {
          setReview(null);
          setPreview(null);
          setPreviewInput(null);
          setBlocked(true);
          setError('Sign in again before reviewing this request.');
        } else if (
          code === 'conflict' &&
          failure instanceof Error &&
          failure.message === TELOS_DISMISSED_SAVE_CONFLICT
        ) {
          // A dismissed save can never write again; retrying cannot succeed.
          setBlocked(true);
          setError(
            'This save was dismissed and can no longer write. Anything already saved is kept. A new request needs fresh approval.',
          );
        } else if (code && !['save_uncertain', 'unavailable'].includes(code)) {
          const retrySameSave = (recoveryOnly || prepared.knownDurable) && code === 'conflict';
          setBlocked(!retrySameSave);
          setError(
            retrySameSave
              ? `The original save is still unconfirmed. Access changed or is no longer authorized. Retry the same save after access returns${recoveryOnly ? ', or Dismiss' : ''}.`
              : recoveryOnly
                ? 'The original save is still unconfirmed. This recovery cannot continue. Dismiss keeps any saved item and its retained source.'
                : 'This request changed or is no longer authorized. Saving is blocked. Reconnect to check the original save before taking another action.',
          );
        } else
          setError(
            // save_uncertain carries the server's fixed, sanitized failure stage.
            code === 'save_uncertain' && failure instanceof Error && failure.message
              ? failure.message +
                  (recoveryOnly ? ' Dismiss stops this save and keeps anything already saved.' : '')
              : recoveryOnly
                ? 'Save is unconfirmed. Retry the same save to recover this reviewed request.'
                : 'Save is unconfirmed. Retry Once to recover this exact reviewed request.',
          );
      }
    } finally {
      if (valid(identity, version)) setSaving(false);
    }
  }

  const content = enabled ? (
    <section className="telos-source-review" aria-label="Telos source review">
      {activeReview && (
        <>
          <p className="perm-banner-desc">
            {activeReview.operation.kind === 'create'
              ? `New outcome · ${activeReview.operation.outcome.summary}`
              : `Add source to existing item · ${activeReview.operation.itemId}`}
          </p>
          <p className="perm-banner-scope">
            Source · {activeReview.source.title ?? 'Untitled conversation'}
          </p>
          <OutcomeBrief
            brief={
              readBrief(preview?.preview.packet.brief.text) ??
              (activeReview.operation.kind === 'create' ? activeReview.operation.outcome : {})
            }
          />
          {requestingChanges && (
            <section aria-label="Request changes" className="question-written">
              <label htmlFor={'telos-feedback-' + permId}>What should change?</label>
              <textarea
                id={'telos-feedback-' + permId}
                value={changeFeedback}
                maxLength={4000}
                readOnly={changesLocked}
                disabled={changesSending || blocked || expired}
                onChange={(event) => setChangeFeedback(event.target.value)}
              />
              <p className="perm-banner-scope">
                The agent will revise this proposal for another review. No Telos item is created.
              </p>
            </section>
          )}
          {!recoveryOnly && (
            <details
              className="perm-banner-details"
              open={!activeReview.suggestedMessageIds?.length}
            >
              <summary>
                <UiIcon name="forward" size={16} />
                Change saved context
              </summary>
              <fieldset className="telos-source-choices" disabled={disabled}>
                <legend>Select the agreed exchange</legend>
                <p className="perm-banner-scope">
                  {locked
                    ? 'Your reviewed selection is fixed for this save.'
                    : activeReview.suggestedMessageIds?.length
                      ? 'The latest available exchange is included. You can change it here.'
                      : 'Choose completed messages to retain.'}
                </p>
                {activeReview.messages.map((message) => (
                  <label key={message.messageId} className="telos-source-choice">
                    <input
                      type="checkbox"
                      checked={selectedMessages.includes(message.messageId)}
                      disabled={!!message.unavailableReason}
                      onChange={() => changeSelection('message', message.messageId)}
                    />
                    <span>
                      <span className="telos-source-text">
                        {message.blocks.map((block) => block.content).join('\n\n')}
                      </span>
                      <SourceAttribution
                        attribution={message.attribution}
                        author={message.author}
                      />
                      {message.unavailableReason && <small>{message.unavailableReason}</small>}
                    </span>
                  </label>
                ))}
                {!activeReview.messages.length && (
                  <p className="perm-banner-scope">
                    {locked
                      ? 'Your reviewed selection is retained below.'
                      : 'No completed public messages are available.'}
                  </p>
                )}
                {activeReview.hasMore && (
                  <button type="button" className="perm-banner-btn" onClick={() => void loadMore()}>
                    {activeReview.earlierCursor === undefined
                      ? 'Load more source messages'
                      : 'Earlier messages'}
                  </button>
                )}
              </fieldset>
              {(!!activeReview.artifacts.length || activeReview.artifactsHasMore) && (
                <fieldset className="telos-source-choices" disabled={disabled}>
                  <legend>Select retained materials</legend>
                  {activeReview.artifacts.map((artifact) => (
                    <label
                      key={artifact.artifactId + ':' + artifact.revision}
                      className="telos-source-choice"
                    >
                      <input
                        type="checkbox"
                        checked={selectedArtifacts.includes(
                          artifact.artifactId + ':' + artifact.revision,
                        )}
                        onChange={() =>
                          changeSelection('artifact', artifact.artifactId + ':' + artifact.revision)
                        }
                      />
                      <span>
                        {artifact.title}
                        <small>
                          {artifact.filename} · revision {artifact.revision} · {artifact.sizeBytes}{' '}
                          bytes
                        </small>
                        <small>
                          Created {artifact.createdAt ?? 'date unknown'} ·{' '}
                          {artifact.sessionId === activeReview.source.conversationId
                            ? (activeReview.source.title ?? 'This conversation')
                            : artifact.workerOutput
                              ? `Worker output · ${artifact.workerOutput.title}`
                              : 'Source conversation recorded'}
                        </small>
                      </span>
                    </label>
                  ))}
                  {activeReview.artifactsHasMore && (
                    <button
                      type="button"
                      className="perm-banner-btn"
                      disabled={materialsLoading}
                      onClick={() => void loadMoreMaterials()}
                    >
                      Load more retained materials
                    </button>
                  )}
                </fieldset>
              )}
              <button
                type="button"
                className="perm-banner-btn"
                disabled={disabled || !selectedMessages.length}
                onClick={() => void reviewSelection()}
              >
                Review selected source
              </button>
            </details>
          )}
        </>
      )}
      {loading && (
        <p role="status" className="perm-banner-scope">
          Loading source review…
        </p>
      )}
      {preview && activeReview && (
        <section aria-label="Reviewed source">
          <h3>Reviewed source</h3>
          {preview.preview.packet.context.messages.map((message) => (
            <div key={message.messageId}>
              <SourceAttribution
                attribution={preview.preview.packet.attributions?.[message.messageId]}
                author={message.author}
              />
              {message.blocks.map((block) => (
                <p className="telos-source-text" key={block.blockId}>
                  {block.content}
                </p>
              ))}
            </div>
          ))}
        </section>
      )}
      {activeReview && (
        <details className="perm-banner-details">
          <summary>
            <UiIcon name="forward" size={16} />
            Source details
          </summary>
          {activeReview.messages.map((message) => (
            <div key={message.messageId}>
              <p className="perm-banner-scope">
                Message {message.messageId} · sequence {message.sequence} · author{' '}
                {message.author === 'operator' ? 'operator' : message.author.sessionId}
              </p>
              <p className="perm-banner-scope">
                Blocks {message.blocks.map((block) => block.blockId).join(', ')}
              </p>
              <NativeSourceProof attribution={message.attribution} />
            </div>
          ))}
          {activeReview.artifacts.map((artifact) => (
            <p className="perm-banner-scope" key={artifact.artifactId + ':' + artifact.revision}>
              Artifact {artifact.artifactId} · revision {artifact.revision} · source{' '}
              {artifact.sessionId} · SHA-256 {artifact.sha256}
            </p>
          ))}
          {preview && (
            <>
              <p className="perm-banner-scope">
                Boundary · {preview.preview.packet.context.boundary.messageId} · sequence{' '}
                {preview.preview.packet.context.boundary.sequence}
              </p>
              <p className="perm-banner-scope">SHA-256 {preview.preview.sha256}</p>
              {preview.preview.packet.context.messages.map((message) => (
                <div key={message.messageId}>
                  <p className="perm-banner-scope">
                    Reviewed message {message.messageId} · blocks{' '}
                    {message.blocks.map((block) => block.blockId).join(', ')}
                  </p>
                  <NativeSourceProof
                    attribution={preview.preview.packet.attributions?.[message.messageId]}
                  />
                </div>
              ))}
              {preview.preview.packet.context.artifacts.map((artifact) => (
                <p
                  className="perm-banner-scope"
                  key={artifact.artifactId + ':' + artifact.revision}
                >
                  Artifact {artifact.artifactId} · revision {artifact.revision} ·{' '}
                  {artifact.mediaType} · {artifact.sizeBytes} bytes · SHA-256 {artifact.sha256}
                </p>
              ))}
              <pre className="perm-banner-input">{preview.preview.packet.brief.text}</pre>
            </>
          )}
        </details>
      )}
      {error && (
        <p role="alert" className="perm-banner-response-error">
          {error}
        </p>
      )}
      {error && !activeReview && !loading && !blocked && !expired && (
        <button
          type="button"
          className="perm-banner-btn"
          onClick={() => setReadAttempt((attempt) => attempt + 1)}
        >
          {recoveryOnly ? 'Retry recovery' : 'Retry source review'}
        </button>
      )}
      {saved && (
        <p role="status" className="perm-banner-scope">
          Reviewed source saved.
          {savedItem && (
            <>
              {' '}
              <Link to={'/todos/' + encodeURIComponent(savedItem)}>Open saved item</Link>
            </>
          )}
        </p>
      )}
      {changesSent && !error && (
        <p role="status" className="perm-banner-scope">
          Changes sent. Waiting for a revised proposal.
        </p>
      )}
    </section>
  ) : null;
  return {
    content,
    approve,
    saving,
    saved,
    canRequestChanges,
    requestingChanges,
    startChanges,
    backToProposal,
    sendChanges,
    changesSending,
    changesSent,
    changesLocked,
    feedbackReady: !!changeFeedback.trim(),
    quickSave:
      activeReview?.suggestedMessageIds !== undefined && activeReview.operation.kind === 'create',
    authorized: !!activeReview && !blocked,
    ready:
      !!activeReview &&
      !!preview &&
      !loading &&
      !saving &&
      !saved &&
      !blocked &&
      !expired &&
      !changesLocked &&
      !requestingChanges,
  };
}
