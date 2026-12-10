import fsSync from 'node:fs';
import fsp from 'node:fs/promises';

import { contextCompactionsDb, sessionsDb } from '@/modules/database/index.js';
import { appendFilesInputTag, parseFilesInputTag } from '@/shared/image-attachments.js';
import { compactionPostStatus } from '@/shared/index.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
} from '@/shared/types.js';
import {
  createNormalizedMessage,
  generateMessageId,
  sliceTailPage,
} from '@/shared/utils.js';

import { antigravityLegacyBudget, readAntigravityContextUsage } from '../../services/provider-token-usage.service.js';

import { antigravityCompaction, getAntigravityTranscriptPath, isAntigravityCompactBoundary } from './antigravity-compaction.provider.js';

const PROVIDER = 'antigravity' as const;

/** Strips Antigravity's `<USER_REQUEST>` and `<ADDITIONAL_METADATA>` wrappers from stored user prompts. */
export function unwrapAntigravityUserPrompt(raw: string): string {
  const openTag = '<USER_REQUEST>';
  const closeTag = '</USER_REQUEST>';
  const openIdx = raw.indexOf(openTag);
  if (openIdx >= 0) {
    const after = raw.slice(openIdx + openTag.length);
    const closeIdx = after.lastIndexOf(closeTag);
    const inner = closeIdx >= 0 ? after.slice(0, closeIdx) : after;
    return inner.trim();
  }
  return raw.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').trim();
}

function readNum(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function mapAgyToolName(name: string): string {
  switch (name) {
    case 'run_command':
      return 'Bash';
    case 'read_file':
    case 'view_file':
      return 'Read';
    case 'write_file':
    case 'write_to_file':
      return 'Write';
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return 'Edit';
    default:
      return name;
  }
}

function unwrapJsonEncodedValue(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') {
        return parsed;
      }
    } catch {
      // Leave raw string intact if it is not a JSON-encoded string literal.
    }
  }
  return value;
}

