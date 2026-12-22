import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { createMitzoStore } from '@mitzo/client';
import { MitzoStoreProvider } from '@mitzo/client/hooks';
import { ChatArea } from '../../frontend/src/components/ChatArea';
import '../../frontend/src/styles/tokens.css';
import '../../frontend/src/styles/global.css';
import '../../frontend/src/styles/workspace-chat.css';

const store = createMitzoStore({
  transport: { fetch: (url, options) => fetch(url, options) },
  wsConfig: {
    buildUrl: () => '/offline',
    createWebSocket: () => ({
      readyState: 1,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send() {},
      close() {},
    }),
  },
});

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <MitzoStoreProvider value={store}>
      <main className="chat-messages">
        <ChatArea
          sessionId="reactions-fixture"
          discoverTelosOrigins={false}
          current={null}
          running={false}
          permission={null}
          onPermissionRespond={() => {}}
          onReply={() => {}}
          messages={[
            {
              messageId: 'u1',
              role: 'user',
              blocks: [{ blockId: 'u', blockType: 'text', content: 'Which PR should land first?' }],
            },
            {
              messageId: 'a1',
              role: 'assistant',
              blocks: [
                {
                  blockId: 'a',
                  blockType: 'text',
                  content:
                    'Land #1679 first: #1680 is stacked on it. Then retarget #1680 to main and wait for a clean review on its new head.',
                },
              ],
            },
          ]}
        />
      </main>
    </MitzoStoreProvider>
  </MemoryRouter>,
);
