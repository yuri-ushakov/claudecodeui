import fsSync, { type Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { contextCompactionsDb, sessionsDb } from '@/modules/database/index.js';
import type { AnyRecord, ContextUsageSample } from '@/shared/index.js';
import { AppError, getOpenCodeDatabasePath } from '@/shared/utils.js';

import { claudeBoundaryKey, claudeCompaction } from '../list/claude/claude-compaction.provider.js';
import { createCodexCompactionReader } from '../list/codex/codex-rollout-compaction.js';
import { antigravityCompaction, getAntigravityTranscriptPath, isAntigravityCompactBoundary } from '../list/antigravity/antigravity-compaction.provider.js';

type SessionRow = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

type FileTail = {
  content: string;
  /** True when `content` is the whole file, not just its trailing bytes. */
  isComplete: boolean;
};

type ProviderTokenUsageServiceDependencies = {
  getSessionById: (sessionId: string) => SessionRow | null | undefined;
  getHomeDirectory: () => string;
  getOpenCodeDatabasePath: () => string;
  fileExists: (filePath: string) => boolean;
  readDirectory: (directoryPath: string) => Promise<Dirent[]>;
  readTextFile: (filePath: string) => Promise<string>;
  readTextFileTail: (filePath: string, maxBytes: number) => Promise<FileTail>;
  getClaudeContextWindow: () => string | undefined;
  getReportedClaudeContextWindow: (providerSessionId: string) => number | undefined;
  isProviderSessionSuperseded: (providerSessionId: string, provider: string) => boolean;
  /** Whether the session has earlier parts its context was cleared off. */
  hasClearedContext: (sessionId: string) => boolean;
  probeAntigravityVersion: () => Promise<string | null>;
  getContextEpoch: (sessionId: string) => number;
  getAntigravityCompaction: (sessionId: string, nativeId: string) => boolean;
};

type TokenUsageResult = {
  used: number;
  total?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  breakdown: {
    input: number;
    output: number;
  };
  unsupported?: boolean;
  message?: string;
  contextUsage?: ContextUsageSample;
};

type OpenCodeTokenRow = {
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
};

/**
 * Both JSONL usage readers below only need the newest usage row, which sits at
 * or near the end of the transcript. Reading just this much of the tail keeps
 * a session-open usage lookup O(1) in the transcript's size; the rare tail
 * with no usage row at all falls back to the full read.
 */
const TOKEN_USAGE_TAIL_BYTES = 4 * 1024 * 1024;

const defaultDependencies: ProviderTokenUsageServiceDependencies = {
  getSessionById: (sessionId) => sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId),
  getHomeDirectory: () => os.homedir(),
  getOpenCodeDatabasePath,
  fileExists: (filePath) => fsSync.existsSync(filePath),
  readDirectory: (directoryPath) => fsp.readdir(directoryPath, { withFileTypes: true }),
  readTextFile: (filePath) => fsp.readFile(filePath, 'utf8'),
  readTextFileTail: async (filePath, maxBytes) => {
    const handle = await fsp.open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      if (size <= maxBytes) {
        return { content: await handle.readFile({ encoding: 'utf8' }), isComplete: true };
      }

      const buffer = Buffer.alloc(maxBytes);
      await handle.read(buffer, 0, maxBytes, size - maxBytes);
      const content = buffer.toString('utf8');
      // The window almost never starts on a row boundary; dropping everything
      // up to the first newline discards the partial row (and any split
      // multi-byte character with it).
      const firstNewline = content.indexOf('\n');
      return {
        content: firstNewline === -1 ? '' : content.slice(firstNewline + 1),
        isComplete: false,
      };
    } finally {
      await handle.close();
    }
  },
  getClaudeContextWindow: () => process.env.CONTEXT_WINDOW,
  getReportedClaudeContextWindow: (providerSessionId) => getReportedClaudeContextWindow(providerSessionId),
  isProviderSessionSuperseded: (providerSessionId, provider) =>
    sessionsDb.isProviderSessionSuperseded(providerSessionId, provider),
  hasClearedContext: (sessionId) => sessionsDb.getClearedContextSegments(sessionId).length > 0,
  probeAntigravityVersion: () => antigravityCompaction.probe(),
  getContextEpoch: (sessionId) => contextCompactionsDb.epoch(sessionId),
  getAntigravityCompaction: (sessionId, nativeId) => {
    const operation = contextCompactionsDb.latest(sessionId);
    return operation?.target.nativeId === nativeId
      && (operation.phase === 'uncertain' || operation.boundary !== null);
  },
};

