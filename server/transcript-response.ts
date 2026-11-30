import type { Response } from 'express';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { beginTranscriptObservation } from './transcript-observation.js';

type Observation = ReturnType<typeof beginTranscriptObservation>;

/** Observe Express's existing serializer once; do not stringify or copy history for telemetry. */
export async function sendTranscriptResponse(
  res: Response,
  value: unknown,
  request: Observation,
): Promise<void> {
  if (res.destroyed) {
    request.end(true);
    return;
  }
  const serialization = request.run(() => beginTranscriptObservation('serialize'));
  let writing: Observation | undefined;
  const originalSend = res.send;
  const canObserveWrite = typeof originalSend === 'function' && typeof res.once === 'function';
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    const failed = res.statusCode >= 500 || !res.writableFinished;
    const length = res.getHeader('content-length');
    const bytes =
      typeof length === 'number' ? length : typeof length === 'string' ? Number(length) : NaN;
    const encoding = res.getHeader('content-encoding');
    writing?.annotate({
      ...(Number.isSafeInteger(bytes) && bytes >= 0 ? { 'transcript.response_bytes': bytes } : {}),
      'transcript.response_encoding':
        encoding === undefined
          ? 'identity'
          : ['gzip', 'br', 'deflate'].includes(String(encoding))
            ? String(encoding)
            : 'other',
      'transcript.response_aborted': !res.writableFinished,
    });
    writing?.end(failed);
    request.end(failed);
  };
  if (canObserveWrite) {
    res.once('finish', finish);
    res.once('close', finish);
    res.send = function (body) {
      res.send = originalSend;
      serialization.end();
      writing = request.run(() => beginTranscriptObservation('response_write'));
      return originalSend.call(this, body);
    };
  }
  const restore = () => {
    if (canObserveWrite) res.send = originalSend;
  };
  const fail = (error: unknown) => {
    serialization.end(true);
    writing?.end(true);
    request.end(true);
    restore();
    throw error;
  };
  let body: string;
  try {
    if (!acceptsGzip(res)) {
      res.json(value);
      serialization.end();
      if (!canObserveWrite) request.end();
      restore();
      return;
    }
    body = JSON.stringify(value);
  } catch (error) {
    return fail(error);
  }
  if (Buffer.byteLength(body) < GZIP_MIN_BYTES) {
    try {
      res.type('json').send(body);
      serialization.end();
      restore();
      return;
    } catch (error) {
      return fail(error);
    }
  }
  // Long histories are mostly repeated JSON. Compress on the libuv pool, so
  // the event loop only serializes, and the phone receives a fraction of it.
  let compressed: Buffer;
  try {
    compressed = await gzipAsync(body, { level: 1 });
  } catch (error) {
    return fail(error);
  }
  if (res.destroyed) {
    serialization.end();
    restore();
    request.end(true);
    return;
  }
  try {
    res.setHeader('Content-Encoding', 'gzip');
    res.type('json').send(compressed);
    serialization.end();
  } catch (error) {
    return fail(error);
  }
  restore();
}

const GZIP_MIN_BYTES = 16 * 1024;
const gzipAsync = promisify(gzip);

function acceptsGzip(res: Response): boolean {
  const header = res.req?.headers?.['accept-encoding'];
  if (typeof res.setHeader !== 'function' || typeof res.type !== 'function') return false;
  res.vary?.('Accept-Encoding');
  if (typeof header !== 'string') return false;
  return header.split(',').some((entry) => {
    const [coding, ...parameters] = entry.split(';').map((part) => part.trim().toLowerCase());
    const quality = parameters.find((part) => part.startsWith('q='));
    return coding === 'gzip' && (quality === undefined || Number(quality.slice(2)) > 0);
  });
}
