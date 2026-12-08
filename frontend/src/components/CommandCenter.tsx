import { InboxSection } from './InboxSection';
import { PullRequestsSection } from './PullRequestsSection';
import { TelosSection } from './TelosSection';
import { TaskBoardSection } from './TaskBoardSection';

export function CommandCenter() {
  return (
    <div className="command-center">
      <InboxSection />
      <PullRequestsSection />
      <TelosSection />
      <TaskBoardSection />
    </div>
  );
}
