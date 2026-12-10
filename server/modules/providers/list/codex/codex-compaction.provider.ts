import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import path from 'node:path';

import type { AnyRecord, CompactionExecution, ContextCompactionAdapter } from '@/shared/types.js';
import { compactionTranscriptCursor, hasCompactionWriter, readCompactionTranscriptAfter } from '@/shared/utils.js';

import { providerTokenUsageService } from '../../services/provider-token-usage.service.js';

import { codexAppServer } from './codex-app-server.client.js';
import { createCodexProcessEnv, resolveCodexCli } from './codex-cli.js';
import { createCodexCompactionReader } from './codex-rollout-compaction.js';
import { mapPermissionModeToCodexOptions } from './codex-runtime.provider.js';

const VERSION = '0.167.0';
const execute = promisify(execFile);
let modelCatalog: { binary: string; result: Promise<Map<string, number>>; expires: number } | undefined;

/** The runtime and metadata compare the rollout's effective window with the selected CLI's catalog. */
export async function verifiedCodexAutoWindow(model: string | null, reported: number | null): Promise<number | null> {
  if (!model || !reported) return null;
  const cli = resolveCodexCli();
  if (!cli || cli.probe.version !== VERSION) return null;
  if (modelCatalog?.binary !== cli.executablePath || modelCatalog.expires <= Date.now()) {
    const result = execute(cli.executablePath, ['debug', 'models', '--bundled'], {
      env: createCodexProcessEnv(cli), timeout: 3_000, maxBuffer: 4 * 1024 * 1024,
    }).then(({ stdout }) => {
      const models: AnyRecord[] = JSON.parse(stdout).models;
      return new Map(models.map((entry) => [entry.slug as string, entry.context_window as number]));
    }).catch(() => new Map<string, number>());
    modelCatalog = { binary: cli.executablePath, result, expires: Date.now() + 60_000 };
  }
  return (await modelCatalog.result).get(model) === reported ? reported : null;
}

// The opt-in probe will reject incomplete, disabled, modified, or competing project hook pairs.
function projectHookHashes(response: unknown, cwd: string): string[] | null {
  const entries = (response as { data?: AnyRecord[] })?.data;
  if (!Array.isArray(entries) || entries.length !== 1 || entries[0]?.cwd !== cwd
    || entries[0].errors?.length !== 0 || !Array.isArray(entries[0].hooks)) return null;
  const hooks = entries[0].hooks.filter((hook: AnyRecord) =>
    hook.eventName === 'preCompact' || hook.eventName === 'postCompact'
    || (hook.eventName === 'sessionStart' && (!hook.matcher || new RegExp(hook.matcher).test('compact'))));
  const sourcePath = path.join(cwd, '.codex', 'hooks.json');
  const pre = hooks.filter((hook: AnyRecord) => hook.eventName === 'preCompact');
  const post = hooks.filter((hook: AnyRecord) => hook.eventName === 'sessionStart');
  if (pre.length !== 1 || post.length !== 1 || hooks.length !== 2 || pre[0].matcher !== '^auto$'
    || post[0].matcher !== '^compact$' || post[0].additionalContextLimit !== 0) return null;
  const pair = [pre[0], post[0]];
  return pair.every((hook) => hook.enabled === true && hook.trustStatus === 'trusted'
    && hook.source === 'project' && hook.sourcePath === sourcePath && hook.handlerType === 'command'
    && hook.async !== true && typeof hook.currentHash === 'string' && hook.currentHash.length > 0)
    ? pair.map((hook) => hook.currentHash as string) : null;
}

async function readProjectHookHashes(cwd: string): Promise<string[] | null> {
  try {
    return projectHookHashes(await codexAppServer.listHooks(cwd, AbortSignal.timeout(4_000)), cwd);
  } catch {
    return null;
  }
}

// A resume can report idle after a crashed writer. Do not compact a rollout with unfinished tool I/O.
async function hasOpenTool(file: string): Promise<boolean> {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return true;
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, 256 * 1024));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length);
    if (bytesRead !== buffer.length || buffer.at(-1) !== 10) return true;
    const lines = buffer.toString('utf8').trimEnd().split('\n');
    const pending = new Set<string>();
    let awaitingTurn = false;
    for (const line of lines.slice(size > buffer.length ? 1 : 0)) {
      const entry = JSON.parse(line) as AnyRecord;
      const { payload } = entry;
      if (entry.type === 'event_msg' && payload?.type === 'task_started') awaitingTurn = true;
      if (entry.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(payload?.type)) awaitingTurn = false;
      if (entry.type !== 'response_item' || typeof payload?.call_id !== 'string') continue;
      if (['function_call', 'custom_tool_call'].includes(payload.type)) pending.add(payload.call_id);
      if (['function_call_output', 'custom_tool_call_output'].includes(payload.type)) pending.delete(payload.call_id);
    }
    return awaitingTurn || pending.size > 0;
  } catch {
    return true;
  } finally {
    await handle.close();
  }
}

