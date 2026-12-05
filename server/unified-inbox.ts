import { join, basename, dirname } from 'node:path';
import { statSync, existsSync, realpathSync, readdirSync } from 'node:fs';
import { privateCodexPathSnapshot } from './codex-private-path.js';
import { InboxQuery, type MitzoNotification } from '@mitzo/protocol';
import { scanInboxItems, discardInboxItem } from './inbox.js';
import { NotificationStore } from './notification-store.js';
import { InboxScanner, type InboxSource } from './inbox-scanner.js';
import { withSpanAsync } from './tracing.js';

export function discardInboxSource(
  store: NotificationStore,
  root: string,
  filename: string,
): boolean {
  if (!discardInboxItem(root, filename)) return false;
  // The retained DELETE route can run before reconciliation after a restart.
  // Preserve the durable evidence and cancel delivery without relying on its in-memory file map.
  store.archiveMissingSource(`inbox:${filename}`);
  return true;
}

function statIdentity(path: string): string {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '-';
    throw error;
  }
}
/** Cheap synchronous identity of the Inbox sources: the root and archive
 * directories (entry additions, removals and renames) and every active
 * candidate's stat identity (in-place edits). Synchronous on purpose: a few
 * hundred stat calls take milliseconds, whereas queueing them on the shared
 * libuv pool behind unrelated I/O made each read wait for other work. */
export function sourceStamp(root: string): string {
  const parts = [root, statIdentity(root), statIdentity(join(root, 'archive'))];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return parts.join('\n');
    throw error;
  }
  for (const name of names.sort())
    if (basename(name) === name && !name.includes('..') && name.endsWith('.md'))
      parts.push(`${name}=${statIdentity(join(root, name))}`);
  return parts.join('\n');
}

function category(
  agent: string,
  kind: string | undefined,
): NonNullable<MitzoNotification['inbox']>['category'] {
  if (['briefing', 'proposal', 'alert', 'maintenance', 'report'].includes(kind ?? ''))
    return kind as NonNullable<MitzoNotification['inbox']>['category'];
  if (agent === 'morning-briefing' || agent === 'morning_enricher') return 'briefing';
  if (['health_monitor', 'load_monitor', 'service_monitor'].includes(agent)) return 'alert';
  if (['worktree_gc', 'dream_detector'].includes(agent)) return 'maintenance';
  if (['dream', 'session_scribe', 'pr_shepherd'].includes(agent)) return 'report';
  return 'proposal';
}
/** The notification ledger owns lifecycle state; Markdown remains recoverable evidence.
 * Reconciliation never queues native delivery or moves/deletes source files. */
