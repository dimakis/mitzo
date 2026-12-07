import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { ChatArea } from '../../frontend/src/components/ChatArea';
import type { FinishedMessage } from '../../frontend/src/types/chat';
import '../../frontend/src/styles/tokens.css';
import '../../frontend/src/styles/global.css';
import '../../frontend/src/styles/workspace.css';

// A long transcript in the phone chat's fixed-height column: the scroller must
// scroll its items, never squeeze them. The long incoming agent message is the
// case Dimitri saw on Deploy 5 (its body overdrew its delivery footer).
const longText = [
  'Mitzo CoS: #1562 is all green with Centaur merge on the head.',
  'The gate reports unresolved review threads; resolve them with a reply that cites the fix.',
  'Do not update the branch yet: #1553 holds the landing turn and is up to date.',
  'Order is #1567 (merging), then #1576, then #1562, then #1554.',
  'I will message you at your turn. Keep your checkout and any uncommitted work.',
  'If CI goes red on a runner hang, rerun once per head; otherwise read the failing test summary.',
].join('\n');

const text = (id: string, role: 'user' | 'assistant', content: string, at: number) =>
  ({
    messageId: id,
    role,
    timestamp: at,
    blocks: [{ blockId: `${id}-text`, blockType: 'text', content }],
  }) as FinishedMessage;

const messages: FinishedMessage[] = [
  ...Array.from({ length: 6 }, (_, index) =>
    text(
      `m${index}`,
      index % 2 ? 'assistant' : 'user',
      `Earlier turn ${index + 1}: enough text to fill the phone screen above the agent message.`,
      1793925000000 + index * 60_000,
    ),
  ),
  {
    messageId: 'agent-long',
    role: 'user',
    timestamp: 1793925600000,
    blocks: [],
    agentMessage: {
      direction: 'incoming',
      senderName: 'Mitzo CoS seat term 2',
      recipientName: 'Seat-strip worker',
      timestamp: 1793925600000,
      message: {
        messageId: 'f42277b8-83a5-43e3-b8f2-88406216c0fb',
        commandId: 'agent-message:long',
        senderConversationId: 'cos-term-2',
        recipientConversationId: 'worker',
        text: longText,
        replyTo: null,
        status: 'delivered',
        reason: null,
        sequence: 1,
      },
    },
  } as FinishedMessage,
  text('m-after', 'assistant', 'A reply after the agent message.', 1793925660000),
];

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <div className="fixture-chat-column">
      <ChatArea
        sessionId="transcript-squeeze"
        messages={messages}
        current={null}
        running={false}
        permission={null}
        onPermissionRespond={() => {}}
      />
      <div className="fixture-composer">Composer</div>
    </div>
  </MemoryRouter>,
);
