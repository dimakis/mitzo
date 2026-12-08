import { TerminalOperationError, TerminalSessionMissing } from './terminal-errors.js';
import { TerminalOwnerStore } from './terminal-owner-store.js';
import { normalizeTerminalCapture } from './terminal-output-text.js';
import type { AuthSession } from './interactive-auth-core.js';
import { validateOpenShellCliEnvironment } from './openshell-cli-environment.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  TerminalInputBody,
  TerminalResizeBody,
  TerminalScrollBody,
  type TerminalInfo,
  type TerminalEvent,
} from '@mitzo/protocol';
import type { OpenShellRuntime } from './openshell-runtime.js';

export interface TerminalTarget {
  kind: 'host' | 'sandbox';
  label: string;
  cwd: string;
  identity: string;
  sessionId?: string;
  runtime?: OpenShellRuntime & { sandboxId: string };
}
export interface TerminalRecord extends TerminalInfo {
  owner: string;
  identity: string;
  target?: TerminalTarget;
  cleanupRetryAt?: number;
  cleanupFailures?: number;
}
interface TerminalProcess {
  scroll?(lines: number | null, authorize: () => void, signal?: AbortSignal): Promise<void>;
  /** Plain pane text including retained history; absent for backends without history. */
  capture?(authorize: () => void, signal?: AbortSignal): Promise<string>;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  detach(): void;
}
export interface TerminalBackend {
  start(
    record: TerminalRecord,
    resume: boolean,
    callbacks: {
      data(data: string): void;
      exit(reason?: 'disconnected'): void;
    },
  ): Promise<TerminalProcess>;
  end(record: TerminalRecord): Promise<void>;
}
interface LiveTerminal {
  process?: TerminalProcess;
  data: string;
  seq: number;
  listeners: Set<(event: TerminalEvent) => void>;
}
export class TerminalStore {
  readonly owners: TerminalOwnerStore;
  constructor(private db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS operator_terminals (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, identity TEXT NOT NULL,
      kind TEXT NOT NULL, label TEXT NOT NULL, cwd TEXT NOT NULL,
      session_id TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL
    )`);
    if (
      !(db.pragma('table_info(operator_terminals)') as { name: string }[]).some(
        (column) => column.name === 'cleanup_target',
      )
    )
      db.exec('ALTER TABLE operator_terminals ADD COLUMN cleanup_target TEXT');
    for (const column of ['cleanup_retry_at', 'cleanup_failures'])
      if (
        !(db.pragma('table_info(operator_terminals)') as { name: string }[]).some(
          (entry) => entry.name === column,
        )
      )
        db.exec(`ALTER TABLE operator_terminals ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
    this.owners = new TerminalOwnerStore(db);
  }
  create(record: TerminalRecord) {
    this.db
      .prepare(
        'INSERT INTO operator_terminals (id,owner,identity,kind,label,cwd,session_id,state,created_at,cleanup_target) VALUES (?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        record.id,
        record.owner,
        record.identity,
        record.kind,
        record.label,
        record.cwd,
        record.sessionId ?? null,
        record.state,
        record.createdAt,
        record.target ? JSON.stringify(cleanupTarget(record.target)) : null,
      );
  }
  private rows(owner?: string): TerminalRecord[] {
    const query = `SELECT id,owner,identity,kind,label,cwd,session_id AS sessionId,state,created_at AS createdAt,cleanup_target AS cleanupTarget,cleanup_retry_at AS cleanupRetryAt,cleanup_failures AS cleanupFailures FROM operator_terminals ${owner ? 'WHERE owner=?' : ''} ORDER BY created_at DESC`;
    const records = (
      owner ? this.db.prepare(query).all(owner) : this.db.prepare(query).all()
    ) as (TerminalRecord & { cleanupTarget: string | null })[];
    return records.map(({ cleanupTarget: saved, ...record }) => ({
      ...record,
      sessionId: record.sessionId || undefined,
      ...(saved ? { target: JSON.parse(saved) as TerminalTarget } : {}),
    }));
  }
  list(owner?: string) {
    return this.rows(owner);
  }
  read(owner: string, id: string) {
    const record = this.rows(owner).find((record) => record.id === id);
    if (!record) throw new Error('Terminal unavailable');
    return record;
  }
  state(id: string, state: TerminalInfo['state']) {
    this.db.prepare('UPDATE operator_terminals SET state=? WHERE id=?').run(state, id);
  }
  retryCleanup(record: TerminalRecord) {
    const delay = Math.min(3600000, 60000 * 2 ** Math.min(record.cleanupFailures ?? 0, 6));
    this.db
      .prepare(
        'UPDATE operator_terminals SET cleanup_retry_at=?,cleanup_failures=cleanup_failures+1 WHERE id=?',
      )
      .run(Date.now() + delay, record.id);
  }
}
function cleanupTarget(target: TerminalTarget): TerminalTarget {
  const { kind, label, cwd, identity, sessionId } = target;
  if (!target.runtime) return { kind, label, cwd, identity, sessionId };
  const {
    sandboxId,
    sandboxName,
    workdir,
    appServerCommand,
    cli,
    gateway,
    workspace,
    gatewayEndpoint,
    gatewayInsecure,
    cliEnvironment,
  } = target.runtime;
  return {
    kind,
    label,
    cwd,
    identity,
    sessionId,
    runtime: {
      sandboxId,
      sandboxName,
      workdir,
      appServerCommand,
      cli,
      gateway,
      workspace,
      gatewayEndpoint,
      gatewayInsecure,
      ...(cliEnvironment
        ? { cliEnvironment: validateOpenShellCliEnvironment(cliEnvironment) }
        : {}),
    },
  };
}
type ObserveOwner = (session: AuthSession, invalidate: () => void) => () => void;
function publicInfo(record: TerminalRecord): TerminalInfo {
  const { id, kind, label, cwd, sessionId, state, createdAt } = record;
  return { id, kind, label, cwd, ...(sessionId ? { sessionId } : {}), state, createdAt };
}
export class TerminalService {
  private live = new Map<string, LiveTerminal>();
  private starts = new Map<string, Promise<LiveTerminal>>();
  private opening: Promise<void> = Promise.resolve();
  private reconciliation?: Promise<void>;
  private reconcilingTerminals = false;
  private ownerObservers = new Map<string, () => void>();
  private maintenance?: ReturnType<typeof setInterval>;
  private pendingOperations = 0;
  private releasing = false;
  private idleRelease?: Promise<void>;
  private assertAvailable() {
    if (this.releasing) throw Error('Terminal owner released');
  }
  private async runOperation<T>(run: () => Promise<T>): Promise<T> {
    this.assertAvailable();
    this.pendingOperations++;
    try {
      return await run();
    } finally {
      this.pendingOperations--;
    }
  }
  private assertIdle() {
    if (
      this.pendingOperations ||
      this.reconcilingTerminals ||
      this.live.size ||
      this.starts.size ||
      this.ownerObservers.size ||
      this.store.list().some((record) => record.state === 'running')
    )
      throw Error('Terminal owner active');
  }
  /** Release only an idle owner. The caller still owns the shared database. */
  async closeIdle(): Promise<void> {
    if (this.idleRelease) return this.idleRelease;
    this.assertIdle();
    this.releasing = true;
    if (this.maintenance) clearInterval(this.maintenance);
    // Do not initiate cleanup or wait for a queued open to create a terminal.
    // Even an empty startup sweep retains a promise until its finally completes.
    const reconciliation = this.reconciliation;
    this.idleRelease = (async () => {
      await reconciliation;
      this.assertIdle();
    })();
    return this.idleRelease;
  }
  constructor(
    private store: TerminalStore,
    private deps: {
      resolve(request: { sessionId?: string }, owner: string): Promise<TerminalTarget>;
      backend: TerminalBackend;
      validateCleanupTarget?(target: TerminalTarget): void;
    },
  ) {}
  bindOwner(session: AuthSession, observe: ObserveOwner) {
    this.assertAvailable();
    this.store.owners.bind(session);
    if (this.ownerObservers.has(session.id)) return;
    let invalidated = false;
    const release = observe(session, () => {
      invalidated = true;
      this.store.owners.retire(session.id);
      this.ownerObservers.get(session.id)?.();
      this.ownerObservers.delete(session.id);
      for (const record of this.store.list(session.id)) {
        const live = this.live.get(record.id);
        for (const listener of live?.listeners ?? [])
          listener({ type: 'error', error: 'Operator session ended' });
        live?.listeners.clear();
        live?.process?.detach();
        if (live) live.process = undefined;
      }
      void this.reconcileOwners().catch(() => {});
    });
    if (invalidated) {
      release();
      throw Error('Operator session unavailable');
    }
    this.ownerObservers.set(session.id, release);
  }
  startOwnerMaintenance(observe: ObserveOwner) {
    this.assertAvailable();
    // Old unleased records cannot establish a surviving login authority.
    for (const record of this.store.list())
      if (record.state === 'running' && !this.store.owners.read(record.owner))
        this.store.owners.retire(record.owner);
    for (const owner of this.store.owners.runningOwners())
      if (!owner.revoked && owner.expiresAt > Date.now()) this.bindOwner(owner, observe);
    void this.reconcileOwners().catch(() => {});
    this.maintenance = setInterval(() => {
      void this.reconcileOwners().catch(() => {});
    }, 60000);
    this.maintenance.unref?.();
  }
  reconcileOwners() {
    this.assertAvailable();
    this.reconciliation ??= this.reconcileOwnersNow().finally(() => {
      this.reconciliation = undefined;
      this.reconcilingTerminals = false;
    });
    return this.reconciliation;
  }
  private async reconcileOwnersNow() {
    const expired = new Set(
      this.store.owners
        .runningOwners()
        .filter((owner) => owner.revoked || owner.expiresAt <= Date.now())
        .map((owner) => owner.id),
    );
    for (const id of expired) this.store.owners.retire(id);
    // One deduplicated sweep, bounded by the global physical shell quota. Reclaim
    // local shells first; failed remote cleanup backs off durably for 1–60 minutes.
    const candidates = this.store
      .list()
      .filter(
        (record) =>
          record.state === 'running' &&
          expired.has(record.owner) &&
          (record.cleanupRetryAt ?? 0) <= Date.now(),
      )
      .sort(
        (a, b) =>
          Number(a.kind !== 'host') - Number(b.kind !== 'host') || a.createdAt - b.createdAt,
      )
      .slice(0, 50);
    this.reconcilingTerminals = candidates.length > 0;
    for (const record of candidates) {
      try {
        await this.starts.get(record.id);
        const saved = record.kind === 'host' || record.target ? record : await this.verify(record);
        if (saved.target) this.deps.validateCleanupTarget?.(saved.target);
        await this.deps.backend.end(saved);
      } catch (error) {
        if (!(error instanceof TerminalSessionMissing)) {
          this.store.retryCleanup(record);
          continue;
        }
      }
      this.store.state(record.id, 'ended');
      const live = this.live.get(record.id);
      live?.listeners.clear();
      live?.process?.detach();
      this.live.delete(record.id);
    }
  }
  private assertOwner(owner: string) {
    this.assertAvailable();
    const lease = this.store.owners.read(owner);
    if (lease && (lease.revoked || lease.expiresAt <= Date.now()))
      throw Error('Operator session expired');
  }
  list(owner: string) {
    this.assertOwner(owner);
    return this.store.list(owner).map(publicInfo);
  }
  get(owner: string, id: string) {
    this.assertOwner(owner);
    return publicInfo(this.store.read(owner, id));
  }
  open(owner: string, request: { sessionId?: string }): Promise<TerminalInfo> {
    return this.runOperation(async () => {
      const operation = this.opening.then(async () => {
        this.assertOwner(owner);
        const cleanup = this.reconcileOwners();
        // Wait briefly only when physical shell capacity is actually exhausted.
        // A slow unrelated gateway must not stall an otherwise available host shell.
        if (this.store.list().filter((record) => record.state === 'running').length >= 50) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              cleanup,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 2000);
                timer.unref?.();
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        } else void cleanup.catch(() => {});
        return this.openOne(owner, request);
      });
      this.opening = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    });
  }
  private async openOne(owner: string, request: { sessionId?: string }) {
    const target = await this.deps.resolve(request, owner);
    this.assertOwner(owner);
    const existing = this.store
      .list(owner)
      .find((record) => record.identity === target.identity && record.state === 'running');
    if (existing) {
      try {
        await this.ensure(existing, true);
      } catch (error) {
        if (!(error instanceof TerminalSessionMissing)) throw error;
      }
      return this.get(owner, existing.id);
    }
    if (
      this.store.list(owner).filter((record) => record.state === 'running').length >= 5 ||
      this.store.list().filter((record) => record.state === 'running').length >= 50
    )
      throw new TerminalOperationError('terminal_limit_reached');
    const record: TerminalRecord = {
      id: `term-${randomUUID()}`,
      owner,
      identity: target.identity,
      kind: target.kind,
      label: target.label,
      cwd: target.cwd,
      sessionId: target.sessionId,
      state: 'running',
      createdAt: Date.now(),
      target,
    };
    this.store.create(record);
    try {
      await this.ensure(record, false);
    } catch (error) {
      // Initial verification can fail before the backend's start handler runs.
      if (this.store.read(owner, record.id).state === 'running')
        this.store.state(record.id, 'unavailable');
      throw error;
    }
    this.assertOwner(owner);
    return this.get(owner, record.id);
  }
  private async verify(record: TerminalRecord) {
    const target = await this.deps.resolve({ sessionId: record.sessionId }, record.owner);
    if (
      target.identity !== record.identity ||
      target.cwd !== record.cwd ||
      target.kind !== record.kind
    )
      throw new Error('Terminal environment changed');
    return { ...record, target };
  }
  private async ensure(record: TerminalRecord, resume = true): Promise<LiveTerminal> {
    this.assertOwner(record.owner);
    if (record.state !== 'running') throw new Error('Terminal has ended or is unavailable');
    const verified = await this.verify(record);
    this.assertOwner(record.owner);
    const existing = this.live.get(record.id);
    if (existing?.process) return existing;
    const pending = this.starts.get(record.id);
    if (pending) return pending;
    const live: LiveTerminal = { data: '', seq: 0, listeners: new Set() };
    this.live.set(record.id, live);
    const start = this.deps.backend
      .start(verified, resume, {
        data: (data) => {
          live.seq++;
          live.data = (live.data + data).slice(-128 * 1024);
          for (const listener of live.listeners) listener({ type: 'output', data, seq: live.seq });
        },
        exit: (reason) => {
          if (reason !== 'disconnected') this.store.state(record.id, 'ended');
          live.seq++;
          for (const listener of live.listeners)
            listener(
              reason === 'disconnected'
                ? { type: 'error', error: 'Terminal transport disconnected; reconnecting' }
                : { type: 'exit', seq: live.seq },
            );
          this.live.delete(record.id);
        },
      })
      .then((process) => {
        live.process = process;
        return live;
      })
      .catch((error) => {
        if (error instanceof TerminalSessionMissing) this.store.state(record.id, 'ended');
        else if (!resume) this.store.state(record.id, 'unavailable');
        this.live.delete(record.id);
        if (error instanceof TerminalSessionMissing) throw error;
        throw new TerminalOperationError('terminal_start_failed', error);
      })
      .finally(() => {
        this.starts.delete(record.id);
      });
    this.starts.set(record.id, start);
    return start;
  }
  async subscribe(owner: string, id: string, listener: (event: TerminalEvent) => void) {
    return this.runOperation(async () => {
      const live = await this.ensure(this.store.read(owner, id));
      this.assertOwner(owner);
      listener({ type: 'snapshot', data: live.data, seq: live.seq });
      live.listeners.add(listener);
      return () => {
        live.listeners.delete(listener);
      };
    });
  }
  async write(
    owner: string,
    id: string,
    data: string,
    authority?: { signal: AbortSignal; expiresAt: number },
  ) {
    return this.runOperation(async () => {
      const authorize = () => {
        authority?.signal.throwIfAborted();
        if (authority && authority.expiresAt <= Date.now()) throw Error('Operator session expired');
      };
      authorize();
      if (!TerminalInputBody.safeParse({ data }).success) throw new Error('Invalid terminal input');
      const live = await this.ensure(this.store.read(owner, id));
      authorize();
      this.assertOwner(owner);
      await live.process!.scroll?.(
        null,
        () => {
          authorize();
          this.assertOwner(owner);
        },
        authority?.signal,
      );
      authorize();
      this.assertOwner(owner);
      live.process!.write(data);
    });
  }
  async scroll(
    owner: string,
    id: string,
    lines: number | null,
    authority: { signal: AbortSignal; expiresAt: number },
  ) {
    return this.runOperation(async () => {
      const authorize = () => {
        authority.signal.throwIfAborted();
        if (authority.expiresAt <= Date.now()) throw Error('Operator session expired');
        this.assertOwner(owner);
      };
      authorize();
      if (!TerminalScrollBody.safeParse({ lines }).success) throw Error('Invalid terminal scroll');
      const live = await this.ensure(this.store.read(owner, id));
      authorize();
      if (!live.process?.scroll) throw Error('Terminal history unavailable');
      await live.process.scroll(lines, authorize, authority.signal);
    });
  }
  async capture(owner: string, id: string, authority: { signal: AbortSignal; expiresAt: number }) {
    return this.runOperation(async () => {
      const authorize = () => {
        authority.signal.throwIfAborted();
        if (authority.expiresAt <= Date.now()) throw Error('Operator session expired');
        this.assertOwner(owner);
      };
      authorize();
      const live = await this.ensure(this.store.read(owner, id));
      authorize();
      if (!live.process?.capture) throw Error('Terminal output unavailable');
      return normalizeTerminalCapture(await live.process.capture(authorize, authority.signal));
    });
  }
  async resize(owner: string, id: string, cols: number, rows: number) {
    return this.runOperation(async () => {
      if (!TerminalResizeBody.safeParse({ cols, rows }).success)
        throw new Error('Invalid terminal size');
      const live = await this.ensure(this.store.read(owner, id));
      this.assertOwner(owner);
      live.process!.resize(cols, rows);
    });
  }
  async end(owner: string, id: string) {
    return this.runOperation(async () => {
      const record = await this.verify(this.store.read(owner, id));
      if (record.state === 'ended') return;
      await this.deps.backend.end(record);
      this.store.state(id, 'ended');
      const live = this.live.get(id);
      for (const listener of live?.listeners ?? [])
        listener({ type: 'exit', seq: (live?.seq ?? 0) + 1 });
      live?.process?.detach();
      this.live.delete(id);
    });
  }
  detachAll() {
    if (this.maintenance) clearInterval(this.maintenance);
    for (const release of this.ownerObservers.values()) release();
    this.ownerObservers.clear();
    for (const live of this.live.values()) {
      live.listeners.clear();
      live.process?.detach();
    }
    this.live.clear();
  }
}
