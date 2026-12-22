import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MODEL_IMAGE_PLACEHOLDER,
  createSdkHistoryImageRepair,
  findSdkSessionHistoryFile,
  redactImageBlocks,
  repairSdkSessionHistory,
} from '../model-input-history.js';
import { ClaudeProviderSignals } from '../claude-runtime-notices.js';
import { LIMIT_SESSION, syntheticLimitReply } from './fixtures/claude-usage-limit.js';

const userTurn = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'user',
    uuid: '11111111-2222-3333-4444-555555555555',
    message: {
      role: 'user',
      content: [
        { type: 'text', text: 'What does this screenshot show?' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'PRIVATE_BYTES' },
        },
      ],
    },
    ...extra,
  });

const toolResultTurn = () =>
  JSON.stringify({
    type: 'user',
    uuid: '66666666-7777-8888-9999-000000000000',
    toolUseResult: {
      content: [
        { type: 'text', text: 'result' },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf' } },
      ],
    },
  });

const assistantTurn = () =>
  JSON.stringify({
    type: 'assistant',
    uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] },
  });

describe('redactImageBlocks', () => {
  it('replaces image and document blocks with the reviewed placeholder', () => {
    const input = [
      { type: 'text', text: 'keep' },
      { type: 'image', source: { data: 'PRIVATE' } },
      { type: 'document', source: { data: 'PRIVATE' } },
    ];
    const { value, replaced } = redactImageBlocks(input);
    expect(replaced).toBe(2);
    expect(value).toEqual([
      { type: 'text', text: 'keep' },
      { type: 'text', text: MODEL_IMAGE_PLACEHOLDER },
      { type: 'text', text: MODEL_IMAGE_PLACEHOLDER },
    ]);
  });

  it('walks nested objects and arrays without touching other block types', () => {
    const input = {
      a: {
        b: [
          { type: 'tool_use', id: 't1' },
          { type: 'text', text: 'hi' },
        ],
      },
      c: { d: { e: [{ type: 'image', data: 'PRIVATE' }] } },
    };
    const { value, replaced } = redactImageBlocks(input);
    expect(replaced).toBe(1);
    expect((value as typeof input).a.b[0]).toEqual({ type: 'tool_use', id: 't1' });
    expect((value as typeof input).c.d.e[0]).toEqual({
      type: 'text',
      text: MODEL_IMAGE_PLACEHOLDER,
    });
  });

  it('returns the same reference when nothing is redacted', () => {
    const input = { x: [{ type: 'text', text: 'plain' }], y: 'z' };
    expect(redactImageBlocks(input).value).toBe(input);
    expect(redactImageBlocks('string').value).toBe('string');
    expect(redactImageBlocks(42).value).toBe(42);
    expect(redactImageBlocks(null).replaced).toBe(0);
  });
});

describe('findSdkSessionHistoryFile', () => {
  it('locates the session file under the CLI project directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mitzo-modality-'));
    const projectDir = join(root, 'projects', '-Users-demo-repo');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, 'session-1.jsonl'), '{}\n');
    expect(
      await findSdkSessionHistoryFile({
        sdkSessionId: 'session-1',
        cwd: '/Users/demo/repo',
        configDirectory: root,
      }),
    ).toBe(join(projectDir, 'session-1.jsonl'));
  });

  it('reports a missing session as absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mitzo-modality-'));
    expect(
      await findSdkSessionHistoryFile({
        sdkSessionId: 'missing',
        cwd: '/repo',
        configDirectory: root,
      }),
    ).toBeUndefined();
  });

  it('honors the session env CLAUDE_CONFIG_DIR when no directory is given', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mitzo-modality-'));
    const projectDir = join(root, 'projects', '-Users-demo-repo');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, 'session-1.jsonl'), '{}\n');
    expect(
      await findSdkSessionHistoryFile({
        sdkSessionId: 'session-1',
        cwd: '/Users/demo/repo',
        env: { CLAUDE_CONFIG_DIR: root },
      }),
    ).toBe(join(projectDir, 'session-1.jsonl'));
  });
});