/**
 * Context windows the Claude SDK reported per provider session id.
 *
 * The SDK states the real window of the model that served a turn only in the
 * turn's `result.modelUsage[model].contextWindow`; the transcript records the
 * model id at most, and an id cannot tell a 200K from a 1M variant, nor what a
 * self-hosted model behind ANTHROPIC_BASE_URL allows. Remembering the reported
 * value lets the history-derived usage show the same window the live counter
 * did. It is process memory on purpose: after a restart the counter falls back
 * to CONTEXT_WINDOW until the session's next turn reports again.
 */
const reportedClaudeContextWindows = new Map<string, number>();

/** One number per session; the cap only bounds a long-lived server's memory. */
const MAX_REPORTED_CLAUDE_CONTEXT_WINDOWS = 1000;

/**
 * Used by the Claude runtime provider to record the window the SDK reported for
 * a session's turn. Non-positive or non-numeric values are ignored so a build
 * that reports no window never overwrites one that did.
 */
export function rememberClaudeContextWindow(providerSessionId: string, contextWindow: number): void {
  if (!providerSessionId || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return;
  }

  // Re-insert so the most recently reported sessions are the last evicted.
  reportedClaudeContextWindows.delete(providerSessionId);
  reportedClaudeContextWindows.set(providerSessionId, contextWindow);
  if (reportedClaudeContextWindows.size > MAX_REPORTED_CLAUDE_CONTEXT_WINDOWS) {
    const oldestSessionId = reportedClaudeContextWindows.keys().next().value;
    if (oldestSessionId !== undefined) {
      reportedClaudeContextWindows.delete(oldestSessionId);
    }
  }
}

/**
 * Used by the Claude runtime provider (a resumed run starts from the window its
 * session last reported), the Claude history reader, and this service's usage
 * lookup. Returns undefined when no run has reported a window for the session.
 */
export function getReportedClaudeContextWindow(providerSessionId: string | null | undefined): number | undefined {
  return providerSessionId ? reportedClaudeContextWindows.get(providerSessionId) : undefined;
}

function readUsageNumber(value: unknown): number {
  const parsedValue = Number(value);
  return Number.isFinite(parsedValue) ? parsedValue : 0;
}

async function findCodexSessionFile(
  directoryPath: string,
  providerSessionId: string,
  dependencies: ProviderTokenUsageServiceDependencies,
): Promise<string | null> {
  let entries: Dirent[];
  try {
    entries = await dependencies.readDirectory(directoryPath);
  } catch {
    // Codex session folders are date-partitioned and can disappear while a
    // cleanup is running. An unreadable branch is simply not a match.
    return null;
  }

  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      const nestedMatch = await findCodexSessionFile(entryPath, providerSessionId, dependencies);
      if (nestedMatch) {
        return nestedMatch;
      }
      continue;
    }

    if (entry.name.includes(providerSessionId) && entry.name.endsWith('.jsonl')) {
      return entryPath;
    }
  }

  return null;
}

/** A native boundary discards occupancy until that context receives its own sample. */
function afterNativeBoundary(sample: ContextUsageSample, boundary: AnyRecord): ContextUsageSample {
  const timestamp = typeof boundary.timestamp === 'string' ? Date.parse(boundary.timestamp) : NaN;
  return {
    ...sample, contextEpoch: Number.isFinite(timestamp) ? Math.max(sample.contextEpoch + 1, timestamp) : sample.contextEpoch + 1,
    used: null, sampledAt: null, state: 'stale', reason: 'AWAITING_FRESH_CONTEXT',
  };
}

