/**
 * Typed REST API client for Mitzo server.
 *
 * Replaces ad-hoc fetch() calls scattered across 20+ frontend files.
 * Uses a TransportAdapter.fetch so it works in both browser and Theia.
 */

import {
  CollaborationDurableTranscriptSchema,
  COLLABORATION_DURABLE_TRANSCRIPT_MAX_WIRE_BYTES,
  SymposiumProvenanceSchema,
  MessageRetractionSchema,
  type MessageRetraction,
} from '@mitzo/protocol';
import { CollaborationApiClient } from './collaboration-api.js';
import type { FinishedBlock, FinishedMessage, Session, SymposiumProvenance } from '@mitzo/protocol';
import type { Task } from './slices/tasks.js';
import type { TodoItem } from './slices/todos.js';
import type { InboxItem } from './slices/inbox.js';
import type { CalendarEvent, SprintInfo } from './slices/calendar.js';
import { messageIdentity } from './message-identity.js';
import type { ContextBlockEntry, SkillMetadata } from './slices/config.js';

// ─── Transport ───────────────────────────────────────────────────────────────

export interface ApiFetch {
  (url: string, init?: RequestInit): Promise<Response>;
}

// ─── Response types ──────────────────────────────────────────────────────────

export interface AuthCheckResult {
  authenticated: boolean;
}

export interface VersionInfo {
  version: string;
  commit?: string;
}

/** A client build against the server's release commit (`server` is that commit). */
export interface ClientBuildStatus {
  status: 'current' | 'behind' | 'unknown';
  server: string | null;
}

export interface GitInfo {
  branch: string;
  worktrees: Array<{ path: string; branch: string }>;
}

function pageQuery(page?: TranscriptPage): string {
  if (!page) return '';
  return `&limit=${page.limit}${page.before === undefined ? '' : `&before=${page.before}`}`;
}

/** Newest `limit` messages, or those that started before `before`. */
export interface TranscriptPage {
  limit: number;
  before?: number;
}

export interface ReconnectTranscript {
  cursor?: number;
  /** Present on a page that omits older messages: they started before this sequence. */
  olderBefore?: number;
  /** Reply originals referenced by this page but outside it. */
  replySources?: FinishedMessage[];
  /** Verified ordinary projection receipts from this exact durable prefix. */
  retractions?: MessageRetraction[];
  messages: FinishedMessage[];
  current: {
    messageId: string;
    replyToMessageId?: string;
    startedSeq?: number;
    blocks: Array<FinishedBlock & { done: boolean }>;
  } | null;
  currents?: Array<{
    messageId: string;
    startedSeq?: number;
    blocks: Array<FinishedBlock & { done: boolean }>;
    symposiumProvenance: SymposiumProvenance;
  }>;
}

export interface FileEntry {
  name: string;
  type: 'file' | 'directory';
  size?: number;
}

export interface AppConfig {
  contextBlocks: Record<string, ContextBlockEntry>;
  fileRoots: string[];
  quickActions?: Array<{ label: string; prompt: string }>;
}

export interface SessionMetaResponse {
  sessionId: string;
  branch: string | null;
  wtId: string | null;
  cwd: string | null;
  mode: string;
  isActive: boolean;
  totalTokens: number;
  totalCostUsd: number;
  numTurns: number;
  telosTaskId: string | null;
}

export interface CalendarData {
  events: CalendarEvent[];
  sprints: SprintInfo[];
}

// ─── Client ──────────────────────────────────────────────────────────────────

/** A configured tool server a running chat started without. `server` is the
 * operator's own configured source name; no peer error text is carried. */
export interface ToolLibraryMissingSource {
  server: string;
  stage: 'connect' | 'list_tools';
  reason: 'timeout' | 'failed';
}
export interface ToolLibraryStatus {
  live: boolean;
  retrying: boolean;
  unavailable: ToolLibraryMissingSource[];
}
/** What the running chat's latest command started without, or with only an
 * older verified knowledge revision. Healthy chats carry no degradation. */
