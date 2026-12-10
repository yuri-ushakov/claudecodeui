import { execFile } from 'node:child_process';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';

import type { AnyRecord, CompactionCursor, ContextCompactionAdapter } from '@/shared/index.js';
import { runOwnedProcess, sanitizeLeafDirectoryName } from '@/shared/utils.js';

import { resolveProjectAdditionalDirectories } from '../../shared/project-additional-dirs.js';

const execute = promisify(execFile);
const CLI_VERSION = '1.5.28';
// Add only exact model IDs whose effective capacity was measured via /context.
const MODEL_WINDOWS: ReadonlyMap<string, ReadonlyMap<string, number>> = new Map([[CLI_VERSION, new Map()]]);
const TAIL_LIMIT = 256 * 1024;
const EFFORT_SUFFIX_RE = /-(none|low|medium|high|xhigh|max)$/;
let versionProbe: { result: Promise<string | null>; expires: number; path: string | undefined } | undefined;

function readVerifiedVersion(): Promise<string | null> {
  return execute('agy', ['--version'], { timeout: 2_000, maxBuffer: 4096 })
    .then(({ stdout }) => stdout.trim() === CLI_VERSION ? CLI_VERSION : null, () => null);
}

/** Canonical transcript location for Antigravity runtime, history and synchronization. */
export function getAntigravityTranscriptPath(conversationId: string): string {
  const safeId = sanitizeLeafDirectoryName(conversationId, 'antigravity conversation id');
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity-cli',
    'brain',
    safeId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
}

/** Maps the existing Antigravity permission modes for compact and foreground invocations. */
export function buildPermissionArgs(permissionMode: string): string[] {
  switch (permissionMode) {
    case 'acceptEdits':
      return ['--mode', 'accept-edits'];
    case 'plan':
      return ['--mode', 'plan'];
    case 'auto':
      return ['--mode', 'auto'];
    case 'bypassPermissions':
    case 'default':
    default:
      return ['--dangerously-skip-permissions'];
  }
}

/** Builds the same resume invocation for ordinary turns and the compact adapter. */
export function buildAntigravityArgs({
  prompt, workingDirectory, resolvedModel, effort, permissionMode, providerSessionId, additionalDirectories,
}: {
  prompt: string;
  workingDirectory: string;
  resolvedModel?: string;
  effort?: unknown;
  permissionMode: string;
  providerSessionId: string | null;
  additionalDirectories?: unknown;
}): string[] {
  const args: string[] = [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--print-timeout',
    '0s',
    ...buildPermissionArgs(permissionMode),
  ];

  if (resolvedModel) {
    args.push('--model', resolvedModel);
  }

  if (
    typeof effort === 'string'
    && effort !== 'default'
    && (!resolvedModel || !EFFORT_SUFFIX_RE.test(resolvedModel))
  ) {
    args.push('--effort', effort);
  }

  if (providerSessionId) {
    args.push('--resume', providerSessionId);
  }

  const extraDirs = resolveProjectAdditionalDirectories(workingDirectory, additionalDirectories);
  for (const dir of extraDirs) {
    args.push('--add-dir', dir);
  }
  // Antigravity executes commands in the last `--add-dir` directory: always end with workingDirectory.
  if (extraDirs.length > 0) {
    args.push('--add-dir', workingDirectory);
  }

  return args;
}

/** Runtime and core pin the native file before operations whose evidence must follow it. */
export async function antigravityCursor(file: string): Promise<CompactionCursor | null> {
  try {
    const info = await stat(file);
    return info.isFile() ? { dev: info.dev, ino: info.ino, offset: info.size } : null;
  } catch {
    return null;
  }
}

/** Reads a complete, bounded append range for usage, checkpoint and post-receipt verification. */
export async function antigravityAfter(file: string, cursor: CompactionCursor, limit = TAIL_LIMIT) {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const { dev, ino, size } = await handle.stat();
    const length = size - cursor.offset;
    if (dev !== cursor.dev || ino !== cursor.ino || length < 0 || length > limit) return null;
    if (length === 0) return [];
    const buffer = Buffer.alloc(length + Number(cursor.offset > 0));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.max(0, cursor.offset - 1));
    if (bytesRead !== buffer.length || buffer.at(-1) !== 10 || (cursor.offset > 0 && buffer[0] !== 10)) return null;

    const rows: Array<{ entry: AnyRecord; cursor: CompactionCursor }> = [];
    let start = Number(cursor.offset > 0);
    for (let end = start; end < buffer.length; end += 1) {
      if (buffer[end] !== 10) continue;
      const line = buffer.toString('utf8', start, end).trim();
      if (line) {
        const entry: unknown = JSON.parse(line);
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
        rows.push({
          entry,
          cursor: { dev, ino, offset: cursor.offset + end + 1 - Number(cursor.offset > 0) },
        });
      }
      start = end + 1;
    }
    return rows;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** Checks the compact-specific disk signature for the adapter and history reader. */