/** Live, history and GET use the same ordered rollout window for occupancy and model identity. */
function findCodexTokenUsage(
  fileContent: string, position?: Pick<ContextUsageSample, 'providerSessionId' | 'contextEpoch'> & { model?: string | null },
) {
  let result: TokenUsageResult | null = null;
  let sample = position ? codexContextUsage(null, position, null) : undefined;
  let model: string | undefined;
  let waitingForSample = false;
  let activeTurn = false;
  let pendingSample: ContextUsageSample | undefined;
  const readBoundary = createCodexCompactionReader();
  for (const line of fileContent.split('\n')) {
    if (!line.trim()) continue;
    let entry: AnyRecord;
    try { entry = JSON.parse(line); } catch {
      if (sample) sample = contextUsageSample({ ...sample, used: null, sampledAt: null });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const event = entry.type === 'event_msg' ? entry.payload : null;
    if (readBoundary(entry) && sample) {
      sample = afterNativeBoundary(sample, entry);
      waitingForSample = true;
      pendingSample = undefined;
    } else if (entry.type === 'turn_context' && typeof entry.payload?.model === 'string') {
      if (sample && model && model !== entry.payload.model) {
        sample = contextUsageSample({ ...sample, used: null, window: null, sampledAt: null });
        pendingSample = undefined;
      }
      model = entry.payload.model;
    }
    if (event?.type === 'task_started') {
      activeTurn = true;
      pendingSample = undefined;
    } else if (event?.type === 'task_complete' || event?.type === 'turn_aborted') {
      activeTurn = false;
      if (event.type === 'task_complete' && pendingSample) sample = pendingSample;
      pendingSample = undefined;
    }
    const info = event?.type === 'token_count' ? event.info : null;
    if (!info) continue;

    const inputTokens = readUsageNumber(info.total_token_usage?.input_tokens);
    const outputTokens = readUsageNumber(info.total_token_usage?.output_tokens);
    result = {
      used: readUsageNumber(info.total_token_usage?.total_tokens) || inputTokens + outputTokens,
      total: readUsageNumber(info.model_context_window) || 200_000,
      inputTokens, outputTokens, breakdown: { input: inputTokens, output: outputTokens },
    };
    if (sample) {
      const next = codexContextUsage(info, {
        providerSessionId: sample.providerSessionId, contextEpoch: sample.contextEpoch,
      }, entry.timestamp ?? null);
      if (position?.model && model !== position.model) {
        sample = contextUsageSample({ ...next, used: null, window: null, sampledAt: null, reason: 'MODEL_UNVERIFIED' });
      } else if (activeTurn && !waitingForSample) {
        pendingSample = next;
      } else {
        sample = next;
      }
      waitingForSample = false;
    }
  }
  const usage = result || sample
    ? { ...(result ?? emptyCodexTokenUsage()), ...(sample ? { contextUsage: sample } : {}) }
    : null;
  return { model, usage };
}

function emptyCodexTokenUsage(): TokenUsageResult {
  return {
    used: 0,
    total: 200_000,
    inputTokens: 0,
    outputTokens: 0,
    breakdown: { input: 0, output: 0 },
  };
}

/**
 * Latest context-window usage from a Claude transcript's already-parsed rows.
 *
 * Exported because the session-messages reader hands the same usage back on
 * every history page, the way the Codex and OpenCode readers do. Without that,
 * a Claude session's counter only moved when the session was reselected, and
 * the store's "this provider reports no usage" path overwrote it with zero.
 *
 * Reads the newest assistant turn only: `input_tokens + cache_read +
 * cache_creation` is that one request's whole prompt, i.e. what the context
 * window currently holds. Summing turns would count the same cached prefix
 * once per turn.
 *
 * The total is the window the SDK reported for the session when there is one,
 * and the CONTEXT_WINDOW setting otherwise.
 */
export function summarizeClaudeTokenUsage(
  entries: AnyRecord[],
  configuredContextWindow: string | undefined = process.env.CONTEXT_WINDOW,
  reportedContextWindow?: number,
  position?: Pick<ContextUsageSample, 'providerSessionId' | 'contextEpoch'>,
): TokenUsageResult {
  let sampledAt: string | null = null;
  let sample = position ? contextUsageSample({
    ...position, used: null, window: reportedContextWindow ?? null, sampledAt: null, source: 'claude.transcript',
  }) : undefined;
  let boundary = entries.length - 1;
  while (boundary >= 0 && !claudeBoundaryKey(entries[boundary])) boundary -= 1;
  if (boundary >= 0 && sample) sample = afterNativeBoundary(sample, entries[boundary]);
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;

  for (let index = entries.length - 1; index > boundary; index -= 1) {
    const entry = entries[index];
    // A subagent's turns report the subagent's context window, not this
    // conversation's; reading one makes the counter drop to the subagent's
    // number and bounce back on the next main-thread turn.
    if (entry?.isSidechain === true) {
      continue;
    }

    const usage = entry?.type === 'assistant' ? entry.message?.usage : null;
    if (!usage) {
      continue;
    }

    const directInputTokens = readUsageNumber(usage.input_tokens ?? usage.inputTokens);
    const rowCacheReadTokens = readUsageNumber(
      usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cacheReadTokens,
    );
    const rowCacheCreationTokens = readUsageNumber(
      usage.cache_creation_input_tokens
        ?? usage.cacheCreationInputTokens
        ?? usage.cacheCreationTokens,
    );
    const rowInputTokens = directInputTokens + rowCacheReadTokens + rowCacheCreationTokens;
    const rowOutputTokens = readUsageNumber(usage.output_tokens ?? usage.outputTokens);

    // `<synthetic>` rows — interrupts, API errors, "No response requested" —
    // are written with an all-zero usage block rather than none at all. They
    // never carried a prompt, so treating one as the newest turn zeroed a
    // counter that a live event had just set correctly.
    if (rowInputTokens === 0 && rowOutputTokens === 0) {
      continue;
    }

    cacheReadTokens = rowCacheReadTokens;
    cacheCreationTokens = rowCacheCreationTokens;
    inputTokens = rowInputTokens;
    outputTokens = rowOutputTokens;
    sampledAt = entry.timestamp ?? null;
    break;
  }

  const parsedContextWindow = Number.parseInt(configuredContextWindow ?? '', 10);
  const configuredOrDefaultContextWindow = Number.isFinite(parsedContextWindow) ? parsedContextWindow : 160_000;
  const contextWindow = reportedContextWindow && reportedContextWindow > 0
    ? reportedContextWindow
    : configuredOrDefaultContextWindow;
  const cacheTokens = cacheReadTokens + cacheCreationTokens;

  return {
    used: inputTokens + outputTokens,
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens,
    breakdown: { input: inputTokens, output: outputTokens },
    ...(sample ? { contextUsage: inputTokens + outputTokens
      ? contextUsageSample({ ...sample, used: inputTokens + outputTokens, sampledAt, reason: undefined })
      : sample } : {}),
  };
}

function parseClaudeUsageEntries(fileContent: string): AnyRecord[] {
  const entries: AnyRecord[] = [];
  for (const line of fileContent.trim().split('\n')) {
    try {
      entries.push(JSON.parse(line) as AnyRecord);
    } catch {
      // Skip malformed lines without discarding usage from earlier messages.
    }
  }
  return entries;
}

function claudeEntriesHaveUsage(entries: AnyRecord[]): boolean {
  return entries.some((entry) => entry?.type === 'assistant' && entry.message?.usage);
}

function readOpenCodeTokenUsage(databasePath: string, providerSessionId: string): TokenUsageResult {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const columns = database.prepare('PRAGMA table_info(session)').all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((column) => column.name));
    const requiredColumns = [
      'tokens_input',
      'tokens_output',
      'tokens_reasoning',
      'tokens_cache_read',
      'tokens_cache_write',
    ];

    if (!requiredColumns.every((column) => columnNames.has(column))) {
      return {
        used: 0,
        inputTokens: 0,
        outputTokens: 0,
        breakdown: { input: 0, output: 0 },
        unsupported: true,
        message: 'Token usage tracking is not available in this OpenCode database schema',
      };
    }

    const row = database.prepare(`
      SELECT
        tokens_input AS inputTokens,
        tokens_output AS outputTokens,
        tokens_reasoning AS reasoningTokens,
        tokens_cache_read AS cacheReadTokens,
        tokens_cache_write AS cacheWriteTokens
      FROM session
      WHERE id = ?
    `).get(providerSessionId) as OpenCodeTokenRow | undefined;

    if (!row) {
      throw new AppError('OpenCode session was not found.', {
        code: 'OPENCODE_SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const inputTokens = readUsageNumber(row.inputTokens) + readUsageNumber(row.cacheReadTokens);
    const outputTokens = readUsageNumber(row.outputTokens);
    const used = readUsageNumber(row.inputTokens)
      + outputTokens
      + readUsageNumber(row.reasoningTokens)
      + readUsageNumber(row.cacheReadTokens)
      + readUsageNumber(row.cacheWriteTokens);

    return {
      used,
      inputTokens,
      outputTokens,
      breakdown: { input: inputTokens, output: outputTokens },
    };
  } finally {
    database.close();
  }
}

/**
 * Creates the provider token-usage service used by the provider routes. The
 * provider test suite supplies isolated filesystem and session dependencies so
 * every calculator can be exercised without touching a developer's real data.
 */
export function createProviderTokenUsageService(
  dependencyOverrides: Partial<ProviderTokenUsageServiceDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };
  const resolveCodexTranscriptPath = (nativeId: string) => findCodexSessionFile(
    path.join(process.env.CODEX_HOME ?? path.join(dependencies.getHomeDirectory(), '.codex'), 'sessions'),
    nativeId,
    dependencies,
  );

  async function readCodexTokenUsage(
    file: string, maxBytes: number, position?: Parameters<typeof findCodexTokenUsage>[1],
  ): Promise<TokenUsageResult | null> {
    let tail = await dependencies.readTextFileTail(file, maxBytes);
    let parsed = findCodexTokenUsage(tail.content, position);
    // A large tool response can push turn_context or the pre-boundary window out of the live tail.
    if (!tail.isComplete && maxBytes < TOKEN_USAGE_TAIL_BYTES
      && ((position?.model && !parsed.model) || (parsed.usage?.contextUsage?.state === 'stale'
        && parsed.usage.contextUsage.window === null))) {
      tail = await dependencies.readTextFileTail(file, TOKEN_USAGE_TAIL_BYTES);
      parsed = findCodexTokenUsage(tail.content, position);
    }
    if (!tail.isComplete && ((position?.model && !parsed.model) || !parsed.usage)) {
      parsed = findCodexTokenUsage(await dependencies.readTextFile(file), position);
    }
    return parsed.usage;
  }

  return {
    /** The Codex compaction adapter resolves the rollout before the indexer records its path. */
    resolveCodexTranscriptPath,
    /** Runtime and compaction read occupancy from the current native segment, including unindexed transcripts. */
    async readCurrentCodexContextUsage(sessionId: string, nativeId: string, startedAt: number, model?: string): Promise<ContextUsageSample | null> {
      const session = dependencies.getSessionById(sessionId);
      if (!session || session.provider_session_id !== nativeId) return null;
      const position = { providerSessionId: nativeId, contextEpoch: dependencies.getContextEpoch(session.session_id) };
      let sample: ContextUsageSample | undefined;
      if (session.provider === 'claude') {
        const file = session.jsonl_path ?? (session.project_path
          ? await claudeCompaction.transcriptPath(nativeId, session.project_path) : null);
        const tail = file && await dependencies.readTextFileTail(file, 256 * 1024).catch(() => null);
        if (tail) sample = summarizeClaudeTokenUsage(parseClaudeUsageEntries(tail.content), dependencies.getClaudeContextWindow(),
          dependencies.getReportedClaudeContextWindow(nativeId), position).contextUsage;
      } else if (session.provider === 'codex') {
        const file = session.jsonl_path ?? await resolveCodexTranscriptPath(nativeId);
        if (file) sample = (await readCodexTokenUsage(file, 256 * 1024, { ...position, model }).catch(() => null))?.contextUsage;
      }
      return sample?.state === 'stale' || (sample?.sampledAt && Date.parse(sample.sampledAt) >= startedAt)
        ? sample : null;
    },

    /**
     * Resolves all provider-specific storage details from one app-facing
     * session id, then returns the latest usage snapshot for that provider.
     */
    async getSessionTokenUsage(sessionId: string, includeContextUsage = false): Promise<
      Omit<Partial<TokenUsageResult>, 'used'> & { used: number | null; contextUsage?: ContextUsageSample }
    > {
      const session = dependencies.getSessionById(sessionId);
      if (!session) {
        throw new AppError(`Session "${sessionId}" was not found.`, {
          code: 'SESSION_NOT_FOUND',
          statusCode: 404,
        });
      }

      sessionId = session.session_id;
      const position = {
        providerSessionId: session.provider_session_id,
        contextEpoch: includeContextUsage ? dependencies.getContextEpoch(sessionId) : 0,
      };
      const withUnknown = (legacy: TokenUsageResult, source: string) => includeContextUsage ? {
        ...legacy, contextUsage: contextUsageSample({ ...position, used: null, window: null, sampledAt: null, source }),
      } : legacy;

      // The fallback covers rows whose provider id was never recorded, and for
      // a session discovered from disk the app id *is* its provider id. That
      // stops being true the moment an edit rewinds the conversation off a
      // thread: until the replacement run announces its own id, the fallback
      // would resolve the retired transcript and report the discarded
      // conversation's usage against an empty one. A session whose context was
      // just cleared is in the same place: nothing has run on the new context
      // yet, so it has used nothing.
      if (
        !session.provider_session_id
        && (
          dependencies.isProviderSessionSuperseded(sessionId, session.provider)
          || dependencies.hasClearedContext(sessionId)
        )
      ) {
        return withUnknown({
          used: 0,
          inputTokens: 0,
          outputTokens: 0,
          breakdown: { input: 0, output: 0 },
        }, session.provider);
      }

      const providerSessionId = session.provider_session_id || sessionId;

      if (session.provider === 'cursor') {
        return withUnknown({
          used: 0,
          total: 0,
          inputTokens: 0,
          outputTokens: 0,
          breakdown: { input: 0, output: 0 },
          unsupported: true,
          message: 'Token usage tracking not available for Cursor sessions',
        }, 'cursor');
      }

      if (session.provider === 'antigravity') {
        const transcriptPath = session.jsonl_path ?? getAntigravityTranscriptPath(providerSessionId);
        const version = await dependencies.probeAntigravityVersion();
        const tail = dependencies.fileExists(transcriptPath)
          ? await dependencies.readTextFileTail(transcriptPath, 256 * 1024).catch(() => null)
          : null;
        const { sample } = readAntigravityContextUsage(tail?.content ?? '', {
          version, providerSessionId, model: session.model, contextEpoch: dependencies.getContextEpoch(sessionId),
          hasCompaction: dependencies.getAntigravityCompaction(sessionId, providerSessionId),
        });
        return { ...sample, contextUsage: sample, ...antigravityLegacyBudget(sample, session.model) };
      }

      if (session.provider === 'opencode') {
        const databasePath = dependencies.getOpenCodeDatabasePath();
        if (!dependencies.fileExists(databasePath)) {
          throw new AppError('OpenCode database was not found.', {
            code: 'OPENCODE_DATABASE_NOT_FOUND',
            statusCode: 404,
          });
        }

        return withUnknown(readOpenCodeTokenUsage(databasePath, providerSessionId), 'opencode.cumulative');
      }

      if (session.provider === 'codex') {
        const indexedFilePath = session.jsonl_path && dependencies.fileExists(session.jsonl_path)
          ? session.jsonl_path
          : null;
        const sessionFilePath = indexedFilePath ?? await resolveCodexTranscriptPath(providerSessionId);

        if (!sessionFilePath) {
          throw new AppError(`Codex session file for "${sessionId}" was not found.`, {
            code: 'CODEX_SESSION_FILE_NOT_FOUND',
            statusCode: 404,
          });
        }

        const identity = includeContextUsage ? { ...position, providerSessionId, model: session.model } : undefined;
        return await readCodexTokenUsage(sessionFilePath, TOKEN_USAGE_TAIL_BYTES, identity)
          ?? withUnknown(emptyCodexTokenUsage(), 'codex.rollout');
      }

      let sessionFilePath = session.jsonl_path;
      if (!sessionFilePath) {
        if (!session.project_path) {
          throw new AppError(`Session file for "${sessionId}" was not found.`, {
            code: 'SESSION_FILE_NOT_FOUND',
            statusCode: 404,
          });
        }

        const encodedProjectPath = session.project_path.replace(/[^a-zA-Z0-9-]/g, '-');
        const projectDirectory = path.join(
          dependencies.getHomeDirectory(),
          '.claude',
          'projects',
          encodedProjectPath,
        );
        sessionFilePath = path.join(projectDirectory, `${providerSessionId}.jsonl`);

        const relativePath = path.relative(path.resolve(projectDirectory), path.resolve(sessionFilePath));
        if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
          throw new AppError('Resolved session path is invalid.', {
            code: 'INVALID_SESSION_PATH',
            statusCode: 400,
          });
        }
      }

      if (!dependencies.fileExists(sessionFilePath)) {
        throw new AppError(`Session file for "${sessionId}" was not found.`, {
          code: 'SESSION_FILE_NOT_FOUND',
          statusCode: 404,
        });
      }

      const tail = await dependencies.readTextFileTail(sessionFilePath, TOKEN_USAGE_TAIL_BYTES);
      let entries = parseClaudeUsageEntries(tail.content);
      if (!claudeEntriesHaveUsage(entries) && !tail.isComplete) {
        entries = parseClaudeUsageEntries(await dependencies.readTextFile(sessionFilePath));
      }
      return summarizeClaudeTokenUsage(
        entries,
        dependencies.getClaudeContextWindow(),
        dependencies.getReportedClaudeContextWindow(providerSessionId),
        includeContextUsage ? { ...position, providerSessionId } : undefined,
      );
    },
  };
}

