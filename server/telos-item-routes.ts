import { telosStores } from './telos-stores.js';
import { Router, type Request } from 'express';
import type { TelosItemStore } from './telos-item-store.js';
import { TelosGetItemInput, TelosUpdateItemInput } from './telos-item-tools.js';

/** The item store's own refusals as HTTP answers; undefined is an unavailable store. */
export function telosItemRefusal(error: unknown): { status: 404 | 409; error: string } | undefined {
  const message = error instanceof Error ? error.message : '';
  if (message === 'Telos item not found') return { status: 404, error: message };
  return ['Telos item changed;', 'Unfinished milestones;', 'Update request identity reused'].some(
    (prefix) => message.startsWith(prefix),
  )
    ? { status: 409, error: message }
    : undefined;
}

export function createTelosItemRouter(options: {
  dbPath(): string;
  verifyInternal(req: Request): boolean;
  sessionId(clientId: string): string | undefined;
}) {
  const router = Router();
  for (const operation of ['get', 'update'] as const) {
    router.post(`/api/internal/telos/items/${operation}`, (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      if (!options.verifyInternal(req)) {
        res.status(401).json({ ok: false, error: 'Internal token required' });
        return;
      }
      const sessionId = options.sessionId(String(req.headers['x-client-id'] ?? ''));
      if (!sessionId) {
        res.status(409).json({ ok: false, error: 'Active Mitzo session required' });
        return;
      }
      const parsed = (operation === 'get' ? TelosGetItemInput : TelosUpdateItemInput).safeParse(
        req.body,
      );
      if (!parsed.success) {
        res.status(400).json({ ok: false, error: 'Invalid Telos item input' });
        return;
      }
      let store: TelosItemStore | undefined;
      try {
        store = telosStores.items(options.dbPath());
        if (operation === 'get') res.json({ ok: true, item: store.read(parsed.data.itemId) });
        else
          res.json({
            ok: true,
            ...store.update(TelosUpdateItemInput.parse(parsed.data), sessionId),
          });
      } catch (error) {
        const refusal = telosItemRefusal(error);
        res
          .status(refusal?.status ?? 503)
          .json({ ok: false, error: refusal?.error ?? 'Telos item service unavailable' });
      } finally {
        store?.close();
      }
    });
  }
  return router;
}