export function extractAgyErrorText(error: unknown): string | undefined {
  if (!error) {
    return undefined;
  }
  if (typeof error === 'string') {
    return error.trim() || undefined;
  }
  if (typeof error === 'object') {
    const record = error as AnyRecord;
    if (typeof record.message === 'string' && record.message.trim()) {
      return record.message.trim();
    }
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

function isErrorToolState(state: unknown): boolean {
  const upper = typeof state === 'string' ? state.toUpperCase() : '';
  return upper === 'ERROR' || upper === 'CANCELED' || upper === 'CANCELLED';
}

function isTerminalToolState(state: unknown): boolean {
  const upper = typeof state === 'string' ? state.toUpperCase() : '';
  return upper === 'DONE' || isErrorToolState(upper);
}

function normalizeAgyToolInput(toolName: string, rawParams: unknown): unknown {
  if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
    return unwrapJsonEncodedValue(rawParams);
  }
  const params = rawParams as AnyRecord;
  const out: AnyRecord = {};
  for (const [key, val] of Object.entries(params)) {
    out[key] = unwrapJsonEncodedValue(val);
  }
  const filePath = out.Path ?? out.TargetFile ?? out.file_path;
  if (typeof filePath === 'string' && !out.file_path) {
    out.file_path = filePath;
  }
  if (toolName === 'Bash' && typeof out.CommandLine === 'string' && !out.command) {
    out.command = out.CommandLine;
  }
  return out;
}

export class AntigravitySessionsProvider implements IProviderSessions {
  normalizeMessage(raw: unknown, sessionId?: string | null): NormalizedMessage[] {
    if (!raw || typeof raw !== 'object') {
      return [];
    }
    const event = raw as AnyRecord;
    const sid = sessionId || event.sessionId || '';
    const timestamp = typeof event.timestamp === 'string' ? event.timestamp : new Date().toISOString();

    if (event.type === 'text') {
      const content = typeof event.content === 'string' ? event.content : '';
      if (!content) {
        return [];
      }
      return [
        createNormalizedMessage({
          id: typeof event.id === 'string' ? event.id : generateMessageId('agy-text'),
          sessionId: sid,
          timestamp,
          provider: PROVIDER,
          kind: 'text',
          role: 'assistant',
          content,
          model: typeof event.model === 'string' ? event.model : undefined,
        }),
      ];
    }

    if (event.type === 'tool_use') {
      const mappedName = mapAgyToolName(String(event.toolName || 'tool'));
      const toolId = typeof event.toolId === 'string' ? event.toolId : generateMessageId('agy-tool');
      const toolInput = normalizeAgyToolInput(mappedName, event.toolInput);

      return [
        createNormalizedMessage({
          id: `agy-tool-${toolId}`,
          sessionId: sid,
          timestamp,
          provider: PROVIDER,
          kind: 'tool_use',
          role: 'assistant',
          toolId,
          toolName: mappedName,
          toolInput,
        }),
      ];
    }

    if (event.type === 'tool_result') {
      const toolId = typeof event.toolId === 'string' ? event.toolId : generateMessageId('agy-tool');
      const state = typeof event.state === 'string' ? event.state.toUpperCase() : '';
      const errorText = extractAgyErrorText(event.error);
      const isError = isErrorToolState(state) || Boolean(errorText);
      const outputText = typeof event.output === 'string'
        ? event.output
        : errorText
          ?? (state === 'CANCELED' || state === 'CANCELLED' ? 'Step was canceled' : '');

      return [
        createNormalizedMessage({
          id: `agy-tool-result-${toolId}`,
          sessionId: sid,
          timestamp,
          provider: PROVIDER,
          kind: 'tool_result',
          toolId,
          content: outputText,
          isError,
        }),
      ];
    }

    if (event.type === 'tool') {
      const mappedName = mapAgyToolName(String(event.toolName || 'tool'));
      const toolId = typeof event.toolId === 'string' ? event.toolId : generateMessageId('agy-tool');
      const toolInput = normalizeAgyToolInput(mappedName, event.toolInput);
      const isTerminal = isTerminalToolState(event.state);
      const errorText = extractAgyErrorText(event.error);
      const hasError = isErrorToolState(event.state) || Boolean(errorText);
      const outputText = typeof event.output === 'string'
        ? event.output
        : errorText
          ?? (isErrorToolState(event.state) ? 'Step was canceled' : undefined);

      return [
        createNormalizedMessage({
          id: `agy-tool-${toolId}`,
          sessionId: sid,
          timestamp,
          provider: PROVIDER,
          kind: 'tool_use',
          role: 'assistant',
          toolId,
          toolName: mappedName,
          toolInput,
          ...(isTerminal
            ? {
                toolResult: {
                  content: outputText ?? '',
                  isError: hasError,
                },
              }
            : {}),
        }),
      ];
    }

    if (event.type === 'error') {
      return [
        createNormalizedMessage({
          id: generateMessageId('agy-err'),
          sessionId: sid,
          timestamp,
          provider: PROVIDER,
          kind: 'error',
          content: String(event.message || 'Antigravity error'),
        }),
      ];
    }

    return [];
  }

  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const requestedLimit = options.limit ?? null;
    const requestedOffset = options.offset ?? 0;

    if (requestedLimit === 0) {
      return { messages: [], total: 0, hasMore: false, offset: requestedOffset, limit: 0 };
    }

    const row = sessionsDb.getSessionById(sessionId);
    const providerSessionId = options.providerSessionId ?? row?.provider_session_id ?? null;
    const transcriptPath = options.transcriptPath
      ?? row?.jsonl_path
      ?? (providerSessionId ? getAntigravityTranscriptPath(providerSessionId) : null);

    if (!transcriptPath || !fsSync.existsSync(transcriptPath)) {
      return {
        messages: [],
        total: 0,
        hasMore: false,
        offset: requestedOffset,
        limit: requestedLimit,
      };
    }

    const rawText = await fsp.readFile(transcriptPath, 'utf8');
    const messages: NormalizedMessage[] = [];
    const operations = contextCompactionsDb.confirmed(sessionId).filter((operation) =>
      operation.target.nativeId === providerSessionId && operation.target.transcriptPath === transcriptPath);
    const { sample: contextUsage, legacyCounts } = readAntigravityContextUsage(rawText, {
      providerSessionId, model: row?.model ?? null, version: await antigravityCompaction.probe(),
      contextEpoch: contextCompactionsDb.epoch(sessionId), hasCompaction: operations.length > 0,
    });

    // Track pending tool_use messages so following GENERIC tool outputs can attach to them.
    const pendingToolQueue: NormalizedMessage[] = [];

    for (const line of rawText.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      let entry: AnyRecord;
      try {
        entry = JSON.parse(trimmed) as AnyRecord;
      } catch {
        continue;
      }

      const stepIndex = readNum(entry.step_index);
      const timestamp = typeof entry.created_at === 'string' ? entry.created_at : new Date().toISOString();
      const entryType = typeof entry.type === 'string' ? entry.type : '';

      if (entryType === 'USER_INPUT') {
        const prompt = unwrapAntigravityUserPrompt(typeof entry.content === 'string' ? entry.content : '');
        const parsed = parseFilesInputTag(prompt);
        const attachments = parsed.attachments.length
          && appendFilesInputTag(parsed.text, parsed.attachments).trim() === prompt ? parsed.attachments : [];
        const content = attachments.length ? parsed.text : prompt;
        if (content || attachments.length) {
          messages.push(
            createNormalizedMessage({
              id: `agy-hist-${stepIndex}-user`,
              sessionId,
              timestamp,
              provider: PROVIDER,
              kind: 'text',
              role: 'user',
              content,
              ...(attachments.length ? { files: attachments } : {}),
            }),
          );
        }
        continue;
      }

      if (isAntigravityCompactBoundary(entry)) {
        const operation = operations.find((candidate) => candidate.boundary?.key === String(stepIndex));
        if (operation) {
          messages.push(createNormalizedMessage({
            id: operation.id, sessionId, timestamp, provider: PROVIDER, kind: 'text', role: 'assistant', content: 'Compacted',
            compact: {
              id: operation.id, phase: 'done', trigger: operation.trigger, source: 'agy.transcript',
              postHookStatus: compactionPostStatus(operation), error: operation.code,
            },
          }));
        }
        continue;
      }

      if (entryType === 'PLANNER_RESPONSE') {
        const model = typeof entry.model === 'string' ? entry.model : undefined;
        if (typeof entry.thinking === 'string' && entry.thinking.trim()) {
          messages.push(
            createNormalizedMessage({
              id: `agy-hist-${stepIndex}-thinking`,
              sessionId,
              timestamp,
              provider: PROVIDER,
              kind: 'thinking',
              role: 'assistant',
              content: entry.thinking.trim(),
              model,
            }),
          );
        }

        if (Array.isArray(entry.tool_calls)) {
          for (let idx = 0; idx < entry.tool_calls.length; idx++) {
            const call = entry.tool_calls[idx] as AnyRecord;
            const mappedName = mapAgyToolName(String(call?.name || 'tool'));
            const toolId = `agy-hist-${stepIndex}-tool-${idx}`;
            const toolMsg = createNormalizedMessage({
              id: toolId,
              sessionId,
              timestamp,
              provider: PROVIDER,
              kind: 'tool_use',
              role: 'assistant',
              toolId,
              toolName: mappedName,
              toolInput: normalizeAgyToolInput(mappedName, call?.args),
            });
            messages.push(toolMsg);
            pendingToolQueue.push(toolMsg);
          }
        }

        if (typeof entry.response === 'string' && entry.response.trim()) {
          messages.push(
            createNormalizedMessage({
              id: `agy-hist-${stepIndex}-response`,
              sessionId,
              timestamp,
              provider: PROVIDER,
              kind: 'text',
              role: 'assistant',
              content: entry.response.trim(),
              model,
            }),
          );
        }
        continue;
      }

      if (entryType === 'GENERIC' && typeof entry.content === 'string') {
        const pending = pendingToolQueue.shift();
        if (pending) {
          pending.toolResult = {
            content: entry.content,
            isError: isErrorToolState(entry.status),
          };
        }
      }
    }

    const sliced = sliceTailPage(messages, requestedLimit, requestedOffset);
    return {
      messages: sliced.page,
      total: messages.length,
      hasMore: sliced.hasMore,
      offset: requestedOffset,
      limit: requestedLimit,
      contextUsage,
      ...(contextUsage.used !== null ? {
        tokenUsage: { ...contextUsage, ...antigravityLegacyBudget(contextUsage, row?.model ?? null), ...legacyCounts },
      } : {}),
    };
  }
}