export function isAntigravityCompactBoundary(entry: AnyRecord): boolean {
  return entry.type === 'CHECKPOINT' && entry.source === 'SYSTEM' && entry.status === 'DONE'
    && Number.isSafeInteger(entry.step_index)
    && typeof entry.content === 'string' && entry.content.startsWith('# Resuming from a compaction');
}

/** Antigravity's verified in-place profile, registered for the provider compaction core. */
export const antigravityCompaction: ContextCompactionAdapter = {
  mode: 'in-place',
  transcriptPath: getAntigravityTranscriptPath,
  cursor: antigravityCursor,
  verifiedWindow(version, model) {
    return MODEL_WINDOWS.get(version)?.get(model ?? '') ?? null;
  },
  async recoverPost(operation) {
    const { settleAntigravityPost } = await import('./antigravity-post-handoff.js');
    await settleAntigravityPost(operation, false);
  },
  probe() {
    if (!versionProbe || versionProbe.expires <= Date.now() || versionProbe.path !== process.env.PATH) {
      versionProbe = { result: readVerifiedVersion(), expires: Date.now() + 60_000, path: process.env.PATH };
    }
    return versionProbe.result;
  },
  async supportsPost(root) {
    // This is a provider capability check. Antigravity owns discovery and
    // execution of the project's PreInvocation registration.
    try {
      const file = path.join(root, '.agents', 'hooks.json');
      if (await realpath(file) !== file || (await stat(file)).size > 64 * 1024) return false;
      const registration = JSON.parse(await readFile(file, 'utf8'))?.['cloudcli-post-compact'];
      return registration?.enabled !== false
        && registration?.PreInvocation?.some((group: AnyRecord) =>
          !group.matcher && group.hooks?.some((hook: AnyRecord) => typeof hook.command === 'string'
            && /(?:^|[\/])antigravity-post-hook\.(?:js|ts)["']?$/.test(hook.command.trim()))) === true;
    } catch {
      return false;
    }
  },
  async run(target, signal) {
    if (!await readVerifiedVersion()) return { streamConfirmed: false, code: 'COMPACT_CLI_UNVERIFIED' };
    let matchingInit = false;
    let invalid = false;
    let checkpoint = false;
    let remaining = '';
    const decoder = new StringDecoder('utf8');
    const readLine = (line: string) => {
      if (!line.trim()) return;
      let event: AnyRecord;
      try {
        event = JSON.parse(line);
      } catch {
        invalid = true;
        return;
      }
      if (event?.conversation_id && event.conversation_id !== target.nativeId) invalid = true;
      if (event?.event === 'init') matchingInit = event.conversation_id === target.nativeId;
      if (event?.event === 'step_update' && matchingInit
        && event.step_update?.step_type === 'checkpoint' && event.step_update.state === 'DONE') checkpoint = true;
      if (event?.event === 'result') {
        const result = event.result;
        if (result?.status === 'ERROR' || (result?.conversation_id && result.conversation_id !== target.nativeId)) invalid = true;
      }
    };
    const result = await runOwnedProcess('agy', buildAntigravityArgs({
      prompt: '/compact', workingDirectory: target.cwd, providerSessionId: target.nativeId,
      resolvedModel: target.model ?? undefined, permissionMode: target.permissionMode ?? 'bypassPermissions',
      effort: target.effort,
    }), {
      cwd: target.cwd, timeout: 120_000, signal,
      onOutput(chunk) {
        if (invalid) return;
        const lines = (remaining + decoder.write(chunk)).split('\n');
        remaining = lines.pop()!;
        if (remaining.length > 256 * 1024) invalid = true;
        for (const line of lines) readLine(line);
      },
    });
    readLine(remaining + decoder.end());
    const streamConfirmed = result.exitCode === 0 && !invalid && matchingInit && checkpoint && !result.interrupted;
    return {
      streamConfirmed,
      code: streamConfirmed ? null : result.interrupted ? `COMPACT_${result.interrupted}` : 'COMPACT_UNCERTAIN',
    };
  },
  async boundary(target, cursor, limit) {
    const rows = await antigravityAfter(target.transcriptPath, cursor, limit);
    const matches = rows?.filter(({ entry }) => isAntigravityCompactBoundary(entry));
    if (matches?.length !== 1) return null;
    return { key: String(matches[0].entry.step_index), cursor: matches[0].cursor };
  },
};
