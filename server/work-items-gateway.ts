import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import express, {
  json,
  type ErrorRequestHandler,
  type Express,
  type Request,
  type Response,
} from 'express';
import { z } from 'zod';
import { TelosEditItemInputSchema, TelosListItemsInputSchema } from '@mitzo/protocol';
import { createLogger } from './logger.js';
import {
  TelosArtifactNotFoundError,
  TelosArtifactStore,
  type TelosArtifactMetadata,
} from './telos-artifact-store.js';
import { telosFindArtifactsShape, telosReadArtifactShape } from './telos-artifact-tools.js';
import { telosItemRefusal } from './telos-item-routes.js';
import { TelosItemStore } from './telos-item-store.js';
import { TelosGetItemInput, TelosUpdateItemInput, telosGetItemShape } from './telos-item-tools.js';
import { describeTelosOperationFailure } from './telos-operation-failure.js';
import { TelosWorkError, TelosWorkStore } from './telos-work-store.js';

/**
 * The owner's Work tab in the new application, served to that application's
 * gateway. The gateway forwards `POST {url}/{operation}` with its own credential
 * and passes the status and JSON answer back unchanged, so the six operations,
 * their inputs and their answers are its contract (mitzo-core,
 * apps/client/src/data/work/types.ts), not ours to extend.
 *
 * It is a listener of its own on 127.0.0.1, not a route of the main application:
 * that one also answers on the tailnet, and takes a sign-in or the internal token.
 * Every operation runs in this process through the existing Telos stores.
 */
export const WORK_ITEMS_PATH = '/work-items';
export const WORK_ITEMS_PORT_DEFAULT = 3103;
/** The writer recorded on the gateway's updates; receipts are kept per writer. */
export const WORK_ITEMS_WRITER = 'mitzo-core-gateway';
/** The longest answer the gateway takes. */
export const WORK_ITEMS_MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** The longest range in one answer. JSON can write one byte as six, so this
 * always fits the gateway's limit; `nextOffset` continues a longer request. */
export const WORK_ITEMS_MAX_RANGE_BYTES = 512 * 1024;
const MIN_CREDENTIAL_LENGTH = 32;

const log = createLogger('work-items-gateway');

// A brief edit only: classifying an item is not one of the gateway's operations.
const EditInput = TelosEditItemInputSchema.safeExtend({ workLevel: z.never().optional() });
const FindInput = z.strictObject({
  itemId: telosGetItemShape.itemId,
  limit: telosFindArtifactsShape.limit,
});
const ReadInput = z.strictObject({
  ...telosReadArtifactShape,
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
});

/** The one check only the document's size can decide. */
class RangeRefused extends Error {}

/** A failed close is reported; it never replaces the operation's own result. */
function withStore<S extends { close(): void }, T>(store: S, action: (store: S) => T): T {
  try {
    return action(store);
  } finally {
    try {
      store.close();
    } catch (error) {
      log.warn('Work-item store did not close cleanly', {
        code: 'work_items_store_close_failed',
        ...describeTelosOperationFailure(error),
      });
    }
  }
}

/** The contract's metadata: no session identity and no path on this machine. */
const artifactMeta = (row: TelosArtifactMetadata) => ({
  id: row.id,
  itemId: row.itemId,
  filename: row.filename,
  title: row.title,
  revision: row.revision,
  sha256: row.sha256,
  size: row.size,
  createdAt: row.createdAt,
});

function readRange(path: string, input: z.output<typeof ReadInput>) {
  return withStore(new TelosArtifactStore(path), (store) => {
    const metadata =
      input.revision === undefined
        ? store.latestMetadata(input.id)
        : store.metadataForRevision(input.id, input.revision);
    // Reviewed source packets are never listed here, so to this caller they do not exist.
    if (metadata.sourceKind === 'source_capture') throw new TelosArtifactNotFoundError();
    const { bytes } = store.readResponseArtifact(metadata);
    const offset = input.offset ?? 0;
    if (offset > bytes.length) throw new RangeRefused('Invalid artifact input');
    const length = Math.min(input.limit ?? bytes.length, WORK_ITEMS_MAX_RANGE_BYTES);
    const range = bytes.subarray(offset, offset + length);
    const end = offset + range.length;
    // A range that cuts a character is not UTF-8 on its own; base64 keeps its bytes.
    const text = range.toString('utf8');
    const encoding = Buffer.from(text, 'utf8').equals(range) ? 'utf8' : 'base64';
    return {
      artifact: {
        ...artifactMeta(metadata),
        encoding,
        content: encoding === 'utf8' ? text : range.toString('base64'),
        offset,
        nextOffset: end < bytes.length ? end : null,
      },
    };
  });
}

