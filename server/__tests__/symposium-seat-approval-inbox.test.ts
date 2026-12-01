import './fixtures/offline-user-home.js';
import { it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { buildPermissionHandler, ConnectionRegistry, type SessionTransport } from '@mitzo/harness';
import { login, authMiddleware } from '../auth.js';
import { NotificationStore } from '../notification-store.js';
import { NotificationCenter } from '../notification-center.js';
import { notificationRouter } from '../notification-routes.js';

/**
 * A Symposium seat is an ordinary session that nobody is watching: the phone
 * watches the shared conversation's source chat. Its approval must still become
 * an Inbox record that the shared view (and Needs you) can answer for that seat.
 */
it('records an unwatched seat approval in Inbox and applies a response only to that seat', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mitzo-seat-approval-'));
  vi.stubEnv('REPO_PATH', directory);
  const mcpConfig = join(directory, 'mcp.json');
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: {} }));
  vi.stubEnv('MCP_CONFIG_PATH', mcpConfig);
  const chat = await import('../chat.js');
  const connections = new ConnectionRegistry();
  const phoneEvents: Record<string, unknown>[] = [];
  const phone: SessionTransport = {
    send: (event) => void phoneEvents.push(event),
    isOpen: () => true,
  };
  // The seat's own owner has no device attached while it works in the background.
  const seatTransport: SessionTransport = { send: () => {}, isOpen: () => false };
  const store = new NotificationStore(':memory:');
  const center = new NotificationCenter(store, {
    push: vi.fn().mockResolvedValue({ status: 'accepted', acceptedDevices: [] }),
    changed: vi.fn(),
    configured: () => false,
    devices: () => 0,
    sessionTitle: (id) => (id === 'reviewer-seat' ? 'Reviewer' : undefined),
  });
  const app = express();
  app.use(express.json(), cookieParser(), authMiddleware);
  app.use('/api/notifications', notificationRouter(center));
  const token = await login(process.env.AUTH_PASSPHRASE!);
  const abort = new AbortController();
  try {
    chat.setConnectionRegistry(connections);
    connections.register('phone', phone);
    connections.watch('phone', 'architect');
    chat.eventStore.upsertSession({ sessionId: 'reviewer-seat', mode: 'agent' });
    chat.eventStore.setSessionState('reviewer-seat', 'ACTIVE', { force: true });
    chat.registry.register('collaboration:reviewer-seat', {
      sessionId: 'reviewer-seat',
      transport: seatTransport,
      abortController: abort,
      mode: 'agent',
      sessionAllowList: new Set(),
    });
    const pending = buildPermissionHandler('collaboration:reviewer-seat', chat.registry)(
      'mcp__custom__operation',
      { target: 'seat' },
      { signal: abort.signal, toolUseID: 'seat-tool' },
    );
    await Promise.resolve();
    // Root cause: the watching device only receives its own chat's events.
    expect(phoneEvents.filter((event) => event.type === 'permission_request')).toEqual([]);

    const needs = store.feed('needs').items;
    expect(needs).toHaveLength(1);
    const [record] = needs;
    expect(record).toMatchObject({
      kind: 'approval',
      sessionId: 'reviewer-seat',
      resolvedAt: null,
      body: 'Reviewer',
    });
    expect(record.request?.toolName).toBe('mcp__custom__operation');

    // Answering for another participant never settles the seat's request.
    const wrongSeat = await request(app)
      .post(`/api/notifications/${encodeURIComponent(record.id)}/respond`)
      .set('Authorization', `Bearer ${token}`)
      .send({ sessionId: 'architect', decision: 'once' });
    expect(wrongSeat.status).toBe(409);
    expect(wrongSeat.body.code).toBe('approval_not_pending');

    const approved = await request(app)
      .post(`/api/notifications/${encodeURIComponent(record.id)}/respond`)
      .set('Authorization', `Bearer ${token}`)
      .send({ sessionId: 'reviewer-seat', decision: 'once' });
    expect(approved.status).toBe(200);
    expect(await pending).toMatchObject({ behavior: 'allow' });
    expect(store.get(record.id)).toMatchObject({ resolution: 'allowed' });
    expect(store.feed('needs').items).toEqual([]);
  } finally {
    abort.abort();
    center.close();
    store.close();
    chat.registry.dispose();
    connections.dispose();
    chat.eventStore.close();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});
