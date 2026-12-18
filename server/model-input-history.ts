import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, type Dirent } from 'node:fs';
import { copyFile, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { MODEL_IMAGE_PLACEHOLDER } from '@mitzo/protocol';
import { createLogger } from './logger.js';

const log = createLogger('model-input-history');

export { MODEL_IMAGE_PLACEHOLDER };

/** Stable code for a history repair that could not be completed safely. */
export const MODEL_INPUT_HISTORY_REPAIR_FAILED_CODE = 'model_input_history_repair_failed';

/** A content block the model reads as an image or rendered document. */
function isImageBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return false;
  const type = (block as { type?: unknown }).type;
  return type === 'image' || type === 'document';
}

/** Replace every image/document content block in a parsed history value with a
 * short text placeholder, keeping all other content (text, uuids, tool ids)
 * byte-for-byte equivalent. Pure: never mutates the input. */
export function redactImageBlocks(value: unknown): { value: unknown; replaced: number } {
  let replaced = 0;
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      const mapped = input.map((element) =>
        isImageBlock(element)
          ? (() => {
              replaced++;
              return { type: 'text', text: MODEL_IMAGE_PLACEHOLDER };
            })()
          : walk(element),
      );
      const changed = mapped.some((element, index) => element !== input[index]);
      return changed ? mapped : input;
    }
    if (input && typeof input === 'object') {
      const source = input as Record<string, unknown>;
      let changed = false;
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(source)) {
        const next = walk(entry);
        result[key] = next;
        if (next !== entry) changed = true;
      }
      return changed ? result : input;
    }
    return input;
  };
  const redacted = walk(value);
  return { value: redacted, replaced };
}

/** The CLI stores each session transcript at
 * `<configRoot>/projects/<encoded cwd>/<sessionId>.jsonl`, deriving configRoot
 * from CLAUDE_CONFIG_DIR or $HOME/.claude exactly like the child process env:
 * subscription accounts point CLAUDE_CONFIG_DIR at their credential directory,
 * so the session env's value is honored before the operator's own. The
 * project-directory encoding is the CLI's own rule, so the file is located
 * by its unique session id instead of reimplementing it; the cwd-derived name
 * only disambiguates an impossible collision. */
function encodeProjectDirectory(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

export async function findSdkSessionHistoryFile(input: {
  sdkSessionId: string;
  cwd: string;
  env?: Readonly<NodeJS.ProcessEnv> | undefined;
  configDirectory?: string | undefined;
}): Promise<string | undefined> {
  const envConfigDirectory = input.env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR;
  const configRoot = input.configDirectory
    ? input.configDirectory
    : envConfigDirectory
      ? envConfigDirectory
      : join(input.env?.HOME ?? process.env.HOME ?? homedir(), '.claude');
  const projectsRoot = join(configRoot, 'projects');
  let entries: Dirent[];
  try {
    entries = await readdir(projectsRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const fileName = `${input.sdkSessionId}.jsonl`;
  const candidates = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(projectsRoot, entry.name, fileName))
    .filter((candidate) => existsSync(candidate));
  if (!candidates.length) return undefined;
  if (candidates.length > 1) {
    const preferred = join(projectsRoot, encodeProjectDirectory(input.cwd), fileName);
    return candidates.includes(preferred) ? preferred : candidates[0];
  }
  return candidates[0];
}

export type SdkHistoryRepair =
  | { outcome: 'absent'; replaced: 0 }
  | { outcome: 'repaired'; replaced: number; backup: string }
  | { outcome: 'unchanged'; replaced: 0 };

/** True when the line can contain image/document blocks worth parsing. */
function isRedactableLine(line: string): boolean {
  return (
    line.includes('"type":"image"') ||
    line.includes('"type": "image"') ||
    line.includes('"type":"document"') ||
    line.includes('"type": "document"')
  );
}

/** Parse a candidate history line. The parse error's message can quote a
 * fragment of the line, so only its type is retained; the wrapper message is
 * public. */
function parseHistoryLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    throw Object.assign(new Error('SDK session history line is unreadable'), {
      cause: Object.assign(new Error('Unparseable history line'), {
        causeType: error instanceof Error ? error.name : typeof error,
      }),
    });
  }
}

