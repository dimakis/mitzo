import { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import type { ClientBuildStatus } from '@mitzo/client';
import { clientBuild } from '../lib/client-diagnostics';
import {
  dismissNativeUpdate,
  nativeUpdateDismissed,
  readNativeBuildStatus,
} from '../lib/native-build-status';
import { UiIcon } from './UiIcon';
import './ChatStatusMessage.css';

const short = (sha: string) => sha.slice(0, 8);

/**
 * The iOS app runs the web assets bundled into its TestFlight build: a server
 * release never updates it. When its build is older than the server's
 * release, say so, with both builds and the action that ships an update.
 * Browsers reload to the current release on their own and show nothing.
 */
export function NativeAppUpdateNotice({
  native = Capacitor.isNativePlatform(),
  build = clientBuild,
}: {
  native?: boolean;
  build?: { sha: string; builtAt: string };
}) {
  const [status, setStatus] = useState<ClientBuildStatus | null>(null);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (!native || build.sha === 'unknown') return;
    let current = true;
    void readNativeBuildStatus(build.sha).then((value) => {
      if (current) setStatus(value);
    });
    return () => {
      current = false;
    };
  }, [native, build.sha]);
  if (!status || status.status !== 'behind' || !status.server) return null;
  const server = status.server;
  if (dismissed || nativeUpdateDismissed(server)) return null;
  const built = Date.parse(build.builtAt);
  return (
    <div
      className="chat-status-message chat-status-message--action"
      role="status"
      aria-label="App update available"
    >
      <UiIcon name="info" size={16} />
      <span>
        <strong>App update available.</strong> This app runs build {short(build.sha)}
        {Number.isNaN(built)
          ? ''
          : ` from ${new Date(built).toLocaleDateString([], { day: 'numeric', month: 'short' })}`}
        ; Mitzo is on {short(server)}. Ask an agent to run the iOS TestFlight operator action for{' '}
        {short(server)}, then install the update from TestFlight.
      </span>
      <button
        type="button"
        className="home-secondary"
        onClick={() => {
          dismissNativeUpdate(server);
          setDismissed(true);
        }}
      >
        Dismiss
      </button>
    </div>
  );
}