describe('repairSdkSessionHistory', () => {
  let root: string;
  let projectDir: string;
  const sessionFile = () => join(projectDir, 'session-1.jsonl');

  const writeHistory = async (lines: string[]) => {
    const { mkdir } = await import('node:fs/promises');
    projectDir = join(root, 'projects', '-Users-demo-repo');
    await mkdir(projectDir, { recursive: true });
    await writeFile(sessionFile(), `${lines.join('\n')}\n`);
  };

  beforeEach(() => {
    root = '';
    return mkdtemp(join(tmpdir(), 'mitzo-modality-')).then((dir) => {
      root = dir;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('redacts image blocks in user turns and tool results, preserving text and ids', async () => {
    await writeHistory([userTurn(), assistantTurn(), toolResultTurn()]);
    const repair = await repairSdkSessionHistory({
      sdkSessionId: 'session-1',
      cwd: '/Users/demo/repo',
      configDirectory: root,
    });
    expect(repair.outcome).toBe('repaired');
    if (repair.outcome !== 'repaired') return;
    expect(repair.replaced).toBe(2);
    expect(existsSync(repair.backup)).toBe(true);
    const repaired = (await readFile(sessionFile(), 'utf8')).trim().split('\n');
    const parsedUser = JSON.parse(repaired[0]);
    expect(parsedUser.uuid).toBe('11111111-2222-3333-4444-555555555555');
    expect(parsedUser.message.content[0]).toEqual({
      type: 'text',
      text: 'What does this screenshot show?',
    });
    expect(parsedUser.message.content[1]).toEqual({
      type: 'text',
      text: MODEL_IMAGE_PLACEHOLDER,
    });
    const parsedToolResult = JSON.parse(repaired[2]);
    expect(parsedToolResult.toolUseResult.content[0]).toEqual({ type: 'text', text: 'result' });
    expect(parsedToolResult.toolUseResult.content[1]).toEqual({
      type: 'text',
      text: MODEL_IMAGE_PLACEHOLDER,
    });
    // The untouched assistant line is byte-for-byte identical.
    expect(repaired[1]).toBe(assistantTurn());
    expect(await readFile(sessionFile(), 'utf8')).not.toContain('PRIVATE_BYTES');
  });

  it('leaves history without images untouched and writes no backup', async () => {
    await writeHistory([assistantTurn()]);
    const before = await readFile(sessionFile(), 'utf8');
    const repair = await repairSdkSessionHistory({
      sdkSessionId: 'session-1',
      cwd: '/Users/demo/repo',
      configDirectory: root,
    });
    expect(repair).toEqual({ outcome: 'unchanged', replaced: 0 });
    expect(await readFile(sessionFile(), 'utf8')).toBe(before);
    expect(existsSync(`${sessionFile()}.mitzo-modality-backup`)).toBe(false);
    expect((await readdir(projectDir)).filter((name) => name.includes('tmp'))).toEqual([]);
  });

  it('reports missing history as absent without failing the turn', async () => {
    const repair = await repairSdkSessionHistory({
      sdkSessionId: 'absent-session',
      cwd: '/Users/demo/repo',
      configDirectory: root,
    });
    expect(repair).toEqual({ outcome: 'absent', replaced: 0 });
  });

  it('never opens a write stream for an unchanged history: a read-only project directory still succeeds', async () => {
    const { chmod } = await import('node:fs/promises');
    await writeHistory([assistantTurn()]);
    const before = await readFile(sessionFile(), 'utf8');
    await chmod(projectDir, 0o500);
    try {
      // The read-only pre-scan is the whole cost of an image-free repair; a
      // write-pass attempt would fail EACCES creating the temp file here.
      const repair = await repairSdkSessionHistory({
        sdkSessionId: 'session-1',
        cwd: '/Users/demo/repo',
        configDirectory: root,
      });
      expect(repair).toEqual({ outcome: 'unchanged', replaced: 0 });
      expect(await readFile(sessionFile(), 'utf8')).toBe(before);
    } finally {
      await chmod(projectDir, 0o700);
    }
  });

  it('fails the read-only pre-scan loudly on an unreadable candidate line, leaving the original intact', async () => {
    const { chmod } = await import('node:fs/promises');
    await writeHistory([assistantTurn(), '{not json at all "type":"image"']);
    await chmod(projectDir, 0o500);
    try {
      // A write pass would fail EACCES creating its temp file here; only the
      // read-only pre-scan can reach the parse error first, so this asserts
      // which stage failed, not just that something did.
      await expect(
        repairSdkSessionHistory({
          sdkSessionId: 'session-1',
          cwd: '/Users/demo/repo',
          configDirectory: root,
        }),
      ).rejects.toThrow(/could not be prepared for this model/);
    } finally {
      await chmod(projectDir, 0o700);
    }
    // The failure happens before any temp file or backup exists.
    const lines = (await readFile(sessionFile(), 'utf8')).trim().split('\n');
    expect(JSON.parse(lines[0]).message.content[0].type).toBe('text');
    expect(existsSync(`${sessionFile()}.mitzo-modality-backup`)).toBe(false);
    expect((await readdir(projectDir)).filter((name) => name.includes('tmp'))).toEqual([]);
  });

  it('fails loudly on an unreadable image-bearing line, leaving the original intact', async () => {
    await writeHistory([userTurn(), '{not json at all "type":"image"']);
    await expect(
      repairSdkSessionHistory({
        sdkSessionId: 'session-1',
        cwd: '/Users/demo/repo',
        configDirectory: root,
      }),
    ).rejects.toThrow(/could not be prepared for this model/);
    // The original file is never replaced and no artifacts are left behind.
    const lines = (await readFile(sessionFile(), 'utf8')).trim().split('\n');
    expect(JSON.parse(lines[0]).message.content[1].type).toBe('image');
    expect(existsSync(`${sessionFile()}.mitzo-modality-backup`)).toBe(false);
    expect((await readdir(projectDir)).filter((name) => name.includes('tmp'))).toEqual([]);
  });

  it('serializes concurrent repairs of the same session file', async () => {
    await writeHistory([userTurn(), assistantTurn(), toolResultTurn()]);
    const input = () => ({
      sdkSessionId: 'session-1',
      cwd: '/Users/demo/repo',
      configDirectory: root,
    });
    const repairs = await Promise.all([
      repairSdkSessionHistory(input()),
      repairSdkSessionHistory(input()),
    ]);
    // Both complete; the second sees the redacted history and stays unchanged.
    expect(repairs.some((repair) => repair.outcome === 'repaired')).toBe(true);
    expect(repairs.some((repair) => repair.outcome === 'unchanged')).toBe(true);
    const repaired = (await readFile(sessionFile(), 'utf8')).trim().split('\n');
    expect(JSON.parse(repaired[0]).message.content[1].text).toBe(MODEL_IMAGE_PLACEHOLDER);
    expect(await readFile(sessionFile(), 'utf8')).not.toContain('PRIVATE_BYTES');
    expect((await readdir(projectDir)).filter((name) => name.includes('tmp'))).toEqual([]);
  });

  it('leaves only the history and its backup after a repair', async () => {
    await writeHistory([userTurn(), assistantTurn()]);
    const repair = await repairSdkSessionHistory({
      sdkSessionId: 'session-1',
      cwd: '/Users/demo/repo',
      configDirectory: root,
    });
    expect(repair.outcome).toBe('repaired');
    // Nothing besides the history and the reviewed backup remains: every
    // repair writes to its own temporary file and renames it into place, so
    // a second repair over the same history leaves the same clean listing.
    await writeHistory([userTurn(), assistantTurn()]);
    const second = await repairSdkSessionHistory({
      sdkSessionId: 'session-1',
      cwd: '/Users/demo/repo',
      configDirectory: root,
    });
    expect(second.outcome).toBe('repaired');
    expect((await readdir(projectDir)).sort()).toEqual([
      'session-1.jsonl',
      'session-1.jsonl.mitzo-modality-backup',
    ]);
  });

  it('opens the sync handle read-only so the directory fsync is not silently voided', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const source = readFileSync(join(import.meta.dirname, '..', 'model-input-history.ts'), 'utf-8');
    // 'r+' fails EISDIR on directories; a regression to it would silently
    // skip the directory sync again.
    expect(source).toContain("await open(target, 'r')");
    expect(source).not.toContain("open(target, 'r+')");
  });
});

describe('createSdkHistoryImageRepair', () => {
  let root: string;
  let projectDir: string;

  const writeHistory = async (lines: string[]) => {
    const { mkdir } = await import('node:fs/promises');
    projectDir = join(root, 'projects', '-Users-demo-repo');
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, 'session-9.jsonl'), `${lines.join('\n')}\n`);
  };

  const repairHook = (
    imagesInConversationHistory: { current: boolean },
    imageSupport = false,
    sdkSessionId = 'session-9',
  ) =>
    createSdkHistoryImageRepair({
      modelImageSupport: () => imageSupport,
      sdkSessionId: () => sdkSessionId,
      cwd: '/Users/demo/repo',
      env: undefined,
      configDirectory: root,
      imagesInConversationHistory,
    });

  beforeEach(() => {
    root = '';
    return mkdtemp(join(tmpdir(), 'mitzo-modality-hook-')).then((dir) => {
      root = dir;
    });
  });

  it('skips the repair entirely for a model that accepts images', async () => {
    await writeHistory([userTurn()]);
    const before = await readFile(join(projectDir, 'session-9.jsonl'), 'utf8');
    const flag = { current: true };
    await repairHook(flag, true)();
    // The transcript that may legitimately contain images is never rewritten.
    expect(await readFile(join(projectDir, 'session-9.jsonl'), 'utf8')).toBe(before);
    expect(flag.current).toBe(true);
  });

  it('clears the in-turn image evidence after a completed repair', async () => {
    await writeHistory([userTurn(), assistantTurn()]);
    const flag = { current: true };
    await repairHook(flag)();
    expect(flag.current).toBe(false);
    expect(await readFile(join(projectDir, 'session-9.jsonl'), 'utf8')).not.toContain(
      'PRIVATE_BYTES',
    );
  });

  it('keeps a later unrelated refusal on a text-only model out of the modality diagnosis after a repair', async () => {
    // The query loop feeds this same flag to the failure classifier as
    // imageInTurn. Before the repair an invalid_request on a text-only model is
    // the modality refusal; after a completed repair the history carries no
    // image, so the same refusal keeps its own (unclassified) diagnosis.
    const classify = (imageInTurn: boolean) => {
      const signals = new ClaudeProviderSignals();
      signals.observe(syntheticLimitReply('invalid_request'), LIMIT_SESSION, 'anthropic-api');
      return signals.classify({ correlationId: 'turn-2', imageInTurn, modelTextOnly: true });
    };
    await writeHistory([userTurn(), assistantTurn()]);
    const flag = { current: true };
    expect(classify(flag.current)).toMatchObject({ code: 'model_input_modality_unsupported' });
    await repairHook(flag)();
    expect(classify(flag.current)).toBeUndefined();
  });

  it('clears the evidence after a clean scan, and keeps it when the history is absent', async () => {
    await writeHistory([assistantTurn()]);
    const clean = { current: true };
    await repairHook(clean)();
    // A completed scan proves the transcript carries no image blocks.
    expect(clean.current).toBe(false);
    const absent = { current: true };
    await repairHook(absent, false, 'session-never-written')();
    // No history proves nothing: the delivery evidence stays for failure
    // classification.
    expect(absent.current).toBe(true);
  });
});
