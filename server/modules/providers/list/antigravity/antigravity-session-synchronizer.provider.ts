import fsSync from 'node:fs';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { getAntigravityTranscriptPath } from '@/modules/providers/list/antigravity/antigravity-compaction.provider.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

/**
 * Synchronizes Antigravity transcript paths for CloudCLI-managed sessions.
 *
 * Unlike Claude/Codex, `~/.gemini/antigravity-cli/brain` also stores hundreds of
 * ephemeral worker runs (`agent-run`), so this synchronizer only refreshes rows
 * that already exist in CloudCLI's `sessions` table rather than importing every
 * background worker conversation into the sidebar.
 */
export class AntigravitySessionSynchronizer implements IProviderSessionSynchronizer {
  async synchronize(_since?: Date): Promise<number> {
    const rows = sessionsDb.listSessionsByProvider('antigravity');
    let synced = 0;

    for (const row of rows) {
      if (!row.provider_session_id) {
        continue;
      }
      const transcriptPath = getAntigravityTranscriptPath(row.provider_session_id);
      if (!fsSync.existsSync(transcriptPath)) {
        continue;
      }
      if (row.jsonl_path !== transcriptPath) {
        sessionsDb.updateSessionTranscriptPath(row.session_id, transcriptPath);
        synced += 1;
      }
    }

    return synced;
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    // Expected path: ~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl
    const normalized = path.resolve(filePath);
    if (path.basename(normalized) !== 'transcript.jsonl') {
      return null;
    }
    const logsDir = path.dirname(normalized);
    const sysDir = path.dirname(logsDir);
    const convDir = path.dirname(sysDir);
    if (path.basename(logsDir) !== 'logs' || path.basename(sysDir) !== '.system_generated') {
      return null;
    }
    const conversationId = path.basename(convDir);
    if (!conversationId) {
      return null;
    }

    const row = sessionsDb.getSessionByProviderSessionId(conversationId);
    if (!row || row.provider !== 'antigravity') {
      return null;
    }

    if (row.jsonl_path !== normalized) {
      sessionsDb.updateSessionTranscriptPath(row.session_id, normalized);
    }
    return conversationId;
  }
}
