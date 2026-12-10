import { execFile } from 'node:child_process';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';

import type { AnyRecord, CompactionCursor, ContextCompactionAdapter } from '@/shared/index.js';
import { runOwnedProcess } from '@/shared/index.js';
import { sanitizeLeafDirectoryName } from '@/shared/utils.js';

import { resolveProjectAdditionalDirectories } from '../../shared/project-additional-dirs.js';

const execute = promisify(execFile);
const CLI_VERSION = '1.5.28';
let windowCatalog: { raw: string | undefined; windows: ReadonlyMap<string, number> } | undefined;
const TAIL_LIMIT = 256 * 1024;
const EFFORT_SUFFIX_RE = /-(none|low|medium|high|xhigh|max)$/;
let versionProbe: { result: Promise<string | null>; expires: number; path: string | undefined } | undefined;

// The server operator lists only exact model IDs measured via /context for this CLI version.
function readModelWindows(raw: string | undefined): ReadonlyMap<string, number> {
  try {
    const catalog = JSON.parse(raw ?? '{}');
    const models = catalog?.[CLI_VERSION];
    if (catalog?.version !== 1 || !models || typeof models !== 'object' || Array.isArray(models)) return new Map();
    const entries = Object.entries(models);
    if (entries.some(([model, window]) => !model || model.trim() !== model
      || typeof window !== 'number' || !Number.isSafeInteger(window) || window < 2)) return new Map();
    return new Map(entries as [string, number][]);
  } catch {
    return new Map();
  }
}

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

/** Reads a bounded append range. Post verification may use complete lines of its prefix. */
export async function antigravityAfter(
  file: string, cursor: CompactionCursor, limit = TAIL_LIMIT, prefix = false,
) {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const { dev, ino, size } = await handle.stat();
    const appended = size - cursor.offset;
    if (dev !== cursor.dev || ino !== cursor.ino || appended < 0 || (!prefix && appended > limit)) return null;
    const length = Math.min(appended, limit);
    if (length === 0) return [];
    const buffer = Buffer.alloc(length + Number(cursor.offset > 0));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.max(0, cursor.offset - 1));
    if (bytesRead !== buffer.length || (cursor.offset > 0 && buffer[0] !== 10)
      || (!prefix && buffer.at(-1) !== 10)) return null;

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
    if (version !== CLI_VERSION || !model) return null;
    const raw = process.env.CLOUDCLI_VERIFIED_MODEL_WINDOWS;
    if (!windowCatalog || windowCatalog.raw !== raw) windowCatalog = { raw, windows: readModelWindows(raw) };
    return windowCatalog.windows.get(model) ?? null;
  },
  async hasLiveWriter(operation) {
    const pid = operation.delivery?.pid ?? operation.writerPid;
    const grouped = !operation.delivery && process.platform !== 'win32';
    if (pid) {
      try {
        process.kill(grouped ? -pid : pid, 0);
        if (process.platform === 'win32') return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    }
    // A restart can land between spawn and PID persistence, including in older journals.
    // For a PID-less intent, look for an invocation resuming this exact native session.
    try {
      const resume = ` --resume ${operation.target.nativeId}`;
      const matchesResume = (args: string) => args.includes(' --output-format stream-json ')
        && (args.endsWith(resume) || args.includes(resume + ' '));
      const limits = { timeout: 2_000, maxBuffer: 4 * 1024 * 1024 };
      if (process.platform === 'win32') {
        const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows',
          'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const { stdout } = await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command',
          'Get-CimInstance Win32_Process -Property CommandLine | Select-Object -ExpandProperty CommandLine'], limits);
        return stdout.split(/\r?\n/).some(matchesResume);
      }
      const { stdout } = await execute('/bin/ps', ['-ww', '-eo', 'pid=,pgid=,stat=,args='], limits);
      return stdout.trim().split('\n').some((line) => {
        const fields = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
        if (!fields) return true;
        const [, processId, groupId, state, args] = fields;
        if (state.startsWith('Z')) return false;
        return pid ? Number(grouped ? groupId : processId) === pid : matchesResume(args);
      });
    } catch {
      return true;
    }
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
      if (await realpath(file) !== file) return false;
      const info = await stat(file);
      if (!info.isFile() || info.size > 64 * 1024) return false;
      const registration = JSON.parse(await readFile(file, 'utf8'))?.['cloudcli-post-compact'];
      const isPostHook = (hook: AnyRecord) => typeof hook?.command === 'string'
        && /(?:^|[\/])antigravity-post-hook\.(?:js|ts)["']?$/.test(hook.command.trim());
      return registration?.enabled !== false
        && registration?.PreInvocation?.some((group: AnyRecord) =>
          group && !group.matcher && (group.type === 'command' && isPostHook(group)
            || Array.isArray(group.hooks) && group.hooks.some(isPostHook))) === true;
    } catch {
      return false;
    }
  },
  async run(target, signal, onSpawn) {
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
      cwd: target.cwd, timeout: 120_000, signal, onSpawn,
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
