import { useState } from 'react';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { PermissionBanner } from './PermissionBanner';
import { ChatStatusMessage } from './ChatStatusMessage';
import type { useSeatApprovals } from '../hooks/useSeatApprovals';
import { approvalPresentation } from '../lib/approval-presentation';

type SeatApprovalsState = ReturnType<typeof useSeatApprovals>;
interface Props {
  state: SeatApprovalsState;
  /** The source chat's own approval banner is showing; it keeps precedence. */
  sourceApprovalOpen: boolean;
}

function requestLabel(request: SeatApprovalsState['approvals'][number]['request']): string {
  if (request.questions?.length) return 'a question';
  return (
    approvalPresentation(request.toolInput, request.toolName).heading ||
    request.title ||
    request.displayName ||
    request.toolName
  );
}

const chatPath = (sessionId: string) => `/chat/${encodeURIComponent(sessionId)}`;

/**
 * Approvals raised by other seats of a shared conversation. Each is labelled
 * with its seat; the banner answers the exact Inbox request for that seat.
 * One banner shows at a time; every other waiting request stays named in the
 * composer status, so a seat never waits invisibly.
 */
export function SeatApprovals(props: Props) {
  return useInRouterContext() ? (
    <RoutedSeatApprovals {...props} />
  ) : (
    <SeatApprovalsContent {...props} openChat={(path) => window.location.assign(path)} />
  );
}
function RoutedSeatApprovals(props: Props) {
  const navigate = useNavigate();
  return <SeatApprovalsContent {...props} openChat={navigate} />;
}

function SeatApprovalsContent({
  state,
  sourceApprovalOpen,
  openChat,
}: Props & { openChat(path: string): void }) {
  const { approvals, error, responseErrors, orphanErrors, responding } = state;
  const [selected, setSelected] = useState<string>();
  const answerable = approvals.filter((approval) => approval.inPlace);
  const current = sourceApprovalOpen
    ? undefined
    : (answerable.find((approval) => approval.id === selected) ?? answerable[0]);
  return (
    <>
      {error && (
        <ChatStatusMessage
          error={error}
          action={{ label: 'Check approvals again', onClick: () => void state.refresh() }}
        />
      )}
      {approvals.map((approval) =>
        approval.id === current?.id ? null : (
          <ChatStatusMessage
            key={approval.id}
            status={
              approval.inPlace
                ? `${approval.name} is waiting for approval: ${requestLabel(approval.request)}.`
                : `${approval.name} needs approval in its own chat: ${requestLabel(approval.request)}.`
            }
            action={
              approval.inPlace
                ? {
                    label: `Review ${approval.name}'s request`,
                    disabled: sourceApprovalOpen,
                    onClick: () => setSelected(approval.id),
                  }
                : {
                    label: `Open ${approval.name}'s chat`,
                    onClick: () => openChat(chatPath(approval.sessionId)),
                  }
            }
          />
        ),
      )}
      {orphanErrors.map(({ id, message }) => (
        <ChatStatusMessage
          key={id}
          error={message}
          action={{ label: 'Dismiss', onClick: () => state.dismissError(id) }}
        />
      ))}
      {current && (
        <PermissionBanner
          key={current.id}
          requester={current.name}
          permId={current.request.permId}
          sessionId={current.sessionId}
          toolName={current.request.toolName}
          toolInput={current.request.toolInput}
          title={current.request.title}
          description={current.request.description}
          displayName={current.request.displayName}
          tier={current.request.tier}
          approvalScope={current.request.approvalScope}
          allowSessionGrant={current.request.allowSessionGrant}
          sessionGrantDescription={current.request.sessionGrantDescription}
          expiresAt={current.request.expiresAt}
          questions={current.request.questions}
          responseError={responding === current.id ? undefined : responseErrors[current.id]}
          onExpire={() => void state.refresh()}
          onRespond={(_permId, decision, _toolName, answers) =>
            void state.respond(current.id, decision, answers)
          }
        />
      )}
    </>
  );
}