/** Read-only pre-scan: true when the transcript holds at least one image or
 * document block a repair would redact, so an unchanged history costs one
 * cheap read instead of a full rewrite of a possibly multi-megabyte file.
 * Fails on an unreadable candidate line exactly like the write path. */
async function historyNeedsRepair(file: string): Promise<boolean> {
  const readStream = createReadStream(file, { encoding: 'utf8' });
  try {
    const lines = createInterface({ input: readStream, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!isRedactableLine(line)) continue;
      if (redactImageBlocks(parseHistoryLine(line)).replaced > 0) return true;
    }
  } finally {
    readStream.destroy();
  }
  return false;
}

/** One repair at a time per history file: the CLI process can append to the
 * transcript while a repair streams it, so concurrent repairs of the same
 * session are serialized instead of racing on interleaved temp files. */
const inFlightRepairs = new Map<string, Promise<unknown>>();

/** Rewrite the CLI's saved session transcript so a text-only model never
 * receives the image blocks a previous (possibly failed) turn left in history.
 * The text history, ids and turn structure are preserved; each image block
 * becomes a short placeholder. Missing history is reported, not manufactured;
 * an unreadable or unwritable file fails loudly instead of silently resending
 * images. Never logs or retains image bytes. */
export async function repairSdkSessionHistory(input: {
  sdkSessionId: string;
  cwd: string;
  env?: Readonly<NodeJS.ProcessEnv> | undefined;
  configDirectory?: string | undefined;
  correlationId?: string | undefined;
}): Promise<SdkHistoryRepair> {
  const correlationId = input.correlationId ?? randomUUID();
  const file = await findSdkSessionHistoryFile(input);
  if (!file) {
    log.info('SDK session history absent for modality repair', {
      code: 'model_input_history_absent',
      stage: 'history_repair',
      sdkSessionId: input.sdkSessionId,
      correlationId,
    });
    return { outcome: 'absent', replaced: 0 };
  }
  // Serialize per file and give every repair its own temp file so a failed or
  // in-flight repair cannot clobber another's partial write.
  const gate = (inFlightRepairs.get(file) ?? Promise.resolve()).catch(() => undefined);
  const run = gate.then(async (): Promise<SdkHistoryRepair> => {
    // Retention policy: exactly one rolling backup per history file, holding
    // the most recent pre-repair state. Each later repair overwrites it, so
    // the first pre-repair state is not kept. That is deliberate: repairs are
    // idempotent (the redaction is total, so a re-run finds nothing to
    // change), only the latest rollback point ever matters, and an unbounded
    // backup chain would retain image bytes indefinitely next to a transcript
    // that is supposed to be image-free. The backup is never read back
    // automatically; restoring it is an operator action.
    const backup = `${file}.mitzo-modality-backup`;
    const temporary = `${file}.mitzo-modality-tmp-${randomUUID().slice(0, 8)}`;
    let replaced = 0;
    let touched = false;
    let writeStream: ReturnType<typeof createWriteStream> | undefined;
    try {
      // The pre-scan keeps every between-turn repair of an image-free history
      // to one read-only pass; the write stream opens only when a redactable
      // block exists.
      if (!(await historyNeedsRepair(file))) return { outcome: 'unchanged', replaced: 0 };
      await mkdir(dirname(temporary), { recursive: true });
      const readStream = createReadStream(file, { encoding: 'utf8' });
      writeStream = createWriteStream(temporary, { encoding: 'utf8', mode: 0o600 });
      const stream = writeStream;
      let streamError: Error | undefined;
      stream.on('error', (error) => {
        streamError ??= error;
      });
      const lines = createInterface({ input: readStream, crlfDelay: Infinity });
      const writeLine = (line: string) =>
        new Promise<void>((resolve, reject) => {
          stream.write(`${line}\n`, (error) => (error ? reject(error) : resolve()));
        });
      try {
        for await (const line of lines) {
          // Only lines that can contain image/document blocks are parsed; all
          // other bytes pass through untouched.
          if (isRedactableLine(line)) {
            const redaction = redactImageBlocks(parseHistoryLine(line));
            if (redaction.replaced > 0) {
              replaced += redaction.replaced;
              touched = true;
              await writeLine(JSON.stringify(redaction.value));
              continue;
            }
          }
          await writeLine(line);
        }
      } finally {
        // A throw mid-copy must not leave the read stream open against the
        // file this repair is about to replace.
        readStream.destroy();
      }
      await new Promise<void>((resolve, reject) =>
        stream.end((error: unknown) => (error ? reject(error) : resolve())),
      );
      await new Promise<void>((resolve, reject) =>
        stream.close((error: unknown) => (error ? reject(error) : resolve())),
      );
      if (streamError) throw streamError;
      if (touched) {
        // Flush the replacement before it becomes visible under the original
        // name, then sync the directory so a crash cannot leave a half-named
        // transcript. The backup is written only when the history actually
        // changes, so an unchanged session leaves no artifacts.
        await syncFileAndDirectory(temporary, 'file', input.sdkSessionId, correlationId);
        await copyFile(file, backup);
        await rename(temporary, file);
        await syncFileAndDirectory(dirname(file), 'directory', input.sdkSessionId, correlationId);
      } else await unlink(temporary).catch(() => undefined);
    } catch (error) {
      // Best-effort tmp cleanup; the original failure below stays primary and
      // the original history file was never replaced.
      writeStream?.destroy();
      await unlink(temporary).catch(() => undefined);
      log.error('SDK session history modality repair failed', {
        code: MODEL_INPUT_HISTORY_REPAIR_FAILED_CODE,
        stage: 'history_repair',
        sdkSessionId: input.sdkSessionId,
        correlationId,
        causeType: error instanceof Error ? error.name : typeof error,
      });
      throw Object.assign(
        new Error('The saved conversation history could not be prepared for this model'),
        { cause: error },
      );
    }
    if (!touched) return { outcome: 'unchanged', replaced: 0 };
    log.warn('SDK session history image blocks redacted for a text-only model', {
      code: 'model_input_history_redacted',
      stage: 'history_repair',
      sdkSessionId: input.sdkSessionId,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      replaced,
      correlationId,
    });
    return { outcome: 'repaired', replaced, backup };
  });
  inFlightRepairs.set(file, run);
  try {
    return await run;
  } finally {
    if (inFlightRepairs.get(file) === run) inFlightRepairs.delete(file);
  }
}

