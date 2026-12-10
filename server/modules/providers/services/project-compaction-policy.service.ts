import { constants } from 'node:fs';
import { access, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import type { AnyRecord, ContextCompaction } from '@/shared/index.js';
import { runOwnedProcess } from '@/shared/utils.js';

type Hook = { executable: string; args: string[] };
type Policy = { root: string; configured: number; hooks: { preCompact: Hook; sessionStartCompact: Hook } | null };

const MAX_POST_BYTES = 16 * 1024;

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function localPath(root: string, candidate: string): Promise<string> {
  const resolved = await realpath(path.resolve(root, candidate));
  if (!inside(root, resolved)) throw new Error('Outside trusted project');
  return resolved;
}

async function readObject(root: string, relative: string): Promise<AnyRecord> {
  const file = await open(await localPath(root, relative), constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 64 * 1024) throw new Error('Invalid configuration file');
    const buffer = Buffer.alloc(64 * 1024 + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead > 64 * 1024) throw new Error('Configuration exceeds limit');
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
}

async function readHook(root: string, value: AnyRecord): Promise<Hook> {
  if (typeof value?.executable !== 'string' || !value.executable || !Array.isArray(value.args)
    || value.args.length > 64 || value.args.some((arg: unknown) =>
      typeof arg !== 'string' || arg.length > 4096 || arg.includes('\0'))) {
    throw new Error('Invalid hook');
  }
  const executable = await localPath(root, value.executable);
  if (!(await stat(executable)).isFile()) throw new Error('Invalid hook executable');
  await access(executable, constants.X_OK);
  return { executable, args: value.args };
}

/** Reads managed compaction policy for the core on admission and at execution boundaries. */
export async function readProjectCompactionPolicy(projectRoot: string | null): Promise<{
  policy: Policy | null;
  reason: string | null;
}> {
  try {
    const roots: unknown = JSON.parse(process.env.CLOUDCLI_COMPACTION_ROOTS || '[]');
    if (!projectRoot || !Array.isArray(roots) || roots.length === 0
      || roots.some((root) => typeof root !== 'string' || !path.isAbsolute(root))) {
      return { policy: null, reason: 'COMPACT_UNTRUSTED_PROJECT' };
    }
    const root = await realpath(projectRoot);
    const trusted = await Promise.all(roots.map((entry) => realpath(entry).catch(() => null)));
    if (!trusted.includes(root)) return { policy: null, reason: 'COMPACT_UNTRUSTED_PROJECT' };

    const config = await readObject(root, '.cloudcli/compaction.json');
    const settings = await readObject(root, '.claude/settings.json');
    const configured = settings?.autoCompactWindow;
    if (config?.version !== 1 || config.enabled !== true
      || !Number.isInteger(configured) || configured < 100_000 || configured > 1_000_000) {
      return { policy: null, reason: 'COMPACT_INVALID_POLICY' };
    }

    const hooks = config.hooks === undefined ? null : {
      preCompact: await readHook(root, config.hooks?.preCompact),
      sessionStartCompact: await readHook(root, config.hooks?.sessionStartCompact),
    };
    return { policy: { root, configured, hooks }, reason: null };
  } catch {
    return { policy: null, reason: 'COMPACT_INVALID_POLICY' };
  }
}

/** Runs one trusted hook for the compaction core. Diagnostics carry codes only. */
export async function runProjectCompactionHook(
  policy: Policy,
  stage: 'preCompact' | 'sessionStartCompact',
  operation: ContextCompaction,
  signal: AbortSignal,
  timeout = 20_000,
): Promise<{ code: string | null; payload: string | null }> {
  const hook = policy.hooks?.[stage];
  if (!hook) return { code: null, payload: null };

  // Recheck containment at invocation, including a changed canonical project directory.
  if (await realpath(policy.root) !== policy.root || await localPath(policy.root, hook.executable) !== hook.executable) {
    return { code: 'COMPACT_HOOK_CHANGED', payload: null };
  }

  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    CLAUDE_PROJECT_DIR: policy.root,
    CLOUDCLI_APP_SESSION_ID: operation.appSessionId,
    CLOUDCLI_COMPACT_ID: operation.id,
    CLOUDCLI_COMPACT_TRIGGER: operation.trigger,
  };
  const input = JSON.stringify({
    version: 1, event: stage, projectRoot: policy.root, cwd: policy.root,
    appSessionId: operation.appSessionId, providerSessionId: operation.target.nativeId,
    compactionId: operation.id, nonce: operation.nonce, trigger: operation.trigger,
    contextEpoch: operation.epoch + Number(Boolean(operation.boundary)),
  }) + '\n';
  const chunks: Buffer[] = [];
  let length = 0;
  const result = await runOwnedProcess(hook.executable, hook.args, {
    cwd: policy.root, env, input, signal, timeout,
    onOutput(chunk) {
      if (stage !== 'sessionStartCompact') return;
      length += chunk.length;
      if (length <= MAX_POST_BYTES) chunks.push(chunk);
    },
  });
  if (result.interrupted) return { code: `COMPACT_HOOK_${result.interrupted}`, payload: null };
  if (result.exitCode !== 0) return { code: 'COMPACT_HOOK_FAILED', payload: null };
  if (stage === 'preCompact') return { code: null, payload: null };
  try {
    const payload = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    if (length <= MAX_POST_BYTES && payload.trim() && !payload.includes('\0')) return { code: null, payload };
  } catch {
    // Invalid UTF-8 is never passed to a model.
  }
  return { code: 'COMPACT_INVALID_POST', payload: null };
}