export class UnifiedInbox {
  private lastRoot = '';
  private activeFiles = new Map<string, string>();
  private sourceVersions = new Map<string, string>();
  private scanner = new InboxScanner();
  private pending?: Promise<boolean>;
  private pendingFull = false;
  private owedFull?: Promise<boolean>;
  /** Source stamp captured before the last completed reconciliation. An
   * in-flight reconciliation never clears it: while the sources still match,
   * reads serve the projection instead of waiting on a background sweep. */
  private reconciledStamp?: string;
  private archiveSnapshot?: { path: string; identity: string; items: InboxSource[] };
  constructor(
    private store: NotificationStore,
    private directory: () => string | undefined,
  ) {
    store.setInboxReadPolicy(() => {
      const root = this.directory();
      const policy = privateCodexPathSnapshot();
      const sourceName = (name: string) => name.replace(/_[a-f0-9]{32}(?=\.md$)/, '');
      const privateNames = new Set(policy.roots.map((path) => sourceName(basename(path))));
      return (filename, sourcePath) => {
        if (basename(filename) !== filename || filename.includes('..') || !filename.endsWith('.md'))
          return false;
        // Provenance can become stale before reconciliation when a source is moved.
        // Private archive names also protect the original logical record identity.
        if (!sourcePath && privateNames.has(sourceName(filename))) return false;
        if (sourcePath) {
          const parent = dirname(sourcePath);
          const originalRoot = basename(parent) === 'archive' ? dirname(parent) : parent;
          if (
            policy.roots.some(
              (path) =>
                sourceName(basename(path)) === sourceName(filename) &&
                [originalRoot, join(originalRoot, 'archive')].includes(dirname(path)),
            )
          )
            return false;
        }
        const locations = [
          ...(sourcePath ? [sourcePath] : []),
          ...(root ? [join(root, filename), join(root, 'archive', filename)] : []),
        ];
        return locations.length > 0 && locations.every((path) => !policy.isPrivate(path));
      };
    });
  }
  reconcile(): boolean {
    const root = this.directory();
    if (!root || !existsSync(root)) return false;
    const archive = join(root, 'archive');
    const stamp = sourceStamp(root);
    const changed = this.reconcileSources(
      root,
      scanInboxItems(root),
      existsSync(archive) ? scanInboxItems(archive) : [],
    );
    // This scan bypassed the async snapshot; never reuse one older than it.
    this.archiveSnapshot = undefined;
    this.reconciledStamp = stamp;
    return changed;
  }
  /** Read path. The ledger is the Inbox projection: serve it directly while the
   * sources are unchanged since the last completed reconciliation. Every read
   * still verifies the active directory (names and per-file stat identity), so
   * a new, removed or edited request is never served stale. Archived content
   * edits and privacy relaxations are picked up by the center's background
   * sweep; read-time visibility always applies the current privacy policy. */
  async refresh(): Promise<boolean> {
    let changed = false;
    // Bounded: a reconciliation that started after this read is as fresh as
    // the former per-read scan, even if a producer keeps writing.
    for (let attempt = 0; attempt < 3; attempt++) {
      const root = this.directory();
      if (!root) return changed;
      if (this.reconciledStamp !== undefined && this.reconciledStamp === sourceStamp(root))
        return changed;
      changed = (await this.reconcileAsync(false)) || changed;
    }
    return changed;
  }
  /** A full reconciliation rescans every source. A partial one (read path)
   * reuses the archive snapshot while the archive directory's entries are
   * unchanged; archived in-place edits wait for the next full sweep. */
  reconcileAsync(full = true): Promise<boolean> {
    if (this.pending) {
      if (!full || this.pendingFull) return this.pending;
      // A full pass is owed: never let an in-flight partial one stand in for it.
      return (this.owedFull ??= this.pending
        .catch(() => false)
        .then(() => {
          this.owedFull = undefined;
          return this.reconcileAsync(true);
        }));
    }
    this.pendingFull = full;
    this.pending = withSpanAsync('inbox.reconcile', {}, async (span) => {
      const root = this.directory();
      if (!root) return false;
      // Captured before scanning: a change during the scan leaves the stamp stale.
      const stamp = sourceStamp(root);
      const archivePath = join(root, 'archive');
      const archiveIdentity = statIdentity(archivePath);
      const previous = this.archiveSnapshot;
      const reuse =
        !full && previous?.path === archivePath && previous.identity === archiveIdentity;
      let active = await this.scanner.scan(root);
      const archived = reuse ? previous.items : await this.scanner.scan(archivePath);
      span.setAttribute('inbox.reconcile.full', full);
      span.setAttribute('inbox.reconcile.archive_reused', reuse);
      span.setAttribute('inbox.sources.active', active.length);
      span.setAttribute('inbox.sources.archived', archived.length);
      if (root !== this.directory()) return false;
      // A local archive mutation can run between the two asynchronous scans.
      // Revalidate only possible collisions before the synchronous ledger commit;
      // a moved snapshot must never create a second logical history record.
      const names = new Set(
        archived.map((item) => item.summary.filename.replace(/_[a-f0-9]{32}(?=\.md$)/, '')),
      );
      const identities = new Set(archived.map((item) => item.identity));
      active = active.filter((item) => {
        if (!names.has(item.summary.filename) && !identities.has(item.identity)) return true;
        try {
          const current = statSync(join(root, item.summary.filename), { bigint: true });
          return current.isFile() && `${current.dev}:${current.ino}` === item.identity;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        }
      });
      const changed = this.reconcileSources(root, active, archived);
      this.archiveSnapshot = { path: archivePath, identity: archiveIdentity, items: archived };
      this.reconciledStamp = stamp;
      return changed;
    })
      .catch((error: unknown) => {
        // The projection may be partially updated; the next read rescans.
        this.reconciledStamp = undefined;
        throw error;
      })
      .finally(() => {
        this.pending = undefined;
        this.pendingFull = false;
      });
    return this.pending;
  }
  private reconcileSources(
    root: string,
    active: Array<ReturnType<typeof scanInboxItems>[number] | InboxSource>,
    archive: Array<ReturnType<typeof scanInboxItems>[number] | InboxSource>,
  ): boolean {
    if (this.lastRoot !== root) this.sourceVersions.clear();
    const previousActive = this.lastRoot === root ? this.activeFiles : new Map<string, string>();
    const activeNames = new Set(active.map((item) => item.summary.filename));
    const nextActive = new Map<string, string>();
    let changed = false;
    const seen = new Set<string>();
    for (const archived of [false, true]) {
      const path = archived ? join(root, 'archive') : root;
      if (!existsSync(path)) continue;
      for (const item of archived ? archive : active) {
        const { summary, content, meta } = item;
        const sourceKey = join(path, summary.filename);
        seen.add(sourceKey);
        const originalName = summary.filename.replace(/_[a-f0-9]{32}(?=\.md$)/, '');
        const version =
          'version' in item
            ? `${item.version}:${activeNames.has(summary.filename)}:${activeNames.has(originalName)}`
            : undefined;
        if (!archived) nextActive.set(`inbox:${summary.filename}`, summary.filename);
        if (version !== undefined && this.sourceVersions.get(sourceKey) === version) continue;
        let filename = summary.filename;
        let id = `inbox:${filename}`;
        if (archived) {
          const original = filename.replace(/_[a-f0-9]{32}(?=\.md$)/, '');
          if (
            original !== filename &&
            !activeNames.has(original) &&
            this.store.get(`inbox:${original}`)?.inbox?.content === content
          ) {
            filename = original;
            id = `inbox:${original}`;
          } else if (activeNames.has(filename) || this.store.get(`inbox:archive:${filename}`)) {
            id = `inbox:archive:${filename}`;
          }
        } else {
          nextActive.set(id, filename);
        }
        const kind = category(summary.agent, meta.kind);
        const severity =
          meta.severity === 'critical'
            ? 'critical'
            : meta.severity === 'warning'
              ? 'warning'
              : 'info';
        // Legacy 'pending' meant unread file, not an explicit actionable request.
        const needsAttention =
          ['review', 'approve', 'rescue'].includes(meta.action) && meta.status !== 'resolved';
        const parsed = Date.parse(summary.timestamp);
        const at = Number.isFinite(parsed)
          ? parsed
          : 'modified' in item
            ? item.modified
            : statSync(join(path, summary.filename)).mtimeMs;
        const updated = this.store.syncInbox(
          {
            id,
            kind: 'update',
            inboxFilename: filename,
            title: summary.title || summary.filename,
            body: summary.preview,
            inbox: {
              agent: summary.agent,
              tags: summary.tags,
              category: kind,
              severity,
              needsAttention,
              status: meta.status || 'pending',
              content,
            },
          },
          at,
          archived,
          'source' in item ? item.source : realpathSync(join(path, summary.filename)),
        );
        if (version !== undefined) this.sourceVersions.set(sourceKey, version);
        changed ||= updated;
      }
    }
    for (const [id, filename] of previousActive) {
      if (!nextActive.has(id) && !existsSync(join(root, filename))) {
        changed = this.store.archiveMissingSource(id) || changed;
      }
    }
    this.lastRoot = root;
    this.activeFiles = nextActive;
    for (const path of this.sourceVersions.keys())
      if (!seen.has(path)) this.sourceVersions.delete(path);
    return changed;
  }
  feed(query: Partial<InboxQuery>) {
    this.reconcile();
    return this.store.inboxFeed(InboxQuery.parse(query));
  }
  get(id: string) {
    this.reconcile();
    return this.store.get(id);
  }
}