interface Operation {
  writes: boolean;
  invalid: string;
  /** Undefined: the operation does not take this input. */
  prepare(body: unknown): ((dbPath: string) => object) | undefined;
}
function operation<S extends z.ZodType>(
  schema: S,
  run: (dbPath: string, input: z.output<S>) => object,
  { writes = false, invalid = 'Invalid Telos item input' } = {},
): Operation {
  return {
    writes,
    invalid,
    prepare(body) {
      const parsed = schema.safeParse(body);
      return parsed.success ? (dbPath) => run(dbPath, parsed.data) : undefined;
    },
  };
}
// The credential was checked for this request, which then runs without yielding.
const authorized = () => undefined;
const artifact = { invalid: 'Invalid artifact input' };
const operations: Readonly<Record<string, Operation>> = {
  'items/list': operation(TelosListItemsInputSchema, (path, input) =>
    withStore(
      TelosWorkStore.openForLifecycleListRead(path, { ordinaryConversation: () => false }),
      (work) => work.listItems(input, { kind: 'operator', id: WORK_ITEMS_WRITER }),
    ),
  ),
  'items/get': operation(TelosGetItemInput, (path, { itemId }) =>
    withStore(new TelosItemStore(path, { readOnly: true }), (items) => ({
      item: items.read(itemId),
    })),
  ),
  'items/edit': operation(
    EditInput,
    (path, input) =>
      withStore(new TelosItemStore(path), (items) =>
        items.editGuarded(input, WORK_ITEMS_WRITER, authorized, () =>
          items.assertLifecycleActive(input.itemId),
        ),
      ),
    { writes: true },
  ),
  'items/update': operation(
    TelosUpdateItemInput,
    (path, input) =>
      withStore(new TelosItemStore(path), (items) =>
        items.updateGuarded(input, WORK_ITEMS_WRITER, authorized, () =>
          items.assertLifecycleActive(input.itemId),
        ),
      ),
    { writes: true },
  ),
  'artifacts/find': operation(
    FindInput,
    (path, input) =>
      withStore(new TelosArtifactStore(path), (store) => {
        // Refuses an unknown item, which must not read as one with no documents.
        store.userUploadAllowed(input.itemId);
        return {
          artifacts: store.list({ ...input, excludeSourceCaptures: true }).map(artifactMeta),
        };
      }),
    artifact,
  ),
  'artifacts/read': operation(ReadInput, readRange, artifact),
};

/** A store's own refusal in the contract's statuses; undefined is a failure. The
 * new application reads 401 and 403 as its credential refused, so a refusal
 * about an item or a document is never one of those. */
function refusalFor(error: unknown): { status: number; error: string } | undefined {
  if (error instanceof RangeRefused) return { status: 400, error: error.message };
  if (error instanceof TelosArtifactNotFoundError) return { status: 404, error: error.message };
  if (error instanceof TelosWorkError)
    return {
      status: { not_found: 404, invalid: 400, conflict: 409, unauthorized: 409 }[error.code],
      error: error.message,
    };
  if (error instanceof Error && 'status' in error && error.status === 403)
    return { status: 409, error: error.message };
  return telosItemRefusal(error);
}

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
/** Set by a proxy that relays a caller, such as one serving a tailnet address. */
const RELAY_HEADERS = [
  'forwarded',
  'via',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'tailscale-user-login',
];
function isDirectLoopbackCaller(req: Request): boolean {
  const address = (req.socket.remoteAddress ?? '').replace(/^::ffff:/i, '');
  const family = isIP(address);
  return (
    family !== 0 &&
    loopback.check(address, family === 4 ? 'ipv4' : 'ipv6') &&
    !RELAY_HEADERS.some((name) => req.headers[name] !== undefined)
  );
}

const digest = (value: string) => createHash('sha256').update(value).digest();

