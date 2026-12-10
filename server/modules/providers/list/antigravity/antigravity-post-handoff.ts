import { access, mkdtemp, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { contextCompactionsDb } from '@/modules/database/index.js';
import type { ContextCompaction } from '@/shared/index.js';

import { isAntigravityMainResponse } from '../../services/provider-token-usage.service.js';

import { antigravityAfter, antigravityCursor } from './antigravity-compaction.provider.js';

function postBlock(operation: ContextCompaction): string {
  return `[cloudcli:post-compact:${operation.id}:${operation.nonce}]\n${operation.postPayload}`;
}

/** Antigravity runtime stages a private, invocation-specific file after reserving the ordinary lease. */
export async function stageAntigravityPost(
  appId: string, nativeId: string | null, runId: string, cwd: string,
): Promise<ContextCompaction | null> {
  const operation = contextCompactionsDb.active(appId);
  if (operation?.phase !== 'post_ready') return null;
  if (operation.delivery || !operation.postPayload || operation.target.nativeId !== nativeId
    || await realpath(cwd).catch(() => null) !== operation.target.cwd) {
    throw new Error('COMPACT_POST_HANDOFF_UNAVAILABLE');
  }
  const cursor = await antigravityCursor(operation.target.transcriptPath);
  if (!cursor) throw new Error('COMPACT_POST_TRANSCRIPT_UNAVAILABLE');

  const folder = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-agy-post-'));
  const file = path.join(folder, 'handoff.json');
  const claimed = contextCompactionsDb.update(operation, { delivery: { runId, cursor, path: file } });
  if (!claimed) {
    await rmdir(folder).catch(() => {});
    throw new Error('COMPACT_POST_LEASE_CHANGED');
  }
  try {
    await writeFile(file, JSON.stringify({
      version: 1, appSessionId: appId, runId, nativeId, cwd: operation.target.cwd,
      compactionId: operation.id, nonce: operation.nonce, block: postBlock(operation),
    }), { mode: 0o600, flag: 'wx' });
    return claimed;
  } catch {
    contextCompactionsDb.update(claimed, { delivery: null, code: 'COMPACT_POST_HANDOFF_UNAVAILABLE' });
    await unlink(file).catch(() => {});
    await rmdir(folder).catch(() => {});
    throw new Error('COMPACT_POST_HANDOFF_UNAVAILABLE');
  }
}

function writerExited(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** After a registered run, verify the exact system step followed by a completed model request. */
export async function settleAntigravityPost(operation: ContextCompaction, processExited: boolean): Promise<void> {
  if (!operation.delivery || !operation.postPayload) return;
  const { path: file, cursor, pid } = operation.delivery;
  if (!processExited && !writerExited(pid)) {
    if (operation.code !== 'COMPACT_POST_UNCERTAIN') {
      contextCompactionsDb.update(operation, { code: 'COMPACT_POST_UNCERTAIN' });
    }
    return;
  }
  const rows = await antigravityAfter(operation.target.transcriptPath, cursor, processExited ? undefined : 2 * 1024 * 1024);
  const block = postBlock(operation);
  const matches = rows?.flatMap(({ entry }, index) => entry.type === 'SYSTEM_MESSAGE'
    && entry.source === 'SYSTEM_SDK' && entry.status === 'DONE' && entry.content === block ? [index] : []);
  const afterMarker = matches?.length === 1 ? rows?.slice(matches[0] + 1) : null;
  const modelRequest = afterMarker?.find(({ entry }) => entry.type === 'USER_INPUT'
    || (entry.type === 'PLANNER_RESPONSE' && isAntigravityMainResponse(entry)))?.entry;
  const received = modelRequest?.type === 'PLANNER_RESPONSE' && modelRequest.status === 'DONE';

  const sawModel = rows?.some(({ entry }) => entry.type === 'PLANNER_RESPONSE' && isAntigravityMainResponse(entry));
  const untouched = rows && matches?.length === 0 && !sawModel
    && await access(file).then(() => true, () => false);
  if (!received && !untouched && operation.code === 'COMPACT_POST_UNCERTAIN') return;
  const updated = contextCompactionsDb.update(operation, received
    ? { phase: 'completed', postPayload: null, delivery: null, code: null }
    : untouched
      ? { delivery: null, code: null }
      : { code: 'COMPACT_POST_UNCERTAIN' });
  if (updated && (received || untouched || processExited)) {
    await unlink(file).catch(() => {});
    await rmdir(path.dirname(file)).catch(() => {});
  }
}