/**
 * Used by the provider routes to serve token usage from only an app session id.
 */
export const providerTokenUsageService = createProviderTokenUsageService();

/** Normalizes available fields without treating absent usage or estimated capacity as measured. */
export function contextUsageSample(input: Omit<ContextUsageSample, 'state'>): ContextUsageSample {
  const used = input.used !== null && Number.isSafeInteger(input.used) && input.used >= 0 ? input.used : null;
  const window = input.window !== null && Number.isSafeInteger(input.window) && input.window > 0 ? input.window : null;
  const sampledAt = used !== null && input.sampledAt && Number.isFinite(Date.parse(input.sampledAt)) ? input.sampledAt : null;
  return {
    ...input, used, window, sampledAt,
    state: used !== null && window !== null ? 'known' : 'unknown',
    ...(window === null ? { reason: 'MODEL_WINDOW_UNVERIFIED' } : used === null ? { reason: 'USAGE_UNAVAILABLE' } : {}),
  };
}

/** Codex history, live and GET expose last-request usage separately from legacy cumulative totals. */
export function codexContextUsage(
  info: AnyRecord | null,
  position: Pick<ContextUsageSample, 'providerSessionId' | 'contextEpoch'>,
  sampledAt: string | null,
): ContextUsageSample {
  const last = info?.last_token_usage;
  const fallback = Number.isSafeInteger(last?.input_tokens) && last.input_tokens >= 0
    && Number.isSafeInteger(last?.output_tokens) && last.output_tokens >= 0
    ? last.input_tokens + last.output_tokens : null;
  const total = last?.total_tokens ?? fallback;
  const used = typeof total === 'number' && total > 0 ? total : null;
  return contextUsageSample({
    ...position, used, window: info?.model_context_window ?? null, source: 'codex.rollout', sampledAt,
  });
}

