import './fixtures/offline-user-home.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login, authMiddleware } from '../auth.js';
import { NotificationStore } from '../notification-store.js';
import { NotificationCenter } from '../notification-center.js';
import { InboxScanner } from '../inbox-scanner.js';
import { unifiedInboxRouter } from '../unified-inbox-routes.js';

// Production-shaped Inbox, larger than the operator's December 2026 inbox
// (~720 active, ~220 archived sources) so archive growth stays covered.
const ACTIVE = 750;
const ARCHIVED = 2000;
const SESSIONS = 3000;
// Server time for the first useful paint (default "Needs you" page).
const FIRST_PAINT_P95_MS = 300;

const agents = ['troubadour', 'patent_radar', 'worktree_gc', 'dream', 'health_monitor'];
function source(i: number, action = i % 7 === 0 ? 'review' : 'none') {
  return `---\nagent: ${agents[i % agents.length]}\ntimestamp: 2026-11-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z\nstatus: pending\naction: ${action}\ntags: [a, b]\n---\n\n# Item ${i}\n\n${'Retained evidence. '.repeat(200)}\n`;
}
const activeName = (i: number) => `20261101${String(i).padStart(6, '0')}_active.md`;

describe('Inbox feed at production scale', () => {
  let root: string;
  let store: NotificationStore;
  let center: NotificationCenter;
  let app: express.Express;
  let token: string;
  let decisions = 0;
  const scan = vi.spyOn(InboxScanner.prototype, 'scan');
  const feed = (view = 'needs') =>
    request(app)
      .get(`/api/inbox/feed?view=${view}&limit=50`)
      .set('Authorization', 'Bearer ' + token);
  const scannedDirectories = () => scan.mock.calls.map(([directory]) => directory);

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'inbox-scale-'));
    mkdirSync(join(root, 'archive'));
    for (let i = 0; i < ACTIVE; i++) writeFileSync(join(root, activeName(i)), source(i));
    for (let i = 0; i < ARCHIVED; i++)
      writeFileSync(
        join(root, 'archive', `20261001${String(i).padStart(6, '0')}_old.md`),
        source(i),
      );
    store = new NotificationStore(':memory:');
    for (let i = 0; i < SESSIONS; i++)
      store.record(
        {
          id: `session:${i}`,
          kind: i % 50 === 0 ? 'question' : 'session',
          title: `Session ${i}`,
          body: 'Finished',
          sessionId: `s${i}`,
        },
        Date.now() - i * 1000,
      );
    // Count policy decisions (the store already deduplicates within one read).
    const setPolicy = store.setInboxReadPolicy.bind(store);
    store.setInboxReadPolicy = (factory) =>
      setPolicy(() => {
        const policy = factory();
        return (filename, sourcePath) => {
          decisions++;
          return policy(filename, sourcePath);
        };
      });
    center = new NotificationCenter(store, {
      push: vi.fn(async () => ({ status: 'unavailable' as const, acceptedDevices: [] })),
      changed: vi.fn(),
      configured: () => false,
      devices: () => 0,
      sessionTitle: () => undefined,
    });
    app = express();
    app.use(authMiddleware);
    app.use(
      '/api/inbox',
      unifiedInboxRouter(center, () => root),
    );
    const issued = await login(process.env.AUTH_PASSPHRASE!);
    if (!issued) throw new Error('Test login was refused');
    token = issued;
    // Startup builds the projection once (the center prewarms it in production).
    expect((await feed()).status).toBe(200);
  }, 120_000);
  afterAll(() => {
    center?.close();
    store?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('serves unchanged sources from the projection without rescanning them', async () => {
    scan.mockClear();
    decisions = 0;
    const response = await feed();
    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(50);
    expect(scan).not.toHaveBeenCalled();
    // Policy runs for candidate rows (page, totals, one record per source),
    // never for every retained record.
    expect(decisions).toBeLessThan(ACTIVE / 2);
    expect(response.body.sources).toEqual([...agents].sort());
  });

  it('shows a new or edited actionable source on the next read without rescanning the archive', async () => {
    const before = (await feed()).body.needsYou as number;
    scan.mockClear();
    writeFileSync(join(root, '20261201000000_new.md'), source(1, 'review'));
    const added = await feed();
    expect(added.body.needsYou).toBe(before + 1);
    expect(store.get('inbox:20261201000000_new.md')?.inbox?.needsAttention).toBe(true);
    expect(scannedDirectories()).toEqual([root]);

    scan.mockClear();
    // In-place edit: the directory entry list is unchanged.
    writeFileSync(join(root, activeName(1)), source(1, 'approve'));
    expect((await feed()).body.needsYou).toBe(before + 2);
    expect(scannedDirectories()).toEqual([root]);
  });

  it('rescans the archive when its entries change', async () => {
    const before = (await feed()).body.needsYou as number;
    scan.mockClear();
    renameSync(join(root, activeName(0)), join(root, 'archive', activeName(0)));
    const response = await feed();
    expect(response.body.needsYou).toBe(before - 1);
    expect(scannedDirectories()).toEqual([root, join(root, 'archive')]);
    expect(store.get(`inbox:${activeName(0)}`)?.archivedAt).not.toBeNull();
  });

  // The structural tests above are the deterministic gate. This budget is the
  // operator's acceptance target with ~10x headroom over observed reads
  // (p95 17-40 ms locally); the previous path measured p95 267-415 ms on an
  // idle host. The better of two rounds absorbs a single shared-runner
  // contention burst without letting a real regression (slow in both) pass.
  it(`keeps the first useful paint under ${FIRST_PAINT_P95_MS} ms p95`, async () => {
    const round = async () => {
      const samples: number[] = [];
      for (let i = 0; i < 30; i++) {
        const started = performance.now();
        const response = await feed();
        samples.push(performance.now() - started);
        expect(response.status).toBe(200);
      }
      samples.sort((a, b) => a - b);
      return { p95: samples[Math.ceil(samples.length * 0.95) - 1], samples };
    };
    let best = await round();
    if (best.p95 >= FIRST_PAINT_P95_MS) {
      const second = await round();
      if (second.p95 < best.p95) best = second;
    }
    expect(best.p95, `samples: ${best.samples.map((s) => s.toFixed(1)).join(', ')}`).toBeLessThan(
      FIRST_PAINT_P95_MS,
    );
  });
});
