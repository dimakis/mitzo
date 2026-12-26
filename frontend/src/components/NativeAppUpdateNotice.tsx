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

/**
 * The iOS app runs the web assets bundled into its TestFlight build: a server
 * release never updates it. When the server's release has app changes this
 * build lacks, say so. That doesn't prove a build has been uploaded, so the
 * notice doesn't claim one is ready. Browsers reload to the current release on
 * their own and show nothing.
 */
export function NativeAppUpdateNotice({
  native = Capacitor.isNativePlatform(),
  build = clientBuild,
}: {
  native?: boolean;
  build?: { sha: string };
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
  return (
    <div
      className="chat-status-message chat-status-message--action"
      role="status"
      aria-label="App update available"
    >
      <UiIcon name="info" size={16} />
      <span>
        <strong>App update available.</strong> There’s a newer version of this app. Install it from
        TestFlight once it’s uploaded there.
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
