import { createRoot } from 'react-dom/client';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { SessionAccess } from '../../frontend/src/components/SessionAccess';
import { PullRequestsSection } from '../../frontend/src/components/PullRequestsSection';
import { PrWatchSessionSummary } from '../../frontend/src/components/PrWatch';
import { PullRequestsView } from '../../frontend/src/pages/PullRequestsView';
import '../../frontend/src/styles/tokens.css';
import '../../frontend/src/styles/global.css';
import '../../frontend/src/styles/workspace.css';
import '../../frontend/src/styles/header-actions.css';
import '../../frontend/src/styles/motion.css';

/** Chat header (Links & access), desktop right panel and the PR routes. */
function Chat() {
  return (
    <div className="pr-fixture-chat">
      <header className="chat-header" aria-label="Chat header">
        <h1>PR monitoring chat</h1>
        <SessionAccess sessionId="chat-1" connected />
        <Link to="/more">More</Link>
        <Link to="/details">Session details</Link>
      </header>
      <label>
        Message draft
        <textarea defaultValue="Keep my draft" />
      </label>
      <aside className="command-center" aria-label="Command center" data-desktop-only>
        <PullRequestsSection />
      </aside>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <Routes>
      <Route path="/" element={<Chat />} />
      <Route
        path="/more"
        element={
          <main className="workspace-page">
            <Link to="/pull-requests">Pull requests</Link>
          </main>
        }
      />
      <Route
        path="/details"
        element={
          <main className="workspace-page">
            <PrWatchSessionSummary sessionId="chat-1" />
            <Link to="/">Back to chat</Link>
          </main>
        }
      />
      <Route path="/pull-requests" element={<PullRequestsView />} />
      <Route path="/pull-requests/:conversationId/:subscriptionId" element={<PullRequestsView />} />
      <Route path="/chat/:id" element={<Chat />} />
    </Routes>
  </MemoryRouter>,
);
