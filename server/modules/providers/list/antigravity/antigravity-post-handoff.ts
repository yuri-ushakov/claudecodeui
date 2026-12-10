import { unlinkSync } from 'node:fs';
import { mkdtemp, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { contextCompactionsDb } from '@/modules/database/index.js';
import type { ContextCompaction } from '@/shared/index.js';
import { compactionTranscriptCursor, readCompactionTranscriptAfter } from '@/shared/utils.js';

import { isAntigravityMainResponse } from '../../services/provider-token-usage.service.js';

import { antigravityCompaction } from './antigravity-compaction.provider.js';

function postBlock(operation: ContextCompaction): string {
  return `[cloudcli:post-compact:${operation.id}:${operation.nonce}]\n${operation.postPayload}`;
}

async function removeHandoff(file: string): Promise<void> {
  await unlink(file).catch(() => {});
  await rmdir(path.dirname(file)).catch(() => {});
}

/** Releases the Antigravity runtime's staged file when it knows spawn never started a writer. */
export async function releaseUnstartedAntigravityPost(operation: ContextCompaction): Promise<void> {
  if (!operation.delivery) return;
  try {
    contextCompactionsDb.update(operation, { delivery: null, code: null });
  } finally {
    await removeHandoff(operation.delivery.path);
  }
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
  const cursor = await compactionTranscriptCursor(operation.target.transcriptPath);
  if (!cursor) throw new Error('COMPACT_POST_TRANSCRIPT_UNAVAILABLE');

  const folder = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-agy-post-'));
  const file = path.join(folder, 'handoff.json');
  let claimed: ContextCompaction | null = null;
  try {
    claimed = contextCompactionsDb.update(operation, { delivery: { runId, cursor, path: file } });
    if (!claimed) throw new Error('COMPACT_POST_LEASE_CHANGED');
    await writeFile(file, JSON.stringify({
      version: 1, appSessionId: appId, runId, nativeId, cwd: operation.target.cwd,
      compactionId: operation.id, nonce: operation.nonce, block: postBlock(operation),
    }), { mode: 0o600, flag: 'wx' });
    return claimed;
  } catch {
    try {
      if (claimed) contextCompactionsDb.update(claimed, { delivery: null, code: 'COMPACT_POST_HANDOFF_UNAVAILABLE' });
    } finally {
      await removeHandoff(file);
    }
    throw new Error('COMPACT_POST_HANDOFF_UNAVAILABLE');
  }
}

/** After a registered run, verify the exact system step followed by a completed model request. */
export async function settleAntigravityPost(operation: ContextCompaction, processExited: boolean): Promise<void> {
  if (!operation.delivery || !operation.postPayload) return;
  const { path: file, cursor } = operation.delivery;
  if (!processExited && await antigravityCompaction.hasLiveWriter(operation)) {
    if (operation.code !== 'COMPACT_POST_UNCERTAIN') {
      contextCompactionsDb.update(operation, { code: 'COMPACT_POST_UNCERTAIN' });
    }
    return;
  }
  const rows = await readCompactionTranscriptAfter(
    operation.target.transcriptPath, cursor, processExited ? undefined : 2 * 1024 * 1024, true,
  );
  const block = postBlock(operation);
  const matches = rows?.flatMap(({ entry }, index) => entry.type === 'SYSTEM_MESSAGE'
    && entry.source === 'SYSTEM_SDK' && entry.status === 'DONE' && entry.content === block ? [index] : []);
  const afterMarker = matches?.length === 1 ? rows?.slice(matches[0] + 1) : null;
  const modelRequest = afterMarker?.find(({ entry }) => entry.type === 'USER_INPUT'
    || (entry.type === 'PLANNER_RESPONSE' && isAntigravityMainResponse(entry)))?.entry;
  const received = modelRequest?.type === 'PLANNER_RESPONSE' && modelRequest.status === 'DONE';

  const sawModel = rows?.some(({ entry }) => entry.type === 'PLANNER_RESPONSE' && isAntigravityMainResponse(entry));
  if (received) {
    if (contextCompactionsDb.update(operation, { phase: 'completed', postPayload: null, delivery: null, code: null })) {
      await removeHandoff(file);
    }
    return;
  }
  if (rows && matches?.length === 0 && !sawModel) {
    const end = await compactionTranscriptCursor(operation.target.transcriptPath);
    const last = rows.at(-1)?.cursor ?? cursor;
    // A prefix proves receipt, but only a full scan and ownership of the file prove no receipt.
    if (end?.dev === last.dev && end.ino === last.ino && end.offset === last.offset) {
      const current = contextCompactionsDb.active(operation.appSessionId);
      if (current?.id !== operation.id || current.sequence !== operation.sequence) return;
      let revoked = false;
      try {
        unlinkSync(file);
        revoked = true;
      } catch {
        // The hook may already have consumed the file.
      }
      if (revoked) {
        contextCompactionsDb.update(operation, { delivery: null, code: null });
        await rmdir(path.dirname(file)).catch(() => {});
        return;
      }
    }
  }
  if (operation.code === 'COMPACT_POST_UNCERTAIN'
    || contextCompactionsDb.update(operation, { code: 'COMPACT_POST_UNCERTAIN' })) {
    await removeHandoff(file);
  }
}