export interface StartupContextStatus {
  live: boolean;
  knowledge?:
    | { state: 'stale'; reason: string; sourceCommit: string; verifiedAt: number }
    | { state: 'omitted'; reason: string };
  project?: { state: 'omitted'; reason: string };
}
const startupReason = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z_]{0,47}$/.test(value);
/** Lenient projection of the server's status (also carried by session metadata). */
export function parseStartupContextStatus(body: unknown): StartupContextStatus | null {
  if (!body || typeof body !== 'object') return null;
  const value = body as Record<string, unknown>;
  if (typeof value.live !== 'boolean') return null;
  const status: StartupContextStatus = { live: value.live };
  const knowledge = value.knowledge as Record<string, unknown> | undefined;
  if (knowledge && startupReason(knowledge.reason)) {
    if (
      knowledge.state === 'stale' &&
      typeof knowledge.sourceCommit === 'string' &&
      /^[a-f0-9]{7,40}$/.test(knowledge.sourceCommit) &&
      typeof knowledge.verifiedAt === 'number' &&
      Number.isFinite(knowledge.verifiedAt)
    )
      status.knowledge = {
        state: 'stale',
        reason: knowledge.reason,
        sourceCommit: knowledge.sourceCommit,
        verifiedAt: knowledge.verifiedAt,
      };
    else if (knowledge.state === 'omitted')
      status.knowledge = { state: 'omitted', reason: knowledge.reason };
  }
  const project = value.project as Record<string, unknown> | undefined;
  if (project?.state === 'omitted' && startupReason(project.reason))
    status.project = { state: 'omitted', reason: project.reason };
  return status;
}
/** Lenient projection of the server's status (also carried by session metadata). */
export function parseToolLibraryStatus(body: unknown): ToolLibraryStatus | null {
  if (!body || typeof body !== 'object') return null;
  const value = body as Partial<ToolLibraryStatus>;
  if (typeof value.live !== 'boolean' || !Array.isArray(value.unavailable)) return null;
  return {
    live: value.live,
    retrying: value.retrying === true,
    unavailable: value.unavailable.filter(
      (source): source is ToolLibraryMissingSource =>
        !!source &&
        typeof source.server === 'string' &&
        source.server.length > 0 &&
        source.server.length <= 200 &&
        (source.stage === 'connect' || source.stage === 'list_tools') &&
        (source.reason === 'timeout' || source.reason === 'failed'),
    ),
  };
}

export class MitzoApiClient {
  readonly collaborations: CollaborationApiClient;
  constructor(private fetch: ApiFetch) {
    this.collaborations = new CollaborationApiClient(fetch);
  }