/** Core uses a provider-verified capacity before admitting a threshold crossing. */
export function compactionThreshold(configured: number, window: number | null): number | null {
  return window === null ? null : Math.min(configured, Math.floor(0.90 * window));
}

type AntigravityUsagePosition = {
  version: string | null;
  model: string | null;
  providerSessionId: string | null;
  contextEpoch: number;
};

/** Latest completed main request from Antigravity's runtime or native history. */
export function antigravityContextUsage(
  usage: AnyRecord | null,
  position: AntigravityUsagePosition,
  source: 'agy.stream' | 'agy.transcript',
  sampledAt: string | null,
): ContextUsageSample {
  const counts = [usage?.input_tokens, usage?.cache_read_tokens ?? 0, usage?.output_tokens];
  const valid = counts.every((value) => Number.isSafeInteger(value) && value >= 0);
  const sum = valid ? counts.reduce((acc, value) => acc + value, 0) : 0;
  const used = sum > 0 && Number.isSafeInteger(sum) ? sum : null;
  const window = position.version ? antigravityCompaction.verifiedWindow(position.version, position.model) : null;
  return contextUsageSample({
    used, window, source, sampledAt, providerSessionId: position.providerSessionId, contextEpoch: position.contextEpoch,
  });
}

/** Legacy history and live clients still consume a display-only estimated capacity. */
export function antigravityLegacyBudget(sample: ContextUsageSample, model: string | null) {
  if (sample.used === null || sample.state === 'stale') return {};
  return {
    total: sample.window ?? (model?.startsWith('claude-') ? 200_000 : 1_000_000),
    estimatedWindow: sample.window === null,
  };
}

