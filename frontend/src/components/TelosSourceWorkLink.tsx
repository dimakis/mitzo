import { sessionRoutes } from '@mitzo/client';
import { useTelosSourceNavigation } from '../hooks/useTelosSourceNavigation';
import { SessionWorkLink } from './SessionWorkLink';
import { useEffect, useRef, useState } from 'react';
import {
  nextSessionStartupReadDelay,
  sessionStartupReadWindow,
} from '../lib/session-startup-reads';
import { Link } from 'react-router-dom';
import {
  TelosWorkRoleContextSelectionSchema,
  TelosWorkRolePresentationRefSchema,
  type TelosWorkRoleContextReview,
  type TelosWorkRoleContextSelection,
} from '@mitzo/protocol';
import { apiFetch } from '../lib/api-fetch';
import { TelosLinkedContext } from './TelosLinkedContext';
import { readTelosRolePresentation } from '../lib/telos-role-presentation';
import { z } from 'zod';
import { eventBus } from '../lib/event-bus-singleton';

const Coordination = z.object({
  itemId: z.string(),
  role: z.string(),
  assignment: z.enum(['current', 'previous', 'unassigned']),
  reportingTo: z
    .object({
      conversationId: z.string().min(1).max(200),
      availability: z.string(),
      executionPhase: z.string().nullable().optional(),
      executionTerminalReason: z.string().nullable().optional(),
    })
    .nullable(),
  diagnostic: z.string().nullable().optional(),
});

/** The compact item row is shared by the mobile and desktop ordinary chat. */
export function TelosSourceWorkLink({
  conversationId,
  hideItemLink = false,
}: { conversationId?: string; hideItemLink?: boolean } = {}) {
  const source = useTelosSourceNavigation();
  const [generation, setGeneration] = useState(0);
  const startup = useRef(sessionStartupReadWindow(conversationId ?? null));
  const [role, setRole] = useState<{
    conversationId: string;
    generation: number;
    context?: TelosWorkRoleContextSelection;
    display?: Pick<TelosWorkRoleContextReview, 'presentation' | 'presentationRef'>;
    leadConversationId?: string;
    error?: boolean;
  }>();
  useEffect(() => {
    if (source || !conversationId) return;
    const refresh = () => setGeneration((value) => value + 1);
    const resume = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    const offWork = eventBus.on('todo_update', refresh);
    const offSessions = eventBus.on('sessions_changed', refresh);
    const offConnection = eventBus.onConnectionChange((connected) => {
      if (connected) refresh();
    });
    document.addEventListener('visibilitychange', resume);
    return () => {
      offWork();
      offSessions();
      offConnection();
      document.removeEventListener('visibilitychange', resume);
    };
  }, [conversationId, source]);
  useEffect(() => {
    if (source || !conversationId) return;
    if (startup.current.conversationId !== conversationId)
      startup.current = sessionStartupReadWindow(conversationId);
    const controller = new AbortController();
    let startupProbe: ReturnType<typeof setTimeout> | undefined;
    void apiFetch(sessionRoutes.meta(conversationId), {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (controller.signal.aborted) return;
        // A chat selected while it starts has no session row yet; that is not
        // missing work context. Re-read without showing an error.
        const startupDelay = nextSessionStartupReadDelay(
          startup.current,
          conversationId,
          response.status,
        );
        if (startupDelay !== null) {
          startupProbe = setTimeout(() => setGeneration((value) => value + 1), startupDelay);
          return;
        }
        if (!response.ok) throw new Error(`Role context unavailable (${response.status})`);
        const metadata = await response.json();
        if (metadata.sessionId !== conversationId) throw new Error('Role context identity changed');
        const context =
          metadata.telosWorkRoleContext === undefined
            ? undefined
            : TelosWorkRoleContextSelectionSchema.parse(metadata.telosWorkRoleContext);
        let display:
          Pick<TelosWorkRoleContextReview, 'presentation' | 'presentationRef'> | undefined;
        if (metadata.telosWorkRolePresentation !== undefined) {
          if (!context) throw new Error('Original role context required for labels');
          const retained = metadata.telosWorkRolePresentation;
          display = {
            presentation: readTelosRolePresentation(
              context,
              retained?.presentation,
              retained?.presentationRef,
            ),
            presentationRef: TelosWorkRolePresentationRefSchema.parse(retained?.presentationRef),
          };
        }
        const coordination = Coordination.safeParse(metadata.telosSessionCoordination);
        const current = coordination.success ? coordination.data : undefined;
        const leadConversationId =
          context &&
          current?.itemId === context.itemId &&
          current.role === context.role &&
          current.assignment === 'current' &&
          !current.diagnostic &&
          current.reportingTo?.availability === 'available' &&
          current.reportingTo.executionPhase !== 'STOPPING' &&
          !(
            current.reportingTo.executionPhase === 'TERMINAL' &&
            ['stopped', 'interrupted'].includes(current.reportingTo.executionTerminalReason ?? '')
          )
            ? current.reportingTo.conversationId
            : undefined;
        if (!controller.signal.aborted) {
          startup.current.settled = true;
          setRole({ conversationId, generation, context, display, leadConversationId });
        }
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        console.warn('[mitzo] Linked work context unavailable', {
          code: 'telos_role_context_unavailable',
          stage: 'session_metadata',
          conversationId,
          cause: cause instanceof Error ? cause.message : 'UnknownError',
        });
        setRole({ conversationId, generation, error: true });
      });
    return () => {
      clearTimeout(startupProbe);
      controller.abort();
    };
  }, [conversationId, source, generation]);
  if (!source) {
    if (!conversationId || role?.conversationId !== conversationId) return null;
    if (role.error)
      return (
        <div className="telos-chat-context" role="status">
          Linked work context unavailable.
        </div>
      );
    const context = role.context;
    if (!context) return null;
    return (
      <div className="telos-chat-context">
        {!hideItemLink && <SessionWorkLink taskId={context.itemId} />}
        {role.generation === generation && role.leadConversationId ? (
          <Link to={`/chat/${encodeURIComponent(role.leadConversationId)}`}>
            Return to lead chat
          </Link>
        ) : context.role === 'worker' ? (
          <span role="status">Current lead unavailable. Review the assignment in linked work.</span>
        ) : null}
        <TelosLinkedContext context={context} {...role.display} />
      </div>
    );
  }
  return (
    <div className="telos-chat-context">
      {source.status === 'ready' ? (
        hideItemLink ? null : (
          <SessionWorkLink taskId={source.itemId} />
        )
      ) : (
        <span role="status">
          {source.status === 'loading'
            ? 'Opening original exchange…'
            : 'Original exchange unavailable'}
        </span>
      )}
    </div>
  );
}