export function createWorkItemsApp(options: { credential: string; dbPath(): string }): Express {
  const expected = digest(options.credential);
  const app = express();
  app.disable('x-powered-by');
  const refuse = (res: Response, status: number, error: string) => {
    res.status(status).json({ ok: false, error });
  };
  app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDirectLoopbackCaller(req)) {
      log.warn('Work-item caller refused', { code: 'work_items_caller_not_loopback' });
      refuse(res, 403, 'Loopback callers only');
      return;
    }
    const supplied = req.headers['x-internal-token'];
    if (typeof supplied !== 'string' || !timingSafeEqual(digest(supplied), expected)) {
      log.warn('Work-item caller refused', { code: 'work_items_credential_refused' });
      refuse(res, 401, 'Internal token required');
      return;
    }
    next();
  });
  const parse = json({ limit: '1mb' });
  app.post(`${WORK_ITEMS_PATH}/:group/:name`, (req, res, next) => {
    const name = `${req.params.group}/${req.params.name}`;
    if (!Object.hasOwn(operations, name)) {
      next();
      return;
    }
    const selected = operations[name];
    parse(req, res, (parseError?: unknown) => {
      const run = parseError ? undefined : selected.prepare(req.body);
      if (!run) {
        refuse(res, 400, selected.invalid);
        return;
      }
      let code = 'work_items_store_unavailable';
      try {
        const answer = JSON.stringify({ ok: true, ...run(options.dbPath()) });
        // A write is already saved by now, so its answer is never made a failure.
        if (!selected.writes && Buffer.byteLength(answer) > WORK_ITEMS_MAX_ANSWER_BYTES) {
          code = 'work_items_answer_too_large';
          throw new Error('Work-item answer exceeds the gateway limit');
        }
        res.type('application/json').send(answer);
      } catch (error) {
        const refusal = refusalFor(error);
        if (!refusal)
          log.warn('Work-item operation failed', {
            code,
            operation: name,
            ...describeTelosOperationFailure(error),
          });
        refuse(res, refusal?.status ?? 503, refusal?.error ?? 'Telos item service unavailable');
      }
    });
  });
  app.use((_req, res) => refuse(res, 404, 'Not found'));
  // Express answers a malformed path in HTML, which the gateway cannot pass on.
  const malformed: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) next(error);
    else refuse(res, 400, 'Invalid Telos item input');
  };
  app.use(malformed);
  return app;
}

/** Why the route stayed off. Only this code is logged, never the file's content. */
export class WorkItemsConfigError extends Error {
  constructor(
    readonly code: string,
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}

/** Reads the gateway's credential from a file that only this user can open. */
export function readWorkItemsCredential(
  file: string,
  isOtherCredential: (candidate: string) => boolean,
): string {
  if (!isAbsolute(file)) throw new WorkItemsConfigError('credential_path_not_absolute');
  let fd: number;
  try {
    // Non-blocking, so a FIFO at this path cannot hold up start-up.
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (cause) {
    throw new WorkItemsConfigError('credential_file_unreadable', { cause });
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new WorkItemsConfigError('credential_not_a_file');
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new WorkItemsConfigError('credential_file_open_to_others');
    if (stat.size > 4096) throw new WorkItemsConfigError('credential_invalid');
    const credential = readFileSync(fd, 'utf8').trim();
    if (credential.length < MIN_CREDENTIAL_LENGTH || !/^[\x21-\x7e]+$/.test(credential))
      throw new WorkItemsConfigError('credential_invalid');
    if (isOtherCredential(credential)) throw new WorkItemsConfigError('credential_not_its_own');
    return credential;
  } finally {
    closeSync(fd);
  }
}

/**
 * Starts the listener when a credential file is configured. A bad setting or a
 * taken port leaves the route off and says so in the log; it never stops Mitzo.
 */
export async function startWorkItemsGateway(options: {
  credentialFile: string | undefined;
  port: string | undefined;
  /** The main application's ports, which a 127.0.0.1 listener could otherwise shadow. */
  reservedPorts: readonly number[];
  dbPath(): string;
  isOtherCredential(candidate: string): boolean;
}): Promise<Server | undefined> {
  if (!options.credentialFile) return undefined;
  try {
    const port = options.port ? Number(options.port) : WORK_ITEMS_PORT_DEFAULT;
    if (!Number.isInteger(port) || port < 0 || port > 65535 || options.reservedPorts.includes(port))
      throw new WorkItemsConfigError('port_invalid');
    const server = createServer(
      createWorkItemsApp({
        credential: readWorkItemsCredential(options.credentialFile, options.isOtherCredential),
        dbPath: options.dbPath,
      }),
    );
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (error) =>
      log.error('Work-item route failed', {
        code: 'work_items_listener_failed',
        ...describeTelosOperationFailure(error),
      }),
    );
    log.info('Work-item route is on for the new application', {
      code: 'work_items_route_on',
      port,
    });
    return server;
  } catch (error) {
    log.error('Work-item route is off: it could not start', {
      code: 'work_items_route_not_started',
      reason:
        error instanceof WorkItemsConfigError
          ? error.code
          : error instanceof Error && 'code' in error && error.code === 'EADDRINUSE'
            ? 'port_in_use'
            : 'listen_failed',
    });
    return undefined;
  }
}