/** Filters out delegated requests and unfinished planner steps in Antigravity sources. */
export function isAntigravityMainResponse(entry: AnyRecord): boolean {
  return !entry.is_subagent && !entry.subagent_id && !entry.is_sidechain
    && !(Number.isSafeInteger(entry.parent_step_index) && entry.parent_step_index >= 0)
    && entry.source !== 'SUBAGENT' && entry.source !== 'SYSTEM';
}

/** History and GET interpret the same transcript position and never backfill across a user turn or compact boundary. */
export function readAntigravityContextUsage(
  transcript: string,
  position: AntigravityUsagePosition & { hasCompaction: boolean },
) {
  const lines = transcript.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].trim()) continue;
    let entry: AnyRecord;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      break;
    }
    if (!entry || isAntigravityCompactBoundary(entry) || entry.type === 'USER_INPUT') break;
    if (entry.type !== 'PLANNER_RESPONSE' || !isAntigravityMainResponse(entry)) continue;
    if (entry.status && entry.status !== 'DONE') break;
    if (position.model && entry.model && position.model !== entry.model) break;
    const sample = antigravityContextUsage(
      entry, { ...position, model: entry.model ?? position.model }, 'agy.transcript', entry.created_at ?? null,
    );
    return {
      sample,
      legacyCounts: sample.used === null ? null : {
        inputTokens: entry.input_tokens as number,
        outputTokens: entry.output_tokens as number,
        cacheReadTokens: (entry.cache_read_tokens ?? 0) as number,
      },
    };
  }
  const unknown = antigravityContextUsage(null, position, 'agy.transcript', null);
  const sample: ContextUsageSample = position.hasCompaction
    ? { ...unknown, state: 'stale', reason: 'AWAITING_FRESH_CONTEXT' } : unknown;
  return { sample, legacyCounts: null };
}