/** Best-effort fsync of a file or directory. Opened read-only ('r'): the
 * 'r+' mode fails with EISDIR on directories, which would silently void the
 * directory sync. A platform that still refuses the sync (or a vanished
 * target) must not fail the completed repair, but the skip stays observable.
 * The absolute path stays private (subscription accounts keep transcripts
 * under their credential directory), so only the target kind is logged. */
async function syncFileAndDirectory(
  target: string,
  kind: 'file' | 'directory',
  sdkSessionId: string,
  correlationId: string,
): Promise<void> {
  try {
    const handle = await open(target, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    // The rename below still replaces the history atomically on POSIX.
    log.info('SDK session history sync unavailable after modality repair', {
      code: 'model_input_history_sync_unavailable',
      stage: 'history_repair',
      targetKind: kind,
      sdkSessionId,
      correlationId,
      causeType: error instanceof Error ? error.name : typeof error,
    });
  }
}

/** Build the resume hook both SDK query paths share: repair image blocks out
 * of the transcript before it is replayed, and clear the shared in-turn image
 * evidence once a completed scan proves the transcript carries no image
 * blocks, so a later failure is no longer classified as image delivery. An
 * absent history proves nothing and keeps the evidence. Image-capable models
 * skip the repair: a transcript that may legitimately contain images is never
 * rewritten. */
export function createSdkHistoryImageRepair(input: {
  modelImageSupport: (model?: string) => boolean;
  sdkSessionId: () => string;
  cwd: string;
  env?: Readonly<NodeJS.ProcessEnv> | undefined;
  configDirectory?: string | undefined;
  imagesInConversationHistory: { current: boolean };
}): (model?: string) => Promise<void> {
  return async (model?: string) => {
    if (input.modelImageSupport(model)) return;
    const repair = await repairSdkSessionHistory({
      sdkSessionId: input.sdkSessionId(),
      cwd: input.cwd,
      env: input.env,
      configDirectory: input.configDirectory,
    });
    if (repair.outcome !== 'absent') input.imagesInConversationHistory.current = false;
  };
}
