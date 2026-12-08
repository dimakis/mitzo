import { expect, it, vi } from 'vitest';
import { TRANSPORT_RESET_REASONS } from '@mitzo/protocol';
import { createMitzoStore } from '../store.js';

const reconnect = vi.hoisted(() => vi.fn());
vi.mock('../sse-connection.js', () => ({
  SseConnection: class {
    onMessage() {}
    connect() {}
    getConnectionId() {
      return null;
    }
    isConnected() {
      return false;
    }
    send() {
      return true;
    }
    getLastSeq() {
      return 0;
    }
    trackSeq() {}
    commitTranscriptCursor() {}
    acknowledgeReconnectSnapshot() {}
    getTrackedSessions() {
      return [];
    }
    clearSession() {}
    clearPendingSends() {}
    advanceSendScope() {}
    blockAuthentication() {}
    invalidateAuthentication() {}
    restoreAuthentication() {}
    checkAndReconnect = reconnect;
    sendSuspend() {}
  },
}));

function store() {
  return createMitzoStore({
    transport: { fetch: vi.fn() },
    wsConfig: {
      buildUrl: () => '',
      createWebSocket: () => {
        throw Error('Unexpected WebSocket');
      },
    },
    sseConfig: { baseUrl: '', fetch: vi.fn() },
  });
}

it('names an app resume separately from other store-level stream replacements', () => {
  const s = store();
  reconnect.mockClear();
  s.getState().forceReconnect('app_resumed');
  s.getState().forceReconnect();
  expect(reconnect.mock.calls).toEqual([
    [true, 'app_resumed'],
    [true, 'external'],
  ]);
});

it('gives each store-level replacement path its own stable code', () => {
  for (const reason of ['snapshot_read_failed', 'history_recovery_failed', 'app_resumed'])
    expect(TRANSPORT_RESET_REASONS).toContain(reason);
  expect(new Set(TRANSPORT_RESET_REASONS).size).toBe(TRANSPORT_RESET_REASONS.length);
});
