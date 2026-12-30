import { initTheme } from './hooks/useTheme';
import 'highlight.js/styles/github-dark-dimmed.min.css';
import './styles/tokens.css';
import './styles/global.css';
import './styles/code-block.css';
import './styles/calendar.css';
import './styles/desktop.css';
import './styles/workspace.css';
// Home controls/dialogs are shared by independently loaded routes.
import './styles/home.css';
import './styles/connections-setup.css';
import './styles/connection-setup-card.css';
import './styles/workspace-chat.css';
import './styles/workspace-work.css';
import './styles/workspace-agents.css';
import './styles/workspace-collections.css';
import './pages/KnowledgeLibrary.css';
import './styles/mobile-workspace.css';
import './styles/appearance.css';
import './pages/TerminalView.css';
import './styles/motion.css';

import { initializeChatStorage, onChatStorageFailure } from './lib/large-chat-storage';
import { bootApp } from './boot';
import {
  installClientErrorReporting,
  reportChatStorageFailure,
  reportClientBoot,
  reportClientError,
} from './lib/client-diagnostics';
import { recordClientBuild } from './lib/build-identity';
import { startBootMilestones } from './lib/boot-milestones';

// The entry chunk's hashed URL identifies this client's release.
recordClientBuild(import.meta.url);
onChatStorageFailure(reportChatStorageFailure);
startBootMilestones();
initTheme();

void bootApp({
  container: document.getElementById('root')!,
  hydrate: initializeChatStorage,
  loadApp: () => import('./render-app'),
  diagnostics: {
    install: installClientErrorReporting,
    boot: reportClientBoot,
    error: reportClientError,
  },
});
