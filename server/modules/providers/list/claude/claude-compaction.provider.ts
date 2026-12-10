import os from 'node:os';
import path from 'node:path';

import type { AnyRecord, ContextCompactionAdapter, NormalizedMessage } from '@/shared/types.js';
import { compactionTranscriptCursor, hasCompactionWriter, readCompactionTranscriptAfter } from '@/shared/utils.js';

import { ClaudeProviderAuth } from './claude-auth.provider.js';
import { abortClaudeSDKSession, getClaudeHeldWriter } from './claude-runtime.provider.js';

const auth = new ClaudeProviderAuth();

/** The runtime and usage reader recognize the same native boundary UUID as this adapter. */
export function claudeBoundaryKey(entry: AnyRecord): string | null {
  return entry?.type === 'system' && entry.subtype === 'compact_boundary' && !entry.isSidechain
    && typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : null;
}

/** Core uses the existing SDK runtime to feed the native /compact command under its lease. */
export const claudeCompaction: ContextCompactionAdapter = {
  mode: 'in-place',
  hookOwner: 'native',
  autoOwner: 'native',
  acceptsArguments: true,
  transcriptPath: (nativeId, cwd = '') => path.join(
    process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'),
    'projects', cwd.replace(/[^a-zA-Z0-9-]/g, '-'), `${nativeId}.jsonl`,
  ),
  cursor: compactionTranscriptCursor,
  async probe() {
    const cli = auth.checkInstalled();
    return cli.installed ? cli.version ?? 'sdk' : null;
  },
  verifiedWindow: () => null,
  // Claude owns project settings and announces the native hook result on the SDK stream.
  supportsPost: async () => true,
  async runManaged(operation, parentSignal, writer, onSpawn, confirm) {
    const { target, appSessionId } = operation;
    const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(120_000)]);
    if (signal.aborted) return confirm({ streamConfirmed: false, effectStarted: false, code: 'COMPACT_CANCELLED' });
    const { providerRuntimeService } = await import('../../services/provider-runtime.service.js');
    let boundary: string | null = null;
    let result: 'success' | 'error' | null = null;
    let submitted = false;
    let observing = true;
    const pending = new Set<string>();
    let nativePostReady = false;
    const abort = () => {
      if (submitted) void abortClaudeSDKSession(appSessionId).catch(() => {});
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      await providerRuntimeService.run('claude', target.focus ? `/compact ${target.focus}` : '/compact', {
        sessionId: appSessionId, cwd: target.cwd, model: target.model ?? undefined,
        effort: target.effort ?? undefined, permissionMode: target.permissionMode ?? undefined,
        managedCompactStart: () => {
          if (signal.aborted) return false;
          submitted = true;
          return true;
        },
        managedCompact: (message: AnyRecord) => {
          if (!observing || message.session_id !== target.nativeId) return;
          boundary = claudeBoundaryKey(message) ?? boundary;
          if (message.type === 'result' && typeof message.is_error === 'boolean') {
            submitted = true;
            result = message.is_error ? 'error' : 'success';
          }
          if (message.hook_event !== 'SessionStart' || message.hook_name !== 'SessionStart:compact') return;
          if (message.subtype === 'hook_started') pending.add(message.hook_id);
          if (message.subtype === 'hook_response' && pending.delete(message.hook_id) && message.outcome === 'success'
            && (message.exit_code === undefined || message.exit_code === 0) && message.stdout?.trim()) nativePostReady = true;
        },
        managedCompactPid: (pid: number) => {
          onSpawn(pid);
          if (signal.aborted) abort();
        },
      }, {
        runId: writer.runId, isCurrentRun: writer.isCurrentRun?.bind(writer),
        send(data) {
          const message = data as NormalizedMessage;
          // Core publishes the boundary once it has matched the SDK event to the disk row.
          if (message.kind !== 'complete' && !message.compact) writer.send(message);
        },
      });
    } catch {
      // Errors before the SDK receives the prompt carry no native effect.
    } finally {
      observing = false;
      signal.removeEventListener('abort', abort);
    }
    if (boundary && result === 'success') {
      return confirm({ streamConfirmed: true, nativePostReady, boundaryKey: boundary, code: null });
    }
    const diskRows = !boundary && result === 'error' && operation.nativeCursor
      ? await readCompactionTranscriptAfter(target.transcriptPath, operation.nativeCursor) : null;
    const rejected = diskRows?.every(({ entry }) => !claudeBoundaryKey(entry));
    const effectPossible = (submitted || Boolean(boundary)) && !rejected;
    const code = parentSignal.aborted ? 'COMPACT_CANCELLED' : signal.aborted ? 'COMPACT_TIMEOUT'
      : rejected ? 'COMPACT_NATIVE_REJECTED' : effectPossible ? 'COMPACT_UNCERTAIN' : 'COMPACT_START_FAILED';
    await confirm({ streamConfirmed: false, code, ...(!effectPossible ? { effectStarted: false } : {}) });
  },
  async hasLiveWriter(operation) {
    const held = getClaudeHeldWriter(operation.appSessionId);
    if (held?.isTurnActive) return true;
    return hasCompactionWriter(operation, held?.pid);
  },
  async boundary(target, cursor, limit) {
    const rows = await readCompactionTranscriptAfter(target.transcriptPath, cursor, limit);
    const matches = rows?.flatMap(({ entry, cursor: end }) => {
      const key = claudeBoundaryKey(entry);
      return key ? [{ key, cursor: end, source: 'claude.transcript', nativeMessageId: key }] : [];
    });
    return matches?.length === 1 ? matches[0] : null;
  },
};