  private async assertOk(res: Response): Promise<Response> {
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const error: Error & { diagnosticId?: string } = new Error(
        `API ${res.status}: ${body || res.statusText}`,
      );
      // Server failures retain their cause under this reference for operators.
      const diagnosticId = res.headers?.get?.('x-mitzo-diagnostic-id');
      if (diagnosticId) error.diagnosticId = diagnosticId;
      throw error;
    }
    return res;
  }

  // ── Auth ─────────────────────────────────────────────────────────────────

  async checkAuth(): Promise<AuthCheckResult> {
    const res = await this.assertOk(
      await this.fetch('/api/auth/check', { credentials: 'include' }),
    );
    return res.json();
  }

  async login(passphrase: string): Promise<Response> {
    return this.assertOk(
      await this.fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ passphrase }),
      }),
    );
  }

  // ── Sessions ─────────────────────────────────────────────────────────────

  async listSessions(offset?: number): Promise<Session[]> {
    const url = offset ? `/api/sessions?offset=${offset}` : '/api/sessions';
    const res = await this.assertOk(await this.fetch(url, { credentials: 'include' }));
    return res.json();
  }

  /** Chat id and title from the first sessions page (paged or legacy array shape). */
  async listSessionChoices(signal?: AbortSignal): Promise<Array<{ id: string; summary: string }>> {
    const res = await this.assertOk(
      await this.fetch('/api/sessions', { credentials: 'include', signal }),
    );
    const body: unknown = await res.json();
    const list = Array.isArray(body) ? body : (body as { sessions?: unknown } | null)?.sessions;
    if (!Array.isArray(list)) throw Error('Invalid sessions response');
    // An untitled chat (no string summary) remains selectable; callers label it.
    return list
      .filter((item): item is { id: string; summary?: unknown } => typeof item?.id === 'string')
      .map(({ id, summary }) => ({ id, summary: typeof summary === 'string' ? summary : '' }));
  }

  // ── Terminals ────────────────────────────────────────────────────────────

  /** Plain pane text with retained history for copying; never terminal escapes. */
  async getTerminalText(
    terminalId: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; truncated: boolean }> {
    const res = await this.assertOk(
      await this.fetch(`/api/terminals/${encodeURIComponent(terminalId)}/text`, {
        credentials: 'include',
        signal,
      }),
    );
    const body: unknown = await res.json();
    const text = (body as { text?: unknown } | null)?.text;
    if (typeof text !== 'string') throw Error('Invalid terminal output');
    return { text, truncated: (body as { truncated?: unknown }).truncated === true };
  }

  async getSessionMessages(
    sessionId: string,
    signal?: AbortSignal,
    throughSeq?: number,
  ): Promise<FinishedMessage[]> {
    const query = throughSeq === undefined ? '' : `?throughSeq=${throughSeq}`;
    const res = await this.assertOk(
      await this.fetch(`/api/sessions/${sessionId}/messages${query}`, {
        credentials: 'include',
        signal,
      }),
    );
    return res.json();
  }

  async getReconnectTranscript(
    sessionId: string,
    throughSeq: number,
    signal?: AbortSignal,
    page?: TranscriptPage,
  ): Promise<ReconnectTranscript> {
    return this.readTranscript(
      `/api/sessions/${sessionId}/messages?throughSeq=${throughSeq}${pageQuery(page)}`,
      signal,
    );
  }

  async getSessionTranscript(
    sessionId: string,
    signal?: AbortSignal,
    page?: TranscriptPage,
  ): Promise<ReconnectTranscript> {
    return this.readTranscript(
      `/api/sessions/${sessionId}/messages?transcript=1${pageQuery(page)}`,
      signal,
    );
  }

  /** Retained completed ordinary text only. Old arrays/SDK restore are not source proof. */
  async getDurableSessionTranscript(sessionId: string, signal?: AbortSignal) {
    const id = CollaborationDurableTranscriptSchema.shape.sourceConversationId.parse(sessionId);
    return this.readTranscriptResponse(
      `/api/sessions/${encodeURIComponent(id)}/messages?transcript=durable`,
      signal,
      async (response, requestSignal) => {
        requestSignal.throwIfAborted();
        const reader = response.body?.getReader();
        if (!reader) throw new Error('Invalid durable transcript');
        const cancel = () => {
          void reader.cancel().catch(() => {});
        };
        requestSignal.addEventListener('abort', cancel, { once: true });
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let bytes = 0;
        let text = '';
        try {
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            bytes += part.value.byteLength;
            if (bytes > COLLABORATION_DURABLE_TRANSCRIPT_MAX_WIRE_BYTES)
              throw new Error('Durable transcript exceeds byte limit');
            text += decoder.decode(part.value, { stream: true });
          }
          text += decoder.decode();
          const result = CollaborationDurableTranscriptSchema.parse(JSON.parse(text));
          if (result.sourceConversationId !== id)
            throw new Error('Durable source identity changed');
          return result;
        } finally {
          requestSignal.removeEventListener('abort', cancel);
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      },
    );
  }

  private readTranscript(url: string, signal?: AbortSignal): Promise<ReconnectTranscript> {
    return this.readTranscriptResponse(url, signal, async (response) =>
      this.normalizeTranscript(await response.json()),
    );
  }

  /** Bound fetch, error bodies and JSON parsing even for transports ignoring AbortSignal. */
  private async readTranscriptResponse<T>(
    url: string,
    signal: AbortSignal | undefined,
    read: (response: Response, requestSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw new DOMException('Transcript request cancelled', 'AbortError');
    const controller = new AbortController();
    let rejectRead!: (error: Error) => void;
    const stopped = new Promise<never>((_, reject) => {
      rejectRead = reject;
    });
    const cancel = () => {
      controller.abort();
      rejectRead(new DOMException('Transcript request cancelled', 'AbortError'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(() => {
      controller.abort();
      rejectRead(new Error('Transcript request timed out'));
    }, 30_000);
    try {
      return await Promise.race([
        (async () => {
          const response = await this.assertOk(
            await this.fetch(url, {
              credentials: 'include',
              signal: controller.signal,
            }),
          );
          return read(response, controller.signal);
        })(),
        stopped,
      ]);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
    }
  }

  private normalizeTranscript(body: unknown): ReconnectTranscript {
    // Old server releases returned an array at this endpoint.
    if (Array.isArray(body))
      return { messages: body as FinishedMessage[], current: null, currents: [] };
    if (!body || typeof body !== 'object' || !Array.isArray((body as ReconnectTranscript).messages))
      throw new Error('Invalid reconnect transcript');
    const transcript = body as ReconnectTranscript;
    const currents = transcript.currents ?? [];
    if (!Array.isArray(currents)) throw new Error('Invalid reconnect seat currents');
    if (
      transcript.olderBefore !== undefined &&
      (!Number.isSafeInteger(transcript.olderBefore) || transcript.olderBefore < 1)
    )
      throw new Error('Invalid transcript page boundary');
    if (transcript.replySources !== undefined && !Array.isArray(transcript.replySources))
      throw new Error('Invalid transcript reply sources');
    for (const message of [...transcript.messages, ...(transcript.replySources ?? [])]) {
      if (
        !message ||
        typeof message.messageId !== 'string' ||
        !Array.isArray(message.blocks) ||
        ('symposiumProvenance' in message &&
          !SymposiumProvenanceSchema.safeParse(message.symposiumProvenance).success)
      )
        throw new Error('Invalid reconnect finished message');
    }
    const ids = new Set(
      transcript.messages.map((message) =>
        messageIdentity(message.messageId, message.symposiumProvenance),
      ),
    );
    if (transcript.current) ids.add(messageIdentity(transcript.current.messageId));
    const seats = new Set<string>();
    for (const current of currents) {
      const provenance = SymposiumProvenanceSchema.safeParse(current.symposiumProvenance);
      if (
        !provenance.success ||
        typeof current.messageId !== 'string' ||
        !current.messageId ||
        !Array.isArray(current.blocks) ||
        (current.startedSeq !== undefined &&
          (!Number.isSafeInteger(current.startedSeq) || current.startedSeq < 0)) ||
        ids.has(
          messageIdentity(current.messageId, provenance.success ? provenance.data : undefined),
        ) ||
        seats.has(
          JSON.stringify([provenance.data.seatId, provenance.data.membershipGeneration ?? null]),
        )
      )
        throw new Error('Invalid reconnect seat current');
      ids.add(messageIdentity(current.messageId, provenance.data));
      seats.add(
        JSON.stringify([provenance.data.seatId, provenance.data.membershipGeneration ?? null]),
      );
    }
    if (
      transcript.cursor !== undefined &&
      (!Number.isSafeInteger(transcript.cursor) || transcript.cursor < 0)
    )
      throw new Error('Invalid transcript cursor');
    const retractions = transcript.retractions;
    if (retractions !== undefined && !Array.isArray(retractions))
      throw new Error('Invalid transcript retractions');
    return {
      ...transcript,
      currents,
      ...(retractions
        ? {
            retractions: retractions.map((target) => {
              if (
                !target ||
                typeof target !== 'object' ||
                'seatId' in target ||
                'symposiumProvenance' in target
              )
                throw new Error('Invalid ordinary transcript retraction');
              return MessageRetractionSchema.parse(target);
            }),
          }
        : {}),
    };
  }

  async getSessionMeta(sessionId: string): Promise<SessionMetaResponse | null> {
    const res = await this.fetch(`/api/sessions/${sessionId}/meta`, { credentials: 'include' });
    if (!res.ok) return null;
    return res.json();
  }

  /** The running chat's Tool Library sources that discovery omitted. */
  async getToolLibraryStatus(sessionId: string, signal?: AbortSignal): Promise<ToolLibraryStatus> {
    const res = await this.assertOk(
      await this.fetch(`/api/sessions/${encodeURIComponent(sessionId)}/tool-library`, {
        credentials: 'include',
        signal,
      }),
    );
    const status = parseToolLibraryStatus(await res.json());
    if (!status) throw Error('Invalid Tool Library status');
    return status;
  }

  /** What the running chat's latest command started without, if anything. */
  async getStartupContextStatus(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<StartupContextStatus> {
    const res = await this.assertOk(
      await this.fetch(`/api/sessions/${encodeURIComponent(sessionId)}/startup-context`, {
        credentials: 'include',
        signal,
      }),
    );
    const status = parseStartupContextStatus(await res.json());
    if (!status) throw Error('Invalid startup context status');
    return status;
  }

  /** Rediscover only the omitted sources. A refusal keeps its explanation and
   * the server's current status, so the missing tools stay visible. */
  async retryToolLibrary(
    sessionId: string,
  ): Promise<{ ok: boolean; status: ToolLibraryStatus | null; error?: string }> {
    const res = await this.fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/tool-library/retry`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: '{}',
      },
    );
    const body = (await res.json().catch(() => null)) as {
      error?: unknown;
      status?: unknown;
    } | null;
    return res.ok
      ? { ok: true, status: parseToolLibraryStatus(body) }
      : {
          ok: false,
          status: parseToolLibraryStatus(body?.status),
          ...(typeof body?.error === 'string' ? { error: body.error } : {}),
        };
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.assertOk(
      await this.fetch(`/api/sessions/${sessionId}`, {
        method: 'DELETE',
        credentials: 'include',
      }),
    );
  }

  async deleteAllSessions(): Promise<void> {
    await this.assertOk(
      await this.fetch('/api/sessions', {
        method: 'DELETE',
        credentials: 'include',
      }),
    );
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.assertOk(
      await this.fetch(`/api/sessions/${sessionId}/rename`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ title }),
      }),
    );
  }

  // ── Chat runtime ─────────────────────────────────────────────────────────

  /**
   * The Local configuration inventory (accounts, targets and routes) with
   * workspace defaults applied. Returned unparsed; callers validate it
   * against their own inventory schema.
   */
  async readLocalInventory(signal?: AbortSignal): Promise<unknown> {
    const res = await this.assertOk(
      await this.fetch('/api/chat/runtime/capabilities?workspaceDefaults=1', {
        credentials: 'include',
        signal,
      }),
    );
    return res.json();
  }

  // ── Config ───────────────────────────────────────────────────────────────

  async getConfig(): Promise<AppConfig> {
    const res = await this.assertOk(await this.fetch('/api/config', { credentials: 'include' }));
    return res.json();
  }

  async getVersion(): Promise<VersionInfo> {
    const res = await this.assertOk(await this.fetch('/api/version', { credentials: 'include' }));
    return res.json();
  }

  /**
   * Whether this client's bundled build is older than the server's release
   * (the iOS app keeps the web assets of its TestFlight build).
   */
  async getClientBuildStatus(sha: string, signal?: AbortSignal): Promise<ClientBuildStatus> {
    const res = await this.assertOk(
      await this.fetch(`/api/version/client?sha=${encodeURIComponent(sha)}`, {
        credentials: 'include',
        signal,
      }),
    );
    const body: unknown = await res.json();
    const value = body as Partial<ClientBuildStatus> | null;
    if (
      !value ||
      !['current', 'behind', 'unknown'].includes(value.status as string) ||
      !(value.server === null || typeof value.server === 'string')
    )
      throw new Error('Mitzo returned a build status this app can’t read.');
    return { status: value.status!, server: value.server };
  }

  async checkForUpdate(): Promise<{ updateAvailable: boolean; latestVersion?: string }> {
    const res = await this.assertOk(
      await this.fetch('/api/version/check', {
        method: 'POST',
        credentials: 'include',
      }),
    );
    return res.json();
  }

  // ── Files ────────────────────────────────────────────────────────────────

  async getFileRoots(): Promise<string[]> {
    const res = await this.assertOk(
      await this.fetch('/api/files/roots', { credentials: 'include' }),
    );
    return res.json();
  }

  async getGitInfo(): Promise<GitInfo> {
    const res = await this.assertOk(await this.fetch('/api/git/info', { credentials: 'include' }));
    return res.json();
  }

  async listDirectory(dir: string, root?: string): Promise<FileEntry[]> {
    const params = new URLSearchParams({ dir });
    if (root) params.set('root', root);
    const res = await this.assertOk(
      await this.fetch(`/api/files?${params}`, { credentials: 'include' }),
    );
    return res.json();
  }

  async readFile(path: string): Promise<string> {
    const params = new URLSearchParams({ path });
    const res = await this.assertOk(
      await this.fetch(`/api/files/read?${params}`, { credentials: 'include' }),
    );
    return res.text();
  }

  async writeFile(path: string, content: string, expectedContent: string): Promise<void> {
    await this.assertOk(
      await this.fetch('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ path, content, expectedContent }),
      }),
    );
  }

  // ── Tasks & Loop ─────────────────────────────────────────────────────────

  async getTasks(): Promise<Task[]> {
    const res = await this.assertOk(await this.fetch('/api/tasks', { credentials: 'include' }));
    const data = await res.json();
    return Array.isArray(data) ? data : (data.tasks ?? []);
  }

  async createTask(input: Partial<Task>): Promise<Task> {
    const res = await this.assertOk(
      await this.fetch('/api/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(input),
      }),
    );
    return res.json();
  }

  async updateTask(taskId: string, update: Partial<Task>): Promise<Task> {
    const res = await this.assertOk(
      await this.fetch(`/api/tasks/${taskId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(update),
      }),
    );
    return res.json();
  }

  async deleteTask(taskId: string): Promise<void> {
    await this.assertOk(
      await this.fetch(`/api/tasks/${taskId}`, {
        method: 'DELETE',
        credentials: 'include',
      }),
    );
  }

  async approveTask(taskId: string): Promise<void> {
    await this.assertOk(
      await this.fetch(`/api/tasks/${taskId}/approve`, {
        method: 'POST',
        credentials: 'include',
      }),
    );
  }

  async rejectTask(taskId: string, feedback: string): Promise<void> {
    await this.assertOk(
      await this.fetch(`/api/tasks/${taskId}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ feedback }),
      }),
    );
  }

  async getLoopStatus(): Promise<{
    state: string;
    goalId: string | null;
    activeTaskId?: string | null;
    progress?: { completed: number; total: number } | null;
    specMode?: boolean;
    awaitingApproval?: boolean;
    spawnEnabled?: boolean;
  }> {
    const res = await this.assertOk(
      await this.fetch('/api/loop/status', { credentials: 'include' }),
    );
    return res.json();
  }

  async startLoop(goalId: string, specMode?: boolean, sessionId?: string): Promise<void> {
    await this.assertOk(
      await this.fetch('/api/loop/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ goalId, specMode, sessionId }),
      }),
    );
  }

  async pauseLoop(): Promise<void> {
    await this.assertOk(
      await this.fetch('/api/loop/pause', { method: 'POST', credentials: 'include' }),
    );
  }

  async resumeLoop(): Promise<void> {
    await this.assertOk(
      await this.fetch('/api/loop/resume', { method: 'POST', credentials: 'include' }),
    );
  }

  async stopLoop(): Promise<void> {
    await this.assertOk(
      await this.fetch('/api/loop/stop', { method: 'POST', credentials: 'include' }),
    );
  }

  async setSpawnEnabled(enabled: boolean): Promise<void> {
    await this.assertOk(
      await this.fetch('/api/loop/spawn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ enabled }),
      }),
    );
  }

  async approveSpec(): Promise<void> {
    await this.assertOk(
      await this.fetch('/api/loop/spec/approve', { method: 'POST', credentials: 'include' }),
    );
  }

  async rejectSpec(): Promise<void> {
    await this.assertOk(
      await this.fetch('/api/loop/spec/reject', { method: 'POST', credentials: 'include' }),
    );
  }

  // ── Todos ────────────────────────────────────────────────────────────────

  async getTodos(profile?: string): Promise<{ items: TodoItem[]; profiles: string[] }> {
    const url = profile ? `/api/todos?profile=${encodeURIComponent(profile)}` : '/api/todos';
    const res = await this.assertOk(await this.fetch(url, { credentials: 'include' }));
    return res.json();
  }

  async createTodo(summary: string, profile: string, parentId?: string): Promise<TodoItem> {
    const res = await this.assertOk(
      await this.fetch('/api/todos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ summary, profile, parentId }),
      }),
    );
    return res.json();
  }

  async createTodoOutcome(input: {
    summary: string;
    intent: string;
    rationale: string;
    acceptanceCriteria: string[];
    milestones: string[];
    profile: string;
    idempotencyKey: string;
  }): Promise<TodoItem> {
    const res = await this.assertOk(
      await this.fetch('/api/todos/outcomes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(input),
      }),
    );
    const result = (await res.json()) as { item: TodoItem };
    return result.item;
  }

  async todoAction(todoId: string, action: string, days?: number): Promise<void> {
    await this.assertOk(
      await this.fetch(`/api/todos/${todoId}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ action, days }),
      }),
    );
  }

  // ── Calendar ─────────────────────────────────────────────────────────────

  async getCalendar(date: string, days: number): Promise<CalendarData> {
    const params = new URLSearchParams({ date, days: String(days) });
    const res = await this.assertOk(
      await this.fetch(`/api/calendar?${params}`, { credentials: 'include' }),
    );
    return res.json();
  }

  // ── Inbox ────────────────────────────────────────────────────────────────

  async getInbox(): Promise<InboxItem[]> {
    const res = await this.assertOk(await this.fetch('/api/inbox', { credentials: 'include' }));
    return res.json();
  }

  async getInboxItem(filename: string): Promise<string> {
    const res = await this.assertOk(
      await this.fetch(`/api/inbox/${filename}`, { credentials: 'include' }),
    );
    return res.text();
  }

  async approveInboxItem(filename: string): Promise<void> {
    await this.assertOk(
      await this.fetch(`/api/inbox/${filename}/approve`, {
        method: 'POST',
        credentials: 'include',
      }),
    );
  }

  async deleteInboxItem(filename: string): Promise<void> {
    await this.assertOk(
      await this.fetch(`/api/inbox/${filename}`, {
        method: 'DELETE',
        credentials: 'include',
      }),
    );
  }

  // ── Skills ───────────────────────────────────────────────────────────────

  async getSkills(cwd?: string): Promise<SkillMetadata[]> {
    const url = cwd ? `/api/skills?cwd=${encodeURIComponent(cwd)}` : '/api/skills';
    const res = await this.assertOk(await this.fetch(url, { credentials: 'include' }));
    return res.json();
  }
}