function resumeOptions(
  { target }: Parameters<NonNullable<ContextCompactionAdapter['runManaged']>>[0],
  signal: AbortSignal, onSpawn: (pid: number) => void, hashes?: string[],
) {
  const { sandboxMode, approvalPolicy } = mapPermissionModeToCodexOptions(target.permissionMode ?? 'default');
  return {
    threadId: target.nativeId, cwd: target.cwd, path: target.transcriptPath, model: target.model ?? undefined,
    sandbox: sandboxMode ?? 'workspace-write', approvalPolicy: approvalPolicy ?? 'on-request',
    config: {
      ...(target.effort ? { model_reasoning_effort: target.effort } : {}),
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]), onSpawn,
    ...(hashes ? { verifyHooks: (response: unknown) =>
      projectHookHashes(response, target.cwd)?.join('\n') === hashes.join('\n') } : {}),
  };
}

/** Core uses this adapter for the supported Codex RPC profile and its rollout receipts. */
export const codexCompaction: ContextCompactionAdapter = {
  mode: 'in-place',
  autoOwner: 'native',
  probe: async () => resolveCodexCli()?.probe.version === VERSION ? VERSION : null,
  transcriptPath: async (nativeId) => await providerTokenUsageService.resolveCodexTranscriptPath(nativeId) ?? '',
  cursor: compactionTranscriptCursor,
  verifiedWindow: () => null,
  verifiedAutoWindow: verifiedCodexAutoWindow,
  supportsPost: async (root) => !!await readProjectHookHashes(root),
  hasLiveWriter: hasCompactionWriter,
  async readyToCompact(operation) {
    return !await hasOpenTool(operation.target.transcriptPath) && !await hasCompactionWriter(operation);
  },
  async runManaged(operation, signal, _writer, onSpawn, confirm) {
    if (!await codexCompaction.readyToCompact!(operation)) {
      return confirm({ streamConfirmed: false, effectStarted: false, code: 'COMPACT_NATIVE_BUSY' });
    }
    const hashes = operation.hasHooks ? await readProjectHookHashes(operation.target.cwd) : undefined;
    if (hashes === null) return confirm({ streamConfirmed: false, effectStarted: false, code: 'COMPACT_HOOKS_UNVERIFIED' });
    const options = resumeOptions(operation, signal, onSpawn, hashes);
    let sent = false;
    let finishing = false;
    let execution: CompactionExecution;
    try {
      await codexAppServer.withCompactThread(options, async (rpc) => {
        const streamConfirmed = await rpc.compactThread(() => { sent = true; });
        if (!streamConfirmed) return;
        finishing = true;
        await confirm({ streamConfirmed: true, code: null }, rpc.injectItems);
      });
      execution = { streamConfirmed: false, code: 'COMPACT_UNCERTAIN' };
    } catch (error) {
      if (finishing) throw error;
      const message = error instanceof Error ? error.message : '';
      const code = message === 'COMPACT_THREAD_CHANGED' || message === 'COMPACT_NATIVE_BUSY' || message === 'COMPACT_HOOKS_UNVERIFIED'
        ? message : sent ? 'COMPACT_UNCERTAIN' : 'COMPACT_START_FAILED';
      execution = { streamConfirmed: false, code };
    }
    if (finishing) return;
    if (signal.aborted) execution.code = 'COMPACT_CANCELLED';
    else if (options.signal.aborted) execution.code = 'COMPACT_TIMEOUT';
    if (!sent) execution.effectStarted = false;
    await confirm(execution);
  },
  async boundary(target, cursor, limit) {
    const rows = await readCompactionTranscriptAfter(target.transcriptPath, cursor, limit);
    const readBoundary = createCodexCompactionReader();
    const markers = rows?.flatMap(({ entry, cursor: end }) => {
      const key = readBoundary(entry);
      return key ? [{ key, cursor: end, source: 'codex.rollout' }] : [];
    });
    return markers?.length === 1 ? markers[0] : null;
  },
  async injectPost(operation, text, signal, onSpawn) {
    const hashes = await readProjectHookHashes(operation.target.cwd);
    if (!hashes) throw new Error('COMPACT_HOOKS_UNVERIFIED');
    await codexAppServer.withCompactThread(resumeOptions(operation, signal, onSpawn, hashes),
      ({ injectItems }) => injectItems(text));
  },
  async postReceipt(operation) {
    if (!operation.delivery || !operation.postPayload) return 'unknown';
    const rows = await readCompactionTranscriptAfter(operation.target.transcriptPath, operation.delivery.cursor, 2 * 1024 * 1024);
    if (!rows) return 'unknown';
    const marker = `[cloudcli:post-compact:${operation.id}:${operation.nonce}]`;
    const digest = createHash('sha256').update(`${marker}\n${operation.postPayload}`).digest('hex');
    const matches = rows.flatMap(({ entry }) => {
      const { payload } = entry;
      if (entry.type !== 'response_item' || payload?.type !== 'message' || payload.role !== 'developer'
        || !Array.isArray(payload.content)) return [];
      const text = payload.content.find((part: AnyRecord) => part.type === 'input_text'
        && typeof part.text === 'string' && part.text.split('\n', 1)[0] === marker)?.text;
      return text ? [payload.content.length === 1 && createHash('sha256').update(text).digest('hex') === digest] : [];
    });
    return matches.length === 1 && matches[0] ? 'present' : matches.length ? 'unknown' : 'absent';
  },
};
